import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { HERDR_V22_EVENT_SUBSCRIPTIONS, HERDR_V22_METHODS, numberField, optionalStringField, stringField } =
  await importTestBundle("src/agent-host/herdr/protocol-v22", {
    packages: "external",
    absWorkingDir: path.resolve(import.meta.dirname, "..", "..", ".."),
    entryPoints: ["src/agent-host/herdr/protocol-v22.ts"],
  });

test("protocol 22 pins the reviewed semantic allowlist and official schema fingerprint", () => {
  assert.deepEqual(Object.values(HERDR_V22_METHODS), [
    "ping",
    "session.snapshot",
    "events.subscribe",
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
  ]);
  assert.equal(Object.values(HERDR_V22_METHODS).includes("pane.input.set"), false);
  assert.equal(
    Object.values(HERDR_V22_METHODS).some((method) => method.includes("raw")),
    false,
  );
  assert.equal(HERDR_V22_EVENT_SUBSCRIPTIONS.includes("pane.agent_detected"), true);
  const catalog = JSON.parse(readFileSync(path.resolve("build/herdr/runtime-catalog.json"), "utf8"));
  assert.equal(catalog.version, "0.9.5");
  assert.equal(catalog.protocol, 22);
  assert.equal(catalog.apiSchemaVersion, 1);
  assert.equal(catalog.apiSchemaSha256, "9e2af207e9aa8183d4aeca5fde9cc48e7909bb40cdbd7cf21608a6d3ea78075b");
});

test("wire field readers fail closed with schema errors for controls, bounds, and numeric drift", () => {
  assert.equal(stringField({ id: "pane-a" }, "id", 20), "pane-a");
  assert.equal(optionalStringField({ title: null }, "title"), undefined);
  assert.equal(numberField({ revision: 3 }, "revision"), 3);
  for (const invalid of ["", "line\nbreak", "line\rbreak", "nul\0byte", "x".repeat(21)]) {
    assert.throws(
      () => stringField({ id: invalid }, "id", 20),
      (error) => error.code === "HERDR_SCHEMA_INVALID",
    );
  }
  assert.throws(
    () => optionalStringField({ title: "line\nbreak" }, "title"),
    (error) => error.code === "HERDR_SCHEMA_INVALID",
  );
  assert.throws(
    () => numberField({ revision: 1.5 }, "revision"),
    (error) => error.code === "HERDR_SCHEMA_INVALID",
  );
});
