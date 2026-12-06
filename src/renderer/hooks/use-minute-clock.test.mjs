import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
after(() => {
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

test("rows share one minute clock that stops with the last subscriber", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const intervals = [];
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (...args) => {
    const id = realSetInterval(...args);
    intervals.push(id);
    return id;
  };
  let cleared = 0;
  globalThis.clearInterval = (id) => {
    cleared += 1;
    realClearInterval(id);
  };
  t.after(() => {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  });

  const { useMinuteClock } = await importTestBundle("use-minute-clock", {
    entryPoints: [path.join(import.meta.dirname, "useMinuteClock.ts")],
    external: ["react"],
  });
  const seen = [];
  function Row({ id }) {
    seen.push([id, useMinuteClock()]);
    return null;
  }
  let renderer;
  await act(async () => {
    renderer = create(createElement("div", null, createElement(Row, { id: "a" }), createElement(Row, { id: "b" })));
  });
  assert.equal(intervals.length, 1, "two rows share one interval");
  const first = seen.at(-1)[1];

  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(seen.at(-1)[1], first + 60_000, "rows re-render with the new minute");

  await act(async () => renderer.unmount());
  assert.equal(cleared, 1, "the interval stops when the last row unmounts");
});
