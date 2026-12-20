import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import nodeTest from "node:test";
import { importTestBundle } from "#test-bundle";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
// These fixtures use POSIX Unix sockets; native Windows named-pipe coverage lives in scripts/test-herdr-windows-e2e.mjs.
const test = process.platform === "win32" ? nodeTest.skip : nodeTest;
let modulePromise;

async function loadSocketClient() {
  modulePromise ??= importTestBundle("src/agent-host/herdr/socket-client", {
    packages: "external",
    absWorkingDir: root,
    entryPoints: ["src/agent-host/herdr/socket-client.ts"],
  });
  return modulePromise;
}

async function listen(t, onRequest) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-herdr-socket-"));
  const endpoint = path.join(directory, "herdr.sock");
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      onRequest(socket, request);
    });
  });
  server.listen(endpoint);
  await once(server, "listening");
  chmodSync(endpoint, 0o600);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
    await once(server, "close");
    rmSync(directory, { recursive: true, force: true });
  });
  return { endpoint, server };
}

test("socket client correlates protocol 22 requests and maps blocked Agent errors", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const { endpoint } = await listen(t, (socket, request) => {
    if (request.method === "ping") {
      socket.end(`${JSON.stringify({ id: request.id, result: { type: "pong", version: "0.9.5", protocol: 22 } })}\n`);
    } else {
      socket.end(
        `${JSON.stringify({ id: request.id, error: { code: "agent_blocked", message: "approval required" } })}\n`,
      );
    }
  });
  const client = new HerdrSocketClient(endpoint);
  await client.assertSafeEndpoint();
  assert.deepEqual(await client.request({ method: "ping", params: {} }), {
    type: "pong",
    version: "0.9.5",
    protocol: 22,
  });
  await assert.rejects(
    client.request({ method: "agent.prompt", params: { target: "w1:p1", text: "hello" } }),
    (error) => error.code === "HERDR_AGENT_BLOCKED" && error.message === "The Herdr agent is blocked.",
  );
});

test("socket client uses process-monotonic request ids", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const ids = [];
  const { endpoint } = await listen(t, (socket, request) => {
    ids.push(request.id);
    socket.end(`${JSON.stringify({ id: request.id, result: { type: "pong" } })}\n`);
  });
  const client = new HerdrSocketClient(endpoint);
  await client.request({ method: "ping", params: {} });
  await client.request({ method: "ping", params: {} });
  const sequences = ids.map((id) => Number(String(id).split(":").at(-1)));
  assert.match(ids[0], /^pi-desktop:request:\d+$/);
  assert.equal(sequences[1], sequences[0] + 1);
});

test("socket client maps unavailable Agent explanations to a stable not-ready error", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const { endpoint } = await listen(t, (socket, request) => {
    socket.end(
      `${JSON.stringify({
        id: request.id,
        error: { code: "agent_explain_unavailable", message: "raw upstream details" },
      })}\n`,
    );
  });
  await assert.rejects(
    new HerdrSocketClient(endpoint).request({ method: "agent.explain", params: { target: "pane-a" } }),
    (error) => error.code === "HERDR_AGENT_NOT_READY" && !error.message.includes("raw upstream"),
  );
});

test("socket client distinguishes request timeout from cancellation", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const { endpoint } = await listen(t, () => {});
  const client = new HerdrSocketClient(endpoint);
  await assert.rejects(
    client.request({ method: "ping", params: {}, timeoutMs: 20 }),
    (error) => error.code === "HERDR_REQUEST_TIMEOUT" && error.retryable === true,
  );

  const controller = new globalThis.AbortController();
  const request = client.request({ method: "ping", params: {}, signal: controller.signal });
  controller.abort();
  await assert.rejects(request, (error) => error.code === "HERDR_REQUEST_CANCELLED" && error.retryable === false);
});

test("socket client rejects responses larger than 4 MiB", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const { endpoint } = await listen(t, (socket) => {
    socket.write(Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
  });
  await assert.rejects(
    new HerdrSocketClient(endpoint).request({ method: "ping", params: {} }),
    (error) => error.code === "HERDR_PROTOCOL_LIMIT_EXCEEDED",
  );
});

test("socket client rejects group-accessible endpoints before connecting", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const { endpoint } = await listen(t, () => {});
  chmodSync(endpoint, 0o660);
  await assert.rejects(
    new HerdrSocketClient(endpoint).assertSafeEndpoint(),
    (error) => error.code === "HERDR_ENDPOINT_UNSAFE",
  );
});

