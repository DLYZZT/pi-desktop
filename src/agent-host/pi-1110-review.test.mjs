import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { SettingsManager, SessionManager, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { importTestBundle } from "#test-bundle";
const {
  createAuthHandlers,
  modelConfigHandlers: config,
  modelCatalogHandlers: catalog,
  createDesktopAgentSessionServices,
  createDesktopModelRuntime,
  disposeSharedModelRuntime,
  inspectModelsConfig,
  enabledScope,
  SessionModelSelection,
  routeDesktopModel,
  brokenProviders,
} = await importTestBundle("pi-1110-review", {
  packages: "external",
  stdin: {
    loader: "ts",
    resolveDir: import.meta.dirname,
    contents: [
      "./handlers/auth",
      "./handlers/models-config",
      "./handlers/model-catalog",
      "./desktop-session-services",
      "./model-credentials",
      "./model-runtime",
      "./models-config-validation",
      "./new-session-default",
      "./session-model-selection",
      "./auto-routing",
      "./runtime-safety",
    ]
      .map((f) => "export * from '" + f + "'")
      .join("\n"),
  },
});
const baseUrl = "https://test.invalid/v1",
  chat = {
    api: "openai-completions",
    baseUrl,
    apiKey: "offline-fake",
    models: [{ id: "claude-sonnet-5-6", name: "Sonnet 5.6" }, { id: "gpt-6" }, { id: "gpt-5.6-terra" }],
  };
function fixture(t, providers = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-1110-review-")),
    file = path.join(cwd, "models.json");
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  const write = (providers) => writeFileSync(file, JSON.stringify({ providers }));
  const save = async (providers) =>
    config.set({ config: { providers }, expectedVersion: (await config.get()).version });
  write(providers);
  t.after(async () => {
    await disposeSharedModelRuntime();
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, file, write, save };
}

test("empty and name-only builtins survive startup, clear, reload and auth listing without weakening proxy isolation", async (t) => {
  const { cwd, file, write, save } = fixture(t, { openrouter: {}, openai: { name: "Name only" } });
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected fetch");
  });
  writeFileSync(path.join(cwd, "auth.json"), JSON.stringify({ openrouter: { type: "api_key", key: "fixture" } }));
  const auth = createAuthHandlers({});
  const listed = async () => (await auth.allProviders()).providers.find((x) => x.id === "openrouter");
  const before = readFileSync(file, "utf8");
  const rt = await createDesktopModelRuntime({ modelsPath: file });
  t.after(() => rt.dispose());
  assert.ok(rt.getModels("openai").length);
  assert.ok(rt.getModels("openrouter").length);
  assert.equal(rt.getError(), undefined);
  assert.ok(await rt.getAuth("openrouter"));
  assert.equal(readFileSync(file, "utf8"), before);
  assert.ok(await listed());
  for (const blank of [
    { modelOverrides: undefined },
    { modelOverrides: {} },
    { models: [] },
    { classifierModelOverrides: {}, imageModelOverrides: {} },
  ]) {
    await save({ openrouter: { modelOverrides: { test: { name: "sample" } } } });
    await save({ openrouter: blank, openai: { name: "Name only" } });
    assert.deepEqual(JSON.parse(readFileSync(file)).providers, { openai: { name: "Name only" } });
    assert.ok(await listed());
    await rt.refresh({ allowNetwork: false });
    assert.ok(rt.getModels("openrouter").length);
  }
  write({ openrouter: { baseUrl, models: [{ id: "bad", api: "openrouter-images" }] } });
  await rt.refresh({ allowNetwork: false });
  assert.equal(rt.getProvider("openrouter"), undefined);
  await assert.rejects(rt.getAuth("openrouter"), { code: "MODEL_CONFIG_INVALID" });
  assert.equal(network.mock.callCount(), 0);
});

test("preflight and save reject missing or incompatible APIs before touching disk and keep builtin inheritance", async (t) => {
  const { file, save } = fixture(t);
  const initial = readFileSync(file, "utf8");
  for (const [provider, field] of [
    [{ baseUrl, models: [{ id: "m" }] }, "api"],
    [{ ...chat, models: [{ id: "m", type: "classifier", contextWindow: 4096 }] }, "api"],
    [{ ...chat, models: [{ id: "m", type: "image" }] }, "api"],
    ...["openai-codex-responses", "mistral-conversations"].map((api) => [
      { ...chat, models: [{ id: "m", api, type: "image" }] },
      "type",
    ]),
  ]) {
    const issues = inspectModelsConfig({ providers: { demo: provider } });
    assert.deepEqual(
      issues.map((i) => i.path),
      ["/providers/demo/models/0/" + field],
    );
    await assert.rejects(
      save({ demo: provider }),
      (e) => e.code === "BAD_REQUEST" && e.detail.issues[0].path.endsWith("/" + field),
    );
    assert.equal(readFileSync(file, "utf8"), initial);
    assert.equal(existsSync(file + ".bak"), false);
  }
  assert.deepEqual(
    inspectModelsConfig({
      providers: {
        demo: chat,
        openai: { models: [{ id: "another" }] },
        typesafe: { models: [{ type: "classifier", id: "jev-latest", contextWindow: 8192 }] },
      },
    }),
    [],
  );
});

