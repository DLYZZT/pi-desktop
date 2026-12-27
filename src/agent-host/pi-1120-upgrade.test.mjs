import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai/models";
import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
} from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";
import { createDeferred } from "#test-timing";

const {
  AgentSessionWrapper,
  createDesktopAgentSessionServices,
  saveRoutingSettings,
  SessionModelSelection,
  enabledScope,
  routeDesktopModel,
  projectModelsList,
} = await importTestBundle("pi-1120", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: [
      'export {AgentSessionWrapper} from "./rpc-manager";',
      'export {createDesktopAgentSessionServices} from "./desktop-session-services";',
      'export {saveRoutingSettings} from "./model-settings-store";',
      'export {SessionModelSelection} from "./session-model-selection";',
      'export {enabledScope} from "./enabled-models";',
      'export {routeDesktopModel} from "./auto-routing";',
      'export {projectModelsList} from "./handlers/model-catalog";',
    ].join("\n"),
  },
});
const text = { provider: "opencode", modelId: "nemotron-3.5-super-vl-free" };
const vision = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
const other = { provider: "anthropic", modelId: "claude-haiku-4-5" };
const auto = { provider: "pi-desktop-router", modelId: "auto" };
const classifier = { provider: "openrouter", modelId: "subquadratic/subq-snap-1.3" };
const images = [
  {
    type: "image",
    mimeType: "image/png",
    data: readFileSync(new URL("../../build/icon.png", import.meta.url)).toString("base64"),
  },
];
const config = {
  enabled: true,
  strategy: "thinking",
  fast: vision,
  strong: other,
  fastThinking: "low",
  strongThinking: "high",
  retryFallback: true,
  classifier,
};
const imagePrompt = { type: "prompt", clientRunId: 12, message: "inspect", images };
const usage = {
  input: 1,
  output: 1,
  totalTokens: 2,
  cacheRead: 0,
  cacheWrite: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const unavailable = "MODEL_SELECTION_REQUIRED",
  blocked = "MODEL_IMAGE_UNSUPPORTED";

async function fixture(t, { route, selected = auto, saved, branch = false, extensions = [] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-1120-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected network");
  });
  const rt = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
    credentials: {
      read: async () => undefined,
      list: async () => [],
      modify: async () => assert.fail("credential write"),
      delete: async () => assert.fail("credential deletion"),
    },
  });
  for (const id of ["opencode", "anthropic", "openrouter"]) await rt.setRuntimeApiKey(id, "offline-fixture");
  if (route) await saveRoutingSettings(route, "missing", root);
  const sm = SessionManager.create(root, path.join(root, "sessions"));
  if (branch) {
    sm.appendMessage({ role: "user", content: "existing", timestamp: 1 });
    sm.appendModelChange(saved.provider, saved.modelId);
  }
  const settings = SettingsManager.inMemory({
    cacheWarming: "off",
    compaction: { enabled: false },
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 },
    ...(saved && !branch ? { defaultProvider: saved.provider, defaultModel: saved.modelId } : {}),
  });
  const guard = new SessionModelSelection();
  const services = await createDesktopAgentSessionServices(
    {
      cwd: root,
      agentDir: root,
      modelRuntime: rt,
      settingsManager: settings,
      resourceLoaderOptions: {
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [guard.extension(), ...extensions],
      },
    },
    { sessionManager: sm },
  );
  const model = guard.initialModel(services, sm, saved ? undefined : selected);
  const { session, modelFallbackMessage } = await createAgentSessionFromServices({
    services,
    sessionManager: sm,
    model,
    tools: [],
  });
  guard.finish(session, modelFallbackMessage);
  const wrapper = new AgentSessionWrapper(session, [], () => {}, undefined, undefined, undefined, undefined, guard);
  const events = [],
    requests = [];
  const done = createDeferred();
  wrapper.onEvent((e) => {
    events.push(e);
    if (e.type === "prompt_done") done.resolve();
  });
  wrapper.start();
  const controls = {};
  session.agent.streamFunction = (physical, context) => {
    const imageCount = context.messages
      .filter((m) => m.role === "user" && Array.isArray(m.content))
      .flatMap((m) => m.content)
      .filter((block) => block.type === "image").length;
    requests.push({ id: physical.id, imageCount });
    const failure = controls.failFirst && requests.length === 1;
    if (failure) controls.changeTarget?.();
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant",
      api: physical.api,
      provider: physical.provider,
      model: physical.id,
      content: failure ? [] : [{ type: "text", text: "ok" }],
      usage,
      timestamp: Date.now(),
      stopReason: failure ? "error" : "stop",
      ...(failure ? { errorMessage: "429 rate limit fixture" } : {}),
    };
    globalThis.queueMicrotask(() => {
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
    });
    return stream;
  };
  t.after(async () => {
    await wrapper.dispose();
    await rt.dispose();
    assert.equal(network.mock.callCount(), 0);
  });
  function persisted() {
    return existsSync(sm.getSessionFile())
      ? readFileSync(sm.getSessionFile(), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((e) => e.type === "message")
          .map((e) => e.message)
      : [];
  }
  return { rt, sm, settings, wrapper, session, events, requests, controls, done: done.promise, persisted };
}

