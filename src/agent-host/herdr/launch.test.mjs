import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const { createAgentPanePreparer } = await importTestBundle("src/agent-host/herdr/launch", {
  packages: "external",
  absWorkingDir: root,
  entryPoints: ["src/agent-host/herdr/launch.ts"],
});

function fixture(t, { panes = [], focused, allowed = () => true } = {}) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-agent-launch-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = path.join(directory, "project");
  const worktree = path.join(directory, "worktree");
  mkdirSync(project);
  mkdirSync(worktree);
  const state = { panes: panes.map(([id, workspaceId, dir]) => ({ id, workspaceId, cwd: path.join(directory, dir) })) };
  const calls = [];
  const add = (workspaceId, cwd) => {
    const id = `${workspaceId}:new${calls.length}`;
    state.panes.push({ id, workspaceId, cwd });
    return { workspaceId, rootPaneId: id };
  };
  const prepare = createAgentPanePreparer(
    {
      getDiagnostics: async () => ({
        agentClis: [
          { kind: "claude", available: true },
          { kind: "codex", available: false },
        ],
      }),
      refreshSnapshot: async () => ({ panes: [...state.panes], focusedWorkspaceId: focused }),
      createTab: async (workspaceId, cwd, name, focus = false) => {
        calls.push(["tab", workspaceId, cwd, focus]);
        return add(workspaceId, cwd);
      },
      createWorkspace: async (cwd, name, focus = true) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        calls.push(["workspace", cwd, focus]);
        return add("w9", cwd);
      },
    },
    async (target) => {
      if (!allowed(target)) throw new Error("forbidden");
    },
  );
  return { directory, project, worktree, calls, prepare };
}

const code = (expected) => (error) => error.code === expected;

test("an Agent joins the workspace of its own directory without moving Herdr's focus", async (t) => {
  const { worktree, calls, prepare } = fixture(t, {
    panes: [
      ["w1:p1", "w1", "project"],
      ["w2:p1", "w2", "worktree"],
      ["w3:p1", "w3", "worktree"],
    ],
    focused: "w3",
  });
  assert.deepEqual(await prepare(worktree, "claude"), { paneId: "w3:new1" });
  assert.deepEqual(calls, [["tab", "w3", worktree, false]]);
});

test("two quick starts in a new project share one workspace", async (t) => {
  const { project, calls, prepare } = fixture(t);
  await Promise.all([prepare(project, "claude"), prepare(project, "claude")]);
  assert.deepEqual(calls, [
    ["workspace", project, false],
    ["tab", "w9", project, false],
  ]);
});

test(
  "a directory reached through a link still finds its workspace",
  { skip: process.platform === "win32" },
  async (t) => {
    const { directory, project, calls, prepare } = fixture(t, { panes: [["w1:p1", "w1", "project"]] });
    const link = path.join(directory, "link");
    symlinkSync(project, link);
    await prepare(link, "claude");
    assert.deepEqual(calls, [["tab", "w1", link, false]]);
  },
);

test("nothing is created for a bad directory, kind or missing executable", async (t) => {
  const { directory, project, calls, prepare } = fixture(t, { allowed: (target) => !target.endsWith("worktree") });
  const file = path.join(directory, "file");
  writeFileSync(file, "");
  for (const cwd of [path.join(directory, "gone"), path.join(directory, "worktree"), file])
    await assert.rejects(prepare(cwd, "claude"), code("HERDR_CWD_FORBIDDEN"));
  for (const cwd of [undefined, "", "a\nb", 1])
    await assert.rejects(prepare(cwd, "claude"), code("HERDR_INVALID_REQUEST"));
  await assert.rejects(prepare(project, "codex"), code("HERDR_AGENT_BINARY_MISSING"));
  await assert.rejects(prepare(project, "cursor"), code("HERDR_AGENT_KIND_UNSUPPORTED"));
  assert.deepEqual(calls, []);
  // A failed start must not block the next one.
  await prepare(project, "claude");
  assert.equal(calls.length, 1);
});
