import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { importTestBundle } from "#test-bundle";
import { TERMINAL_FRAME, TerminalFrameDecoder, encodeTerminalFrame, encodeTerminalJson } from "./worker-protocol.ts";

const { TerminalService, createTerminalHandlers, terminateOrphanedShell } = await importTestBundle("terminal-service", {
  stdin: {
    contents: `export { TerminalService } from "./service.ts";
      export { createTerminalHandlers } from "../handlers/terminal.ts";
      export { terminateOrphanedShell } from "./launch.ts";`,
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
});
const posix = { skip: process.platform === "win32", timeout: 30_000 };
const size = { cols: 80, rows: 24 };

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

async function until(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

class FakeWorker extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  frames = [];
  killed = [];
  autoStart = true;
  stdin = new Writable({
    write: (chunk, _encoding, done) => {
      for (const frame of this.decoder.push(chunk)) {
        this.frames.push(frame.type);
        if (frame.type === TERMINAL_FRAME.start && this.autoStart)
          this.send(encodeTerminalJson(TERMINAL_FRAME.spawned, { pid: 4242 }));
        if (frame.type === TERMINAL_FRAME.close) this.exit(0);
      }
      done();
    },
  });
  decoder = new TerminalFrameDecoder();
  send(frame) {
    this.stdout.write(frame);
  }
  output(bytes) {
    this.send(encodeTerminalFrame(TERMINAL_FRAME.output, bytes));
  }
  exit(exitCode) {
    this.send(encodeTerminalJson(TERMINAL_FRAME.exit, { exitCode }));
    setImmediate(() => this.emit("close"));
  }
  kill(signal) {
    this.killed.push(signal);
    setImmediate(() => this.emit("close"));
    return true;
  }
}

async function fixture(t, overrides = {}) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "pi-terminal-")));
  const workers = [];
  const events = [];
  const released = [];
  const terminated = [];
  const service = new TerminalService(
    { emit: (topic, key, data) => events.push({ topic, key, data }) },
    {
      enabled: async () => true,
      assertAllowedPath: async (target) => {
        if (target !== cwd && !target.startsWith(cwd + path.sep)) throw new Error("FORBIDDEN");
      },
      resolveShell: async () => ({ file: "/bin/sh", args: [], name: "sh" }),
      environment: () => ({ PATH: process.env.PATH, LANG: "en_US.UTF-8", PS1: "$ " }),
      launch: async (terminalId) => {
        const child = new FakeWorker();
        workers.push(child);
        return { child, release: async () => void released.push(terminalId) };
      },
      terminateShell: async (pid) => void terminated.push(pid),
      ...overrides,
    },
  );
  t.after(async () => {
    await service.shutdown();
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, service, workers, events, released, terminated };
}

const realWorkers = (children) => ({
  launch: async (_terminalId, cwd) => {
    const child = spawn(
      process.execPath,
      ["--no-warnings", "--experimental-strip-types", path.join(import.meta.dirname, "worker.ts")],
      { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    child.stdin.on("error", () => undefined);
    children.push(child);
    return { child, release: async () => undefined };
  },
  terminateShell: terminateOrphanedShell,
});

function text(events, terminalId) {
  return Buffer.concat(
    events
      .filter((event) => event.topic === "terminal.output" && event.key === terminalId)
      .map((event) => Buffer.from(event.data.bytes)),
  ).toString("utf8");
}

test("terminal creation checks the switch, the resolved directory, the shell and the limit", async (t) => {
  const { cwd, service, workers } = await fixture(t);
  const request = { cwd, projectRoot: cwd, ...size };
  await assert.rejects(service.create({ ...request, cwd: path.join(cwd, "gone") }), {
    code: "TERMINAL_CWD_UNAVAILABLE",
  });
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "pi-terminal-outside-")));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, path.join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(service.create({ ...request, cwd: path.join(cwd, "link") }), /FORBIDDEN/u);
  assert.equal(workers.length, 0);

  const created = await Promise.allSettled(Array.from({ length: 9 }, () => service.create(request)));
  assert.equal(created.filter((entry) => entry.status === "fulfilled").length, 8);
  assert.equal(created[8].reason.code, "TERMINAL_LIMIT");
  assert.equal(service.activeWithin(cwd), 8);
  assert.equal(service.activeWithin(path.join(cwd, "other")), 0);
  const [{ value }] = created;
  assert.deepEqual(Object.keys(value).sort(), ["createdAt", "cwd", "projectRoot", "shellName", "state", "terminalId"]);
  await service.close(value.terminalId);
  assert.equal(service.list().length, 7);
  await service.create(request);

  const disabled = await fixture(t, { enabled: async () => false });
  await assert.rejects(disabled.service.create({ cwd: disabled.cwd, projectRoot: disabled.cwd, ...size }), {
    code: "TERMINAL_DISABLED",
  });
  const noShell = await fixture(t, { resolveShell: async () => null });
  await assert.rejects(noShell.service.create({ cwd: noShell.cwd, projectRoot: noShell.cwd, ...size }), {
    code: "TERMINAL_SHELL_UNAVAILABLE",
  });
});

