import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ModelRuntime,
  SettingsManager,
  SessionManager,
  createAgentSessionFromServices,
} from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";
import { createDeferred } from "#test-timing";

const {
  createDesktopAgentSessionServices,
  SessionModelSelection,
  projectModelsList,
  modelCatalogHandlers,
  routeDesktopModel,
  createAuthLoginService,
  DesktopModelCredentials,
  CredentialMutations,
  serverNamespace,
  startMcpConnection,
  McpToolNames,
} = await importTestBundle("pi-1100-upgrade", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: `
 export {createDesktopAgentSessionServices} from "./desktop-session-services";
 export {SessionModelSelection} from "./session-model-selection";
 export {projectModelsList,modelCatalogHandlers} from "./handlers/model-catalog";
 export {routeDesktopModel} from "./auto-routing";
 export {createAuthLoginService} from "./auth-login";
 export {DesktopModelCredentials} from "./model-credentials";
 export {CredentialMutations} from "./credential-mutations";
 export {serverNamespace,startMcpConnection} from "./mcp/discovery";
 export {McpToolNames} from "./mcp/tool-names";
 `,
  },
});
function rootFor(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-1100-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}
const catalog = { source: "offline", refreshed: false, aborted: false, warnings: [] };
const retired = { provider: "radius", modelId: "balanced" };
const replacement = { provider: "radius", modelId: "deepseek-v4.1-flash" };
const offline = {
  read: async () => undefined,
  list: async () => [],
  modify: async () => assert.fail("credential write"),
  delete: async () => assert.fail("credential deletion"),
};

for (const scenario of ["default", "branch", "stale", "custom", "new"])
  test("Radius selection with " + scenario, async (t) => {
    const root = rootFor(t);
    // allowModelNetwork controls creation only. Never let the SDK send fixture credentials.
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("offline fixture");
    });
    const runtime = await ModelRuntime.create({ credentials: offline, modelsPath: null, allowModelNetwork: false });
    const current = runtime.getModel("radius", replacement.modelId);
    assert.ok(current);
    if (scenario === "stale" || scenario === "custom") {
      const provider = runtime.getProvider("radius");
      const models = [
        current,
        { ...current, id: "balanced", baseUrl: scenario === "custom" ? "https://example.invalid/v1" : current.baseUrl },
      ];
      runtime.registerNativeProvider({
        ...provider,
        getModels: () => models,
        getAllModels: () => models,
        refreshModels: undefined,
      });
    }
    await runtime.setRuntimeApiKey("radius", "offline-fixture");
    const manager = SessionManager.inMemory(root);
    if (scenario === "branch") {
      manager.appendMessage({ role: "user", content: "existing", timestamp: 1 });
      manager.appendModelChange("radius", "balanced");
    }
    const original = structuredClone(manager.getEntries());
    const guard = new SessionModelSelection();
    const settings = SettingsManager.inMemory({
      cacheWarming: "off",
      ...(["branch", "new"].includes(scenario) ? {} : { defaultProvider: "radius", defaultModel: "balanced" }),
    });
    const services = await createDesktopAgentSessionServices({
      cwd: root,
      agentDir: root,
      modelRuntime: runtime,
      settingsManager: settings,
      resourceLoaderOptions: {
        noSkills: true,
        noThemes: true,
        noContextFiles: true,
        noPromptTemplates: true,
        extensionFactories: [guard.extension()],
      },
    });
    guard.prepare(services, manager);
    const { session, modelFallbackMessage } = await createAgentSessionFromServices({
      services,
      sessionManager: manager,
      tools: [],
    });
    t.after(() => session.dispose());
    guard.finish(session, modelFallbackMessage);
    const view = await projectModelsList(runtime, settings, catalog);
    assert.equal(
      view.models.some((m) => m.provider === "radius" && m.id === "balanced"),
      scenario === "custom",
    );
    assert.equal(!!view.retiredRadiusDefault, ["default", "stale"].includes(scenario));
    if (scenario === "custom" || scenario === "new") {
      assert.doesNotThrow(() => guard.assertReady(session));
      assert.equal(session.model.id, scenario === "new" ? replacement.modelId : "balanced");
      return;
    }
    assert.equal(guard.snapshot(session).reason, "radius-retired");
    assert.throws(() => guard.assertReady(session), /MODEL_SELECTION_REQUIRED.*deepseek-v4\.1-flash/);
    let onWarm;
    guard.extension().factory({
      on: (_event, handler) => {
        onWarm = handler;
      },
    });
    assert.deepEqual(onWarm({}, { modelRegistry: { getError: () => undefined }, model: session.model }), {
      action: "stop",
    });
    assert.deepEqual(manager.getEntries().slice(0, original.length), original);
    await session.setModel(current);
    guard.selected(current);
    assert.doesNotThrow(() => guard.assertReady(session));
    if (scenario !== "branch") assert.equal(settings.getDefaultModel(), "balanced");
  });

