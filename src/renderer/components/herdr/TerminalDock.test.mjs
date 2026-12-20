import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.window = {};

const { TerminalDock, testApi } = await importTestBundle("terminal-dock-windows-snapshot", {
  stdin: {
    contents: 'export { TerminalDock } from "./TerminalDock.tsx"; export * as testApi from "@/lib/api-client";',
    resolveDir: import.meta.dirname,
    sourcefile: "terminal-dock-test-entry.ts",
    loader: "ts",
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
  plugins: [
    {
      name: "stub-terminal-ui",
      setup(build) {
        const modules = new Map([
          [
            "@/lib/api-client",
            `
            const calls = [];
            export function getCalls() { return calls; }
            export async function call(method, params) {
              calls.push({ method, params });
              if (method === "herdr.pane.read") return { text: "AGENT_READY\\n", truncated: false };
              throw new Error("Unexpected RPC: " + method);
            }
            export async function subscribe() { return () => {}; }
          `,
          ],
          ["@/i18n", "const t = (_key, fallback) => fallback; export function useI18n() { return { t }; }"],
          ["@/lib/clipboard", "export async function copyText() {}"],
          ["@xterm/xterm", "export class Terminal {}"],
          ["@xterm/addon-fit", "export class FitAddon {}"],
          ["@xterm/xterm/css/xterm.css", ""],
        ]);
        build.onResolve({ filter: /^(?:@\/|@xterm\/)/ }, (args) =>
          modules.has(args.path) ? { path: args.path, namespace: "terminal-dock-stub" } : undefined,
        );
        build.onLoad({ filter: /.*/, namespace: "terminal-dock-stub" }, (args) => ({
          contents: modules.get(args.path),
          loader: "js",
        }));
      },
    },
  ],
});

after(() => {
  delete globalThis.window;
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

test("Windows terminal displays pane text without opening an unsupported terminal stream", async () => {
  let renderer;
  await act(async () => {
    renderer = create(
      createElement(TerminalDock, {
        paneId: "pane-a",
        label: "Agent",
        pane: { id: "pane-a", title: "Agent", alive: true },
        runtime: {
          status: "ready",
          releaseControlOnViewClose: true,
          capabilities: { readOnly: true, terminalObserve: false, terminalControl: false },
        },
        refreshFleet: async () => undefined,
        visible: true,
        expanded: false,
        onToggleExpanded() {},
      }),
    );
  });
  const calls = testApi.getCalls();
  assert.ok(calls.some((entry) => entry.method === "herdr.pane.read" && entry.params.paneId === "pane-a"));
  assert.equal(
    calls.some((entry) => entry.method === "herdr.terminal.open"),
    false,
  );
  assert.equal(renderer.root.findByType("pre").children.join(""), "AGENT_READY\n");
  assert.equal(
    renderer.root.findAllByType("button").some((button) => button.children.join("") === "Take control"),
    false,
  );
  await act(async () => renderer.unmount());
});

test("an offline pane has no enabled control action and leads to settings instead of opening a stream", async () => {
  const before = testApi.getCalls().length;
  let settings = 0,
    renderer;
  await act(async () => {
    renderer = create(
      createElement(TerminalDock, {
        paneId: "w1:p1",
        gridKey: "grok",
        label: "grok",
        pane: null,
        visible: true,
        expanded: false,
        runtime: { status: "reconnecting", capabilities: { terminalControl: true, terminalObserve: true } },
        onHerdrSettings: () => settings++,
        refreshFleet: async () => undefined,
        onToggleExpanded() {},
      }),
    );
  });
  assert.equal(renderer.root.findByProps({ "data-testid": "herdr-take-control" }).props.disabled, true);
  assert.equal(renderer.root.findAllByType("dialog").length, 0);
  const button = renderer.root.findAllByType("button").find((n) => n.children.join("") === "Connection settings");
  await act(async () => button.props.onClick());
  assert.equal(settings, 1);
  assert.equal(testApi.getCalls().length, before);
  await act(async () => renderer.unmount());
});