test("replay keeps byte offsets and the original PTY grids, even across detach and eviction", async (t) => {
  const { cwd, service, workers, events } = await fixture(t);
  const { terminalId } = await service.create({ cwd, projectRoot: cwd, ...size });
  const [worker] = workers;
  const output = async (text, count) => {
    worker.output(Buffer.from(text));
    await until(() => events.filter((event) => event.topic === "terminal.output").length === count, "record output");
  };
  await output("你好", 1);
  service.resize(terminalId, 62, 40);
  await output("ABC", 2);
  await output("DEF", 3);
  service.resize(terminalId, 32, 39);
  const first = service.attach(terminalId);
  assert.deepEqual(first.result.replaySizes, [
    { offset: 0, ...size },
    { offset: 6, cols: 62, rows: 40 },
    { offset: 12, cols: 32, rows: 39 },
  ]);
  assert.equal(Buffer.from(first.result.replay).toString(), "你好ABCDEF");
  first.detach();
  for (let i = 0; i < 4; i++) await output("a".repeat(256 * 1024), i + 4);
  const { result } = service.attach(terminalId);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.replaySizes, [{ offset: 0, cols: 32, rows: 39 }]);
  assert.equal(worker.frames.filter((type) => type === TERMINAL_FRAME.resize).length, 2);
});

test("flow control pauses only for an attached Renderer and resumes after acknowledgements", async (t) => {
  const { cwd, service, workers, events } = await fixture(t);
  const { terminalId } = await service.create({ cwd, projectRoot: cwd, ...size });
  const [worker] = workers;
  const chunk = Buffer.alloc(256 * 1024, "x");
  const flow = () => worker.frames.filter((type) => type === TERMINAL_FRAME.pause || type === TERMINAL_FRAME.resume);
  const outputs = () => events.filter((event) => event.topic === "terminal.output").length;

  for (let index = 0; index < 12; index += 1) worker.output(chunk);
  await until(() => outputs() === 12, "detached output");
  assert.deepEqual(flow(), [], "a detached terminal never blocks its shell");

  const first = service.attach(terminalId, 80, 24);
  assert.equal(first.result.nextSeq, 12);
  assert.equal(first.result.truncated, true);
  assert.ok(first.result.replay.byteLength <= 1024 * 1024);
  for (let index = 0; index < 9; index += 1) worker.output(chunk);
  await until(() => flow().length === 1, "pause");
  service.ack(terminalId, 15);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(flow(), [TERMINAL_FRAME.pause], "resume waits for the lower threshold");
  service.ack(terminalId, 17);
  await until(() => flow().length === 2, "resume");

  for (let index = 0; index < 6; index += 1) worker.output(chunk);
  await until(() => flow().length === 3, "second pause");
  const second = service.attach(terminalId, 80, 24);
  await until(() => flow().length === 4, "reattaching discards stale acknowledgements");
  first.detach();
  for (let index = 0; index < 9; index += 1) worker.output(chunk);
  await until(() => flow().length === 5, "the stale detach must not disable flow control");
  second.detach();
  await until(() => flow().length === 6, "detach resumes the shell");
  assert.deepEqual(flow().slice(-1), [TERMINAL_FRAME.resume]);
});

test("a worker that dies reports failure and cleans up its shell; protocol errors kill the worker", async (t) => {
  const { cwd, service, workers, events, terminated, released } = await fixture(t);
  const { terminalId } = await service.create({ cwd, projectRoot: cwd, ...size });
  workers[0].output(Buffer.from("last words"));
  workers[0].stdout.write(Buffer.from([0x7f, 0, 0, 0, 0]));
  await until(() => events.some((event) => event.data.state === "failed"), "failed state");
  assert.deepEqual(workers[0].killed, ["SIGKILL"]);
  assert.deepEqual(terminated, [4242]);
  assert.deepEqual(released, [terminalId]);
  assert.equal(Buffer.from(service.attach(terminalId, 80, 24).result.replay).toString(), "last words");
  await assert.rejects(service.input(terminalId, new Uint8Array([1])), { code: "TERMINAL_NOT_RUNNING" });
  await service.close(terminalId);
  assert.throws(() => service.attach(terminalId, 80, 24), { code: "TERMINAL_NOT_FOUND" });
});

test("shutdown waits for a terminal that is still starting and refuses new ones", async (t) => {
  let finishLaunch;
  const gate = new Promise((resolve) => (finishLaunch = resolve));
  const worker = new FakeWorker();
  const { cwd, service } = await fixture(t, {
    launch: async () => {
      await gate;
      return { child: worker, release: async () => undefined };
    },
  });
  const creation = service.create({ cwd, projectRoot: cwd, ...size });
  creation.catch(() => undefined);
  const shutdown = service.shutdown();
  finishLaunch();
  await shutdown;
  await assert.rejects(creation, { code: "TERMINAL_NOT_RUNNING" });
  assert.ok(worker.frames.includes(TERMINAL_FRAME.close));
  await assert.rejects(service.create({ cwd, projectRoot: cwd, ...size }), { code: "TERMINAL_NOT_RUNNING" });
});

