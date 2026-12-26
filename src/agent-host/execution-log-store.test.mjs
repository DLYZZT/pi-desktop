import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
const { ExecutionLogStore } = await importTestBundle("execution-log-store", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "execution-log-store.ts")],
});
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-execution-log-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const record = (id, status = "requested", anchor = "branch-a") => ({
  executionId: id,
  runId: "run-a",
  toolCallId: id,
  rootToolCallId: id,
  anchorEntryId: anchor,
  source: "local",
  toolName: "process_read",
  status,
  requestedAt: 1,
});

test("execution payloads preserve original data with durable verified large content references", async (t) => {
  const root = fixture(t),
    store = new ExecutionLogStore("fixture", root);
  const value = {
    content: [{ type: "text", text: "RAW_MARKER_" + "x".repeat(65536) }],
    structuredContent: { output: "output" },
  };
  const payload = await store.payload(value);
  assert.ok(payload.ref);
  assert.equal(payload.complete, true);
  await store.append({ ...record("one", "succeeded"), result: payload });
  const reopened = new ExecutionLogStore("fixture", root);
  const page = await reopened.readLatest({ includeContent: true, maxContentBytes: 131072 });
  assert.deepEqual(page.records[0].result.value, value);
  await assert.rejects(reopened.readContent("../outside", 1000));
  const content = path.join(root, "tool-executions/fixture/content", payload.ref.hash + ".json");
  writeFileSync(content, "{}");
  await assert.rejects(reopened.readContent(payload.ref.hash, 131072), /integrity/);
});

test("missing terminal states recover as interrupted while successful child calls remain successful", async (t) => {
  const root = fixture(t),
    store = new ExecutionLogStore("fixture", root);
  await store.append(record("parent", "running"));
  await store.append({ ...record("child", "succeeded"), parentToolCallId: "parent", rootToolCallId: "parent" });
  const readonlyBefore = readFileSync(path.join(root, "tool-executions/fixture.jsonl"));
  await new ExecutionLogStore("fixture", root).readLatest();
  assert.deepEqual(readFileSync(path.join(root, "tool-executions/fixture.jsonl")), readonlyBefore);
  const recovery = new ExecutionLogStore("fixture", root);
  const repaired = await recovery.recoverInterrupted();
  assert.equal(repaired.length, 1);
  assert.equal(repaired[0].outcomeUnknown, true);
  const states = new Map((await recovery.readLatest()).records.map((entry) => [entry.executionId, entry.status]));
  assert.equal(states.get("parent"), "interrupted");
  assert.equal(states.get("child"), "succeeded");
  assert.equal((await recovery.recoverInterrupted()).length, 0);
});

test("recovery tracks early outstanding calls past the query index limit without reopening finished calls", async (t) => {
  const root = fixture(t);
  const rows = [record("open", "running"), record("closed", "running")];
  for (let i = 0; i < 10_001; i++) rows.push(record("done-" + i, "succeeded"));
  rows.push(record("closed", "succeeded"));
  const directory = path.join(root, "tool-executions");
  const store = new ExecutionLogStore("fixture", root);
  store.reserveForkTarget();
  writeFileSync(
    path.join(directory, "fixture.jsonl"),
    rows
      .map(
        (entry, index) =>
          JSON.stringify({ ...entry, schemaVersion: 1, sessionId: "fixture", sequence: index + 1 }) + "\n",
      )
      .join(""),
  );
  assert.equal((await store.readLatest()).complete, false);
  const recovered = await store.recoverInterrupted();
  assert.deepEqual(
    recovered.map((r) => [r.executionId, r.status, r.sequence]),
    [["open", "interrupted", rows.length + 1]],
  );
  assert.equal((await store.append(record("new", "succeeded"))).sequence, rows.length + 2);
  assert.deepEqual(await new ExecutionLogStore("fixture", root).recoverInterrupted(), []);
  await store.copyBranch("long-fork", new Set(["branch-a"]));
  const child = new ExecutionLogStore("long-fork", root);
  assert.equal((await child.readLatest({ executionId: "open" })).records[0].status, "interrupted");
  assert.equal((await child.readLatest({ executionId: "closed" })).records[0].status, "succeeded");
  assert.equal((await child.readLatest({ executionId: "new" })).records[0].sequence, 10004);
  assert.equal(readFileSync(path.join(directory, "long-fork.jsonl"), "utf8").trim().split("\n").length, 10004);
});

