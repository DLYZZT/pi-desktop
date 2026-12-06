import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import { createAssistantMessageEventStream, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createDeferred } from "#test-timing";
import { Type } from "typebox";
import {
  SessionManager,
  SettingsManager,
  createAgentSessionServices,
  createAgentSessionFromServices,
  createCodemodeExtension,
} from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";
import { createRpcClient, createRpcServer } from "../contract/rpc.ts";

const {
  AgentSessionWrapper,
  SessionExecutionHistory,
  SessionToolPolicy,
  createAgentSettlementExtension,
  setAgentSessionSource,
  getAgentSessionSource,
} = await importTestBundle("pi-prompt-boundary", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: `
        export {AgentSessionWrapper} from "./rpc-manager.ts";
        export {SessionExecutionHistory} from "./session-execution-history.ts";
        export {SessionToolPolicy} from "./session-tool-policy.ts";
        export {createAgentSettlementExtension} from "./agent-settlement.ts";
        export {setAgentSessionSource, getAgentSessionSource} from "./session-source.ts";`,
  },
});
const { createLegacyChannelContextExtension } = await importTestBundle("pi-channel-context", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "legacy-channel-context.ts")],
});

for (const handled of [true, false])
  test(`an extension run keeps channel permissions until idle when prompt is ${handled ? "handled" : "rejected"}`, async (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-channel-owned-run-")),
      manager = SessionManager.inMemory(cwd);
    const policy = new SessionToolPolicy(manager, ["codemode"], undefined, []);
    const entered = createDeferred(),
      release = createDeferred(),
      localEntered = createDeferred(),
      releaseLocal = createDeferred();
    const services = await createAgentSessionServices({
      cwd,
      agentDir: cwd,
      settingsManager: SettingsManager.inMemory({
        defaultTools: ["codemode"],
        cacheWarming: "off",
        compaction: { enabled: false },
      }),
      resourceLoaderOptions: {
        noSkills: true,
        noThemes: true,
        noContextFiles: true,
        noPromptTemplates: true,
        extensionFactories: [
          { name: "codemode", builtin: true, factory: createCodemodeExtension({ models: false }) },
          policy.extension(),
          {
            name: "interceptor",
            factory(pi) {
              pi.on("input", () => {
                pi.sendMessage({ customType: "owned", content: "continue", display: false }, { triggerTurn: true });
                if (handled) return { action: "handled" };
              });
            },
          },
        ],
      },
    });
    await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-fixture");
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: manager,
      model: services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5"),
      tools: ["codemode"],
    });
    policy.bind(session);
    await session.bindExtensions({ mode: "rpc" });
    const wrapper = new AgentSessionWrapper(session, ["codemode"], () => {}, undefined, undefined, policy);
    wrapper.start();
    t.after(async () => {
      releaseLocal.resolve();
      release.resolve();
      await wrapper.dispose({ abort: true });
      rmSync(cwd, { recursive: true, force: true });
    });
    let calls = 0,
      finished = false;
    session.agent.streamFunction = async (model) => {
      if (++calls === 1) {
        localEntered.resolve();
        await releaseLocal.promise;
        return completedStream(model, [{ type: "text", text: "local reply" }]);
      }
      if (calls === 2) {
        entered.resolve();
        await release.promise;
        return completedStream(model, [
          { type: "toolCall", id: "restricted", name: "codemode", arguments: { code: 'text("UNAUTHORIZED")' } },
        ]);
      }
      return completedStream(model, [{ type: "text", text: "fresh reply" }]);
    };
    setAgentSessionSource(manager, "local");
    const localRun = session.sendCustomMessage(
      { customType: "local", content: "local background run", display: false },
      { triggerTurn: true },
    );
    await localEntered.promise;
    const pending = wrapper.runExternalTurn({ runId: "owned", channel: "telegram", message: "intercept me" }).then(
      (result) => {
        finished = true;
        return { result };
      },
      (error) => {
        finished = true;
        return { error };
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    assert.equal(getAgentSessionSource(manager), "local", "a channel must wait before taking over a local run");
    releaseLocal.resolve();
    await localRun;
    await entered.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false, "the outer channel turn must not finish while its extension run is active");
    assert.equal(getAgentSessionSource(manager), "channel");
    assert.equal(policy.isAllowed("codemode"), false);
    release.resolve();
    const outcome = await pending;
    if (handled) assert.equal(outcome.result.finalText, "fresh reply");
    else assert.match(outcome.error.message, /already processing/);
    assert.equal(
      session.messages.find((message) => message.role === "toolResult" && message.toolCallId === "restricted").isError,
      true,
    );
    assert.equal(getAgentSessionSource(manager), "local");
  });

