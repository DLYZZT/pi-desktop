import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import test from "node:test";
import { BrowserDownloadManager, safeDownloadPath, sanitizeDownloadFilename } from "./browser-download-manager.ts";

test("download filenames are normalized and cannot traverse the approved directory", () => {
  assert.equal(sanitizeDownloadFilename("../../secret.txt"), "secret.txt");
  assert.equal(sanitizeDownloadFilename("a<b>c?.txt"), "a_b_c_.txt");
  assert.equal(sanitizeDownloadFilename("\0\n"), "download");
  const root = path.resolve("/tmp/downloads");
  assert.equal(safeDownloadPath(root, "../report.txt"), path.join(root, "report.txt"));
});

function startDownload(settings) {
  const session = new EventEmitter(),
    item = new EventEmitter(),
    events = [],
    calls = [];
  let prevented = false,
    finished = false,
    inside = false;
  const manager = new BrowserDownloadManager({
    session,
    getSettings: () => settings,
    getTabForWebContents: () => ({ tabId: "tab", sessionId: "session" }),
    emit: (event) => events.push(event.download),
  });
  Object.assign(item, {
    getFilename: () => "../test?.txt",
    getURL: () => "https://example.invalid/test",
    getTotalBytes: () => 24,
    getReceivedBytes: () => 24,
    getState: () => {
      assert.equal(finished, false, "finished DownloadItems are no longer valid");
      return "progressing";
    },
    setSavePath: (path) => {
      assert.ok(inside);
      calls.push(["path", path]);
    },
    setSaveDialogOptions: (options) => {
      assert.ok(inside);
      calls.push(["dialog", options.defaultPath]);
    },
    getSavePath: () => "/chosen/renamed.txt",
    cancel: () => {
      calls.push(["cancel"]);
    },
  });
  inside = true;
  session.emit(
    "will-download",
    {
      preventDefault() {
        prevented = true;
      },
    },
    item,
    { id: 1 },
  );
  inside = false;
  return {
    manager,
    item,
    calls,
    events,
    prevented,
    finish(state) {
      item.emit("done", {}, state);
      finished = true;
    },
  };
}
test("ask mode uses Electron's save dialog during will-download and records the final chosen path", () => {
  const f = startDownload({ mode: "ask" });
  assert.deepEqual(f.calls, [["dialog", "test_.txt"]]);
  f.item.emit("updated", {}, "progressing");
  assert.equal(f.events.at(-1).state, "progressing");
  f.finish("completed");
  assert.equal(f.events.at(-1).savePath, "/chosen/renamed.txt");
  assert.equal(f.manager.list()[0].state, "completed");
  f.manager.dispose();
});
test("cancel and interruption are terminal even after the response reaches 100 percent", () => {
  for (const outcome of ["cancelled", "interrupted"]) {
    const f = startDownload({ mode: "ask" });
    f.item.emit("updated", {}, "progressing");
    f.finish(outcome);
    assert.equal(f.events.at(-1).state, outcome);
    assert.equal(f.events.at(-1).savePath, undefined);
    f.manager.dispose();
  }
});
test("denied downloads open no dialog, approved directory writes synchronously, and shutdown cancels active items", () => {
  const denied = startDownload({ mode: "deny" });
  assert.ok(denied.prevented);
  assert.deepEqual(denied.calls, []);
  assert.deepEqual(denied.manager.list(), []);
  const directory = path.resolve("downloads");
  const approved = startDownload({ mode: "allow-to-directory", directory });
  assert.deepEqual(approved.calls, [["path", path.join(directory, "test_.txt")]]);
  approved.manager.dispose();
  assert.deepEqual(approved.calls.at(-1), ["cancel"]);
});
