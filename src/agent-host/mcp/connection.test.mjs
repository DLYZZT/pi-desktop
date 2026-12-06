import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { importTestBundle } from "#test-bundle";
import { createDeferred } from "#test-timing";
const { McpConnection } = await importTestBundle("mcp-connection", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "connection.ts")],
});

function connection(createTransport, changed = () => {}, config = {}) {
  return new McpConnection({
    snapshot: {
      name: "fixture",
      sessionId: "session",
      cwd: process.cwd(),
      source: "fixture",
      scope: "global",
      generation: 1,
      revision: "one",
      state: "not-started",
      toolCount: 0,
      observedAt: 0,
    },
    config: { command: "fixture", timeout: 1, ...config },
    trusted: true,
    changed,
    createTransport,
  });
}

test("MCP connections initialize and refresh tool catalogs after list-change notifications", async (t) => {
  const { client: clientSide, server: serverSide } = createInMemoryTransportPair();
  let name = "first";
  serverSide.onMessage((request) => {
    if (request.id === undefined) return;
    const result =
      request.method === "initialize"
        ? {
            protocolVersion: request.params.protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "fixture", version: "1" },
          }
        : { tools: [{ name, inputSchema: { type: "object" } }] };
    void serverSide.send({ jsonrpc: "2.0", id: request.id, result });
  });
  await serverSide.start();
  let changedResolve;
  const updated = new Promise((resolve) => {
    changedResolve = resolve;
  });
  const current = connection(
    () => clientSide,
    (value) => {
      if (value.tools[0]?.name === "second") changedResolve();
    },
  );
  t.after(() => current.close());
  await current.start();
  assert.equal(current.snapshot.state, "connected");
  assert.equal(current.tools[0].name, "first");
  name = "second";
  await serverSide.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  await updated;
  assert.equal(current.tools[0].name, "second");
  await current.close();
  assert.equal(current.snapshot.state, "disconnected");
  assert.equal(current.tools.length, 0);
});

test("authentication failures stay needs-auth rather than being overwritten by close notifications", async () => {
  const current = connection(() => {
    throw new McpOAuthAuthorizationRequiredError();
  });
  await assert.rejects(current.start(), McpOAuthAuthorizationRequiredError);
  assert.equal(current.snapshot.state, "needs-auth");
  await current.close();
});

test("close cancels and awaits a delayed factory, closes its late transport and cannot restart", async () => {
  const entered = createDeferred(),
    release = createDeferred();
  let signal,
    closed = 0,
    started = 0;
  const { client, server } = createInMemoryTransportPair();
  const transport = {
    send: (...args) => client.send(...args),
    onMessage: (...args) => client.onMessage(...args),
    onError: (...args) => client.onError(...args),
    onClose: (...args) => client.onClose(...args),
    start: async () => {
      started++;
      await client.start();
    },
    close: async () => {
      closed++;
      await client.close();
    },
  };
  const current = connection(async (_config, _cwd, inputSignal) => {
    signal = inputSignal;
    entered.resolve();
    await release.promise;
    return transport;
  });
  const opening = current.start();
  await entered.promise;
  let finished = false;
  const closing = current.close();
  assert.equal(current.close(), closing);
  void closing.then(() => {
    finished = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signal.aborted, true);
  assert.equal(finished, false);
  release.resolve();
  await Promise.all([opening, closing]);
  await current.start();
  assert.equal(started, 0);
  assert.ok(closed >= 1);
  assert.equal(current.snapshot.state, "disconnected");
  await server.close();
});

test("closing before start never invokes a transport factory", async () => {
  let factories = 0;
  const current = connection(() => {
    factories++;
    throw new Error("must not create");
  });
  await current.close();
  await current.start();
  assert.equal(factories, 0);
});

function statelessServer(mode, record) {
  const { client, server } = createInMemoryTransportPair();
  let rejected = false;
  server.onMessage((request) => {
    if (request.id === undefined || !request.method) return;
    record.methods.push(request.method);
    const respond = (payload) => server.send({ jsonrpc: "2.0", id: request.id, ...payload });
    if (request.method === "initialize") {
      rejected = true;
      void respond({ error: { code: -32022, message: "Unsupported revision" } });
    } else if (request.method === "server/discover") {
      if (mode === "timeout" && rejected) return;
      void respond(
        rejected && mode === "refuse"
          ? { error: { code: -32600, message: "Use a fresh process" } }
          : { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: true } } } },
      );
    } else if (request.method === "tools/list") {
      void respond({ result: { tools: [{ name: record.name, inputSchema: { type: "object" } }] } });
    } else if (request.method === "subscriptions/listen") {
      record.listens++;
      record.end = () => respond({ result: {} });
      record.change = () =>
        server.send({
          jsonrpc: "2.0",
          method: "notifications/tools/list_changed",
          params: { _meta: { "io.modelcontextprotocol/subscriptionId": request.id } },
        });
      void server.send({
        jsonrpc: "2.0",
        method: "notifications/subscriptions/acknowledged",
        params: {
          _meta: { "io.modelcontextprotocol/subscriptionId": request.id },
          notifications: { toolsListChanged: true },
        },
      });
    }
  });
  return server.start().then(() => client);
}

for (const [mode, protocol, starts] of [
  ["stay", undefined, 1],
  ["refuse", "auto", 2],
  ["refuse", "2026-07-28", 1],
]) {
  test(
    `MCP 2026-07-28 ${protocol ?? "default"} negotiates, renews tool lists and closes (${mode})`,
    { timeout: 8000 },
    async (t) => {
      const record = { methods: [], name: "first", listens: 0 };
      let opened = 0;
      const changed = createDeferred(),
        reopened = createDeferred();
      const current = connection(
        () => {
          opened++;
          return statelessServer(mode, record);
        },
        (c) => {
          if (c.tools[0]?.name === "second") changed.resolve();
          if (c.tools[0]?.name === "third" && record.listens === 2) reopened.resolve();
        },
        { protocol },
      );
      t.after(() => current.close());
      await current.start();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(opened, starts);
      assert.equal(record.methods[0], protocol === "2026-07-28" ? "server/discover" : "initialize");
      assert.equal(current.client.protocolVersion, "2026-07-28");
      assert.equal(current.tools[0].name, "first");
      record.name = "second";
      await record.change();
      await changed.promise;
      record.name = "third";
      await record.end();
      await reopened.promise;
      await current.close();
      assert.equal(record.listens, 2);
      assert.equal(current.snapshot.state, "disconnected");
      assert.equal(record.methods.includes("tools/call"), false);
    },
  );
}

test("discovery timeout never restarts a stdio process", async (t) => {
  let starts = 0;
  const current = connection(
    () => {
      starts++;
      return statelessServer("timeout", { methods: [] });
    },
    undefined,
    { timeout: 0.08 },
  );
  t.after(() => current.close());
  await assert.rejects(current.start());
  assert.equal(starts, 1);
});