for (const strategy of ["thinking", "classifier"]) {
  for (const [fast, strong] of [
    [text, text],
    [text, vision],
    [vision, text],
  ]) {
    test("reject images before Auto admission: " + [strategy, fast.modelId, strong.modelId].join("/"), async (t) => {
      const f = await fixture(t, { route: { ...config, strategy, fast, strong } });
      const classify = t.mock.method(f.rt, "classify", async () => assert.fail("no classification"));
      for (const message of ["", "look"]) {
        await assert.rejects(f.wrapper.send({ ...imagePrompt, message }), (e) => {
          assert.equal(e.code, blocked);
          assert.equal(e.detail.reason, fast === strong ? "text" : "mixed");
          if (fast !== strong) assert.equal(e.detail.model, "anthropic/claude-sonnet-5-5");
          return true;
        });
      }
      await assert.rejects(
        f.wrapper.runExternalTurn({ channel: "telegram", runId: "im-test", message: "im", images }),
        { code: blocked },
      );
      assert.equal(f.wrapper.isRunning(), false);
      assert.deepEqual(f.persisted(), []);
      assert.equal(
        f.sm.getEntries().some((e) => e.type === "message" || e.type === "usage"),
        false,
      );
      assert.equal(
        f.events.some((e) => ["prompt_error", "prompt_done", "channel_turn_start", "agent_start"].includes(e.type)),
        false,
      );
      assert.equal(classify.mock.callCount(), 0);
      assert.equal(f.requests.length, 0);
    });
  }
}

test("two vision targets allow one classification and one usage entry without double-charging on retry", async () => {
  const input = [
    { ...vision, id: vision.modelId, input: ["text", "image"] },
    { ...other, id: other.modelId, input: ["text", "image"] },
  ];
  let calls = 0;
  const recorded = [];
  const ctx = {
    modelRegistry: {
      find: (_p, id) => input.find((m) => m.id === id),
      findOfType: () => classifier,
      classify: async () => {
        calls++;
        return {
          usage,
          stopReason: "stop",
          answers: { complexity: { type: "choice", probabilities: { complex: 0.9 } } },
        };
      },
    },
  };
  const route = (req) =>
    routeDesktopModel({ ...config, strategy: "classifier" }, req, ctx, (...args) => recorded.push(args));
  const initial = await route({ reason: "user", messages: [{ role: "user", content: images }] });
  assert.equal(initial.model.id, other.modelId);
  assert.equal(initial.state.hasImages, true);
  input[0].input = ["text"];
  const retry = await route({ reason: "retry", failed: initial, state: initial.state, messages: [] });
  assert.equal(retry.model.id, other.modelId);
  assert.equal(calls, 1);
  assert.deepEqual(recorded, [[classifier.provider, classifier.id, usage]]);
});