test("channel attachment context belongs to its turn across handled and failed prompt preparation", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-120-channel-boundary-"));
  let sessionForHook;
  const services = await createAgentSessionServices({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory({
      defaultTools: [],
      cacheWarming: "off",
      compaction: { enabled: false },
    }),
    resourceLoaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        createLegacyChannelContextExtension(),
        {
          name: "handle-fixture",
          factory(pi) {
            pi.on("input", async (event) => {
              if (event.text === "handled") return { action: "handled" };
              if (event.text === "handled-with-reply") {
                await sessionForHook.sendCustomMessage(
                  { customType: "reply-fixture", content: "Fresh response", display: false },
                  { triggerTurn: true },
                );
                return { action: "handled" };
              }
            });
          },
        },
      ],
    },
  });
  await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-fixture");
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(cwd),
    model: services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5"),
    tools: [],
  });
  const wrapper = new AgentSessionWrapper(session, [], () => {});
  sessionForHook = session;
  wrapper.start();
  t.after(async () => {
    await wrapper.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  await session.bindExtensions({ mode: "rpc" });
  const requests = [];
  session.agent.streamFunction = (model, context) => {
    requests.push(context.messages);
    return completedStream(model);
  };
  const previous = await wrapper.runExternalTurn({ runId: "previous", channel: "telegram", message: "previous" });
  assert.equal(previous.finalText, "done");
  const handled = await wrapper.runExternalTurn({
    runId: "handled",
    channel: "telegram",
    message: "handled",
    attachmentContext: "HANDLED_ATTACHMENT",
  });
  assert.equal(handled.finalText, "", "a handled input must not resend the preceding reply");
  const hasAuth = t.mock.method(services.modelRuntime, "hasConfiguredAuth", () => false);
  const checkAuth = t.mock.method(services.modelRuntime, "checkAuth", async () => undefined);
  await assert.rejects(
    wrapper.runExternalTurn({
      runId: "failed",
      channel: "telegram",
      message: "fail",
      attachmentContext: "FAILED_ATTACHMENT",
    }),
  );
  hasAuth.mock.restore();
  checkAuth.mock.restore();
  await wrapper.runExternalTurn({
    runId: "good",
    channel: "telegram",
    message: "read this",
    attachmentContext: "GOOD_ATTACHMENT",
  });
  assert.equal(requests.length, 2);
  const request = JSON.stringify(requests[1]);
  assert.ok(request.includes("GOOD_ATTACHMENT"));
  assert.ok(!request.includes("HANDLED_ATTACHMENT"));
  assert.ok(!request.includes("FAILED_ATTACHMENT"));
  assert.equal(request.split("GOOD_ATTACHMENT").length - 1, 1);
  assert.ok(
    JSON.stringify(session.sessionManager.buildSessionContext().messages).includes("HANDLED_ATTACHMENT"),
    "documented CLI boundary: discarded nextTurn context can remain in the raw SDK transcript",
  );
  const fresh = await wrapper.runExternalTurn({ runId: "fresh", channel: "telegram", message: "handled-with-reply" });
  assert.equal(fresh.finalText, "done", "a new response is retained even when its text equals the preceding reply");
  assert.equal(requests.length, 3);
});

function completedStream(model, content = [{ type: "text", text: "done" }], aborted = false) {
  const stream = createAssistantMessageEventStream();
  const message = {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: aborted ? "aborted" : content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  globalThis.queueMicrotask(() => {
    stream.push(
      aborted
        ? { type: "error", reason: "aborted", error: message }
        : { type: "done", reason: message.stopReason, message },
    );
    stream.end();
  });
  return stream;
}

test("1.2.0 custom runs preserve hook prompts after tools and abort during startup sends no model request", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-120-startup-"));
  let hold = false;
  const entered = createDeferred(),
    release = createDeferred(),
    types = [];
  const services = await createAgentSessionServices({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false } }),
    resourceLoaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        {
          name: "startup-fixture",
          factory(pi) {
            pi.on("before_agent_start", async (event, ctx) => {
              types.push(event.messageType);
              assert.equal(ctx.isIdle(), false);
              if (hold) {
                entered.resolve();
                await release.promise;
              }
              return { systemPrompt: event.systemPrompt + "\nM1_STABLE_PROMPT" };
            });
          },
        },
      ],
    },
  });
  await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-fixture");
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(cwd),
    model: services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5"),
    customTools: [
      {
        name: "noop",
        label: "noop",
        description: "noop",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
      },
    ],
  });
  t.after(() => {
    session.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  await session.bindExtensions({ mode: "rpc" });
  const prompts = [];
  let abortedRequests = 0;
  session.agent.streamFunction = (model, context, options) => {
    if (options.signal?.aborted) {
      abortedRequests++;
      return completedStream(model, [], true);
    }
    prompts.push(getCurrentSystemPrompt(context.messages));
    return completedStream(
      model,
      prompts.length === 1 ? [{ type: "toolCall", id: "noop", name: "noop", arguments: {} }] : undefined,
    );
  };
  await session.sendCustomMessage(
    { customType: "fixture", content: "start custom", display: false },
    { triggerTurn: true },
  );
  assert.deepEqual(types, ["custom"]);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every((prompt) => prompt.includes("M1_STABLE_PROMPT")));
  hold = true;
  const pending = session.prompt("cancel while starting");
  await entered.promise;
  const aborting = session.abort();
  release.resolve();
  await Promise.all([pending, aborting]);
  assert.equal(prompts.length, 2);
  assert.equal(abortedRequests, 1);
  assert.deepEqual(types, ["custom", "user"]);
});