test("terminal RPC accepts only a directory and a size, never an executable", async () => {
  const requests = [];
  const handlers = createTerminalHandlers({ create: async (params) => void requests.push(params) });
  const valid = { cwd: path.resolve("/a"), projectRoot: path.resolve("/a"), cols: 80, rows: 24 };
  for (const extra of [
    { shell: "/bin/sh" },
    { file: "x" },
    { args: [] },
    { env: {} },
    { cwd: "relative" },
    { cols: 0 },
    { rows: 1001 },
  ])
    await assert.rejects(handlers.create({ ...valid, ...extra }), { code: "TERMINAL_INVALID_REQUEST" });
  await handlers.create(valid);
  assert.deepEqual(requests, [valid]);
  const terminalId = "00000000-0000-4000-8000-000000000000";
  await assert.rejects(handlers.input({ terminalId, bytes: "ls" }), { code: "TERMINAL_INVALID_REQUEST" });
  await assert.rejects(handlers.input({ terminalId, bytes: new Uint8Array(64 * 1024 + 1) }), {
    code: "TERMINAL_INVALID_REQUEST",
  });
});

test("a real shell echoes input, resizes, reattaches and keeps its last output and exit code", posix, async (t) => {
  const children = [];
  const { cwd, service, events } = await fixture(t, realWorkers(children));
  await mkdir(path.join(cwd, "项目"));
  const { terminalId } = await service.create({ cwd: path.join(cwd, "项目"), projectRoot: cwd, ...size });
  const type = (value) => service.input(terminalId, Buffer.from(value));
  await type(
    'echo "<$(tty | cut -c1-5)>" "<$((20+22))>" \'中文✓\'; pwd; echo "[$NODE_OPTIONS$ELECTRON_RUN_AS_NODE]"\r',
  );
  await until(() => /<\/dev\/> <42> 中文✓/u.test(text(events, terminalId)), "echo");
  await until(() => text(events, terminalId).includes(path.join(cwd, "项目")), "cwd");
  await until(() => text(events, terminalId).includes("\n[]"), "environment");
  service.resize(terminalId, 101, 31);
  await type("stty size\r");
  await until(() => text(events, terminalId).includes("31 101"), "resize");
  const { result } = service.attach(terminalId, 101, 31);
  assert.equal(Buffer.from(result.replay).toString("utf8"), text(events, terminalId));
  await type("i=0; while [ $i -lt 3000 ]; do echo line-$i; i=$((i+1)); done; exit 7\r");
  const status = await until(() => events.find((event) => event.data.state === "exited"), "exit");
  assert.equal(status.data.exitCode, 7);
  assert.match(text(events, terminalId), /line-2999/u);
  await until(() => !alive(children[0].pid), "worker exit");
});

// An idle shell exits when its PTY closes, so keep it busy: only a forced cleanup can end this loop.
const STUBBORN = "trap '' HUP INT TERM; echo pid:$$:; while :; do sleep 0.2; done\r";

async function openStubborn({ cwd, service, events }, children) {
  const { terminalId } = await service.create({ cwd, projectRoot: cwd, ...size });
  await service.input(terminalId, Buffer.from(STUBBORN));
  const [, pid] = await until(() => /pid:(\d+):/u.exec(text(events, terminalId)), "pid");
  assert.ok(alive(Number(pid)));
  return { terminalId, pid: Number(pid), worker: children.at(-1) };
}

async function assertGone(...terminals) {
  try {
    for (const { pid, worker } of terminals)
      await until(() => !alive(pid) && !alive(worker.pid), "terminal processes to exit", 5_000);
  } finally {
    for (const { pid } of terminals) if (alive(pid)) process.kill(-pid, "SIGKILL");
  }
}

test("a worker ends a stubborn shell by itself on close, Host loss and reaper signals", posix, async (t) => {
  const children = [];
  // After a Host crash nobody else cleans up, so the Host-side fallback must not hide a worker failure.
  const context = await fixture(t, { ...realWorkers(children), terminateShell: async () => undefined });
  const closed = await openStubborn(context, children);
  const orphaned = await openStubborn(context, children);
  const signalled = await openStubborn(context, children);
  const closing = context.service.close(closed.terminalId);
  orphaned.worker.stdin.destroy();
  process.kill(-signalled.worker.pid, "SIGINT");
  await closing;
  await assertGone(closed, orphaned, signalled);
});

test("the Host ends a stubborn shell whose worker was killed", posix, async (t) => {
  const children = [];
  const context = await fixture(t, realWorkers(children));
  const killed = await openStubborn(context, children);
  process.kill(killed.worker.pid, "SIGKILL");
  await assertGone(killed);
});
