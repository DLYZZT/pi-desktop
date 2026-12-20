import assert from "node:assert/strict";
import test from "node:test";
import { findHerdrPane } from "./herdr-pane-request.ts";

const found = [{ panes: [{ id: "w1:p1" }] }, { sessionName: "work" }];

test("a pane is found once Herdr answers, however early the click came", async () => {
  let calls = 0;
  const read = async () => {
    calls += 1;
    if (calls < 3) throw new Error("reconnecting");
    return found;
  };
  assert.deepEqual(await findHerdrPane("w1:p1", read, { delayMs: 1 }), { pane: { id: "w1:p1" }, sessionName: "work" });
  assert.equal(calls, 3);
});

test("a closed pane is final, an unreachable Herdr gives up, and a newer request stops the search", async () => {
  let calls = 0;
  assert.equal(await findHerdrPane("gone", async () => (calls++, found), { delayMs: 1 }), null);
  assert.equal(calls, 1);
  calls = 0;
  const fail = async () => {
    calls += 1;
    throw new Error("down");
  };
  assert.equal(await findHerdrPane("w1:p1", fail, { attempts: 4, delayMs: 1 }), null);
  assert.equal(calls, 4);
  calls = 0;
  assert.equal(await findHerdrPane("w1:p1", fail, { delayMs: 1, isCurrent: () => calls < 2 }), null);
  assert.equal(calls, 2);
});