test("physical text model preserves the image draft boundary; after explicit selection one prompt reaches the SDK", async (t) => {
  const f = await fixture(t, { selected: text });
  await assert.rejects(f.wrapper.send(imagePrompt), { code: blocked });
  assert.equal(f.persisted().length, 0);
  await f.wrapper.send({ type: "set_model", ...vision });
  await f.wrapper.send(imagePrompt);
  await f.done;
  assert.equal(f.requests.length, 1);
  assert.deepEqual(
    f
      .persisted()
      .filter((m) => m.role === "user")
      .map((m) => m.content.map((b) => b.type)),
    [["text", "image"]],
  );
  assert.equal(f.events.filter((e) => e.type === "prompt_done").length, 1);
  for (const type of ["steer", "follow_up", "prompt"])
    await assert.rejects(f.wrapper.send({ ...imagePrompt, type, streamingBehavior: "followUp" }), {
      code: "IMAGE_QUEUE_UNSUPPORTED",
    });
});

test("Auto checks the synchronized model instead of a stale composer snapshot", async (t) => {
  const f = await fixture(t, { selected: vision });
  const sync = f.wrapper.prepareModelTurn.bind(f.wrapper);
  t.mock.method(f.wrapper, "prepareModelTurn", async () => {
    await sync();
    await f.session.setModel(f.rt.getModel(text.provider, text.modelId));
  });
  await assert.rejects(f.wrapper.send(imagePrompt), { code: blocked });
  assert.equal(f.persisted().length, 0);
  assert.equal(f.requests.length, 0);
});

function failFirstAndRemoveAlternateVision(f) {
  f.controls.failFirst = true;
  f.controls.changeTarget = () => {
    const base = f.rt.getProvider("anthropic");
    const models = f.rt
      .getModels("anthropic")
      .map((model) => (model.id === other.modelId ? { ...model, input: ["text"] } : model));
    f.rt.registerNativeProvider({
      ...base,
      getModels: () => models,
      getAllModels: () => models,
      refreshModels: undefined,
    });
  };
}

for (const source of ["before_agent_start", "IM attachments"]) {
  test(`Auto preserves image requirements and the classifier prompt with trailing ${source}`, async (t) => {
    const im = source === "IM attachments";
    const extra = im ? "Attachment 2 (file) is available at /private/fixture.txt" : "Hidden extension instructions";
    const extension = {
      name: "append-review-context",
      factory(pi) {
        pi.on("before_agent_start", () => ({
          message: { customType: "review-context", content: extra, display: false },
        }));
      },
    };
    const f = await fixture(t, {
      route: { ...config, strategy: "classifier" },
      extensions: im ? [] : [extension],
    });
    const prompts = [];
    t.mock.method(f.rt, "classify", async (_model, context) => {
      prompts.push(context.state.prompt);
      return {
        usage,
        stopReason: "stop",
        answers: { complexity: { type: "choice", probabilities: { complex: 0.1 } } },
      };
    });
    failFirstAndRemoveAlternateVision(f);
    if (im) {
      await f.wrapper.runExternalTurn({
        channel: "telegram",
        runId: "review-turn",
        message: imagePrompt.message,
        images,
        channelAttachments: [
          { kind: "image", name: "photo.png" },
          { kind: "file", name: "fixture.txt" },
        ],
        attachmentContext: extra,
      });
    } else {
      await f.wrapper.send(imagePrompt);
      await f.done;
    }
    const entries = f.sm.getEntries();
    const states = entries.filter((e) => e.type === "custom" && e.customType === "pi.virtual-model-state");
    assert.ok(entries.some((e) => e.type === "custom_message" && e.content === extra));
    assert.deepEqual(f.rt.getModel(other.provider, other.modelId).input, ["text"]);
    assert.deepEqual(
      { targets: f.requests.map((r) => r.id), hasImages: states[0]?.data.state.hasImages, prompts },
      { targets: [vision.modelId, vision.modelId], hasImages: true, prompts: [imagePrompt.message] },
    );
    assert.deepEqual(
      f.requests.map((r) => r.imageCount),
      [1, 1],
    );
    assert.equal(f.persisted().at(-1).stopReason, "stop");
    assert.equal(entries.filter((e) => e.type === "usage" && e.kind === "auto-routing").length, 1);
    assert.equal(f.persisted().filter((m) => m.role === "user").length, 1);
    assert.equal(f.events.filter((e) => e.type === "auto_retry_start").length, 1);
  });
}

