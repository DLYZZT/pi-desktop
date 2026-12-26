import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";
import path from "node:path";
import { createManualScheduler, createDeferred } from "#test-timing";
const { projectChannelToolProgress, ProgressScheduler, CHANNEL_PROGRESS_INTERVAL_MS } = await importTestBundle(
  "channel-tool-progress",
  {
    packages: "external",
    entryPoints: [path.join(import.meta.dirname, "tool-progress.ts")],
  },
);

test("slow channel drafts coalesce to the latest update and finalization drops queued previews", async () => {
  const timers = createManualScheduler();
  const gate = createDeferred();
  const sent = [];
  let revision = 1;
  const progress = new ProgressScheduler(
    timers,
    CHANNEL_PROGRESS_INTERVAL_MS,
    async () => {
      sent.push(revision);
      await gate.promise;
    },
    assert.fail,
  );
  progress.schedule(0);
  await timers.runNext();
  for (revision = 2; revision <= 50; revision++) progress.schedule();
  assert.equal(timers.pendingCount(), 0);
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers.pendingCount(), 1);
  await timers.runNext();
  assert.deepEqual(sent, [1, revision]);
  progress.schedule();
  await progress.close();
  assert.equal(timers.pendingCount(), 0);
});

test("IM progress keeps parent cards and never forwards independent child payloads", () => {
  for (const type of ["tool_execution_start", "tool_execution_update", "tool_execution_end"]) {
    const child = {
      type,
      toolCallId: "child",
      parentToolCallId: "parent",
      toolName: "nested_tool",
      args: { text: "RAW_CHILD_ARGUMENT" },
      result: { text: "RAW_CHILD_RESULT" },
    };
    assert.equal(projectChannelToolProgress(child), undefined);
    const parent = projectChannelToolProgress({
      ...child,
      toolCallId: "parent",
      parentToolCallId: undefined,
      isError: true,
    });
    assert.equal(parent.toolCallId, "parent");
    if (type === "tool_execution_end") assert.equal(parent.isError, true);
  }
});
