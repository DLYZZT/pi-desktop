import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const fixtureRoot = mkdtempSync(path.join(tmpdir(), "pi-session-index-"));
const sessionsRoot = path.join(fixtureRoot, "sessions");
const projectRoot = path.join(fixtureRoot, "project");
mkdirSync(path.join(sessionsRoot, "project"), { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRoot;
process.env.PI_CODING_AGENT_DIR = fixtureRoot;
test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { SessionIndex } = await importTestBundle("src/agent-host/session-index", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "session-index.ts")],
});

test("a custom sessions root containing Desktop user data never indexes the SDK's private fork copy", async (t) => {
  const previous = process.env.PI_DESKTOP_USER_DATA;
  const profile = path.join(sessionsRoot, "nested-desktop");
  process.env.PI_DESKTOP_USER_DATA = profile;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESKTOP_USER_DATA;
    else process.env.PI_DESKTOP_USER_DATA = previous;
    rmSync(profile, { recursive: true, force: true });
  });
  const directory = path.join(profile, "pending-directory-forks", "fixture", "sdk");
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "staged.jsonl");
  writeFileSync(
    file,
    JSON.stringify({
      type: "session",
      version: 3,
      id: "private-copy",
      cwd: projectRoot,
      timestamp: new Date().toISOString(),
    }) + "\n",
  );
  const index = new SessionIndex();
  assert.equal(await index.resolvePath("private-copy"), null);
  assert.equal(await index.refreshPath(file), null);
});

function writeSession(id, options = {}) {
  const filePath = path.join(sessionsRoot, "project", `${id}.jsonl`);
  const timestamp = options.timestamp ?? "2026-08-06T00:00:00.000Z";
  const entries = [
    {
      type: "session",
      version: 3,
      id,
      timestamp,
      ...(options.omitCwd ? {} : { cwd: projectRoot }),
      ...(options.parentSession ? { parentSession: options.parentSession } : {}),
    },
    {
      type: "message",
      id: `${id}-user`,
      parentId: null,
      timestamp,
      message: { role: "user", content: options.message ?? id, timestamp: Date.parse(timestamp) },
    },
  ];
  writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
  return filePath;
}

test("refreshAll reuses unchanged records and derives parent ids", async () => {
  const parentPath = writeSession("parent", { timestamp: "2026-08-01T00:00:00.000Z" });
  writeSession("child", { timestamp: "2026-08-02T00:00:00.000Z", parentSession: parentPath });
  const index = new SessionIndex();
  await Promise.all([index.refreshAll(), index.refreshAll()]);
  assert.equal(index.getMetrics().filesParsed, 2);
  const first = await index.getAll();
  assert.equal(first.find((session) => session.id === "child").parentSessionId, "parent");
  const piSessions = await SessionManager.listAll();
  for (const indexed of first) {
    const piSession = piSessions.find((session) => session.id === indexed.id);
    assert.ok(piSession);
    assert.equal(indexed.cwd, piSession.cwd);
    assert.equal(indexed.name, piSession.name);
    assert.equal(indexed.created, piSession.created.toISOString());
    assert.equal(indexed.modified, piSession.modified.toISOString());
    assert.equal(indexed.messageCount, piSession.messageCount);
    assert.equal(indexed.firstMessage, piSession.firstMessage);
  }

  await index.refreshAll();
  assert.deepEqual(index.getMetrics(), {
    filesDiscovered: 2,
    filesParsed: 0,
    filesReused: 2,
    invalidFiles: 0,
    totalMs: index.getMetrics().totalMs,
  });
});

test("uses the slash command instead of skill instructions as the session title fallback", async () => {
  const expanded = `<skill name="review" location="/home/test/.pi/skills/review/SKILL.md">
Private implementation instructions.
</skill>

Check the current change`;
  writeSession("skill-first-message", { message: expanded, timestamp: "2026-08-02T12:00:00.000Z" });
  const index = new SessionIndex();
  await index.refreshAll();

  const sessions = await index.getAll();
  assert.equal(
    sessions.find((session) => session.id === "skill-first-message").firstMessage,
    "/skill:review Check the current change",
  );
});

test("image-only history exposes the attachment count without inserting a title or image bytes", async (t) => {
  const image = { type: "image", mimeType: "image/png", data: "PRIVATE_IMAGE_BYTES" };
  const file = writeSession("image-only", { message: [{ type: "text", text: "" }, image, image] });
  t.after(() => rmSync(file, { force: true }));
  const before = readFileSync(file);
  const index = new SessionIndex();
  const info = await index.refreshPath(file);
  assert.equal(info.messageCount, 1);
  assert.equal(info.firstMessage, "");
  assert.equal(info.firstMessageImageCount, 2);
  assert.doesNotMatch(JSON.stringify(info), /PRIVATE_IMAGE_BYTES|no messages/);
  assert.deepEqual(readFileSync(file), before);
  const second = new SessionIndex();
  await second.refreshAll();
  assert.equal((await second.getAll()).find((s) => s.id === "image-only").firstMessageImageCount, 2);
  const manager = SessionManager.open(file);
  manager.appendMessage({ role: "user", timestamp: Date.parse("2026-08-08T00:00:00Z"), content: [image] });
  const later = await second.refreshPath(file);
  assert.equal(later.modified, "2026-08-08T00:00:00.000Z");
  assert.equal(later.firstMessageImageCount, 2);
  manager.appendMessage({
    role: "user",
    timestamp: Date.parse("2026-08-09T00:00:00Z"),
    content: [image, { type: "text", text: "First caption" }],
  });
  const captioned = await second.refreshPath(file);
  assert.equal(captioned.firstMessage, "First caption");
  assert.equal(captioned.firstMessageImageCount, undefined);
});