test("runtime assembly failures remain visible without exposing secrets or resolving command credentials", async (t) => {
  const { cwd, save } = fixture(t, {
    demo: { api: "openai-completions", models: [{ id: "x" }], apiKey: "!do-not-run-or-print" },
    other: chat,
  });
  const view = await config.get();
  assert.ok(view.issues?.some((i) => i.provider === "demo"));
  assert.ok(!JSON.stringify(view.issues).includes("do-not-run"));
  await assert.rejects(save(view.config.providers), { code: "BAD_REQUEST" });
  const list = await catalog.list({ cwd });
  assert.ok(list.catalog.warnings.some((w) => w.provider === "demo" && w.code === "PROVIDER_CONFIG_INVALID"));
  assert.ok(!JSON.stringify(list).includes("do-not-run"));
  assert.ok(list.models.some((m) => m.provider === "other"));
});
test("duplicates are non-blocking, keep the last definition and do not block another provider", async (t) => {
  const pair = {
    ...chat,
    models: [
      { id: "same", name: "old" },
      { id: "same", name: "new" },
      { id: "same", type: "image", api: "pi-image" },
    ],
  };
  const { file, save } = fixture(t, { demo: pair });
  const snapshot = await config.get();
  assert.equal(snapshot.issues, undefined);
  assert.deepEqual(
    snapshot.warnings.map((w) => [w.code, w.path]),
    [["MODEL_DUPLICATE", "/providers/demo/models/1/id"]],
  );
  assert.ok((await save({ demo: pair, other: chat })).ok);
  assert.deepEqual(JSON.parse(readFileSync(file)).providers.demo, pair);
  const rt = await createDesktopModelRuntime({ modelsPath: file });
  t.after(() => rt.dispose());
  assert.equal(rt.getModel("demo", "same").name, "new");
  assert.ok(rt.getModelOfType("image", "demo", "same"));
});
test("CLI shorthand and casing match in list, settings and actual new sessions while a removed full ID remains blocked", async (t) => {
  const { cwd } = fixture(t, { demo: chat });
  for (const [pattern, id] of [
    ["sonnet", "claude-sonnet-5-6"],
    ["Demo/GPT-6", "gpt-6"],
    ["demo/GPT-6:high", "gpt-6"],
    ["DEMO/*sonnet*", "claude-sonnet-5-6"],
    ["demo/gpt-5", null],
  ]) {
    writeFileSync(path.join(cwd, "settings.json"), JSON.stringify({ enabledModels: [pattern] }));
    const view = await catalog.list({ cwd }),
      prefs = await catalog.getPreferences({ cwd });
    const services = await createDesktopAgentSessionServices({ cwd, agentDir: cwd });
    try {
      const guard = new SessionModelSelection(),
        manager = SessionManager.inMemory(cwd);
      if (!id) {
        assert.equal(view.defaultModel, null);
        assert.equal(view.models.length, 0);
        assert.throws(() => guard.initialModel(services, manager), { code: "MODEL_SELECTION_REQUIRED" });
      } else {
        assert.deepEqual(
          view.models.map((m) => m.id),
          [id],
        );
        assert.equal(view.defaultModel?.modelId, id);
        assert.equal(prefs.unavailableRefs, undefined);
        assert.equal(guard.initialModel(services, manager).id, id);
        await catalog.setPreferences({ cwd, enabledModels: [pattern] });
      }
    } finally {
      await services.releaseRuntime();
    }
  }
  const available = [
    { provider: "demo", id: "x/Y" },
    { provider: "x", id: "Y" },
    { provider: "demo", id: "x/Y-v2" },
  ];
  assert.deepEqual(enabledScope(available, ["demo/X/Y"]).models, [available[0]]);
});
test("a qualified selection never falls back to a different provider's embedded ID", () => {
  const direct = { provider: "deepseek", id: "deepseek-v4-flash" };
  const proxy = { provider: "other", id: "deepseek/deepseek-v4-flash" };
  const reference = proxy.id;
  assert.deepEqual(enabledScope([direct, proxy], [reference]).models, [direct]);
  assert.deepEqual(enabledScope([proxy], [reference]).unavailable, [reference]);
  assert.deepEqual(enabledScope([proxy], [reference]).models, []);
  assert.deepEqual(enabledScope([proxy], ["other/" + reference + ":high"]).models, [proxy]);
});
test("a real SDK tool continuation keeps the physical model after losing its classifier", async (t) => {
  const { cwd, write } = fixture(t);
  const ref = (modelId) => ({ provider: "demo", modelId });
  const routing = {
    enabled: true,
    strategy: "classifier",
    fast: ref("fast"),
    strong: ref("strong"),
    classifier: ref("judge"),
    fastThinking: "low",
    strongThinking: "high",
    retryFallback: true,
  };
  writeFileSync(path.join(cwd, "desktop-routing.json"), JSON.stringify(routing));
  const target = { ...chat, models: [{ id: "fast" }, { id: "strong" }] };
  write({
    demo: {
      ...target,
      models: [...target.models, { type: "classifier", id: "judge", api: "typesafe-system-one", contextWindow: 4096 }],
    },
  });
  const sessionManager = SessionManager.inMemory(cwd);
  const services = await createDesktopAgentSessionServices(
    {
      cwd,
      agentDir: cwd,
      settingsManager: SettingsManager.inMemory({ cacheWarming: "off", retry: { enabled: false } }),
    },
    { sessionManager },
  );
  const rt = services.modelRuntime;
  const called = [];
  rt.classify = async () => {
    called.push("classify");
    return {
      stopReason: "stop",
      answers: { complexity: { type: "choice", probabilities: { simple: 1, complex: 0 } } },
    };
  };
  const tool = {
    name: "probe",
    label: "test",
    description: "offline fixture",
    parameters: Type.Object({}),
    execute: async () => {
      called.push("tool");
      write({ demo: target });
      await rt.refresh({ allowNetwork: false });
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
  };
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager,
    model: rt.getModel("pi-desktop-router", "auto"),
    customTools: [tool],
    tools: ["probe"],
  });
  t.after(async () => {
    session.dispose();
    await services.releaseRuntime();
  });
  await session.bindExtensions({ mode: "rpc" });
  let first = true;
  session.agent.streamFunction = (model) => {
    const s = createAssistantMessageEventStream(),
      stopReason = first ? "toolUse" : "stop";
    called.push(model.id);
    const content = first
      ? [{ type: "toolCall", id: "one", name: "probe", arguments: {} }]
      : [{ type: "text", text: "finished" }];
    first = false;
    const usage = {
      input: 1,
      output: 1,
      totalTokens: 2,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    globalThis.queueMicrotask(() => {
      s.push({
        type: "done",
        reason: stopReason,
        message: {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content,
          stopReason,
          timestamp: Date.now(),
          usage,
        },
      });
      s.end();
    });
    return s;
  };
  await session.prompt("Review fixture");
  await session.waitForIdle();
  assert.deepEqual(called, ["classify", "fast", "tool", "fast"]);
  assert.equal(session.messages.at(-1).stopReason, "stop");
  const ctx = { modelRegistry: { find: (p, id) => rt.getModel(p, id), findOfType: () => undefined } };
  await assert.rejects(
    routeDesktopModel(routing, { reason: "user", messages: [] }, ctx, () => {}),
    { code: "MODEL_SELECTION_REQUIRED" },
  );
  assert.equal((await routeDesktopModel(routing, { reason: "direct" }, ctx, () => {})).model.id, "strong");
  assert.equal(
    (
      await routeDesktopModel(
        routing,
        { reason: "retry", failed: { model: rt.getModel("demo", "fast") } },
        ctx,
        () => {},
      )
    ).model.id,
    "strong",
  );
  assert.deepEqual(brokenProviders(rt), []);
});