test("Desktop settles once after extension continuation, provider retry, and an IM turn", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-desktop-boundary-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let continued = false;
  let failNextRequest = false;
  const services = await createAgentSessionServices({
    cwd: directory,
    agentDir: directory,
    settingsManager: SettingsManager.inMemory({
      defaultTools: [],
      cacheWarming: "off",
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 },
    }),
    resourceLoaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        {
          name: "boundary-fixture",
          factory(pi) {
            pi.on("agent_before_settle", () => {
              if (continued) return;
              continued = true;
              return {
                entries: [
                  { type: "custom_message", customType: "test-continuation", content: "continue", display: false },
                ],
                continue: true,
              };
            });
          },
        },
      ],
    },
  });
  await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-fixture-key");
  const model = services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5");
  assert.ok(model);
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(directory),
    model,
    tools: [],
  });
  let requests = 0;
  session.agent.streamFunction = (requestModel) => {
    requests++;
    const failed = failNextRequest;
    failNextRequest = false;
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant",
      content: failed ? [] : [{ type: "text", text: "response-" + requests }],
      api: requestModel.api,
      provider: requestModel.provider,
      model: requestModel.id,
      stopReason: failed ? "error" : "stop",
      ...(failed ? { errorMessage: "429 rate limit fixture" } : {}),
      timestamp: Date.now(),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    void Promise.resolve().then(() => {
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
    });
    return stream;
  };
  const wrapper = new AgentSessionWrapper(session, [], () => undefined);
  t.after(() => wrapper.dispose());
  const events = [];
  wrapper.start();
  const completed = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("prompt_done not received")), 3000);
    wrapper.onEvent((event) => {
      if (
        ![
          "agent_start",
          "agent_end",
          "agent_settled",
          "prompt_done",
          "channel_turn_end",
          "auto_retry_start",
          "auto_retry_end",
        ].includes(event.type)
      )
        return;
      events.push(event);
      if (event.type === "prompt_done") {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  await wrapper.send({ type: "prompt", message: "start", clientRunId: 17 });
  await completed;
  assert.equal(requests, 2);
  assert.deepEqual(
    events.map((event) => event.type),
    ["agent_start", "agent_end", "agent_start", "agent_end", "agent_settled", "prompt_done"],
  );
  assert.equal(events.at(-1).clientRunId, 17);

  continued = false;
  const external = await wrapper.runExternalTurn({
    runId: "im-boundary",
    channel: "telegram",
    message: "continue from an IM channel",
  });
  assert.equal(requests, 4);
  assert.equal(external.finalText, "response-4");
  assert.deepEqual(
    events.slice(6).map((event) => event.type),
    ["agent_start", "agent_end", "agent_start", "agent_end", "agent_settled", "channel_turn_end"],
  );
  assert.equal(events.filter((event) => event.type === "prompt_done").length, 1);
  assert.equal(events.filter((event) => event.type === "channel_turn_end").length, 1);

  continued = true;
  failNextRequest = true;
  const retryStart = events.length;
  const retryCompleted = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("retry prompt_done not received")), 3000);
    wrapper.onEvent((event) => {
      if (event.type === "prompt_done" && event.clientRunId === 18) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  await wrapper.send({ type: "prompt", message: "retry after rate limit", clientRunId: 18 });
  await retryCompleted;
  assert.equal(requests, 6);
  const retryEvents = events.slice(retryStart);
  assert.equal(retryEvents.filter((event) => event.type === "prompt_done").length, 1);
  assert.equal(
    retryEvents.some((event) => event.type === "auto_retry_start"),
    true,
  );
  assert.equal(
    retryEvents.some((event) => event.type === "auto_retry_end"),
    true,
  );
  assert.equal(
    retryEvents.some((event) => event.type === "agent_end" && event.willRetry === true),
    true,
  );
  assert.equal(retryEvents.at(-1).type, "prompt_done");
  assert.equal(session.getLastAssistantText(), "response-6");
  assert.equal(
    session.sessionManager.getEntries().some((entry) => entry.type === "context_edit"),
    true,
  );
});

test("steering and follow-up queued during a tool run settle as one Desktop prompt", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-desktop-queue-boundary-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let releaseTool;
  const toolGate = new Promise((resolve) => {
    releaseTool = resolve;
  });
  let signalToolStarted;
  const toolStarted = new Promise((resolve) => {
    signalToolStarted = resolve;
  });
  const services = await createAgentSessionServices({
    cwd: directory,
    agentDir: directory,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
    resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
  });
  await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-fixture-key");
  const model = services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5");
  assert.ok(model);
  const manager = SessionManager.inMemory(directory);
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    model,
    tools: ["slow_tool"],
    customTools: [
      {
        name: "slow_tool",
        label: "Slow tool",
        description: "Hold the first run while steering and follow-up are queued",
        parameters: Type.Object({}),
        execute: async () => {
          signalToolStarted();
          await toolGate;
          return { content: [{ type: "text", text: "ready" }] };
        },
      },
    ],
  });
  await session.bindExtensions({ mode: "rpc" });
  const requests = [];
  session.agent.streamFunction = (requestModel, context) => {
    requests.push(structuredClone(context));
    const toolCall = requests.length === 1;
    const message = {
      role: "assistant",
      content: toolCall
        ? [{ type: "toolCall", id: "slow-call", name: "slow_tool", arguments: {} }]
        : [{ type: "text", text: `response-${requests.length}` }],
      api: requestModel.api,
      provider: requestModel.provider,
      model: requestModel.id,
      stopReason: toolCall ? "toolUse" : "stop",
      timestamp: Date.now(),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const stream = createAssistantMessageEventStream();
    void Promise.resolve().then(() => {
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
    });
    return stream;
  };
  const wrapper = new AgentSessionWrapper(session, undefined, () => undefined, undefined);
  t.after(() => {
    releaseTool();
    void wrapper.dispose();
  });
  wrapper.start();
  const events = [];
  const completed = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("queued prompt did not settle")), 3000);
    wrapper.onEvent((event) => {
      events.push(event);
      if (event.type === "prompt_done" && event.clientRunId === 44) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  await wrapper.send({ type: "prompt", message: "start", clientRunId: 44 });
  await toolStarted;
  await wrapper.send({ type: "prompt", message: "steer this run", streamingBehavior: "steer" });
  await wrapper.send({ type: "prompt", message: "follow up afterwards", streamingBehavior: "followUp" });
  assert.equal(
    events.some((event) => event.type === "prompt_done"),
    false,
  );
  releaseTool();
  await completed;

  const userMessages = manager.getEntries().flatMap((entry) =>
    entry.type === "message" && entry.message.role === "user"
      ? [
          typeof entry.message.content === "string"
            ? entry.message.content
            : entry.message.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join(""),
        ]
      : [],
  );
  assert.deepEqual(userMessages, ["start", "steer this run", "follow up afterwards"]);
  assert.equal(events.filter((event) => event.type === "prompt_done").length, 1);
  assert.equal(events.filter((event) => event.type === "prompt_error").length, 0);
  assert.equal(
    requests.some((request) => JSON.stringify(request.messages).includes("steer this run")),
    true,
  );
  assert.equal(
    requests.some((request) => JSON.stringify(request.messages).includes("follow up afterwards")),
    true,
  );
});

