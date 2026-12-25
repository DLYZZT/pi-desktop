import assert from "node:assert/strict";
import test from "node:test";

import {
  activePathQuery,
  buildAtInsertText,
  buildAtMentionText,
  buildEntriesFromFiles,
  extractAtQuery,
  filterFileEntries,
} from "./file-fuzzy.ts";

test("at queries require a token boundary and support open quoted paths", () => {
  assert.deepEqual(extractAtQuery("open @src/fi"), { start: 5, query: "src/fi", quoted: false });
  assert.deepEqual(extractAtQuery('open @"my dir/fi'), { start: 5, query: "my dir/fi", quoted: true });
  assert.equal(extractAtQuery("mail@example.test"), null);
  assert.equal(extractAtQuery('open @"closed"'), null);
});

test("file entries derive directories and rank exact, prefix, path, and fuzzy matches", () => {
  const entries = buildEntriesFromFiles(["src/components/ChatInput.tsx", "src/chat.ts", "README.md"]);
  assert.deepEqual(
    entries.filter(({ isDir }) => isDir).map(({ path }) => path),
    ["src", "src/components"],
  );
  assert.equal(filterFileEntries(entries, "chat")[0].path, "src/chat.ts");
  assert.equal(filterFileEntries(entries, "src/components/")[0].path, "src/components/ChatInput.tsx");
  assert.equal(filterFileEntries(entries, "chinp")[0].path, "src/components/ChatInput.tsx");
});

test("insertions preserve drill-down caret and quote paths containing spaces", () => {
  assert.deepEqual(buildAtInsertText("my dir", true), { text: '"my dir/"', cursorOffset: 8 });
  assert.deepEqual(buildAtInsertText("README.md", false), { text: "README.md ", cursorOffset: 10 });
  assert.equal(buildAtMentionText("my dir", true), '"my dir/" ');
});

test("path tokens only drop the trigger, including drill-down and Unicode spaces", () => {
  assert.equal(buildAtMentionText("@types/global.d.ts", false), "./@types/global.d.ts ");
  assert.equal(buildAtInsertText("A　B", false).text, '"A　B" ');
  assert.deepEqual(activePathQuery('open "@dir x/sub', { before: "open ", prefix: '"@dir x/', quoted: true }), {
    start: 5,
    quoted: true,
    query: "@dir x/sub",
  });
  assert.equal(activePathQuery("open src/main.ts ", { before: "open ", prefix: "src/", quoted: false }), null);
  assert.equal(buildAtMentionText("!cmd", false), "./!cmd ");
});

test("root @ paths are explicit in the prompt but the directory query stays relative", () => {
  const dir = buildAtInsertText("@types", true);
  assert.deepEqual(dir, { text: "./@types/", cursorOffset: 9 });
  assert.deepEqual(activePathQuery("read ./@types/gl", { before: "read ", prefix: dir.text, quoted: false }), {
    start: 5,
    quoted: false,
    query: "@types/gl",
  });
  assert.equal(buildAtInsertText("@types/global.d.ts", false).text, "./@types/global.d.ts ");
  assert.equal(buildAtMentionText("@guide docs", true), '"./@guide docs/" ');
  assert.equal(buildAtMentionText("src/@guide.txt", false), "src/@guide.txt ");
  assert.equal(buildAtInsertText("!tool", true).text, "./!tool/");
  assert.equal(buildAtInsertText("@x　y.md", false).text, '"./@x　y.md" ');
  assert.equal(activePathQuery("read ./@types/global.d.ts "), null);
});
