import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { SettingsManager, SessionManager, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";

const {
  createDesktopModelRuntime,
  createDesktopAgentSessionServices,
  SessionModelSelection,
  projectModelsList,
  modelCatalogHandlers,
  modelConfigHandlers,
  inspectModelsConfig,
  inspectModelsConfigCompatibility,
  repairTypedEntry,
  mergeDiscoveredModels,
  sortedModelGroups,
  routeDesktopModel,
  observeBilling,
  localModelChoice,
  bindModelScope,
  clearRecommendation,
  ownRuntime,
  settleRetiredRuntimes,
  enabledScope,
} = await importTestBundle("pi-1110", {
  packages: "external",
  stdin: {
    loader: "ts",
    resolveDir: import.meta.dirname,
    contents: [
      "./model-credentials",
      "./desktop-session-services",
      "./session-model-selection",
      "./handlers/model-catalog",
      "./handlers/models-config",
      "./models-config-validation",
      "./auto-routing",
      "./session-billing",
      "./new-session-default",
      "./runtime-safety",
      "../renderer/lib/models-config-state",
      "../renderer/lib/model-ranking",
    ]
      .map((x) => "export * from '" + x + "';")
      .join("\n"),
  },
});
const { handleBillingResponse } = await import(
  new URL("./core/billing.js", import.meta.resolve("@earendil-works/pi-coding-agent"))
);
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-desktop-1110-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
const baseUrl = "https://fixture.invalid/v1",
  common = { apiKey: "not-a-key", baseUrl, api: "openai-completions" };
const image = { type: "image", id: "duo", api: "openrouter-images" };
const classifier = { type: "classifier", id: "duo", api: "typesafe-system-one", contextWindow: 4096 };
const cached = { source: "cache", refreshed: false, aborted: false, warnings: [] };
const modelsPath = (root) => path.join(root, "models.json");
function writeConfig(dir, providers) {
  writeFileSync(modelsPath(dir), JSON.stringify({ providers }));
}

test("typed diagnostics point only to the active branch, never credentials; repairs preserve siblings and require an explicit save", async (t) => {
  const root = fixture(t),
    pathName = modelsPath(root);
  const p = { ...common, models: [{ id: "duo" }, { id: "duo", api: image.api }, classifier], custom: { opaque: true } };
  writeConfig(root, { "test/p~1": p });
  const raw = readFileSync(pathName, "utf8");
  const before = await modelConfigHandlers.get();
  assert.equal(before.capabilities.typedModelWrite, true);
  assert.deepEqual(
    before.issues.map((i) => i.path),
    ["/providers/test~1p~01/models/1/type"],
  );
  assert.ok(!JSON.stringify(before.issues).includes(common.apiKey));
  const config = repairTypedEntry(before.config, before.issues[0]);
  assert.equal(readFileSync(pathName, "utf8"), raw);
  assert.equal(repairTypedEntry(config, before.issues[0]), config);
  assert.deepEqual(config.providers["test/p~1"], { ...p, models: [{ id: "duo" }, image, classifier] });
  await assert.rejects(modelConfigHandlers.set({ config: before.config, expectedVersion: before.version }), {
    code: "BAD_REQUEST",
  });
  await modelConfigHandlers.set({ config, expectedVersion: before.version });
  assert.equal(readFileSync(pathName + ".bak", "utf8"), raw);
  assert.equal((await modelConfigHandlers.get()).issues, undefined);
  await assert.rejects(modelConfigHandlers.set({ config, expectedVersion: before.version }), { code: "CONFLICT" });
  assert.deepEqual(
    inspectModelsConfig({ providers: { demo: { models: [{ ...classifier, contextWindow: 0 }] } } }).map((d) => d.path),
    ["/providers/demo/models/0/contextWindow"],
  );
  const duplicate = { providers: { demo: { ...common, models: [image, image] } } };
  assert.deepEqual(inspectModelsConfig(duplicate), []);
  assert.equal(inspectModelsConfigCompatibility(duplicate)[0].code, "MODEL_DUPLICATE");
});

test("backup failure aborts the configuration write", async (t) => {
  const dir = fixture(t);
  writeConfig(dir, {});
  mkdirSync(modelsPath(dir) + ".bak");
  const { version } = await modelConfigHandlers.get();
  await assert.rejects(
    modelConfigHandlers.set({
      config: { providers: { demo: { ...common, models: [image] } } },
      expectedVersion: version,
    }),
    { code: "BACKUP_FAILED" },
  );
  assert.equal((await modelConfigHandlers.get()).version, version);
});

test("a broken overlay cannot fall back to a built-in endpoint or authorize a request on reload", async (t) => {
  const dir = fixture(t);
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected network");
  });
  const providers = {
    openrouter: { baseUrl, models: [{ id: "art", api: image.api }] },
    demo: { ...common, models: [{ id: "ok" }] },
  };
  writeConfig(dir, providers);
  const rt = await createDesktopModelRuntime({ modelsPath: modelsPath(dir) });
  t.after(() => rt.dispose());
  assert.equal(rt.getProvider("openrouter"), undefined);
  assert.equal(rt.getModel("demo", "ok").baseUrl, baseUrl);
  assert.ok(await rt.getAuth("demo"));
  await assert.rejects(rt.getAuth("openrouter"), { code: "MODEL_CONFIG_INVALID" });
  const guard = new SessionModelSelection();
  const inner = { modelRuntime: rt, model: { provider: "openrouter", id: "x" } };
  assert.equal(guard.snapshot(inner).reason, "provider-invalid");
  assert.throws(() => guard.assertReady(inner), { code: "MODEL_CONFIG_INVALID" });
  assert.doesNotThrow(() => new SessionModelSelection().assertReady({ ...inner, model: rt.getModel("demo", "ok") }));
  writeConfig(dir, { ...providers, openrouter: { baseUrl, models: [image] } });
  await rt.refresh({ allowNetwork: false });
  assert.equal(rt.getModels("openrouter")[0].baseUrl, baseUrl);
  assert.equal(rt.getError(), undefined);
  writeConfig(dir, providers);
  await rt.refresh({ allowNetwork: false });
  assert.equal(rt.getProvider("openrouter"), undefined);
  assert.equal(network.mock.callCount(), 0);
});

