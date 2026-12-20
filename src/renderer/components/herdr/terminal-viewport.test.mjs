import assert from "node:assert/strict";
import test from "node:test";
import {
  createTerminalViewport,
  observationGrid,
  rememberControlGrid,
  visibleColumns,
  panObservation,
} from "./terminal-viewport.ts";

test("observation uses the source grid and never shrinks it to the window", () => {
  const viewport = { clientWidth: 500, clientHeight: 630, style: {}, scrollTo() {} };
  const stage = { style: {} };
  const mount = {
    style: {},
    querySelector() {
      return { offsetWidth: 960, offsetHeight: 720 };
    },
  };
  const terminal = {
    resize(cols, rows) {
      this.cols = cols;
      this.rows = rows;
    },
  };
  let fits = 0,
    scale = 0;
  const display = createTerminalViewport(
    viewport,
    stage,
    mount,
    terminal,
    {
      fit() {
        fits++;
        terminal.resize(62, 35);
      },
    },
    (value) => (scale = value),
  );
  assert.deepEqual(display.setMode(observationGrid("fresh")), { cols: 120, rows: 40 });
  assert.equal(fits, 0);
  assert.equal(scale, 500 / 974);
  assert.equal(stage.style.width, "500px");
  assert.equal(viewport.style.overflow, "hidden");
  display.setOriginal(true);
  assert.equal(viewport.style.overflow, "auto");
  assert.equal(stage.style.width, "974px");
  assert.equal(mount.style.transform, "");
  display.setOriginal(false);
  viewport.clientWidth = 1080;
  display.layout();
  assert.equal(scale, 630 / 720);
  assert.equal(fits, 0);
  assert.deepEqual(display.setMode(null), { cols: 62, rows: 35 });
  assert.equal(mount.style.transform, "");
  assert.equal(stage.style.width, "100%");
  assert.equal(scale, 1);
  assert.equal(fits, 1);
});
test("a released control grid belongs to one terminal, not the pane position", () => {
  const large = { cols: 172, rows: 44 };
  const resized = { cols: 72, rows: 30 };
  assert.deepEqual(observationGrid("grok", large), large);
  rememberControlGrid("grok", resized);
  assert.deepEqual(observationGrid("grok", { cols: 172, rows: 30 }), { cols: 172, rows: 30 });
  assert.deepEqual(observationGrid("grok", { cols: 50, rows: 30 }), resized);
  assert.deepEqual(observationGrid("agy", { cols: 50, rows: 30 }), { cols: 50, rows: 30 });
  assert.deepEqual(observationGrid("grok", large), large);
});

test("padding does not force small type, but wide glyphs, color and bottom-right content always fit", () => {
  const marks = new Map([[12, { getWidth: () => 2, getCode: () => 0x4e00 }]]);
  const terminal = {
    cols: 120,
    rows: 40,
    buffer: {
      active: {
        getNullCell: () => ({}),
        viewportY: 3,
        cursorX: 1,
        getLine: (y) => (y === 42 ? { getCell: (x) => marks.get(x) } : undefined),
      },
    },
  };
  assert.equal(visibleColumns(terminal, 0), 14);
  assert.equal(visibleColumns(terminal, 50), 50);
  marks.set(119, { getWidth: () => 1, getCode: () => 32, isBgDefault: () => false });
  assert.equal(visibleColumns(terminal, 14), 120);
});
test("read-only original size pans with the keyboard without treating printable keys as navigation", () => {
  const pos = [];
  const viewport = {
    clientWidth: 500,
    scrollWidth: 974,
    scrollHeight: 720,
    scrollLeft: 0,
    scrollTo: (...p) => pos.push(p),
  };
  assert.equal(panObservation(viewport, "x"), false);
  assert.equal(panObservation(viewport, "ArrowRight"), true);
  assert.equal(viewport.scrollLeft, 100);
  assert.equal(panObservation(viewport, "End"), true);
  assert.equal(panObservation(viewport, "Home"), true);
  assert.deepEqual(pos, [
    [974, 720],
    [0, 0],
  ]);
});
