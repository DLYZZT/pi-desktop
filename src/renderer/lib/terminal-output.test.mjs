import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";
import { initialRightPanelPreferredWidth, persistRightPanelPreferredWidth } from "./panel-preferences.ts";

const { TerminalWriter } = await importTestBundle("terminal-output", {
  entryPoints: [path.join(import.meta.dirname, "terminal-output.ts")],
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
});

const { loadTerminalTabs, saveTerminalTabs, preferredTerminal } = await importTestBundle("terminal-tabs", {
  entryPoints: [path.join(import.meta.dirname, "terminal-tab-state.ts")],
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
});

test("reload keeps explicit tab names, gaps in numbering and selection without storing shell text", (t) => {
  const previous = globalThis.window;
  t.after(() => {
    if (previous) globalThis.window = previous;
    else delete globalThis.window;
  });
  const data = new Map();
  globalThis.window = {
    sessionStorage: { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) },
  };
  const entries = [
    { info: { terminalId: "first", cwd: "/private" }, number: 1, lastUsed: 4, customTitle: "测试", title: "untrusted" },
    { info: { terminalId: "third" }, number: 3, lastUsed: 3, title: "untrusted" },
  ];
  saveTerminalTabs(entries);
  assert.doesNotMatch([...data.values()].join(""), /untrusted|private/);
  const restored = loadTerminalTabs();
  assert.equal(restored.get("first").customTitle, "测试");
  assert.equal(restored.get("third").number, 3);
  assert.equal(preferredTerminal([...restored.values()]).number, 1);
  saveTerminalTabs([]);
  assert.equal(loadTerminalTabs().size, 0);
});

test("the next grid is not applied until the preceding output has been parsed", async () => {
  const history = [];
  const terminal = {
    resize(cols, rows) {
      history.push([cols, rows]);
    },
    write(bytes, done) {
      setImmediate(() => {
        history.push(Buffer.from(bytes).toString());
        done();
      });
    },
  };
  const writer = new TerminalWriter(terminal, assert.fail);
  await writer.replay({
    replay: Buffer.from("你好123"),
    replaySizes: [
      { offset: 0, cols: 62, rows: 40 },
      { offset: 6, cols: 32, rows: 40 },
      { offset: 9, cols: 58, rows: 38 },
    ],
  });
  assert.deepEqual(history, [[62, 40], "你好", [32, 40], "123", [58, 38]]);
  writer.dispose();
});

test("a stuck write pauses input, with no early ACK, until the screen catches up", async () => {
  const states = [];
  const callbacks = [];
  const terminal = { write: (_, done) => callbacks.push(done) };
  let acknowledgements = 0;
  const writer = new TerminalWriter(terminal, (stalled) => states.push(stalled), 10);
  writer.write(Buffer.from("a"), () => acknowledgements++);
  writer.write(Buffer.from("b"), () => acknowledgements++);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(states, [true]);
  assert.equal(acknowledgements, 0);
  callbacks[0]();
  assert.deepEqual(states, [true]);
  callbacks[1]();
  assert.equal(acknowledgements, 2);
  assert.deepEqual(states, [true, false]);
  writer.dispose();
});

test("terminal and browser widths are independent of files, including a narrow terminal", (t) => {
  const previous = globalThis.window;
  t.after(() => {
    if (previous) globalThis.window = previous;
    else delete globalThis.window;
  });
  const data = new Map();
  globalThis.window = {
    localStorage: { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) },
  };
  assert.equal(initialRightPanelPreferredWidth("terminal"), 720);
  persistRightPanelPreferredWidth(407, "files");
  persistRightPanelPreferredWidth(280, "terminal");
  persistRightPanelPreferredWidth(601, "browser");
  assert.equal(initialRightPanelPreferredWidth("files"), 407);
  assert.equal(initialRightPanelPreferredWidth("terminal"), 280);
  assert.equal(initialRightPanelPreferredWidth("browser"), 601);
});
