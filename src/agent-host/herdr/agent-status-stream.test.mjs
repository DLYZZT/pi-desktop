import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const root = path.resolve(import.meta.dirname, "../../..");
const { HerdrAgentStatusStream } = await importTestBundle("src/agent-host/herdr/agent-status-stream", {
  packages: "external",
  absWorkingDir: root,
  entryPoints: ["src/agent-host/herdr/agent-status-stream.ts"],
});

function fakeClient() {
  const opened = [];
  return {
    opened,
    subscribe(subscriptions, onEvent, onClose, onReady) {
      const entry = { panes: subscriptions.map(({ pane_id }) => pane_id), onEvent, onClose, onReady, stopped: false };
      opened.push(entry);
      return () => {
        entry.stopped = true;
      };
    },
  };
}

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

test("a changed pane set is followed without a gap and an unchanged one costs nothing", () => {
  let changes = 0;
  const stream = new HerdrAgentStatusStream(() => (changes += 1));
  const client = fakeClient();
  stream.update(client, ["b", "a"]);
  client.opened[0].onReady();
  assert.equal(changes, 1, "Herdr does not replay state, so starting asks for a snapshot");
  stream.update(client, ["a", "b"]);
  assert.equal(client.opened.length, 1);

  stream.update(client, ["a", "b", "c"]);
  assert.equal(client.opened[0].stopped, false, "the old subscription covers its panes until the new one starts");
  client.opened[0].onEvent({});
  assert.equal(changes, 2);
  client.opened[1].onReady();
  assert.equal(client.opened[0].stopped, true);
  client.opened[0].onEvent({});
  client.opened[0].onClose();
  assert.equal(changes, 3, "a replaced subscription is silent");

  stream.update(client, []);
  assert.equal(client.opened[1].stopped, true);
  assert.equal(client.opened.length, 2);
  stream.stop();
});

test("a pane that is already gone refreshes the snapshot and is retried with the newest set", async () => {
  let changes = 0;
  const stream = new HerdrAgentStatusStream(
    () => (changes += 1),
    () => 5,
  );
  const client = fakeClient();
  stream.update(client, ["a", "gone"]);
  client.opened[0].onClose({ code: "HERDR_PANE_NOT_FOUND" });
  assert.equal(changes, 1);
  stream.update(client, ["a"]);
  assert.deepEqual(client.opened[1].panes, ["a"]);
  await tick();
  assert.equal(client.opened.length, 2, "the new set replaces the scheduled retry");

  client.opened[1].onReady();
  client.opened[1].onClose();
  await tick();
  assert.deepEqual(client.opened[2].panes, ["a"], "a dropped subscription is reopened");
  stream.stop();
  client.opened[2].onReady();
  client.opened[2].onClose();
  await tick();
  assert.equal(client.opened.length, 3);
  assert.equal(client.opened[2].stopped, true);
});

test("a new connection never keeps the subscription of the previous one", () => {
  const stream = new HerdrAgentStatusStream(() => undefined);
  const [first, second] = [fakeClient(), fakeClient()];
  stream.update(first, ["a"]);
  first.opened[0].onReady();
  stream.update(second, ["a"]);
  assert.equal(first.opened[0].stopped, true);
  assert.deepEqual(second.opened[0].panes, ["a"]);
  stream.stop();
});