test("Desktop abort settles once while preserving a tool's completed late result in canonical history", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-desktop-abort-context-"));
  const manager = SessionManager.create(directory, directory);
  setAgentSessionSource(manager, "local");
  let releaseTool;
  const toolGate = new Promise((resolve) => {
    releaseTool = resolve;
  });
  let signalToolStarted;
  const toolStarted = new Promise((resolve) => {
    signalToolStarted = resolve;
  });
  const services = await createAgentSessionServices({
    cwd: directory,
    agentDir: directory,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
    resourceLoaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [],
    },
  });
  await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-fixture-key");
  const model = services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5");
  assert.ok(model);
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    model,
    tools: ["process_list"],
    customTools: [
      {
        name: "process_list",
        label: "Delayed process result",
        description: "Return after cancellation to exercise late result handling",
        parameters: Type.Object({}),
        execute: async () => {
          signalToolStarted();
          await toolGate;
          return { content: [{ type: "text", text: "LATE_PROCESS_RESULT_42" }] };
        },
      },
    ],
  });
  await session.bindExtensions({ mode: "rpc" });
  const requests = [];
  session.agent.streamFunction = (requestModel, context) => {
    requests.push(structuredClone(context));
    const first = requests.length === 1;
    const message = {
      role: "assistant",
      content: first
        ? [{ type: "toolCall", id: "delayed-process", name: "process_list", arguments: {} }]
        : [{ type: "text", text: "safe continuation" }],
      api: requestModel.api,
      provider: requestModel.provider,
      model: requestModel.id,
      stopReason: first ? "toolUse" : "stop",
      timestamp: Date.now(),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const stream = createAssistantMessageEventStream();
    void Promise.resolve().then(() => {
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
    });
    return stream;
  };
  const wrapper = new AgentSessionWrapper(session, undefined, () => undefined, undefined);
  t.after(async () => {
    releaseTool();
    await wrapper.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  wrapper.start();
  const waitForDone = (runId) =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`prompt ${runId} did not finish`)), 3000);
      const unsubscribe = wrapper.onEvent((event) => {
        if (event.type !== "prompt_done" || event.clientRunId !== runId) return;
        clearTimeout(timeout);
        unsubscribe();
        resolve(event);
      });
    });

  const abortedDone = waitForDone(70);
  await wrapper.send({ type: "prompt", message: "Start the delayed tool", clientRunId: 70 });
  await Promise.race([
    toolStarted,
    abortedDone.then((event) => {
      throw new Error(`Delayed fixture tool did not start: ${JSON.stringify(event)}`);
    }),
  ]);
  const aborting = wrapper.send({ type: "abort" });
  await Promise.resolve();
  releaseTool();
  await aborting;
  await abortedDone;
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile);
  assert.equal(readFileSync(sessionFile, "utf8").includes("LATE_PROCESS_RESULT_42"), true);

  const nextDone = waitForDone(71);
  await wrapper.send({ type: "prompt", message: "Continue after cancellation", clientRunId: 71 });
  await nextDone;
  assert.equal(requests.length >= 2, true);
  assert.equal(JSON.stringify(requests.slice(1)).includes("LATE_PROCESS_RESULT_42"), true);
});

