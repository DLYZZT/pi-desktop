import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const { TabBar } = await importTestBundle("file-tab-buttons", {
  entryPoints: [path.join(import.meta.dirname, "TabBar.tsx")],
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
});

test("each same-name file can be selected and closed by distinct native buttons", async (t) => {
  const tabs = ["notes.md", "archive/notes.md"].map((filePath) => ({
    id: filePath,
    label: "notes.md",
    filePath: "/project/" + filePath,
  }));
  const selected = [],
    closed = [];
  let renderer;
  await act(() => {
    renderer = create(
      createElement(TabBar, {
        tabs,
        projectRoot: "/project",
        activeTabId: tabs[1].id,
        onSelectTab: (id) => selected.push(id),
        onCloseTab: (id) => closed.push(id),
      }),
    );
  });
  t.after(() => act(() => renderer.unmount()));
  const buttons = renderer.root.findAllByType("button");
  assert.deepEqual(
    buttons.map((button) => button.props["aria-pressed"]),
    [false, undefined, true, undefined],
  );
  assert.equal(buttons[1].props["aria-label"], "Close notes.md");
  assert.equal(buttons[3].props["aria-label"], "Close archive/notes.md");
  buttons[0].props.onClick();
  buttons[3].props.onClick();
  assert.deepEqual(selected, [tabs[0].id]);
  assert.deepEqual(closed, [tabs[1].id]);
});