test("socket client rejects an endpoint owned by another user", { skip: process.platform === "win32" }, async () => {
  const { HerdrSocketClient } = await importTestBundle("src/agent-host/herdr/socket-client-owner-mismatch", {
    packages: "external",
    absWorkingDir: root,
    entryPoints: ["src/agent-host/herdr/socket-client.ts"],
    plugins: [
      {
        name: "owner-mismatch-lstat",
        setup(build) {
          build.onResolve({ filter: /^node:fs\/promises$/ }, () => ({
            path: "owner-mismatch-lstat",
            namespace: "owner-mismatch-lstat",
          }));
          build.onLoad({ filter: /.*/, namespace: "owner-mismatch-lstat" }, () => ({
            contents: `export async function lstat() {
                return {
                  dev: 1n,
                  ino: 2n,
                  mode: 0o600n,
                  uid: BigInt(process.getuid()) + 1n,
                  isSocket: () => true,
                  isSymbolicLink: () => false,
                };
              }`,
            loader: "js",
          }));
        },
      },
    ],
  });
  await assert.rejects(
    new HerdrSocketClient("/private/herdr-owner-mismatch.sock").assertSafeEndpoint(),
    (error) => error.code === "HERDR_ENDPOINT_UNSAFE",
  );
});

test("socket client rejects symbolic-link endpoints and revalidates before every request", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  let requests = 0;
  const { endpoint } = await listen(t, () => {
    requests += 1;
  });
  const linkedEndpoint = path.join(path.dirname(endpoint), "linked.sock");
  symlinkSync(endpoint, linkedEndpoint);
  await assert.rejects(
    new HerdrSocketClient(linkedEndpoint).assertSafeEndpoint(),
    (error) => error.code === "HERDR_ENDPOINT_UNSAFE",
  );

  const client = new HerdrSocketClient(endpoint);
  await client.assertSafeEndpoint();
  chmodSync(endpoint, 0o660);
  await assert.rejects(
    client.request({ method: "ping", params: {} }),
    (error) => error.code === "HERDR_ENDPOINT_UNSAFE",
  );
  assert.equal(requests, 0);
});

test("event subscription accepts the start response then forwards event envelopes", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const { endpoint } = await listen(t, (socket, request) => {
    socket.write(`${JSON.stringify({ id: request.id, result: { type: "subscription_started" } })}\n`);
    socket.write(`${JSON.stringify({ event: "pane_updated", data: { type: "pane_updated", pane_id: "w1:p1" } })}\n`);
  });
  const client = new HerdrSocketClient(endpoint);
  const event = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("event timeout")), 1_000);
    const stop = client.subscribe(
      ["pane.updated"],
      (value) => {
        clearTimeout(timer);
        stop();
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error ?? new Error("event stream closed"));
      },
    );
  });
  assert.deepEqual(event, { event: "pane_updated", data: { type: "pane_updated", pane_id: "w1:p1" } });
});

test("event subscription rejects an invalid handshake and ignores non-allowlisted events", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const invalid = await listen(t, (socket, request) => {
    socket.write(`${JSON.stringify({ id: request.id, result: { type: "unexpected" } })}\n`);
  });
  await new Promise((resolve, reject) => {
    new HerdrSocketClient(invalid.endpoint).subscribe(
      ["pane.updated"],
      () => reject(new Error("invalid subscription forwarded an event")),
      (error) => {
        try {
          assert.equal(error?.code, "HERDR_SCHEMA_INVALID");
          resolve();
        } catch (assertionError) {
          reject(assertionError);
        }
      },
    );
  });

  const valid = await listen(t, (socket, request) => {
    socket.write(`${JSON.stringify({ id: request.id, result: { type: "subscription_started" } })}\n`);
    socket.write(`${JSON.stringify({ event: "unknown_event", data: {} })}\n`);
    socket.write(`${JSON.stringify({ event: "pane_updated", data: { type: "pane_updated", pane_id: "w1:p1" } })}\n`);
  });
  const received = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("allowlisted event timeout")), 1_000);
    const stop = new HerdrSocketClient(valid.endpoint).subscribe(
      ["pane.updated"],
      (event) => {
        received.push(event);
        clearTimeout(timer);
        stop();
        resolve();
      },
      (error) => {
        clearTimeout(timer);
        reject(error ?? new Error("event stream closed"));
      },
    );
  });
  assert.deepEqual(received, [{ event: "pane_updated", data: { type: "pane_updated", pane_id: "w1:p1" } }]);
});