const FAST_STOP_TIMING = { abortResponseMs: 2_000, toolGraceMs: 300, nestedToolGraceMs: 150, modelGraceMs: 200 };

for (const nested of [false, true]) {
  test(
    `Stop RPC settles a turn even if its ${nested ? "nested" : "direct"} tool ignores cancellation`,
    { timeout: 8_000 },
    async (t) => {
      const cwd = mkdtempSync(path.join(tmpdir(), "pi-stop-tool-"));
      const manager = SessionManager.create(cwd, cwd);
      setAgentSessionSource(manager, "local");
      const history = new SessionExecutionHistory(manager, path.join(cwd, "desktop"));
      const enteredTool = createDeferred(),
        releaseTool = createDeferred(),
        returnedTool = createDeferred(),
        nextRequest = createDeferred(),
        releaseNext = createDeferred();
      const lateResult = { content: [{ type: "text", text: "LATE_TOOL_OUTPUT" }] };
      const toolName = nested ? "call_slow_tool" : "slow_tool";
      let staleCalls = 0;
      const services = await createAgentSessionServices({
        cwd,
        agentDir: cwd,
        settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
        resourceLoaderOptions: {
          noSkills: true,
          noThemes: true,
          noContextFiles: true,
          noPromptTemplates: true,
          extensionFactories: [
            createAgentSettlementExtension(),
            history.extension(),
            {
              name: "stop-fixture",
              factory(pi) {
                pi.registerTool({
                  name: "slow_tool",
                  label: "Slow tool",
                  description: "Report a result only when the test releases the tool",
                  parameters: Type.Object({}),
                  exposure: nested ? "deferred" : "direct",
                  executionMode: "sequential",
                  async execute(_id, _args, signal, onUpdate, ctx) {
                    enteredTool.resolve(signal);
                    await releaseTool.promise;
                    onUpdate(lateResult);
                    if (nested) {
                      await ctx.executeTool("after_stop", {}, { signal: new globalThis.AbortController().signal });
                    }
                    returnedTool.resolve();
                    if (nested) throw new Error("LATE_TOOL_OUTPUT");
                    return lateResult;
                  },
                });
                if (nested) {
                  pi.registerTool({
                    name: "after_stop",
                    label: "Late child call",
                    description: "Record an attempted child call from the cancelled tool",
                    parameters: Type.Object({}),
                    exposure: "deferred",
                    async execute() {
                      staleCalls++;
                      return lateResult;
                    },
                  });
                  pi.registerTool({
                    name: toolName,
                    label: "Call slow tool",
                    description: "Call the fixture as a nested tool",
                    parameters: Type.Object({}),
                    async execute(_id, _args, signal, _onUpdate, ctx) {
                      const stopped = new Promise((resolve) => {
                        signal.addEventListener(
                          "abort",
                          () =>
                            resolve({
                              content: [{ type: "text", text: "Operation aborted" }],
                              isError: true,
                            }),
                          { once: true },
                        );
                      });
                      const child = ctx.executeTool(
                        "slow_tool",
                        {},
                        { signal: new globalThis.AbortController().signal },
                      );
                      return Promise.race([child.then(({ result, isError }) => ({ ...result, isError })), stopped]);
                    },
                  });
                }
              },
            },
          ],
        },
      });
      await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-fixture-key");
      const { session } = await createAgentSessionFromServices({
        services,
        sessionManager: manager,
        model: services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5"),
      });
      const wrapper = new AgentSessionWrapper(
        session,
        undefined,
        () => {},
        undefined,
        history,
        undefined,
        undefined,
        undefined,
        FAST_STOP_TIMING,
      );
      const requests = [];
      session.agent.streamFunction = async (model, context, options) => {
        requests.push(context);
        if (requests.length === 1) {
          return completedStream(model, [{ type: "toolCall", id: "pending-tool", name: toolName, arguments: {} }]);
        }
        if (options.signal.aborted) return completedStream(model, [], true);
        nextRequest.resolve(context);
        await releaseNext.promise;
        return completedStream(model);
      };
      wrapper.start();

      const server = createRpcServer();
      const { port1, port2 } = new MessageChannel();
      const client = createRpcClient(port1, { callTimeoutMs: 2_500 });
      server.attachPort(port2);
      server.handle({ "agent.command": ({ command }) => wrapper.send(command) });
      wrapper.onEvent((event) => server.emit("agent.events", session.sessionId, event));
      t.after(async () => {
        releaseTool.resolve();
        releaseNext.resolve();
        client.close();
        server.detachPort(port2);
        port2.close();
        await wrapper.dispose();
        rmSync(cwd, { recursive: true, force: true });
      });
      const events = [];
      const stopped = createDeferred(),
        finished = createDeferred();
      client.subscribe("agent.events", session.sessionId, (event) => {
        events.push(event);
        if (event.type === "prompt_done") (event.clientRunId === 1 ? stopped : finished).resolve();
      });
      const command = (payload) => client.call("agent.command", { sessionId: session.sessionId, command: payload });

      await command({ type: "prompt", message: "Run the tool", clientRunId: 1 });
      const signal = await enteredTool.promise;
      await Promise.all([command({ type: "abort" }), command({ type: "abort" })]);
      await stopped.promise;
      assert.equal(signal.aborted, true);
      assert.deepEqual((await command({ type: "get_state" })).agentSettled, { aborted: true });
      assert.equal(wrapper.isRunning(), false);
      assert.equal(requests.length, 1, "an aborted tool batch must not make another model request");
      const { records } = await history.query();
      assert.equal(records.length, nested ? 2 : 1);
      assert.ok(records.every((record) => record.status === "cancelled"));
      assert.equal(records.find((record) => record.toolName === "slow_tool").outcomeUnknown, true);
      assert.match(readFileSync(manager.getSessionFile(), "utf8"), /"customType":"pi-desktop-agent-settled"/u);

      await command({ type: "prompt", message: "Continue in the same session", clientRunId: 2 });
      const context = await nextRequest.promise;
      assert.equal(context.messages.filter((message) => message.role === "toolResult" && message.isError).length, 1);
      releaseTool.resolve();
      await returnedTool.promise;
      assert.equal(staleCalls, 0);
      releaseNext.resolve();
      await finished.promise;
      assert.deepEqual(
        events.filter((event) => event.type === "agent_settled").map((event) => event.aborted),
        [true, false],
      );
      assert.equal(events.filter((event) => event.type === "tool_execution_end").length, nested ? 2 : 1);
      assert.equal(
        events.some((event) => event.type === "tool_execution_update"),
        false,
      );
      assert.doesNotMatch(readFileSync(manager.getSessionFile(), "utf8"), /LATE_TOOL_OUTPUT/u);
    },
  );
}