for (const retryFallback of [true, false]) {
  test(
    "image retry stays on the original model when the alternate loses image support, fallback=" + retryFallback,
    async (t) => {
      const f = await fixture(t, { route: { ...config, retryFallback } });
      f.session.setThinkingLevel("low");
      failFirstAndRemoveAlternateVision(f);
      await f.wrapper.send(imagePrompt);
      await f.done;
      assert.deepEqual(f.rt.getModel(other.provider, other.modelId).input, ["text"]);
      assert.deepEqual(
        f.requests.map((r) => r.id),
        [vision.modelId, vision.modelId],
      );
      assert.deepEqual(
        f.requests.map((r) => r.imageCount),
        [1, 1],
      );
      assert.equal(f.persisted().filter((m) => m.role === "user").length, 1);
      assert.equal(f.events.filter((e) => e.type === "auto_retry_start").length, 1);
      assert.equal(f.events.filter((e) => e.type === "prompt_done").length, 1);
    },
  );
}

test("Auto respects the turn boundary for trailing notes, older route states, and tool images", async () => {
  const original = {
    provider: vision.provider,
    id: vision.modelId,
    api: "anthropic-messages",
    input: ["text", "image"],
  };
  const alternate = { provider: text.provider, id: text.modelId, api: "openai-completions", input: ["text"] };
  const ctx = { modelRegistry: { find: (provider) => (provider === vision.provider ? original : alternate) } };
  const route = (request) =>
    routeDesktopModel({ ...config, strong: text }, request, ctx, () => assert.fail("no classification"));
  const photo = { role: "user", content: images };
  const note = { role: "user", content: [{ type: "text", text: "extra context" }] };
  const failed = { model: original, thinkingLevel: "low" };
  const messages = [photo, note, note];
  // Older state can lack hasImages. The retry still sees this turn's image before the notes.
  const retry = await route({ reason: "retry", failed, messages });
  assert.equal(retry.model, original);
  await assert.rejects(route({ reason: "user", thinkingLevel: "low", messages }), { code: blocked });
  assert.equal((await route({ reason: "direct", messages, state: { hasImages: true } })).model, alternate);
  const next = [
    ...messages,
    { role: "assistant", content: [] },
    { role: "toolResult", content: images },
    { role: "user", content: "only text" },
    note,
  ];
  const result = await route({ reason: "user", thinkingLevel: "high", messages: next, state: { hasImages: true } });
  assert.equal(result.model, alternate);
  assert.equal(result.state.hasImages, undefined);
  assert.equal((await route({ reason: "retry", messages: next, failed })).model, alternate);
});

