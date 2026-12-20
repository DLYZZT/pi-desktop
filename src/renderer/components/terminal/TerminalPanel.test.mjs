import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const globals = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"];
const previous = globals.map((key) => globalThis[key]);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.window = { localStorage: { getItem: () => null }, addEventListener() {}, removeEventListener() {} };
globalThis.document = { activeElement: null, addEventListener() {}, removeEventListener() {} };
after(() =>
  globals.forEach((key, i) => {
    if (previous[i] === undefined) delete globalThis[key];
    else globalThis[key] = previous[i];
  }),
);

const { TerminalPanel, registry } = await importTestBundle("terminal-scope", {
  stdin: {
    contents:
      'export {TerminalPanel} from "./TerminalPanel.tsx";export {terminalRegistry as registry} from "@/lib/terminal-registry"',
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
  plugins: [
    {
      name: "panel-stubs",
      setup(build) {
        const modules = new Map([
          [
            "@/lib/terminal-registry",
            `
 export const terminalRegistry = {
 rows:[],selected:null,calls:[],subscribe:()=>()=>{},getSnapshot:()=>terminalRegistry.rows,
 choice(){return this.selected},setProjectScope(root,showAll,id){this.selected={id,showAll};this.calls.push(['scope',root,showAll])},
 setPrompts(){},async connect(){},mount(){this.calls.push("mount")},select(){this.calls.push('select')}, focus(){this.calls.push('focus')},create(){this.calls.push('create')}
 };`,
          ],
          ["@/lib/api-client", "export async function call(){return {isGit:false}}"],
          ["@/i18n", "const t=(_,fallback)=>fallback;export function useI18n(){return {t}}"],
          ["./terminal-tabs.css", ""],
        ]);
        build.onResolve({ filter: /.*/ }, (args) =>
          modules.has(args.path) ? { path: args.path, namespace: "stub" } : undefined,
        );
        build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
          contents: modules.get(args.path),
          loader: "js",
        }));
      },
    },
  ],
});
const shell = (n, root) => ({
  number: n,
  lastUsed: n,
  title: "zsh",
  info: { terminalId: "sh" + n, projectRoot: root, cwd: root, state: "running" },
});
for (const own of [false, true]) {
  for (const mode of ["grok", "agy", "closed"]) {
    test(`filtering in both directions preserves ${mode} and keyboard focus, local shell present: ${own}`, async () => {
      registry.rows = own ? [shell(1, "/web"), shell(2, "/api")] : [shell(1, "/web")];
      registry.calls = [];
      registry.selected = null;
      const agents = {
        tabs: [],
        available: [],
        activeId: mode === "closed" ? null : mode,
        launch: { kinds: [], unavailable: "Reconnecting" },
      };
      const props = {
        visible: true,
        cwd: "/api",
        projectRoot: "/api",
        agents,
        onShowShell: () => registry.calls.push("showShell"),
      };
      const tree = () => createElement(TerminalPanel, props, createElement("div", null, mode));
      let view;
      await act(async () => {
        view = create(tree());
      });
      let focus = 0;
      for (const all of [true, false]) {
        const filter = view.root.findByProps({ className: "terminal-tool terminal-projects" });
        await act(async () => {
          filter.props.onClick({ currentTarget: { focus: () => focus++ } });
          view.update(tree());
        });
        assert.equal(registry.selected.showAll, all);
        assert.equal(
          view.root.findByProps({ className: "terminal-tool terminal-projects" }).props["aria-pressed"],
          all,
        );
      }
      assert.equal(focus, 2);
      assert.deepEqual(registry.calls, [
        ["scope", "/api", true],
        ["scope", "/api", false],
      ]);
      await act(async () => view.unmount());
    });
  }
}

test("reconnecting keeps a menu with a local choice and connection settings, disabling Herdr restores single click", async () => {
  registry.rows = [shell(1, "/api")];
  registry.calls = [];
  registry.selected = null;
  const props = { visible: true, cwd: "/api", projectRoot: "/api", onShowShell: () => {} };
  const agents = {
    tabs: [],
    available: [],
    activeId: null,
    launch: { kinds: [], unavailable: "Reconnecting", onHerdrSettings: () => registry.calls.push("settings") },
  };
  let view;
  await act(async () => {
    view = create(createElement(TerminalPanel, { ...props, agents }));
  });
  const plus = () => view.root.findByProps({ className: "terminal-tool terminal-add" });
  await act(async () => plus().props.onClick());
  const menu = view.root.findByProps({ role: "menu" });
  assert.deepEqual(registry.calls, []);
  assert.match(menu.findByProps({ role: "status" }).children.join(""), /Reconnecting/);
  await act(async () => menu.findAllByProps({ role: "menuitem" })[1].props.onClick());
  assert.deepEqual(registry.calls, ["settings"]);
  await act(async () => view.update(createElement(TerminalPanel, { ...props, agents: null })));
  await act(async () => plus().props.onClick());
  assert.deepEqual(registry.calls, ["settings", "create"]);
  await act(async () => view.unmount());
});

test("restoring a visible panel with no shell must not create one on reload", async () => {
  registry.rows = [];
  registry.calls = [];
  registry.selected = null;
  globalThis.document.body = globalThis.document.activeElement;
  globalThis.window.localStorage.getItem = () => "1";
  let view;
  try {
    await act(async () => {
      view = create(
        createElement(TerminalPanel, {
          cwd: "/api",
          projectRoot: "/api",
          visible: true,
          agents: null,
          onShowShell: () => registry.calls.push("showShell"),
        }),
      );
    });
    assert.deepEqual(registry.calls, []);
  } finally {
    await act(async () => view?.unmount());
    globalThis.window.localStorage.getItem = () => null;
    delete globalThis.document.body;
  }
});

test("disabling Herdr behind Settings restores a shell without taking its keyboard", async () => {
  registry.rows = [shell(1, "/web")];
  registry.calls = [];
  registry.selected = null;
  const agents = { activeId: "agy", tabs: [], available: [], launch: { kinds: ["agy"] } };
  const props = { cwd: "/web", projectRoot: "/web", onShowShell: () => registry.calls.push("showShell") };
  const panel = (visible, model) =>
    createElement(
      TerminalPanel,
      { ...props, visible, agents: model },
      model ? createElement("div", null, "agy") : null,
    );
  let view;
  await act(async () => {
    view = create(panel(true, agents), {
      createNodeMock: (node) => (node.props["aria-label"] === "Terminal" ? {} : null),
    });
  });
  await act(async () => view.update(panel(false, agents)));
  await act(async () => view.update(panel(false, null)));
  await act(async () => view.update(panel(true, null)));
  assert.deepEqual(registry.calls, ["mount"]);
  await act(async () => view.unmount());
});