async function createStopFixture({ extensionFactories = [], history } = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-stop-budget-"));
  const manager = SessionManager.create(cwd, cwd);
  setAgentSessionSource(manager, "local");
  const services = await createAgentSessionServices({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
    resourceLoaderOptions: {
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
      noPromptTemplates: true,
      extensionFactories: [
        createAgentSettlementExtension(),
        ...(history ? [history(manager, cwd).extension()] : []),
        ...extensionFactories,
      ],
    },
  });
  await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-fixture-key");
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    model: services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5"),
  });
  return { cwd, manager, session };
}

/** Drive a wrapper through the real RPC layer, as the Renderer's stop button does. */
function connectStopRpc(t, session, wrapper, cleanup, callTimeoutMs = 1_500) {
  const server = createRpcServer();
  const { port1, port2 } = new MessageChannel();
  // Far below the 120s default but above the stop budget: an abort that waited for the run would time out (issue #67).
  const client = createRpcClient(port1, { callTimeoutMs });
  server.attachPort(port2);
  server.handle({ "agent.command": ({ command }) => wrapper.send(command) });
  wrapper.onEvent((event) => server.emit("agent.events", session.sessionId, event));
  t.after(async () => {
    cleanup();
    client.close();
    server.detachPort(port2);
    port2.close();
    await wrapper.dispose();
  });
  const done = new Map();
  const finished = (runId) => {
    if (!done.has(runId)) done.set(runId, createDeferred());
    return done.get(runId).promise;
  };
  const events = [];
  client.subscribe("agent.events", session.sessionId, (event) => {
    events.push(event);
    if (event.type === "prompt_done") {
      if (!done.has(event.clientRunId)) done.set(event.clientRunId, createDeferred());
      done.get(event.clientRunId).resolve();
    }
  });
  const command = (payload) => client.call("agent.command", { sessionId: session.sessionId, command: payload });
  return { command, events, finished };
}