test("retry uses only the live original target; old images do not affect subsequent text or direct summary", async () => {
  const asModel = (ref, input) => ({ provider: ref.provider, id: ref.modelId, input, api: "openai-completions" });
  const supports = asModel(vision, ["text", "image"]),
    plain = asModel(text, ["text"]);
  const ctx = { modelRegistry: { find: (_p, id) => (id === plain.id ? plain : supports) } };
  const req = {
    reason: "retry",
    failed: { model: supports, thinkingLevel: "high" },
    state: { hasImages: true },
    messages: [],
  };
  for (const [fast, strong] of [
    [vision, text],
    [text, vision],
  ]) {
    const route = (request) =>
      routeDesktopModel({ ...config, fast, strong }, request, ctx, () => assert.fail("no classification"));
    assert.equal((await route(req)).model, supports);
    await assert.rejects(route({ ...req, failed: undefined }), { code: unavailable });
    const old = [
      { role: "user", content: images },
      { role: "assistant", content: [] },
      { role: "user", content: "new text" },
    ];
    const next = await route({
      ...req,
      failed: undefined,
      reason: "user",
      messages: old,
      thinkingLevel: fast === text ? "low" : "high",
    });
    assert.equal(next.model, plain);
    assert.equal(next.state.hasImages, undefined);
    assert.equal(
      (await route({ ...req, failed: undefined, reason: "direct", messages: old })).model,
      strong === text ? plain : supports,
    );
  }
  const target = { ...config, fast: vision, strong: text };
  ctx.modelRegistry.find = (_p, id) => (id === plain.id ? plain : undefined);
  await assert.rejects(
    routeDesktopModel(target, req, ctx, () => {}),
    { code: unavailable },
  );
});

for (const saved of [
  { provider: "openrouter", modelId: "scaledown/toolcall-fast:free" },
  { provider: "opencode", modelId: "subq-savant-1.4-free" },
])
  for (const branch of [true, false])
    test(
      "1.12 missing free model never sends on a paid fallback " + saved.provider + (branch ? " branch" : " default"),
      async (t) => {
        const f = await fixture(t, { saved, branch });
        assert.equal(f.rt.getModel(saved.provider, saved.modelId), undefined);
        const before = f.sm.getEntries().length;
        await assert.rejects(f.wrapper.send({ type: "prompt", message: "not sent" }), {
          code: unavailable,
          detail: { reason: "restore-fallback", model: saved.provider + "/" + saved.modelId },
        });
        assert.equal(f.sm.getEntries().length, before);
        assert.equal(f.requests.length, 0);
        if (branch) assert.equal(f.sm.getBranch().findLast((e) => e.type === "model_change").modelId, saved.modelId);
        else assert.equal(f.settings.getDefaultModel(), saved.modelId);
        const ref = saved.provider + "/" + saved.modelId;
        assert.deepEqual(enabledScope(f.rt.getModels(), [ref]).unavailable, [ref]);
        await f.wrapper.send({ type: "set_model", ...vision });
        await f.wrapper.send({ type: "prompt", message: "explicit" });
        await f.done;
        assert.deepEqual(
          f.requests.map((r) => r.id),
          [vision.modelId],
        );
      },
    );

test("1.12 Auto stops on a missing classifier, while a shared OpenRouter ID retains both model types", async (t) => {
  const f = await fixture(t, {
    route: {
      ...config,
      strategy: "classifier",
      classifier: { provider: "openrouter", modelId: "togethercomputer/tev1-4b-experimental" },
    },
  });
  await assert.rejects(f.wrapper.send({ type: "prompt", message: "not sent" }), { code: unavailable });
  const id = "google/gemini-nano-banana-3:batch";
  const pricing = f.rt.getModel("openrouter", "z-ai/glm-5.3");
  const estimate = calculateCost(pricing, {
    ...usage,
    input: 100000,
    output: 10000,
    totalTokens: 110000,
    cost: { ...usage.cost },
  });
  assert.equal(estimate.total, 0.065);
  assert.equal(f.rt.getModel("openrouter", id).api, "openai-completions");
  assert.equal(f.rt.getModelOfType("image", "openrouter", id).api, "openrouter-chat-images");
  assert.equal(f.requests.length, 0);
  const view = await projectModelsList(
    f.rt,
    f.settings,
    { source: "offline", refreshed: false, aborted: false, warnings: [] },
    { cachedOnly: true },
  );
  assert.equal(view.imageInputs[text.provider + ":" + text.modelId], "text");
});
