import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { allowFileRoot, createWorktreeHandlers } = await importTestBundle("src/agent-host/handlers/worktrees", {
  packages: "external",
  stdin: {
    contents: `export { createWorktreeHandlers } from "./worktrees.ts";
      export { allowFileRoot } from "../file-access.ts";`,
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
});

test("a worktree with an open terminal is not removed, even when forced", async (t) => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "pi-terminal-worktree-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  allowFileRoot(cwd);
  const checked = [];
  const handlers = createWorktreeHandlers(
    { activeWithinCwd: () => [] },
    { activeWithin: (root) => (checked.push(root), 2) },
  );
  await assert.rejects(
    handlers.remove({ cwd, path: cwd, force: true }),
    (error) => error.code === "CONFLICT" && error.detail.terminalCount === 2,
  );
  assert.deepEqual(checked, [cwd]);
});
