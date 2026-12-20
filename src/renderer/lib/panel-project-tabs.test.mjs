import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
const { readProjectPanelTabs, writeProjectPanelTabs, PANEL_PROJECT_TABS_KEY, MAX_REMEMBERED_PROJECTS } =
  await importTestBundle("src/renderer/lib/panel-project-tabs", {
    entryPoints: [path.join(import.meta.dirname, "panel-project-tabs.ts")],
  });

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), map };
}
const tab = (id) => ({ id: `file:/p/${id}`, label: id, filePath: `/p/${id}` });

test("project tabs round-trip and malformed entries are ignored", () => {
  const storage = memoryStorage();
  writeProjectPanelTabs(storage, "/p", [tab("a"), tab("b")], "file:/p/b", 10);
  assert.deepEqual(readProjectPanelTabs(storage)["/p"], {
    tabs: [tab("a"), tab("b")],
    activeTabId: "file:/p/b",
    savedAt: 10,
  });

  storage.setItem(
    PANEL_PROJECT_TABS_KEY,
    JSON.stringify({ "/x": { tabs: [tab("a"), { id: 1 }, null], activeTabId: 3 }, "/y": "bad" }),
  );
  assert.deepEqual(readProjectPanelTabs(storage), { "/x": { tabs: [tab("a")], activeTabId: null, savedAt: 0 } });
  storage.setItem(PANEL_PROJECT_TABS_KEY, "{not json");
  assert.deepEqual(readProjectPanelTabs(storage), {});
});

test("only the most recently used projects are kept", () => {
  const storage = memoryStorage();
  for (let index = 0; index <= MAX_REMEMBERED_PROJECTS; index += 1) {
    writeProjectPanelTabs(storage, `/p${index}`, [tab("a")], null, index);
  }
  const stored = readProjectPanelTabs(storage);
  assert.equal(Object.keys(stored).length, MAX_REMEMBERED_PROJECTS);
  assert.equal(stored["/p0"], undefined, "the oldest project is dropped");
  assert.ok(stored[`/p${MAX_REMEMBERED_PROJECTS}`]);
});

test("a project that had the former Herdr tool selected returns to the terminal panel", () => {
  const storage = memoryStorage();
  writeProjectPanelTabs(storage, "/p", [], "herdr-terminal", 1);
  assert.equal(readProjectPanelTabs(storage)["/p"].activeTabId, "terminal");
});
