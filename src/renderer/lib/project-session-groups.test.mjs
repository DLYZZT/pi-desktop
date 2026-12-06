import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
const { groupSessionsByProject, projectDisplayName, projectDisplayNames } = await importTestBundle(
  "src/renderer/lib/project-session-groups",
  { entryPoints: [path.join(import.meta.dirname, "project-session-groups.ts")] },
);

function session(id, cwd, modified, overrides = {}) {
  return { id, name: "", firstMessage: "", cwd, modified, messageCount: 1, ...overrides };
}

test("sessions group by project root with worktrees folded into their repo", () => {
  const groups = groupSessionsByProject([
    session("a", "/w/app", "2026-12-01T00:00:00.000Z"),
    session("b", "/w/app-wt", "2026-12-05T00:00:00.000Z", { projectRoot: "/w/app" }),
    session("c", "/w/lib", "2026-12-03T00:00:00.000Z"),
  ]);
  assert.deepEqual(
    groups.map((group) => [group.root, group.sessions.map((s) => s.id)]),
    [
      ["/w/app", ["b", "a"]],
      ["/w/lib", ["c"]],
    ],
  );
  assert.equal(groups[0].latest, "2026-12-05T00:00:00.000Z");
});

test("extra roots without sessions appear first and are not duplicated", () => {
  const groups = groupSessionsByProject(
    [session("a", "/w/app", "2026-12-01T00:00:00.000Z")],
    ["/w/app/", "/w/new", null],
  );
  assert.deepEqual(
    groups.map((group) => [group.root, group.sessions.length]),
    [
      ["/w/new", 0],
      ["/w/app", 1],
    ],
  );
});

test("display names use the last segment and disambiguate duplicates by parent", () => {
  assert.equal(projectDisplayName("/Users/me/code/pi-desktop/"), "pi-desktop");
  assert.equal(projectDisplayName("C:\\work\\api"), "api");
  assert.equal(projectDisplayName("/"), "/");
  const names = projectDisplayNames(["/a/one/api", "/b/two/api", "/c/web"]);
  assert.deepEqual(names.get("/a/one/api"), { name: "api", parent: "one" });
  assert.deepEqual(names.get("/b/two/api"), { name: "api", parent: "two" });
  assert.deepEqual(names.get("/c/web"), { name: "web", parent: null });
});

test("pinned projects come first and keep recency order among themselves", () => {
  const groups = groupSessionsByProject(
    [
      session("a", "/w/a", "2026-12-05T00:00:00.000Z"),
      session("b", "/w/b", "2026-12-04T00:00:00.000Z"),
      session("c", "/w/c", "2026-12-03T00:00:00.000Z"),
    ],
    [],
    new Set(["/w/c", "/w/b"]),
  );
  assert.deepEqual(
    groups.map((group) => [group.root, group.pinned]),
    [
      ["/w/b", true],
      ["/w/c", true],
      ["/w/a", false],
    ],
  );
});
