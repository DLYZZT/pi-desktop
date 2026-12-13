import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const { BrowserDock } = await importTestBundle("browser-dock", {
  entryPoints: [path.join(import.meta.dirname, "BrowserDock.tsx")],
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
});
const temporary = { id: "temporary", name: "Temporary" };
const extra = { id: "extra", name: "Extra" };
async function dock(t) {
  const before = globalThis.window,
    previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const state = {
    settings: {
      settings: {
        enabled: true,
        panel: { defaultProfileId: "temporary" },
        navigation: { networkIsolation: "best-effort" },
      },
    },
    profiles: [temporary, extra],
    tabs: [],
    activeTabId: null,
    downloads: [],
    permissionRequests: [],
  };
  const creations = [],
    navigations = [];
  let listener, ui;
  const bridge = {
    browserGetState: async () => structuredClone(state),
    onBrowserEvent: (f) => {
      listener = f;
      return () => {
        listener = undefined;
      };
    },
    browserSetSurfaceVisible: async () => {},
    async browserCreateUserTab(input) {
      creations.push(input);
      if (input.url === "blocked.test") throw new Error("NAVIGATION_BLOCKED");
      const tab = { ...input, id: "tab-" + creations.length, title: "Test", url: input.url ?? "about:blank" };
      state.tabs.push(tab);
      state.activeTabId = tab.id;
      return tab;
    },
    async browserNavigateUser(...args) {
      navigations.push(args);
    },
  };
  globalThis.window = { piBridge: bridge };
  t.after(async () => {
    await act(async () => ui?.unmount());
    if (before === undefined) delete globalThis.window;
    else globalThis.window = before;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  });
  await act(async () => {
    ui = create(createElement(BrowserDock, { visible: true, ownerSessionId: "owner" }));
  });
  const input = () => ui.root.findByType("input"),
    select = () => ui.root.findByType("select");
  return {
    ui,
    creations,
    navigations,
    input,
    select,
    switchOwner: async (ownerSessionId) =>
      act(async () => ui.update(createElement(BrowserDock, { visible: true, ownerSessionId }))),
    plus: async () => act(async () => ui.root.findByProps({ title: "New tab" }).props.onClick()),
    change: async (el, value) => act(async () => el().props.onChange({ target: { value } })),
    submit: async () => act(async () => ui.root.findByType("form").props.onSubmit({ preventDefault() {} })),
    emit: async (profiles) =>
      act(async () => listener({ type: "profiles-changed", profiles, defaultProfileId: "temporary" })),
  };
}
test("Enter in an empty dock creates one tab with the typed address, selected profile and current owner", async (t) => {
  const f = await dock(t);
  await f.change(f.select, "extra");
  await f.change(f.input, "  example.org  ");
  await f.submit();
  assert.deepEqual(f.creations, [{ url: "example.org", profileId: "extra", ownerSessionId: "owner", activate: true }]);
  assert.equal(f.navigations.length, 0);
  await f.change(f.input, "https://example.com");
  await f.submit();
  assert.deepEqual(f.navigations, [["tab-1", "https://example.com"]]);
  assert.equal(f.creations.length, 1);
});
test("an empty session cannot see or submit the previous session's URL or address draft", async (t) => {
  const f = await dock(t);
  await f.change(f.input, "https://example.org/");
  await f.submit();
  await f.switchOwner("other");
  assert.equal(f.input().props.value, "");
  await f.submit();
  assert.equal(f.creations.length, 1);
  await f.change(f.input, "https://example.com/");
  await f.switchOwner("owner");
  assert.equal(f.input().props.value, "https://example.org/");
  await f.change(f.input, "unsent.example");
  await f.switchOwner("other");
  assert.equal(f.input().props.value, "");
  assert.deepEqual(f.navigations, []);
});
test("plus uses the first typed address but never duplicates a loaded tab's URL", async (t) => {
  const f = await dock(t);
  await f.change(f.input, " first.example ");
  await f.plus();
  assert.equal(f.creations[0].url, "first.example");
  await f.plus();
  assert.equal(f.creations[1].url, undefined);
});
test("a failed first address is editable and the empty view button respects a typed URL", async (t) => {
  const f = await dock(t);
  await f.change(f.input, "blocked.test");
  await f.submit();
  assert.match(JSON.stringify(f.ui.toJSON()), /blocked by policy/);
  assert.equal(f.input().props.value, "blocked.test");
  await f.change(f.input, "retry.test");
  await act(async () => f.ui.root.findByProps({ children: "Open a new tab" }).props.onClick());
  assert.equal(f.creations.at(-1).url, "retry.test");
  assert.doesNotMatch(JSON.stringify(f.ui.toJSON()), /blocked by policy/);
});
test("profile changes reach an open dock without losing drafts, selected profile or existing tabs", async (t) => {
  const f = await dock(t);
  await f.change(f.select, "extra");
  await f.change(f.input, "keep this draft");
  const third = { id: "new", name: "New profile" };
  await f.emit([temporary, extra, third]);
  assert.deepEqual(
    f
      .select()
      .findAllByType("option")
      .map((o) => o.props.value),
    ["temporary", "extra", "new"],
  );
  assert.equal(f.select().props.value, "extra");
  await f.emit([temporary, { ...extra, name: "Renamed" }, third]);
  assert.equal(f.select().findAllByType("option")[1].children[0], "Renamed");
  await f.emit([temporary, third]);
  assert.equal(f.select().props.value, "temporary");
  assert.equal(f.input().props.value, "keep this draft");
  assert.deepEqual(f.creations, []);
});
