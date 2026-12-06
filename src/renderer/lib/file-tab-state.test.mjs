import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
const { reduceFileTabState, PANEL_HOME_TAB_ID } = await importTestBundle("src/renderer/lib/file-tab-state", {
  entryPoints: [path.join(import.meta.dirname, "file-tab-state.ts")],
});

const home = "home";
const tab = (id) => ({ id, label: `${id}.txt`, filePath: `/tmp/${id}.txt` });

test("home is the pinned right-panel page", () => {
  assert.equal(PANEL_HOME_TAB_ID, home);
});

test("consecutive closes reduce from the latest tabs and never select a closed id", () => {
  let state = { tools: [], tabs: [tab("a"), tab("b"), tab("c")], activeTabId: "c" };
  state = reduceFileTabState(state, { type: "close", tabId: "c", fallbackTabId: home });
  state = reduceFileTabState(state, { type: "close", tabId: "b", fallbackTabId: home });
  assert.deepEqual(state, { tools: [], tabs: [tab("a")], activeTabId: "a" });

  state = reduceFileTabState(state, { type: "close", tabId: "a", fallbackTabId: home });
  assert.deepEqual(state, { tools: [], tabs: [], activeTabId: home });
});

test("closing an inactive tab preserves the active tab", () => {
  const state = { tools: ["explorer"], tabs: [tab("a"), tab("b")], activeTabId: "a" };
  assert.deepEqual(reduceFileTabState(state, { type: "close", tabId: "b", fallbackTabId: home }), {
    tools: ["explorer"],
    tabs: [tab("a")],
    activeTabId: "a",
  });
});

test("tool tabs close like file tabs and selection moves to the left neighbour", () => {
  let state = { tools: ["explorer", "browser", "processes"], tabs: [tab("a")], activeTabId: "browser" };
  state = reduceFileTabState(state, { type: "close", tabId: "browser", fallbackTabId: home });
  assert.deepEqual(state, { tools: ["explorer", "processes"], tabs: [tab("a")], activeTabId: "explorer" });
  state = reduceFileTabState(state, { type: "close", tabId: "explorer", fallbackTabId: home });
  assert.equal(state.activeTabId, "processes", "the first remaining tab is selected when nothing is on the left");
  state = reduceFileTabState(state, { type: "close", tabId: "processes", fallbackTabId: home });
  state = reduceFileTabState(state, { type: "close", tabId: "a", fallbackTabId: home });
  assert.deepEqual(state, { tools: [], tabs: [], activeTabId: home });
});

test("openTool reopens a closed tool once and selecting a closed tool is ignored", () => {
  let state = { tools: ["explorer"], tabs: [], activeTabId: home };
  assert.equal(reduceFileTabState(state, { type: "select", tabId: "browser" }), state);
  state = reduceFileTabState(state, { type: "openTool", toolId: "browser" });
  state = reduceFileTabState(state, { type: "openTool", toolId: "browser" });
  assert.deepEqual(state, { tools: ["explorer", "browser"], tabs: [], activeTabId: "browser" });
  state = reduceFileTabState(state, { type: "select", tabId: home });
  assert.equal(state.activeTabId, home);
});

test("opening selects a tab and refreshes its source session without duplicating it", () => {
  const initial = { tools: [], tabs: [], activeTabId: home };
  const opened = reduceFileTabState(initial, {
    type: "open",
    tab: { ...tab("a"), sourceSessionId: "session-one" },
  });
  const reopened = reduceFileTabState(opened, {
    type: "open",
    tab: { ...tab("a"), sourceSessionId: "session-two" },
  });

  assert.deepEqual(reopened, {
    tools: [],
    tabs: [{ ...tab("a"), sourceSessionId: "session-two" }],
    activeTabId: "a",
  });
});

test("tabs move only among tabs of the same kind", () => {
  const state = { tools: ["explorer", "browser", "processes"], tabs: [tab("a"), tab("b")], activeTabId: "a" };
  assert.deepEqual(
    reduceFileTabState(state, { type: "move", tabId: "processes", targetTabId: "explorer", after: false }).tools,
    ["processes", "explorer", "browser"],
  );
  assert.deepEqual(
    reduceFileTabState(state, { type: "move", tabId: "explorer", targetTabId: "browser", after: true }).tools,
    ["browser", "explorer", "processes"],
  );
  assert.deepEqual(
    reduceFileTabState(state, { type: "move", tabId: "a", targetTabId: "b", after: true }).tabs.map((t) => t.id),
    ["b", "a"],
  );
  assert.equal(reduceFileTabState(state, { type: "move", tabId: "a", targetTabId: "browser", after: true }), state);
  assert.equal(reduceFileTabState(state, { type: "move", tabId: "a", targetTabId: "b", after: false }), state);
});

test("restoring project file tabs keeps tools and falls back when the saved tab is gone", () => {
  const state = { tools: ["explorer", "browser"], tabs: [tab("a")], activeTabId: "a" };
  assert.deepEqual(
    reduceFileTabState(state, { type: "restoreFiles", tabs: [tab("x")], activeTabId: "x", fallbackTabId: "explorer" }),
    { tools: ["explorer", "browser"], tabs: [tab("x")], activeTabId: "x" },
  );
  assert.equal(
    reduceFileTabState(state, { type: "restoreFiles", tabs: [], activeTabId: "processes", fallbackTabId: "explorer" })
      .activeTabId,
    "explorer",
  );
  const noTools = { tools: [], tabs: [], activeTabId: home };
  assert.equal(
    reduceFileTabState(noTools, { type: "restoreFiles", tabs: [], activeTabId: null, fallbackTabId: "explorer" })
      .activeTabId,
    home,
  );
});
