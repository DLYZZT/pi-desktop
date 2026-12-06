import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const root = mkdtempSync(path.join(tmpdir(), "pi-workspace-history-"));
test.after(() => rmSync(root, { recursive: true, force: true }));
const sessions = path.join(root, "sessions");
mkdirSync(sessions);
process.env.PI_CODING_AGENT_SESSION_DIR = sessions;
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
process.env.PI_DESKTOP_USER_DATA = path.join(root, "desktop");
const { createSessionHandlers, createFileHandlers, systemHandlers } = await importTestBundle("workspace-history", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents:
      'export {createSessionHandlers} from "./sessions"; export {createFileHandlers} from "./files"; export {systemHandlers} from "./system";',
  },
});

function writeSession(cwd) {
  const id = randomUUID();
  const timestamp = "2026-11-30T12:00:00.000Z";
  const records = [
    { type: "session", version: 3, id, cwd, timestamp },
    ...["first", "second"].map((text, i) => ({
      type: "message",
      id: text,
      parentId: i ? "first" : null,
      timestamp,
      message: { role: "user", content: text, timestamp: Date.parse(timestamp) + i },
    })),
  ];
  const file = path.join(sessions, id + ".jsonl");
  const raw = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  writeFileSync(file, raw);
  return { id, file, raw };
}

test("non-string historical directories allow read-only detail, context and pagination", async () => {
  const handlers = createSessionHandlers({});
  for (const cwd of [42, { directory: root }, null, undefined]) {
    const { id, file, raw } = writeSession(cwd);
    const detail = await handlers.get({ id, historyWindow: { maxTurns: 1 } });
    assert.equal(detail.info.cwd, "");
    assert.equal(detail.info.projectRoot, "");
    assert.equal(detail.unavailableWorkingDirectory, undefined);
    assert.deepEqual(detail.context.entryIds, ["second"]);
    const page = await handlers.contextPage({ id, cursor: detail.context.previousCursor });
    assert.deepEqual(page.context.entryIds, ["first"]);
    assert.deepEqual((await handlers.context({ id })).context.entryIds, ["first", "second"]);
    assert.equal(readFileSync(file, "utf8"), raw);
  }
});

test(
  "persisted and newly selected POSIX roots retain literal backslashes when browsing files",
  {
    skip: process.platform === "win32",
  },
  async () => {
    const restored = path.join(root, "variants\\restored");
    const selected = path.join(root, "variants\\selected");
    for (const dir of [restored, selected]) {
      mkdirSync(dir);
      writeFileSync(path.join(dir, "marker.txt"), path.basename(dir));
    }
    writeSession(restored);
    const handlers = createFileHandlers({});
    assert.deepEqual(
      (await handlers.list({ path: restored })).entries.map((entry) => entry.name),
      ["marker.txt"],
    );
    assert.equal((await systemHandlers.validateCwd({ path: selected })).ok, true);
    assert.equal((await handlers.read({ path: path.join(selected, "marker.txt") })).content, path.basename(selected));
  },
);
