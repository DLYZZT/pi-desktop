import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const fixtureRoot = path.join(import.meta.dirname, "fixtures");
const readNdjson = (name) =>
  readFileSync(path.join(fixtureRoot, name), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

test("protocol fixtures cover every reviewed semantic method and event family", () => {
  const operations = readNdjson("operations-v22.ndjson");
  const methods = new Set(operations.flatMap((entry) => (typeof entry.method === "string" ? [entry.method] : [])));
  assert.deepEqual(
    methods,
    new Set([
      "ping",
      "session.snapshot",
      "workspace.create",
      "workspace.focus",
      "workspace.rename",
      "workspace.close",
      "tab.create",
      "tab.focus",
      "tab.rename",
      "pane.split",
      "pane.read",
      "pane.process_info",
      "pane.wait_for_output",
      "pane.focus",
      "pane.rename",
      "pane.close",
      "agent.start",
      "agent.prompt",
      "agent.send_keys",
      "agent.wait",
      "agent.explain",
      "agent.focus",
      "agent.rename",
      "events.subscribe",
    ]),
  );
});

test("event fixtures are recorded v0.9.5 envelopes", () => {
  // Lifecycle events arrive with an underscore; only parameterised subscriptions keep the dotted name.
  const events = readNdjson("events-v22.ndjson");
  assert.deepEqual(
    events.map((entry) => entry.event),
    [
      "tab_created",
      "pane_created",
      "layout_updated",
      "tab_renamed",
      "pane_agent_detected",
      "workspace_updated",
      "pane.agent_status_changed",
    ],
  );
  for (const entry of events) assert.equal(typeof entry.data, "object", entry.event);
});

test("terminal fixtures include full/delta output, control commands, closure, and an explicit graphics rejection", () => {
  const output = readNdjson("terminal-v22.ndjson");
  assert.equal(
    output.some((entry) => entry.type === "terminal.frame" && entry.full === true),
    true,
  );
  assert.equal(
    output.some((entry) => entry.type === "terminal.frame" && entry.full === false),
    true,
  );
  assert.equal(
    output.some((entry) => entry.type === "terminal.closed"),
    true,
  );
  assert.deepEqual(
    readNdjson("terminal-commands-v22.ndjson").map((entry) => entry.type),
    ["terminal.input", "terminal.resize", "terminal.release"],
  );
  assert.equal(readNdjson("terminal-invalid-graphics-v22.ndjson")[0].encoding, "sixel");
});
