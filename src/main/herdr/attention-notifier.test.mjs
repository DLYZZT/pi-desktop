import assert from "node:assert/strict";
import test from "node:test";
import { HerdrAttentionNotifier, herdrAttentionCopy } from "./attention-notifier.ts";

const blocked = { paneId: "w1:p1", kind: "claude", name: "claude-2", reason: "blocked" };
const completed = { ...blocked, reason: "completed" };

function setup(overrides = {}) {
  const shown = [];
  const opened = [];
  const notifier = new HerdrAttentionNotifier({
    level: () => undefined,
    language: () => "en-US",
    isWindowFocused: () => false,
    show: (copy, click) => {
      const entry = { copy, click, closed: false, close: () => (entry.closed = true) };
      shown.push(entry);
      return entry;
    },
    openPane: (paneId) => opened.push(paneId),
    ...overrides,
  });
  return { notifier, shown, opened };
}

test("the saved level decides what is shown and defaults to waiting Agents", () => {
  for (const [level, expected] of [
    [undefined, [true, false]],
    ["nonsense", [true, false]],
    ["blocked", [true, false]],
    ["all", [true, true]],
    ["off", [false, false]],
  ]) {
    const { notifier } = setup({ level: () => level });
    assert.deepEqual([notifier.handle(blocked), notifier.handle(completed)], expected, String(level));
  }
});

test("a focused window is not interrupted and an unsupported system shows nothing", () => {
  assert.equal(setup({ isWindowFocused: () => true }).notifier.handle(blocked), false);
  assert.equal(setup({ show: () => null }).notifier.handle(blocked), false);
});

test("a newer notification for a pane replaces the older one and a click opens the pane", () => {
  const { notifier, shown, opened } = setup();
  notifier.handle(blocked);
  notifier.handle({ ...blocked, paneId: "w1:p2" });
  notifier.handle(blocked);
  assert.deepEqual(
    shown.map(({ closed }) => closed),
    [true, false, false],
  );
  shown[2].click();
  assert.deepEqual(opened, ["w1:p1"]);
});

test("malformed Host messages are ignored", () => {
  const { notifier, shown } = setup();
  for (const value of [
    null,
    {},
    { ...blocked, paneId: "--session" },
    { ...blocked, paneId: 1 },
    { ...blocked, reason: "other" },
    { ...blocked, name: "a\nb" },
    { ...blocked, kind: "" },
  ])
    assert.equal(notifier.handle(value), false);
  assert.equal(shown.length, 0);
});

test("the text names the Agent in every language without claiming certainty", () => {
  assert.equal(herdrAttentionCopy(blocked, "en-US").title, "Agent may need your input");
  assert.match(herdrAttentionCopy(blocked, "zh-CN").title, /可能/);
  assert.match(herdrAttentionCopy(blocked, "zh-TW").title, /可能/);
  for (const language of ["en-US", "zh-CN", "zh-TW"]) {
    assert.match(herdrAttentionCopy(blocked, language).body, /claude-2 \(claude\)/);
    assert.doesNotMatch(herdrAttentionCopy({ ...blocked, name: "claude" }, language).body, /\(/);
    assert.notEqual(herdrAttentionCopy(completed, language).title, herdrAttentionCopy(blocked, language).title);
  }
});