test("qualified globs only span the requested providers, with nested IDs, suffixes and literal sizes", () => {
  const model = (provider, id) => ({ provider, id });
  const direct = model("deepseek", "deepseek-v4-flash"),
    proxy = model("openrouter", "deepseek/deepseek-v4-flash");
  for (const pattern of ["deepseek/*", "DEEPSEEK/deepseek-v4-*:high", "deepseek/deepseek-v4-flas?"]) {
    assert.deepEqual(enabledScope([direct, proxy], [pattern]).models, [direct]);
    assert.deepEqual(enabledScope([proxy], [pattern]).models, []);
  }
  assert.deepEqual(enabledScope([direct, proxy], ["openrouter/*"]).models, [proxy]);
  assert.deepEqual(enabledScope([direct, proxy], ["openrouter/deepseek/*"]).models, [proxy]);
  const ref = "anthropic/claude-sonnet-4-6[1m]";
  const unmatched = enabledScope([model("openrouter", ref), model("anthropic", "claude-sonnet-4-61")], [ref]);
  assert.deepEqual(unmatched.models, []);
  assert.deepEqual(unmatched.unavailable, [ref]);
});

test("OpenRouter self-prefixed IDs support CLI shorthand and prefer a true exact reference", () => {
  for (const name of ["free", "auto", "auto-code"]) {
    const id = "openrouter/" + name,
      alias = { provider: "openrouter", id },
      other = { provider: "proxy", id },
      exact = { provider: "openrouter", id: name };
    const scope = enabledScope([alias, other], [id]);
    assert.deepEqual(scope.models, [alias]);
    assert.deepEqual(scope.aliases[id], ["openrouter/" + id]);
    assert.deepEqual(enabledScope([alias, other, exact], [id]).models, [exact]);
    assert.deepEqual(enabledScope([alias, other, exact], [id]).aliases[id], [id]);
  }
});