function stopWrapper(session, stopTiming) {
  return new AgentSessionWrapper(
    session,
    undefined,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    stopTiming,
  );
}

test("Stop answers within its budget while the run is still settling", { timeout: 8_000 }, async (t) => {
  const { cwd, session } = await createStopFixture();
  // Keep the hung request open past the stop budget; the model grace has its own tests.
  const wrapper = stopWrapper(session, { ...FAST_STOP_TIMING, abortResponseMs: 200, modelGraceMs: 5_000 });
  const requestStarted = createDeferred(),
    releaseRequest = createDeferred();
  let requests = 0;
  session.agent.streamFunction = async (model) => {
    requests++;
    if (requests === 1) {
      requestStarted.resolve();
      await releaseRequest.promise;
    }
    return completedStream(model);
  };
  wrapper.start();
  const { command, events, finished } = connectStopRpc(t, session, wrapper, () => {
    releaseRequest.resolve();
    rmSync(cwd, { recursive: true, force: true });
  });

  await command({ type: "prompt", message: "Hang the provider", clientRunId: 1 });
  await requestStarted.promise;
  await Promise.all([command({ type: "abort" }), command({ type: "abort" })]);
  assert.equal(wrapper.isRunning(), true, "the stop answered before the hung request settled");
  assert.equal(
    events.some((event) => event.type === "prompt_done"),
    false,
  );

  releaseRequest.resolve();
  await finished(1);
  assert.deepEqual((await command({ type: "get_state" })).agentSettled, { aborted: true });
  assert.equal(wrapper.isRunning(), false);

  await command({ type: "prompt", message: "Continue", clientRunId: 2 });
  await finished(2);
  assert.deepEqual(
    events.filter((event) => event.type === "agent_settled").map((event) => event.aborted),
    [true, false],
  );
});

for (const phase of ["before", "during"]) {
  test(`Stop finishes a model request that ignores cancellation ${phase} streaming`, { timeout: 8_000 }, async (t) => {
    const { cwd, manager, session } = await createStopFixture();
    // "during" uses production timing: the run settles before the stop command answers.
    const wrapper = phase === "before" ? stopWrapper(session, FAST_STOP_TIMING) : stopWrapper(session);
    const requestStarted = createDeferred(),
      releaseRequest = createDeferred(),
      lateDelivered = createDeferred();
    const requests = [];
    session.agent.streamFunction = async (model, context) => {
      requests.push(context);
      if (requests.length > 1) return completedStream(model);
      const late = [{ type: "text", text: "LATE_MODEL_TEXT" }];
      if (phase === "before") {
        // The adapter never hands back a stream until the test lets it.
        requestStarted.resolve();
        await releaseRequest.promise;
        lateDelivered.resolve();
        return completedStream(model, late);
      }
      const message = (content, stopReason) => ({
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason,
        timestamp: Date.now(),
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
      // The response starts, then the adapter stops delivering and ignores the abort.
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message([{ type: "text", text: "PARTIAL_TEXT" }], "stop") });
      requestStarted.resolve();
      void releaseRequest.promise.then(() => {
        stream.push({ type: "done", reason: "stop", message: message(late, "stop") });
        stream.end();
        lateDelivered.resolve();
      });
      return stream;
    };
    const providerStream = session.agent.streamFunction;
    wrapper.start();
    const { command, events, finished } = connectStopRpc(
      t,
      session,
      wrapper,
      () => {
        releaseRequest.resolve();
        rmSync(cwd, { recursive: true, force: true });
      },
      phase === "before" ? 1_500 : 3_000,
    );

    await command({ type: "prompt", message: "Hang the provider", clientRunId: 1 });
    await requestStarted.promise;
    await command({ type: "abort" });
    if (phase === "during")
      assert.equal(wrapper.isRunning(), false, "the default model grace ends before the stop budget");
    // The provider is still hanging: the run settles without it.
    await finished(1);
    assert.deepEqual((await command({ type: "get_state" })).agentSettled, { aborted: true });
    assert.equal(wrapper.isRunning(), false);

    releaseRequest.resolve();
    await lateDelivered.promise;
    await command({ type: "prompt", message: "Continue", clientRunId: 2 });
    await finished(2);
    assert.equal(requests.length, 2);
    assert.doesNotMatch(JSON.stringify(requests[1]), /LATE_MODEL_TEXT/u);
    assert.doesNotMatch(readFileSync(manager.getSessionFile(), "utf8"), /LATE_MODEL_TEXT/u);
    // Only the loop sees the wrapper; SDK paths comparing the stream function keep the original.
    assert.equal(session.agent.streamFunction, providerStream);
    assert.deepEqual(
      events.filter((event) => event.type === "agent_settled").map((event) => event.aborted),
      [true, false],
    );
  });
}