test("an IM attachment placeholder never hides the image count or a later caption", async (t) => {
  const file = writeSession("im-uncaptioned", {
    message: [
      { type: "text", text: "\uFFFC" },
      { type: "image", data: "IMAGE_BYTES", mimeType: "image/png" },
    ],
  });
  t.after(() => rmSync(file, { force: true }));
  const before = readFileSync(file);
  const index = new SessionIndex();
  const info = await index.refreshPath(file);
  assert.equal(info.firstMessage, "");
  assert.equal(info.firstMessageImageCount, 1);
  assert.deepEqual(readFileSync(file), before);
  SessionManager.open(file).appendMessage({ role: "user", timestamp: Date.now(), content: "Caption \uFFFC retained" });
  const updated = await index.refreshPath(file);
  assert.equal(updated.firstMessage, "Caption \uFFFC retained");
  assert.equal(updated.firstMessageImageCount, undefined);
});

test("refreshPath updates only one changed file and removePath deletes it", async () => {
  const index = new SessionIndex();
  await index.refreshAll();
  const parentPath = await index.resolvePath("parent");
  appendFileSync(
    parentPath,
    `${JSON.stringify({
      type: "session_info",
      id: "parent-name",
      parentId: "parent-user",
      timestamp: "2026-08-03T00:00:00.000Z",
      name: "renamed",
    })}\n`,
  );
  const updated = await index.refreshPath(parentPath);
  assert.equal(updated.name, "renamed");
  assert.equal(index.getMetrics().filesDiscovered, 1);
  assert.equal(index.getMetrics().filesParsed, 1);
  unlinkSync(parentPath);
  assert.equal(index.removePath(parentPath).id, "parent");
  assert.equal(await index.resolvePath("parent"), null);
});

test("unchanged invalid files are recorded without repeated parsing", async () => {
  const invalidPath = path.join(sessionsRoot, "project", "broken.jsonl");
  writeFileSync(invalidPath, "not json\n", "utf8");
  const index = new SessionIndex();
  await index.refreshAll();
  assert.equal(index.getMetrics().invalidFiles, 1);
  assert.equal(index.getMetrics().filesParsed >= 1, true);
  await index.refreshAll();
  assert.equal(index.getMetrics().filesParsed, 0);
  assert.equal(index.getMetrics().invalidFiles, 1);
});

test("indexing a read-only log with no trailing newline keeps it visible without source writes", async () => {
  const file = writeSession("read-only");
  const raw = readFileSync(file, "utf8").trimEnd();
  writeFileSync(file, raw);
  if (process.platform !== "win32") chmodSync(file, 0o444);
  const before = statSync(file);
  try {
    const index = new SessionIndex();
    const info = await index.refreshPath(file);
    assert.equal(info.id, "read-only");
    assert.equal(info.path, file);
    assert.equal(info.messageCount, 1);
    assert.equal(readFileSync(file, "utf8"), raw);
    assert.equal(statSync(file).mtimeMs, before.mtimeMs);
    await index.refreshPath(file);
    assert.equal(readFileSync(file, "utf8"), raw);
  } finally {
    chmodSync(file, 0o600);
    unlinkSync(file);
  }
});

test("a file appended during parsing is retried before its info is committed", async (t) => {
  const racingPath = writeSession("racing");
  const originalOpen = SessionManager.inMemory;
  let appended = false;
  SessionManager.inMemory = (...args) => {
    const manager = originalOpen.call(SessionManager, ...args);
    if (manager.getSessionId() !== "racing" || appended) return manager;
    const originalGetEntries = manager.getEntries.bind(manager);
    manager.getEntries = () => {
      const result = originalGetEntries();
      if (!appended) {
        appended = true;
        appendFileSync(
          racingPath,
          `${JSON.stringify({
            type: "message",
            id: "racing-assistant",
            parentId: "racing-user",
            timestamp: "2026-08-06T00:00:01.000Z",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "finished" }],
              provider: "test",
              model: "test",
              timestamp: Date.parse("2026-08-06T00:00:01.000Z"),
            },
          })}\n`,
        );
      }
      return result;
    };
    return manager;
  };
  t.after(() => {
    SessionManager.inMemory = originalOpen;
  });

  const index = new SessionIndex();
  const info = await index.refreshPath(racingPath);
  assert.equal(appended, true);
  assert.equal(info.messageCount, 2);
  assert.equal(index.getMetrics().invalidFiles, 0);
});

test("a header without cwd yields string cwd/projectRoot like Pi's listAll", async (t) => {
  const filePath = writeSession("missing-cwd", { omitCwd: true, timestamp: "2026-08-09T00:00:00.000Z" });
  const index = new SessionIndex();
  t.after(() => {
    unlinkSync(filePath);
    index.removePath(filePath);
  });
  const info = await index.refreshPath(filePath);
  assert.equal(info.cwd, "");
  assert.equal(info.projectRoot, "");
  const piSession = (await SessionManager.listAll()).find((session) => session.id === "missing-cwd");
  assert.equal(info.cwd, piSession.cwd);
});
