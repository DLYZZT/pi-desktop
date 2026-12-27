import assert from "node:assert/strict";
import test from "node:test";
import { enUS, zhCN, zhTW } from "../i18n/session.ts";

import {
  filterSessionsForQuery,
  getSessionDisplayTitle,
  resolveInitialSessionRestore,
  sessionDateGroup,
} from "./session-list.ts";

function session(id, overrides = {}) {
  return {
    id,
    name: "",
    firstMessage: "",
    cwd: "/workspace/pi-desktop",
    modified: "2026-07-15T12:00:00.000Z",
    messageCount: 1,
    ...overrides,
  };
}

test("groups sessions into calendar-aware recency buckets", () => {
  const localDate = (day, hour) => new Date(2026, 6, day, hour).toISOString();
  const now = new Date(2026, 6, 15, 18);
  assert.equal(sessionDateGroup(localDate(15, 9), now), "today");
  assert.equal(sessionDateGroup(localDate(10, 9), now), "recent");
  assert.equal(sessionDateGroup(localDate(1, 9), now), "older");
  assert.equal(sessionDateGroup("invalid", now), "older");
});

test("searches useful session metadata and retains matching ancestors", () => {
  const parent = session("parent", { name: "Root session" });
  const child = session("child", {
    parentSessionId: "parent",
    firstMessage: "Investigate keyboard navigation",
    worktreeBranch: "codex/accessibility",
  });
  const unrelated = session("other", { firstMessage: "Unrelated task", cwd: "/workspace/other" });

  assert.deepEqual(
    filterSessionsForQuery([parent, child, unrelated], "keyboard").map((item) => item.id),
    ["parent", "child"],
  );
  assert.deepEqual(
    filterSessionsForQuery([parent, child, unrelated], "ACCESSIBILITY").map((item) => item.id),
    ["parent", "child"],
  );
  assert.deepEqual(
    filterSessionsForQuery([parent, child, unrelated], "/workspace/other").map((item) => item.id),
    ["other"],
  );
});

test("builds stable compact titles from names, prompts, and ids", () => {
  assert.equal(getSessionDisplayTitle(session("id", { name: "  Named session  " })), "Named session");
  assert.equal(
    getSessionDisplayTitle(session("id", { firstMessage: "Investigate\n  keyboard   navigation" })),
    "Investigate keyboard navigation",
  );
  assert.equal(getSessionDisplayTitle(session("fallback-id")), "fallback-id");
  assert.equal(
    getSessionDisplayTitle(session("id", { firstMessage: "A long title for truncation" }), 12),
    "A long titl…",
  );
});

test("image-only titles and search use the same locale, without shadowing names or literal messages", () => {
  const only = session("images", { firstMessageImageCount: 2 });
  for (const [dictionary, expected] of [
    [enUS, "Image message (2)"],
    [zhCN, "图片消息（2 张）"],
    [zhTW, "圖片訊息（2 張）"],
  ]) {
    const t = (key) => dictionary[key];
    assert.equal(getSessionDisplayTitle(only, 72, t), expected);
    assert.deepEqual(filterSessionsForQuery([only, session("other")], expected, undefined, t), [only]);
    assert.equal(getSessionDisplayTitle({ ...only, name: "Custom" }, 72, t), "Custom");
    assert.equal(getSessionDisplayTitle(session("literal", { firstMessage: "(no messages)" }), 72, t), "(no messages)");
  }
});

test("an attachment placeholder has a localized searchable title when the image count is unavailable", () => {
  const item = session("im", { firstMessage: "\uFFFC" });
  for (const dictionary of [enUS, zhCN, zhTW]) {
    const t = (key) => dictionary[key];
    assert.equal(getSessionDisplayTitle(item, 72, t), dictionary.channelAttachment);
    assert.deepEqual(filterSessionsForQuery([item], dictionary.channelAttachment, undefined, t), [item]);
    assert.equal(getSessionDisplayTitle({ ...item, name: "Custom" }, 72, t), "Custom");
  }
});

test("initial session restore waits for a successful list result", () => {
  assert.deepEqual(resolveInitialSessionRestore([], "missing", true, false, false), { status: "wait" });
  assert.deepEqual(resolveInitialSessionRestore([], "missing", false, true, false), { status: "wait" });
});

test("a successfully loaded empty list completes the not-found restore path", () => {
  assert.deepEqual(resolveInitialSessionRestore([], "missing", false, false, false), { status: "not-found" });
  assert.deepEqual(resolveInitialSessionRestore([], "missing", false, false, true), { status: "none" });
});

test("initial session restore returns the matching session", () => {
  const target = session("target");
  assert.deepEqual(resolveInitialSessionRestore([session("other"), target], "target", false, false, false), {
    status: "restore",
    session: target,
  });
});