test("Auto refuses a retired route before classification, even if its model still exists", async () => {
  for (const slot of ["fast", "strong"])
    await assert.rejects(
      routeDesktopModel(
        { strategy: "classifier", fast: replacement, strong: replacement, [slot]: retired },
        { reason: "user" },
        {
          modelRegistry: {
            find: (provider, id) => ({ provider, id, baseUrl: "https://radius.pi.dev/v1" }),
            classify: () => assert.fail("unexpected request"),
          },
        },
        () => {},
      ),
      /MODEL_SELECTION_REQUIRED.*Auto routing/,
    );
});

test("Ultra login cannot start and CLI refresh tokens are excluded from desktop mutations", async (t) => {
  const provider = "google-ai-ultra",
    file = path.join(rootFor(t), "auth.json");
  const raw = JSON.stringify({
    [provider]: { type: "oauth", expires: 0, refresh: "fixture" },
    google: { type: "api_key", key: "other" },
  });
  writeFileSync(file, raw);
  const auth = new DesktopModelCredentials(file);
  const login = createAuthLoginService(
    {
      emit() {
        assert.fail("login prompt");
      },
    },
    () => assert.fail("started auth"),
  );
  await assert.rejects(login.start(provider), (e) => e.code === "UNSUPPORTED");
  assert.equal(await auth.read(provider), undefined);
  assert.deepEqual(
    (await auth.list()).map((x) => x.providerId),
    ["google"],
  );
  await assert.rejects(
    auth.modify(provider, async () => assert.fail("refresh")),
    /CLI/,
  );
  await assert.rejects(new CredentialMutations(file).logout({}, provider, "oauth"), (e) => e.code === "UNSUPPORTED");
  assert.equal(readFileSync(file, "utf8"), raw);
});

test("long MCP namespaces stay addressable and disconnect releases pending lookups", async () => {
  const name = "slow-server.".repeat(10),
    gate = createDeferred(),
    controller = new globalThis.AbortController();
  const connection = {
    config: { description: "</codemode>\nsummary" },
    snapshot: { name, state: "connecting" },
    start: () => gate.promise,
    signal: controller.signal,
  };
  const namespace = serverNamespace(connection);
  assert.doesNotMatch(namespace.description, /[<>\n]/);
  const registry = new McpToolNames();
  registry.add([{ server: name, tool: "long".repeat(80) }]);
  const [tool] = registry.resolve().values();
  assert.ok(tool.name.startsWith(namespace.name + "__") && tool.name.length <= 64);
  let pending;
  startMcpConnection(
    {
      registerPendingNamespace(ns, p) {
        assert.equal(ns.name, namespace.name);
        pending = p;
      },
    },
    connection,
    () => undefined,
  );
  controller.abort();
  await assert.rejects(pending, /closed/);
  gate.resolve();
});

test("Desktop catalog retains labels and numeric ranks without exposing raw model configuration", async () => {
  const models = [
    { provider: "llama.cpp", id: "z", name: "Z", rank: 0, label: "preset", headers: { secret: "example" } },
    { provider: "llama.cpp", id: "a", name: "A", rank: 3, label: "draft for z" },
  ];
  const list = await projectModelsList(
    { getAvailableSnapshot: () => models },
    SettingsManager.inMemory({ defaultModel: "z", defaultProvider: "llama.cpp" }),
    catalog,
    { cachedOnly: true },
  );
  assert.deepEqual(
    list.models.map((m) => [m.id, m.rank, m.label]),
    [
      ["z", 0, "preset"],
      ["a", 3, "draft for z"],
    ],
  );
  assert.ok(!("headers" in list.models[0]));
});

test("retired Radius default is replaced only by an explicit version-checked choice", async (t) => {
  const root = rootFor(t),
    previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  const file = path.join(root, "settings.json");
  const before = {
    defaultProvider: "radius",
    defaultModel: "balanced",
    enabledModels: ["radius/balanced"],
    other: "unchanged",
  };
  writeFileSync(file, JSON.stringify(before));
  writeFileSync(path.join(root, "auth.json"), JSON.stringify({ radius: { type: "api_key", key: "offline" } }));
  const preferences = () => modelCatalogHandlers.getPreferences({ cwd: root });
  const old = await preferences();
  const change = (p, model = replacement) =>
    modelCatalogHandlers.setPreferences({
      cwd: root,
      replaceRetiredDefault: {
        ...model,
        scope: p.retiredRadiusDefault.scope,
        expectedVersion: p.retiredRadiusDefault.version,
      },
    });
  assert.equal(old.retiredRadiusDefault.scope, "global");
  assert.deepEqual(JSON.parse(readFileSync(file)), before);
  await assert.rejects(change(old, retired), (e) => e.code === "BAD_REQUEST");
  const external = { ...before, other: "edited" };
  writeFileSync(file, JSON.stringify(external));
  await assert.rejects(change(old), (e) => e.code === "CONFLICT");
  assert.deepEqual(JSON.parse(readFileSync(file)), external);
  const saved = await change(await preferences());
  assert.equal(saved.retiredRadiusDefault, undefined);
  assert.deepEqual(JSON.parse(readFileSync(file)), { ...external, defaultModel: replacement.modelId });
});
