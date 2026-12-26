import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
let modulePromise;

async function loadModule() {
  if (modulePromise) return modulePromise;
  modulePromise = (async () => {
    return importTestBundle("src/renderer/lib/model-selection", {
      absWorkingDir: root,
      entryPoints: ["src/renderer/lib/model-selection.ts"],
    });
  })();
  return modulePromise;
}

const models = [
  { provider: "openai", id: "gpt-5", name: "GPT-5" },
  { provider: "openai", id: "gpt-5-mini", name: "GPT-5 mini" },
  { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
];

test("provider-qualified preferences do not enable or save a proxy with an identical bare ID", async () => {
  const { isModelEnabled, toggleModelEnabled, setProviderModelsEnabled } = await loadModule();
  const proxy = { provider: "proxy", id: "openai/gpt-5", name: "proxied" };
  const selected = ["OpenAI/GPT-5:high", "anthropic/claude-sonnet"];
  assert.equal(isModelEnabled(proxy, selected), false);
  assert.equal(isModelEnabled(proxy, ["proxy/openai/gpt-5"]), true);
  assert.deepEqual(toggleModelEnabled([...models, proxy], selected, models[0], false), ["anthropic/claude-sonnet"]);
  assert.deepEqual(setProviderModelsEnabled([proxy, models[2]], selected, "anthropic", false), ["OpenAI/GPT-5"]);
});

test("null preferences enable every available model and disabling one expands exact refs", async () => {
  const { isModelEnabled, toggleModelEnabled } = await loadModule();
  assert.equal(isModelEnabled(models[0], null), true);
  assert.deepEqual(toggleModelEnabled(models, null, models[1], false), ["anthropic/claude-sonnet", "openai/gpt-5"]);
});

test("bare ids and thinking suffixes are recognized while unknown refs are preserved", async () => {
  const { isModelEnabled, toggleModelEnabled } = await loadModule();
  const current = ["gpt-5:high", "future/model"];
  assert.equal(isModelEnabled(models[0], current), true);
  assert.deepEqual(toggleModelEnabled(models, current, models[1], true), [
    "future/model",
    "openai/gpt-5",
    "openai/gpt-5-mini",
  ]);
});

test("enabling every known model collapses preferences back to all models", async () => {
  const { setProviderModelsEnabled } = await loadModule();
  const current = ["anthropic/claude-sonnet"];
  assert.equal(setProviderModelsEnabled(models, current, "openai", true), null);
});

test("CLI matches drive counts and edits without re-enabling a removed match", async () => {
  const { isModelEnabled, toggleModelEnabled } = await loadModule();
  const cli = ["sonnet", "OpenAI/GPT-5", "future/model"];
  const matches = { sonnet: ["anthropic/claude-sonnet"], "OpenAI/GPT-5": ["openai/gpt-5"] };
  assert.equal(isModelEnabled(models[2], cli, matches), true);
  assert.equal(isModelEnabled(models[0], cli, matches), true);
  assert.equal(isModelEnabled(models[1], cli, matches), false);
  assert.deepEqual(toggleModelEnabled(models, cli, models[2], false, matches), ["future/model", "OpenAI/GPT-5"]);
  assert.deepEqual(
    toggleModelEnabled(models, ["openai/*"], models[0], false, { "openai/*": ["openai/gpt-5", "openai/gpt-5-mini"] }),
    ["openai/gpt-5-mini"],
  );
});

test("self-prefixed IDs stay scoped across checkbox edits and respect an exact match collision", async () => {
  const { isModelEnabled, toggleModelEnabled } = await loadModule();
  const alias = { provider: "openrouter", id: "openrouter/free" },
    proxy = { provider: "other", id: alias.id };
  const explicit = { provider: "openrouter", id: "free" };
  const enabled = [alias.id],
    resolved = { [alias.id]: ["openrouter/openrouter/free"] };
  assert.equal(isModelEnabled(alias, enabled), true);
  assert.equal(isModelEnabled(proxy, enabled), false);
  assert.equal(isModelEnabled(alias, enabled, { [alias.id]: [alias.id] }), false);
  assert.equal(isModelEnabled(explicit, enabled, { [alias.id]: [alias.id] }), true);
  assert.deepEqual(toggleModelEnabled([alias, proxy, models[0]], enabled, models[0], true, resolved), [
    "openai/gpt-5",
    "openrouter/free",
  ]);
});