test("a subscription Herdr dropped for falling behind is replaced and asks for one resync", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  let subscriptions = 0;
  const { endpoint } = await listen(t, (socket, request) => {
    subscriptions += 1;
    socket.write(`${JSON.stringify({ id: request.id, result: { type: "subscription_started" } })}\n`);
    if (subscriptions === 1) {
      socket.end(`${JSON.stringify({ id: request.id, error: { code: "events_lost", message: "fell behind" } })}\n`);
    }
  });
  let ready = 0;
  const events = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("resync timeout")), 3_000);
    const stop = new HerdrSocketClient(endpoint).subscribe(
      ["pane.updated"],
      (event) => {
        events.push(event);
        clearTimeout(timer);
        stop();
        resolve();
      },
      (error) => {
        clearTimeout(timer);
        reject(error ?? new Error("event stream closed"));
      },
      () => (ready += 1),
    );
  });
  assert.equal(subscriptions, 2);
  assert.equal(ready, 1);
  assert.deepEqual(events, [{ event: "resync", data: {} }]);
});

test("stopping a dropped subscription before it is replaced opens no new connection", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  let subscriptions = 0;
  const { endpoint } = await listen(t, (socket, request) => {
    subscriptions += 1;
    socket.write(`${JSON.stringify({ id: request.id, result: { type: "subscription_started" } })}\n`);
    socket.end(`${JSON.stringify({ id: request.id, error: { code: "events_lost", message: "fell behind" } })}\n`);
  });
  const calls = [];
  let stop;
  await new Promise((resolve) => {
    stop = new HerdrSocketClient(endpoint).subscribe(
      ["pane.updated"],
      () => calls.push("event"),
      () => calls.push("close"),
      resolve,
    );
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  stop();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(subscriptions, 1);
  assert.deepEqual(calls, []);
});

test("a server that is shutting down is a lost connection, so the bridge reconnects", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const { endpoint } = await listen(t, (socket, request) => {
    socket.end(
      `${JSON.stringify({ id: request.id, error: { code: "server_unavailable", message: "server is shutting down" } })}\n`,
    );
  });
  await assert.rejects(
    new HerdrSocketClient(endpoint).request({ method: "session.snapshot", params: {} }),
    (error) => error.code === "HERDR_ENDPOINT_UNAVAILABLE" && error.retryable,
  );
});

test("closing a workspace with open worktree workspaces explains why Herdr refused", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const { endpoint } = await listen(t, (socket, request) => {
    socket.end(
      `${JSON.stringify({ id: request.id, error: { code: "workspace_group_close_required", message: "use --group" } })}\n`,
    );
  });
  await assert.rejects(
    new HerdrSocketClient(endpoint).request({ method: "workspace.close", params: { workspace_id: "w1" } }),
    (error) => error.code === "HERDR_WORKSPACE_GROUP_OPEN" && error.message.includes("linked worktree workspaces"),
  );
});

test("recorded Herdr events are delivered by subscription name, including pane-scoped ones", async (t) => {
  const { HerdrSocketClient } = await loadSocketClient();
  const recorded = readFileSync(path.join(import.meta.dirname, "fixtures", "events-v22.ndjson"), "utf8")
    .trim()
    .split("\n");
  let params;
  const { endpoint } = await listen(t, (socket, request) => {
    params = request.params;
    socket.write(`${JSON.stringify({ id: request.id, result: { type: "subscription_started" } })}\n`);
    socket.write(`${recorded.join("\n")}\n`);
  });
  const received = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("recorded event timeout")), 1_000);
    const stop = new HerdrSocketClient(endpoint).subscribe(
      ["tab.created", "pane.agent_detected", { type: "pane.agent_status_changed", pane_id: "w1:p1" }],
      (event) => {
        received.push(event.event);
        if (received.length < 3) return;
        clearTimeout(timer);
        stop();
        resolve();
      },
      (error) => reject(error ?? new Error("event stream closed")),
    );
  });
  assert.deepEqual(params, {
    subscriptions: [
      { type: "tab.created" },
      { type: "pane.agent_detected" },
      { type: "pane.agent_status_changed", pane_id: "w1:p1" },
    ],
  });
  assert.deepEqual(received, ["tab_created", "pane_agent_detected", "pane.agent_status_changed"]);
});