test("same-id chat, decision and image models remain independent, including discovery and real SDK draft dispatch", async (t) => {
  const dir = fixture(t);
  const provider = {
    ...common,
    models: [{ id: "duo" }, image, classifier],
    imageModelOverrides: { duo: { name: "Artwork" } },
    classifierModelOverrides: { duo: { name: "Judge" } },
  };
  writeConfig(dir, { demo: provider });
  const rt = await createDesktopModelRuntime({ modelsPath: modelsPath(dir) });
  t.after(() => rt.dispose());
  assert.deepEqual(
    rt
      .getAllModels("demo")
      .map((m) => m.type ?? "chat")
      .sort(),
    ["chat", "classifier", "image"],
  );
  assert.equal(rt.getModelOfType("image", "demo", "duo").name, "Artwork");
  assert.equal(rt.getModelOfType("classifier", "demo", "duo").name, "Judge");
  assert.equal(mergeDiscoveredModels({ models: [image, classifier] }, [{ id: "duo" }], baseUrl).added, 1);
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(new URL(url).pathname);
    return globalThis.Response.json(
      String(url).includes("systemone")
        ? { answers: { check: { type: "noul", noul: 0.99 } } }
        : { data: [{ b64_json: "YQ==", media_type: "image/png" }] },
    );
  });
  for (const model of [image, classifier]) {
    const result = await modelConfigHandlers.test({ providerName: "demo", provider, model });
    assert.equal(result.ok, true, result.error);
  }
  assert.deepEqual(urls, ["/v1/images", "/v1/systemone"]);
  await assert.rejects(
    modelConfigHandlers.test({ providerName: "demo", provider, model: { id: "duo", type: "invalid" } }),
    { code: "BAD_REQUEST" },
  );
});
test("cache, cancelled and implicit model selection make no remote discovery; explicit Radius recommendations are scoped and invalidated", async (t) => {
  const dir = fixture(t);
  const previous = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  t.after(() => {
    if (previous !== undefined) process.env.PI_OFFLINE = previous;
    clearRecommendation(dir);
  });
  const rt = await createDesktopModelRuntime({ modelsPath: modelsPath(dir) });
  t.after(() => rt.dispose());
  bindModelScope(rt, dir, dir);
  await rt.setRuntimeApiKey("radius", "offline-fixture");
  const fallback = rt.getModel("radius", "deepseek-v4.1-flash");
  const preferred = { ...fallback, id: "fixture-new", name: "New" };
  const settings = SettingsManager.inMemory({ cacheWarming: "off" });
  const mock = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(new URL(url).pathname, "/v1/config");
    return globalThis.Response.json({
      baseUrl: fallback.baseUrl,
      defaultModel: preferred.id,
      models: [fallback, preferred],
    });
  });
  for (const cancelled of [true, false]) {
    const view = await projectModelsList(rt, settings, { ...cached, aborted: cancelled }, { cachedOnly: cancelled });
    assert.equal(view.defaultModel.modelId, fallback.id);
  }
  assert.equal(mock.mock.callCount(), 0);
  const result = await rt.refresh({ providers: ["radius"], force: true, allowNetwork: true });
  assert.equal(result.errors.size, 0);
  const view = await projectModelsList(rt, settings, { ...cached, refreshed: true, source: "network" });
  assert.equal(view.defaultModel.modelId, preferred.id);
  assert.equal(view.defaultSource, "recommendation");
  assert.ok(view.models.some((m) => m.id === preferred.id));
  assert.equal(mock.mock.callCount(), 1);
  const second = await createDesktopModelRuntime({ modelsPath: modelsPath(dir) });
  t.after(() => second.dispose());
  await second.setRuntimeApiKey("radius", "offline-fixture");
  bindModelScope(second, dir, dir);
  assert.equal(localModelChoice(second, settings).model.id, preferred.id);
  bindModelScope(second, dir + "/other", dir);
  assert.equal(localModelChoice(second, settings).model.id, fallback.id);
  bindModelScope(second, dir, dir);
  writeFileSync(path.join(dir, "auth.json"), "{}");
  assert.equal(localModelChoice(second, settings).model.id, fallback.id);
  assert.equal(mock.mock.callCount(), 1);
});
test("missing exact enabled model cannot turn into a fuzzy match; missing defaults require versioned replacement", async (t) => {
  const dir = fixture(t);
  const demo = { ...common, models: [{ id: "gpt-5.6" }] };
  writeConfig(dir, { demo });
  const settings = path.join(dir, "settings.json");
  writeFileSync(
    settings,
    JSON.stringify({ enabledModels: ["demo/gpt-5"], defaultProvider: "demo", defaultModel: "old", other: 42 }),
  );
  const view = await modelCatalogHandlers.list({ cwd: dir });
  assert.equal(view.models.length, 0);
  assert.equal(view.selectionNotice.requiresChoice, true);
  const prefs = await modelCatalogHandlers.getPreferences({ cwd: dir });
  assert.deepEqual(prefs.unavailableRefs, ["demo/gpt-5"]);
  const change = {
    previous: { provider: "demo", modelId: "old" },
    provider: "demo",
    modelId: "gpt-5.6",
    scope: "global",
    expectedVersion: prefs.unavailableDefault.version,
  };
  await assert.rejects(
    modelCatalogHandlers.setPreferences({
      cwd: dir,
      replaceUnavailableDefault: { ...change, expectedVersion: "stale" },
    }),
    { code: "CONFLICT" },
  );
  await modelCatalogHandlers.setPreferences({ cwd: dir, replaceUnavailableDefault: change });
  const saved = JSON.parse(readFileSync(settings));
  assert.equal(saved.other, 42);
  assert.equal(saved.defaultModel, "gpt-5.6");
  assert.deepEqual(saved.enabledModels, ["demo/gpt-5"]);
  assert.equal(enabledScope([{ id: "gpt-5.6", provider: "demo" }], ["demo/*"]).models.length, 1);
});
test("new session with an unavailable scope requires a choice; explicit selection is captured once", async (t) => {
  const dir = fixture(t);
  writeConfig(dir, { demo: { ...common, models: [{ id: "gpt-5.6" }] } });
  const settingsManager = SettingsManager.inMemory({ enabledModels: ["demo/gpt-5"], cacheWarming: "off" });
  const services = await createDesktopAgentSessionServices({ cwd: dir, agentDir: dir, settingsManager });
  const sessionManager = SessionManager.inMemory(dir);
  const guard = new SessionModelSelection();
  assert.throws(() => guard.initialModel(services, sessionManager), { code: "MODEL_SELECTION_REQUIRED" });
  const model = guard.initialModel(services, sessionManager, { provider: "demo", modelId: "gpt-5.6" });
  const { session } = await createAgentSessionFromServices({ services, sessionManager, model, tools: [] });
  assert.equal(sessionManager.getEntries().filter((e) => e.type === "model_change").length, 1);
  session.dispose();
  await services.releaseRuntime();
  assert.equal((await services.modelRuntime.refresh()).aborted, true);
  assert.equal(existsSync(path.join(dir, "settings.json")), false);
});
test("missing Auto decision target stops before classification or fallback", async () => {
  const ref = { provider: "fixture", modelId: "x" };
  await assert.rejects(
    routeDesktopModel(
      { strategy: "classifier", fast: ref, strong: ref, classifier: ref },
      { reason: "user" },
      {
        modelRegistry: {
          find: () => ({ id: "x" }),
          findOfType: () => undefined,
          classify: () => assert.fail("unexpected"),
        },
      },
      () => {},
    ),
    { code: "MODEL_SELECTION_REQUIRED" },
  );
});
test("billing projects only the selected model's 2xx credit pool; SDK warns once and stale hooks cannot publish", async () => {
  const a = { provider: "radius", api: "pi-messages", id: "one" },
    b = { ...a, id: "two" };
  const warnings = [],
    events = [];
  const session = {
    model: a,
    agent: {
      onResponse: (reply, model) => {
        const warn = handleBillingResponse(session, model, reply);
        if (warn) warnings.push(warn);
      },
    },
  };
  const billing = observeBilling(session, (value) => events.push(value));
  const send = (pool, status = 200, model = a) =>
    session.agent.onResponse({ status, headers: { "x-radius-credit-pool": pool, authorization: "secret" } }, model);
  await send("plan");
  await send("payg", 500);
  await send("payg");
  await send("payg");
  assert.equal(warnings.length, 1);
  assert.deepEqual(
    events.map((e) => e.pool),
    ["plan", "payg"],
  );
  assert.deepEqual(billing.snapshot(), { provider: "radius", modelId: "one", pool: "payg" });
  await send("payg", 200, b);
  assert.equal(billing.snapshot(), null);
  await send("plan");
  await send(undefined);
  assert.equal(billing.snapshot(), null);
  billing.dispose();
  await send("payg");
  assert.equal(billing.snapshot(), null);
  assert.ok(!JSON.stringify(events).includes("secret"));
});
test("runtime retirement is idempotent and drains already started writes", async () => {
  let calls = 0,
    finish;
  const write = new Promise((resolve) => {
    finish = resolve;
  });
  const release = ownRuntime({
    dispose() {
      calls++;
      return write;
    },
  });
  const a = release();
  assert.equal(release(), a);
  let done = false;
  const drain = settleRetiredRuntimes().then(() => {
    done = true;
  });
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(done, false);
  finish();
  await drain;
  assert.equal(done, true);
});
test("search accepts compact model numbers without conflating model families", () => {
  const models = ["opus", "sonnet"].map((v) => ({
    name: "Claude " + v + " 5.6",
    provider: "anthropic",
    id: "claude-" + v + "-5-6",
  }));
  assert.deepEqual(sortedModelGroups(models, "opus56", new Set(), "recommended")[0].options, [models[0]]);
});