test("a malformed line or foreign session does not block new turns or erase evidence of missing history", async (t) => {
  const root = fixture(t);
  const store = new ExecutionLogStore("fixture", root);
  const file = path.join(root, "tool-executions/fixture.jsonl");
  const entry = await store.append(record("start", "running"));
  appendFileSync(file, "{broken\n" + JSON.stringify({ ...entry, sessionId: "other", executionId: "foreign" }) + "\n");
  await store.append(record("start", "succeeded"));
  await store.append(record("later", "running"));
  const before = readFileSync(file);
  const restarted = new ExecutionLogStore("fixture", root);
  const recovered = await restarted.recoverInterrupted();
  assert.deepEqual(
    recovered.map((r) => [r.executionId, r.outcomeUnknown, r.sequence]),
    [["later", true, 4]],
  );
  assert.deepEqual(readFileSync(file).subarray(0, before.length), before);
  assert.equal((await restarted.append(record("next", "succeeded"))).sequence, 5);
  const page = await restarted.readLatest();
  assert.equal(page.complete, false);
  assert.deepEqual(
    page.records.map((r) => r.executionId),
    ["next", "later", "start"],
  );
  assert.equal(page.truncatedTail, false);
  const original = readFileSync(file);
  await restarted.copyBranch("partial-fork", new Set(["branch-a"]));
  const copy = await new ExecutionLogStore("partial-fork", root).readLatest();
  assert.deepEqual(
    copy.records.map((r) => r.executionId),
    ["next", "later", "start"],
  );
  assert.equal(copy.complete, false);
  assert.equal(copy.truncatedTail, false);
  assert.deepEqual(readFileSync(file), original);
  await assert.rejects(restarted.exportBundle(), /incomplete/);
  assert.deepEqual(await new ExecutionLogStore("fixture", root).recoverInterrupted(), []);
});

test("fork copies only visible branch records and materializes its content independently", async (t) => {
  const root = fixture(t),
    store = new ExecutionLogStore("source", root);
  await store.append({ ...record("visible", "succeeded"), result: await store.payload({ text: "x".repeat(65536) }) });
  await store.append(record("other", "failed", "branch-b"));
  await store.copyBranch("fork", new Set(["branch-a"]));
  rmSync(path.join(root, "tool-executions/source"), { recursive: true, force: true });
  const page = await new ExecutionLogStore("fork", root).readLatest({ includeContent: true });
  assert.deepEqual(
    page.records.map((entry) => entry.executionId),
    ["visible"],
  );
  assert.equal(page.records[0].result.value.text.length, 65536);
  assert.equal(page.records[0].sessionId, "fork");
});

test("damaged tail is reported read-only and explicit recovery preserves its bytes before restoring append boundaries", async (t) => {
  const root = fixture(t),
    store = new ExecutionLogStore("fixture", root);
  await store.append(record("one"));
  const filename = path.join(root, "tool-executions/fixture.jsonl");
  appendFileSync(filename, '{"unfinished":');
  const before = readFileSync(filename);
  const page = await new ExecutionLogStore("fixture", root).readLatest();
  assert.equal(page.truncatedTail, true);
  assert.equal(page.complete, false);
  assert.deepEqual(readFileSync(filename), before);
  const reopened = new ExecutionLogStore("fixture", root);
  const recovery = await reopened.recoverInterrupted();
  assert.equal(recovery.length, 1);
  assert.equal((await reopened.readLatest()).truncatedTail, false);
  assert.equal((await reopened.readLatest()).records[0].status, "interrupted");
  const backups = path.join(root, "tool-executions/fixture/recovery");
  assert.equal(readFileSync(path.join(backups, readdirSync(backups)[0]), "utf8"), '{"unfinished":');
});

