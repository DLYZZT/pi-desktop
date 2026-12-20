import assert from "node:assert/strict";
import test from "node:test";
import { AgentTerminalTabs } from "./agent-terminal-tabs.ts";

function memoryStorage() {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value), values };
}

const pane = (number, agent = { name: `claude-${number}`, kind: "claude", state: "idle" }) => ({
  id: `w1:p${number}`,
  terminalId: `term_${number}`,
  title: `secret title ${number}`,
  agent,
});
const ids = (tabs) => tabs.getSnapshot().tabs.map((tab) => tab.terminalId);

test("opening the same terminal twice selects its tab", () => {
  const tabs = new AgentTerminalTabs(memoryStorage());
  tabs.open(pane(1), "work");
  tabs.open(pane(2), "work");
  tabs.open(pane(1), "work");
  assert.deepEqual(ids(tabs), ["term_1", "term_2"]);
  assert.equal(tabs.getSnapshot().activeId, "term_1");
});

test("a pane id that now names another terminal does not keep the old tab", () => {
  const tabs = new AgentTerminalTabs(memoryStorage());
  tabs.open(pane(1), "work");
  tabs.reconcile([{ ...pane(1), terminalId: "term_other" }], "work");
  assert.deepEqual(ids(tabs), []);
  assert.equal(tabs.getSnapshot().notice, "closed");
});

test("a terminal that moved to another pane keeps its tab", () => {
  const tabs = new AgentTerminalTabs(memoryStorage());
  tabs.open(pane(1), "work");
  tabs.reconcile([{ ...pane(1), id: "w2:p9" }], "work");
  assert.equal(tabs.getSnapshot().tabs[0].paneId, "w2:p9");
  assert.equal(tabs.getSnapshot().activeId, "term_1");
});

test("losing the viewed pane explains itself, losing a background one is silent", () => {
  const tabs = new AgentTerminalTabs(memoryStorage());
  tabs.open(pane(1), "work");
  tabs.open(pane(2), "work");
  tabs.reconcile([pane(2)], "work");
  assert.deepEqual(
    { activeId: tabs.getSnapshot().activeId, notice: tabs.getSnapshot().notice },
    {
      activeId: "term_2",
      notice: null,
    },
  );
  tabs.reconcile([], "work");
  assert.deepEqual(
    { activeId: tabs.getSnapshot().activeId, notice: tabs.getSnapshot().notice },
    {
      activeId: null,
      notice: "closed",
    },
  );
  tabs.showShell();
  assert.equal(tabs.getSnapshot().notice, null);
});

test("tabs of another Herdr Session are dropped", () => {
  const tabs = new AgentTerminalTabs(memoryStorage());
  tabs.open(pane(1), "work");
  tabs.reconcile([pane(1)], "other");
  assert.deepEqual(ids(tabs), []);
});

test("closing a tab selects a neighbouring Agent, and the shells after the last one", () => {
  const tabs = new AgentTerminalTabs(memoryStorage());
  for (const number of [1, 2, 3]) tabs.open(pane(number), "work");
  tabs.close("term_3");
  assert.equal(tabs.getSnapshot().activeId, "term_2");
  tabs.close("term_1");
  assert.equal(tabs.getSnapshot().activeId, "term_2");
  tabs.close("term_2");
  assert.deepEqual(tabs.getSnapshot(), { tabs: [], activeId: null, notice: null });
});

test("a snapshot without changes does not notify", () => {
  const tabs = new AgentTerminalTabs(memoryStorage());
  tabs.open(pane(1), "work");
  let updates = 0;
  tabs.subscribe(() => (updates += 1));
  tabs.reconcile([{ ...pane(1), revision: 2 }, pane(2)], "work");
  assert.equal(updates, 0);
});

test("a reload restores tabs and selection without program-provided titles", () => {
  const storage = memoryStorage();
  const tabs = new AgentTerminalTabs(storage);
  tabs.open(pane(1), "work");
  tabs.open(pane(2, undefined), "work");
  tabs.open({ ...pane(3), agent: undefined }, "work");
  tabs.select("term_1");
  assert.doesNotMatch([...storage.values.values()].join(), /secret/);
  const restored = new AgentTerminalTabs(storage).getSnapshot();
  assert.deepEqual(restored, tabs.getSnapshot());
  assert.equal(restored.tabs[2].label, "w1:p3");
});

test("damaged or unavailable storage starts empty", () => {
  const empty = { tabs: [], activeId: null, notice: null };
  for (const value of ["{", "null", "[]", '{"tabs":[null,{"terminalId":1}],"activeId":"x"}'])
    assert.deepEqual(new AgentTerminalTabs({ getItem: () => value, setItem() {} }).getSnapshot(), empty);
  const failing = new AgentTerminalTabs({
    getItem: () => null,
    setItem() {
      throw new Error("quota");
    },
  });
  failing.open(pane(1), "work");
  assert.deepEqual(ids(failing), ["term_1"]);
});