test(
  "Stop keeps a tool's own result when its cancellation cleanup outlasts one second",
  { timeout: 8_000 },
  async (t) => {
    // Longer than the former 1s cutoff, within Desktop's bounded cleanup (Windows PowerShell can take ~7s).
    const CLEANUP_MS = 1_500;
    const entered = createDeferred();
    let history;
    const { cwd, manager, session } = await createStopFixture({
      history: (sessionManager, directory) =>
        (history = new SessionExecutionHistory(sessionManager, path.join(directory, "desktop"))),
      extensionFactories: [
        {
          name: "slow-cleanup-fixture",
          factory(pi) {
            pi.registerTool({
              name: "slow_cleanup",
              label: "Slow cleanup",
              description: "Honor cancellation after a bounded cleanup",
              parameters: Type.Object({}),
              async execute(_id, _args, signal) {
                entered.resolve();
                await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
                await delay(CLEANUP_MS);
                throw new Error("CLEANUP_UNCONFIRMED: process-tree termination could not be confirmed");
              },
            });
          },
        },
      ],
    });
    // Production timing: no stop-timing override.
    const wrapper = new AgentSessionWrapper(session, undefined, () => {}, undefined, history);
    const requests = [];
    session.agent.streamFunction = async (model, context) => {
      requests.push(context);
      return requests.length === 1
        ? completedStream(model, [{ type: "toolCall", id: "slow-cleanup", name: "slow_cleanup", arguments: {} }])
        : completedStream(model);
    };
    wrapper.start();
    t.after(async () => {
      await wrapper.dispose();
      rmSync(cwd, { recursive: true, force: true });
    });
    const done = createDeferred();
    wrapper.onEvent((event) => {
      if (event.type === "prompt_done") done.resolve();
    });

    await wrapper.send({ type: "prompt", message: "Run the tool", clientRunId: 1 });
    await entered.promise;
    const stoppedAt = globalThis.performance.now();
    await wrapper.send({ type: "abort" });
    await done.promise;
    assert.ok(
      globalThis.performance.now() - stoppedAt >= CLEANUP_MS - 50,
      "the turn waited for the tool's bounded cleanup",
    );
    assert.equal(requests.length, 1);
    const { records } = await history.query();
    assert.equal(records.length, 1);
    assert.notEqual(records[0].outcomeUnknown, true);
    const transcript = readFileSync(manager.getSessionFile(), "utf8");
    assert.match(transcript, /CLEANUP_UNCONFIRMED: process-tree termination could not be confirmed/u);
    assert.doesNotMatch(transcript, /Its outcome is unknown/u);
  },
);

test(
  "same-tick SDK prompts queue one follow-up and Desktop stop settles the blocked provider",
  { timeout: 8000 },
  async (t) => {
    const { cwd, manager, session } = await createStopFixture();
    const wrapper = stopWrapper(session, FAST_STOP_TIMING);
    const entered = createDeferred(),
      release = createDeferred();
    let calls = 0;
    session.agent.streamFunction = async (model) => {
      calls++;
      entered.resolve();
      await release.promise;
      return completedStream(model);
    };
    t.after(async () => {
      release.resolve();
      await wrapper.dispose();
      rmSync(cwd, { recursive: true, force: true });
    });
    const first = session.prompt("first", { source: "rpc" });
    const second = session.prompt("second", { source: "rpc", streamingBehavior: "followUp" });
    await Promise.all([entered.promise, second]);
    assert.equal(calls, 1);
    assert.deepEqual(session.getFollowUpMessages(), ["second"]);
    await wrapper.send({ type: "abort" });
    await first;
    assert.equal(calls, 1);
    assert.equal(
      manager.getEntries().filter((e) => e.message?.role === "assistant" && e.message.stopReason === "aborted").length,
      1,
    );
  },
);