test("execution export keeps raw inline and referenced data and removal deletes both ownership paths", async (t) => {
  const root = fixture(t),
    store = new ExecutionLogStore("fixture", root);
  await store.append({
    ...record("inline", "succeeded"),
    arguments: await store.payload({ text: "original arguments" }),
  });
  const result = await store.payload({ output: "export original".repeat(8192) });
  await store.append({ ...record("large", "succeeded"), result });
  const bundle = await store.exportBundle();
  assert.equal(bundle.content[result.ref.hash].output, "export original".repeat(8192));
  assert.equal(
    bundle.records.find((entry) => entry.executionId === "inline").arguments.value.text,
    "original arguments",
  );
  const projected = await store.readLatest({ includeContent: true, maxContentBytes: 1 }, undefined, { project: true });
  assert.equal(projected.records.find((entry) => entry.executionId === "inline").arguments.contentOmitted, true);
  assert.equal(
    (await store.exportBundle()).records.find((entry) => entry.executionId === "inline").arguments.value.text,
    "original arguments",
  );
  await store.remove();
  assert.equal(existsSync(path.join(root, "tool-executions/fixture.jsonl")), false);
  assert.equal(existsSync(path.join(root, "tool-executions/fixture")), false);
});

test("content chunks reconstruct original Unicode JSON with stable byte offsets and verified integrity", async (t) => {
  const store = new ExecutionLogStore("fixture", fixture(t));
  const original = { text: "原始结果😀".repeat(2000) },
    payload = await store.payload(original);
  let offset = 0,
    text = "";
  do {
    const chunk = await store.readContentChunk(payload.ref.hash, offset, 1003);
    text += chunk.text;
    offset = chunk.nextOffset;
  } while (offset !== undefined);
  assert.deepEqual(JSON.parse(text), original);
  await assert.rejects(store.readContentChunk(payload.ref.hash, -1), /Invalid/);
});

test("short reads retain every byte of a valid final record and zero progress never truncates history", async (t) => {
  const root = fixture(t),
    store = new ExecutionLogStore("fixture", root);
  for (const id of ["first", "middle", "last"]) await store.append(record(id, "succeeded"));
  const file = path.join(root, "tool-executions/fixture.jsonl");
  const original = readFileSync(file, "utf8").trimEnd();
  writeFileSync(file, original);
  const h = await open(file, "r");
  const proto = Object.getPrototypeOf(h),
    read = proto.read;
  await h.close();
  let stall = true;
  t.mock.method(proto, "read", async function (buffer, offset, length, pos) {
    if (stall && offset > 0) return { bytesRead: 0, buffer };
    return read.call(this, buffer, offset, Math.min(length, 29), pos);
  });
  await assert.rejects(store.recoverInterrupted(), /Unexpected end/);
  assert.equal(readFileSync(file, "utf8"), original);
  stall = false;
  await store.recoverInterrupted();
  assert.equal(readFileSync(file, "utf8"), original + "\n");
  appendFileSync(file, "{bad}\n");
  const page = await store.readLatest();
  assert.equal(page.complete, false);
  assert.equal(page.truncatedTail, false);
  assert.equal(page.records.length, 3);
});

test("failed message fork removes the staged transcript and only its own history, including on retry", async (t) => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const { publishMessageFork } = await import("./session-fork-storage.ts");
  const root = fixture(t),
    sessions = path.join(root, "sessions");
  const manager = SessionManager.create(root, sessions);
  const anchor = manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
  const source = manager.getSessionFile(),
    before = readFileSync(source);
  const store = new ExecutionLogStore(manager.getSessionId(), root);
  await store.append({
    ...record("broken", "succeeded", anchor),
    result: { ref: { hash: "a".repeat(64), bytes: 32 }, complete: true },
  });
  for (const attempt of [1, 2, 3]) {
    if (attempt === 3) await store.append(record("broken", "succeeded", anchor));
    await assert.rejects(
      publishMessageFork(root, sessions, source, anchor, store, async () => {
        throw new Error("permissions failed");
      }),
      attempt === 3 ? /permissions failed/ : /ENOENT/,
    );
    assert.deepEqual(readdirSync(sessions), [path.basename(source)]);
    assert.deepEqual(readdirSync(path.join(root, "tool-executions")), [manager.getSessionId() + ".jsonl"]);
    assert.deepEqual(readFileSync(source), before);
  }
});
