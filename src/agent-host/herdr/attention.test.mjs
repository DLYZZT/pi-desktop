import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const { HerdrAttentionTracker } = await importTestBundle("src/agent-host/herdr/attention", {
  packages: "external",
  absWorkingDir: root,
  entryPoints: ["src/agent-host/herdr/attention.ts"],
});

const DELAY = 20;
const settle = () => new Promise((resolve) => setTimeout(resolve, DELAY * 3));

function setup() {
  const reports = [];
  let now = 1_000;
  const tracker = new HerdrAttentionTracker((value) => reports.push(value), {
    now: () => now,
    blockedDelayMs: DELAY,
  });
  const observe = (state, agent = {}, pane = {}) =>
    tracker.observe([
      { id: "w1:p1", terminalId: "t1", agent: state && { name: "claude", kind: "claude", state, ...agent }, ...pane },
    ]);
  return { reports, tracker, observe, advance: (ms) => (now += ms) };
}

test("one wait for input is reported once, after it lasted", async () => {
  const { reports, observe } = setup();
  observe("working");
  observe("blocked");
  assert.deepEqual(reports, [], "a short wait is not worth interrupting for");
  await settle();
  assert.deepEqual(reports, [{ paneId: "w1:p1", kind: "claude", name: "claude", reason: "blocked" }]);
  observe("blocked");
  observe("unknown");
  observe("blocked");
  await settle();
  assert.equal(reports.length, 1, "losing sight of the same wait does not repeat it");
  observe("working");
  observe("blocked");
  await settle();
  assert.equal(reports.length, 2);
});

test("a wait that ends, disappears or turns unknown before the delay is not reported", async () => {
  const { reports, tracker, observe } = setup();
  observe("working");
  for (const next of ["working", "idle", "unknown", null]) {
    observe("blocked");
    observe(next);
    await settle();
  }
  observe("working");
  observe("blocked");
  tracker.reset();
  await settle();
  assert.deepEqual(reports, []);
});

test("an unconfirmed wait interrupted by unknown still counts when it returns", async () => {
  const { reports, observe } = setup();
  observe("working");
  observe("blocked");
  observe("unknown");
  observe("blocked");
  await settle();
  assert.equal(reports.length, 1);
});

test("the first snapshot and every reconnection only record what is already true", async () => {
  const { reports, tracker, observe, advance } = setup();
  for (let round = 0; round < 2; round += 1) {
    observe("blocked", { completionSeq: undefined });
    observe("blocked");
    await settle();
    tracker.reset();
    advance(60_000);
    observe("idle", { completionSeq: 7 });
    observe("idle", { completionSeq: 7 });
    tracker.reset();
  }
  assert.deepEqual(reports, []);
});

test("a launching Agent is ignored, a new one that asks at once is not", async () => {
  const { reports, observe } = setup();
  observe(null);
  observe("blocked", { launchPending: true });
  await settle();
  assert.deepEqual(reports, []);
  observe("blocked");
  await settle();
  assert.equal(reports.length, 1);
});

test("finishing is reported only after real work, and only once", () => {
  const { reports, observe, advance } = setup();
  observe("idle");
  observe("working");
  advance(9_000);
  observe("idle", { completionSeq: 2 });
  assert.deepEqual(reports, [], "a short answer is not a finished task");

  observe("working");
  advance(6_000);
  observe("blocked");
  advance(5_000);
  observe("working");
  observe("done", { completionSeq: 5 });
  observe("idle", { completionSeq: 5 });
  assert.deepEqual(
    reports.map(({ reason }) => reason),
    ["completed"],
  );

  observe("working");
  advance(60_000);
  observe("idle");
  assert.equal(reports.length, 1, "Herdr did not call it a completion");
});

test("another Agent in the same pane does not inherit the previous one's state", () => {
  const { reports, observe, advance } = setup();
  observe("working");
  advance(60_000);
  observe("idle", { kind: "codex", completionSeq: 9 });
  observe("working");
  advance(60_000);
  observe("idle", { completionSeq: 10 }, { terminalId: "t2" });
  assert.deepEqual(reports, []);
});
