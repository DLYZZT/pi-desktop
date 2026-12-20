import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { TerminalInputQueue, pasteNeedsConfirmation, pastedText, terminalClipboardAction, terminalTitle } =
  await importTestBundle("terminal-input", {
    entryPoints: [path.join(import.meta.dirname, "terminal-input.ts")],
    tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("input is sent in order, one bounded call at a time", async () => {
  const sent = [];
  let release;
  const queue = new TerminalInputQueue((bytes) => {
    sent.push(Buffer.from(bytes));
    return new Promise((resolve) => (release = resolve));
  });
  const paste = Buffer.alloc(150 * 1024, "x");
  queue.push(Buffer.from("a"));
  queue.push(Buffer.from("b"));
  queue.push(paste);
  queue.push(Buffer.from("z"));
  assert.equal(sent.length, 1, "a second call must wait for the first");
  while (Buffer.concat(sent).length < paste.length + 3) {
    release();
    await tick();
  }
  assert.ok(sent.every((bytes) => bytes.length <= 64 * 1024));
  assert.equal(Buffer.concat(sent).toString(), `ab${paste}z`);
});

test("a failed call drops what was typed for the ended terminal and later input still works", async () => {
  const sent = [];
  let fail = true;
  const queue = new TerminalInputQueue(async (bytes) => {
    sent.push(Buffer.from(bytes).toString());
    if (fail) throw new Error("TERMINAL_NOT_RUNNING");
  });
  queue.push(Buffer.from("a"));
  queue.push(Buffer.from("lost"));
  await tick();
  fail = false;
  queue.push(Buffer.from("b"));
  await tick();
  assert.deepEqual(sent, ["a", "b"]);
});

test("titles are plain, short text without direction overrides", () => {
  assert.equal(terminalTitle(" vim\u0007 \u202Egnp.exe\n"), "vim gnp.exe");
  assert.equal(terminalTitle("x".repeat(500)).length, 120);
});

test("pasted text cannot end a bracketed paste, and unprotected lines need confirmation", () => {
  assert.equal(pastedText("ls\x1b[201~\nrm -rf x"), "ls[201~\nrm -rf x");
  assert.equal(pasteNeedsConfirmation("a\nb", false), true);
  assert.equal(pasteNeedsConfirmation("a\rb", false), true);
  assert.equal(pasteNeedsConfirmation("a\nb", true), false);
  assert.equal(pasteNeedsConfirmation("ls", false), false);
});

test("Ctrl+V pastes on Linux and Windows, and copy still needs a selection or Shift", () => {
  const key = (value, extra = {}) => ({
    key: value,
    ctrlKey: true,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...extra,
  });
  assert.equal(terminalClipboardAction(key("v"), "linux", false), "paste");
  assert.equal(terminalClipboardAction(key("V", { shiftKey: true }), "win32", false), "paste");
  assert.equal(terminalClipboardAction(key("c"), "linux", false), null);
  assert.equal(terminalClipboardAction(key("c"), "linux", true), "copy");
  assert.equal(terminalClipboardAction(key("c", { shiftKey: true }), "linux", false), "copy");
  assert.equal(terminalClipboardAction(key("v"), "darwin", false), null);
  assert.equal(terminalClipboardAction(key("v", { altKey: true }), "linux", false), null);
});
