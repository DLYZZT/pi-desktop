import { importTestBundle } from "#test-bundle";
import { extractInterfaceProperties } from "../../scripts/check-contract-coverage.mjs";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { MessageChannel } from "node:worker_threads";
import path from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CredentialSynchronizationError } from "@earendil-works/pi-coding-agent";
import { TEXT_PREVIEW_MAX_BYTES } from "../shared/file-types.ts";

const root = path.resolve(import.meta.dirname, "..", "..");
const isolatedAgentDirectory = mkdtempSync(path.join(tmpdir(), "pi-handler-agent-"));
process.env.PI_CODING_AGENT_DIR = isolatedAgentDirectory;
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(isolatedAgentDirectory, "sessions");
process.env.PI_OFFLINE = "1";
test.after(() => rmSync(isolatedAgentDirectory, { recursive: true, force: true }));
let modulePromise;

async function loadHandlersModule() {
  if (modulePromise) return modulePromise;
  modulePromise = (async () => {
    return importTestBundle("src/agent-host/handlers", {
      packages: "external",
      absWorkingDir: root,
      stdin: {
        contents:
          'export * from "./handlers.ts"; export { setDesktopSessionToolNames } from "./session-tool-store.ts"; export {createRpcServer, createRpcClient} from "../contract/rpc.ts"; export {ExecutionLogStore} from "./execution-log-store.ts";',
        resolveDir: import.meta.dirname,
        loader: "ts",
      },
    });
  })();
  return modulePromise;
}

async function captureHandlers() {
  const { registerHandlers } = await loadHandlersModule();
  const handlers = {};
  const events = [];
  registerHandlers({
    handle(next) {
      Object.assign(handlers, next);
    },
    emit(topic, key, data) {
      events.push({ topic, key, data });
    },
  });
  return { handlers, events };
}

test("agent command envelope validation runs before session lookup without closing the open command domain", async () => {
  const { handlers } = await captureHandlers();
  for (const command of [null, [], {}, { type: false }, { type: " " }]) {
    await assert.rejects(
      handlers["agent.command"]({ sessionId: "missing-fixture", command }),
      (error) => error.code === "BAD_REQUEST",
    );
  }
  await assert.rejects(
    handlers["agent.command"]({
      sessionId: "missing-fixture",
      command: { type: "future_sdk_command", opaque: { retained: true } },
    }),
    (error) => error.code === "NOT_FOUND",
  );
});

test("a saved session with a missing directory remains readable but cannot start a turn", async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), "pi-removed-session-project-"));
  const manager = SessionManager.create(project);
  const timestamp = Date.now();
  manager.appendMessage({ role: "user", content: "Historical prompt", timestamp });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Historical reply" }],
    api: "openai-completions",
    provider: "fixture",
    model: "fixture",
    stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
    timestamp,
  });
  t.after(() => rmSync(project, { recursive: true, force: true }));
  rmSync(project, { recursive: true, force: true });
  const sessionId = manager.getSessionId();
  const filename = manager.getSessionFile();
  t.after(() => rmSync(filename, { force: true }));
  const bytes = readFileSync(filename);
  const { handlers } = await captureHandlers();
  const detail = await handlers["sessions.get"]({ id: sessionId });
  assert.equal(detail.context.messages.length, 2);
  assert.equal(detail.unavailableWorkingDirectory, project);
  for (const command of [
    { type: "get_tools" },
    { type: "get_commands" },
    { type: "prompt", message: "Must not be sent" },
  ]) {
    await assert.rejects(handlers["agent.command"]({ sessionId, command }), {
      code: "SESSION_CWD_UNAVAILABLE",
      detail: { cwd: project },
    });
  }
  assert.deepEqual(await handlers["agent.state"]({ sessionId }), { running: false });
  assert.deepEqual(readFileSync(filename), bytes);
  mkdirSync(project);
  assert.equal((await handlers["sessions.get"]({ id: sessionId })).unavailableWorkingDirectory, undefined);
});

test("model connection tests use isolated configuration and preserve success and provider errors", async (t) => {
  const { handlers } = await captureHandlers();
  const calls = [];
  let fail = false;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push({
      url: request.url,
      model: body.model,
      maxTokens: body.max_tokens ?? body.max_completion_tokens,
      fixtureAuth: request.headers.authorization === "Bearer nonsecret-local-fixture",
    });
    if (fail) {
      response
        .writeHead(400, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: { message: "PLAN22_MODEL_TEST_FAILURE", type: "invalid_request_error" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [delta, finishReason] of [
      [{ role: "assistant", content: "OK" }, null],
      [{}, "stop"],
    ]) {
      response.write(
        "data: " +
          JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          }) +
          "\n\n",
      );
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const modelFile = path.join(isolatedAgentDirectory, "models.json");
  const before = await handlers["modelsConfig.get"]();
  const options = {
    providerName: "plan22-handler-test",
    provider: {
      baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
      api: "openai-completions",
      apiKey: "nonsecret-local-fixture",
    },
    model: {
      id: "fixture",
      name: "Fixture",
      reasoning: false,
      input: ["text"],
      contextWindow: 32768,
      maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  };
  const result = await handlers["modelsConfig.test"](options);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.responseText, "OK");
  assert.equal(result.status, 200);
  fail = true;
  const failure = await handlers["modelsConfig.test"](options);
  assert.equal(failure.ok, false);
  // TestResult permits a missing status; the provider error must still be preserved.
  if (failure.status !== undefined) assert.equal(failure.status, 400);
  assert.match(failure.error, /PLAN22_MODEL_TEST_FAILURE/);
  assert.equal(calls.length, 2, "test requests must not retry provider failures");
  assert.ok(
    calls.every(
      (call) =>
        call.url === "/v1/chat/completions" && call.model === "fixture" && call.maxTokens === 16 && call.fixtureAuth,
    ),
  );
  assert.deepEqual(await handlers["modelsConfig.get"](), before);
  if (before.version === "missing") assert.throws(() => readFileSync(modelFile), { code: "ENOENT" });
});

test("registerHandlers exposes every contract method exactly once", async () => {
  const { handlers } = await captureHandlers();
  const expected = extractInterfaceProperties(
    "api.ts",
    readFileSync(path.join(root, "src/contract/api.ts"), "utf8"),
    "Api",
  );
  assert.deepEqual(Object.keys(handlers).sort(), expected.sort());
  for (const method of [
    "host.ping",
    "host.runtimeProbe",
    "host.toolchain",
    "sessions.list",
    "sessions.contextPage",
    "sessions.entryContent",
    "worktrees.list",
    "git.status",
    "agent.state",
    "channels.list",
    "channels.accountConnect",
    "files.list",
    "files.download",
    "models.list",
    "models.refresh",
    "models.refreshCancel",
    "models.preferences.get",
    "models.preferences.set",
    "auth.providers",
    "skills.list",
    "plugins.list",
    "processes.list",
    "processes.read",
    "processes.wait",
    "processes.stop",
    "processes.restart",
    "processes.export",
    "herdr.runtime.get",
    "herdr.runtime.configure",
    "herdr.runtime.probe",
    "herdr.runtime.restart",
    "herdr.runtime.connect",
    "herdr.runtime.disconnect",
    "herdr.snapshot",
    "herdr.workspace.create",
    "herdr.pane.split",
    "herdr.pane.read",
    "herdr.agent.prepare",
    "herdr.agent.start",
    "herdr.agent.prompt",
    "herdr.agent.sendKeys",
    "herdr.agent.wait",
    "herdr.agent.waitCancel",
    "herdr.terminal.open",
    "herdr.terminal.input",
    "herdr.terminal.resize",
    "herdr.terminal.ack",
    "herdr.terminal.close",
    "system.allowRoot",
  ]) {
    assert.equal(typeof handlers[method], "function", `${method} must be registered`);
  }
});

test("both text endpoints preserve UTF-8 boundaries and byte budgets while Host ping remains available", async (t) => {
  const project = mkdtempSync(path.join(tmpdir(), "pi-preview-handlers-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const file = path.join(project, "large.txt");
  writeFileSync(file, "中🙂".repeat(TEXT_PREVIEW_MAX_BYTES));
  const { handlers } = await captureHandlers();
  const { createRpcClient, createRpcServer } = await loadHandlersModule();
  const { port1, port2 } = new MessageChannel();
  const server = createRpcServer(),
    client = createRpcClient(port1);
  server.handle(handlers);
  server.attachPort(port2);
  t.after(() => {
    client.close();
    server.detachPort(port2);
    port2.close();
  });
  await client.call("system.allowRoot", { path: project });
  await client.call("files.meta", { path: file }); // warm authorization before checking IO fairness
  let finished = 0;
  const previews = ["files.read", "files.preview", "files.read", "files.preview"].map((method) =>
    client.call(method, { path: file }).then((result) => {
      finished++;
      return result;
    }),
  );
  const ping = await client.call("host.ping");
  assert.equal(ping.ok, true);
  assert.ok(finished < previews.length, "a queued ping must not wait for all file reads to finish");
  for (const result of await Promise.all(previews)) {
    assert.ok(Buffer.byteLength(result.content, "utf8") <= TEXT_PREVIEW_MAX_BYTES);
    assert.equal(result.truncated, true);
    assert.ok(!result.content.includes("\ufffd"), "a truncated code point must not become a replacement character");
  }
  for (const method of ["files.read", "files.preview"]) {
    await assert.rejects(client.call(method, { path: project }), (error) => error.code === "BAD_REQUEST");
    await assert.rejects(handlers[method]({ path: path.join(project, "deleted.txt") }), { code: "ENOENT" });
  }
});

test("Herdr RPC parameter objects reject unknown keys at the Host boundary", async () => {
  const { assertHerdrParamKeys } = await loadHandlersModule();
  assert.deepEqual(assertHerdrParamKeys(undefined, []), {});
  assert.deepEqual(assertHerdrParamKeys({ paneId: "pane-a", mode: "observe" }, ["paneId", "mode"]), {
    paneId: "pane-a",
    mode: "observe",
  });
  assert.throws(
    () => assertHerdrParamKeys({ paneId: "pane-a", rawMethod: "shell.exec" }, ["paneId"]),
    (error) => error.code === "HERDR_INVALID_REQUEST" && /unsupported parameter/.test(error.message),
  );
});

test("Herdr Host validates path parameter types before filesystem policy checks", async () => {
  const { handlers } = await captureHandlers();
  await assert.rejects(
    handlers["herdr.workspace.create"]({ cwd: 42 }),
    (error) => error.code === "HERDR_INVALID_REQUEST" && error.message === "Workspace parameters are invalid.",
  );
  await assert.rejects(
    handlers["herdr.workspace.create"]({ cwd: "/tmp/project", name: { label: "unsafe" } }),
    (error) => error.code === "HERDR_INVALID_REQUEST" && error.message === "Workspace parameters are invalid.",
  );
  await assert.rejects(
    handlers["herdr.pane.split"]({ paneId: "pane-a", direction: "horizontal", cwd: { path: "/tmp" } }),
    (error) => error.code === "HERDR_INVALID_REQUEST" && error.message === "Pane split parameters are invalid.",
  );
});

test("agent.new uses a unique temporary lock key for every request", async () => {
  const { createAgentNewLockKey } = await loadHandlersModule();
  const keys = Array.from({ length: 1_000 }, () => createAgentNewLockKey());

  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.every((key) => /^__new__[0-9a-f-]{36}$/.test(key)));
});

test("auto-title keeps the local fallback when service creation fails", async () => {
  const { generateSessionTitleWithFallback } = await loadHandlersModule();
  const title = await generateSessionTitleWithFallback(async () => {
    throw new Error("project resources unavailable");
  }, "  Fix\n the login page  ");

  assert.equal(title, "Fix the login page");
});

test("conditional auto-title writes never replace a manual session name", async (t) => {
  const fixtureDirectory = path.join(process.env.PI_CODING_AGENT_SESSION_DIR, "auto-title-fixture");
  mkdirSync(fixtureDirectory, { recursive: true });
  t.after(() => rmSync(fixtureDirectory, { recursive: true, force: true }));

  const createFixture = (sessionId) => {
    const sessionPath = path.join(fixtureDirectory, `2026-08-16T00-00-00-000Z_${sessionId}.jsonl`);
    writeFileSync(
      sessionPath,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: "2026-08-16T00:00:00.000Z",
        cwd: root,
      })}\n`,
      "utf8",
    );
    return sessionPath;
  };

  const guardedSessionId = "auto-title-guarded";
  const guardedPath = createFixture(guardedSessionId);
  const concurrentSessionId = "auto-title-concurrent";
  const concurrentPath = createFixture(concurrentSessionId);
  const { handlers } = await captureHandlers();
  const { applySessionNameIfEmpty } = await loadHandlersModule();

  // Populate the session id → path cache used by the handlers.
  await handlers["sessions.list"]();

  assert.equal(await applySessionNameIfEmpty(guardedSessionId, "Automatic title"), true);
  await handlers["sessions.rename"]({ id: guardedSessionId, name: "Manual title" });
  assert.equal(await applySessionNameIfEmpty(guardedSessionId, "Late automatic title"), false);
  assert.equal(SessionManager.open(guardedPath).getSessionName(), "Manual title");

  await Promise.all([
    applySessionNameIfEmpty(concurrentSessionId, "Automatic title"),
    handlers["sessions.rename"]({ id: concurrentSessionId, name: "Concurrent manual title" }),
  ]);
  assert.equal(SessionManager.open(concurrentPath).getSessionName(), "Concurrent manual title");
});

test("channel initialization failure is reported without an unhandled rejection", async () => {
  const { initializeChannels } = await loadHandlersModule();
  const reports = [];
  initializeChannels(
    {
      async initialize() {
        throw new Error("media init failed?token=sensitive-token");
      },
    },
    (message) => reports.push(message),
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(reports, ["media init failed?token=[REDACTED]"]);
});

test("credential mutation failures distinguish committed state from an unverified mutation", async () => {
  const { credentialMutationFailure } = await loadHandlersModule();
  const synchronizationError = new CredentialSynchronizationError("test-provider", "setRuntimeApiKey", undefined, {
    cause: new Error("secret upstream detail"),
  });

  const committed = await credentialMutationFailure(
    {
      async listCredentials() {
        return [{ providerId: "test-provider", type: "api_key" }];
      },
      async refresh() {
        throw new Error("secret retry detail");
      },
    },
    "test-provider",
    { present: true, type: "api_key" },
    synchronizationError,
  );
  assert.deepEqual(committed, {
    ok: true,
    synchronized: false,
    warning: {
      code: "MODEL_SYNC_FAILED",
      message: "Credentials were updated, but the local model state could not be refreshed. Retry model refresh.",
    },
  });
  assert.doesNotMatch(JSON.stringify(committed), /secret/);

  await assert.rejects(
    credentialMutationFailure(
      {
        async listCredentials() {
          return [];
        },
        async refresh() {
          throw new Error("must not refresh");
        },
      },
      "test-provider",
      { present: true, type: "api_key" },
      synchronizationError,
    ),
    (error) => error?.code === "INTERNAL" && !String(error?.message).includes("secret"),
  );
});

test("model list projection isolates provider availability failures and keeps the last known state", async () => {
  const { projectModelsList } = await loadHandlersModule();
  const goodModel = { id: "fresh", name: "Fresh model", provider: "good", reasoning: false };
  const cachedModel = { id: "cached", name: "Cached model", provider: "broken", reasoning: false };
  const result = await projectModelsList(
    {
      getProviders() {
        return [{ id: "good" }, { id: "broken" }];
      },
      getAvailableSnapshot() {
        return [cachedModel];
      },
      async getAvailable(providerId) {
        if (providerId === "good") return [goodModel];
        throw new Error("secret provider failure detail");
      },
    },
    {
      getEnabledModels() {
        return undefined;
      },
      getDefaultProvider() {
        return undefined;
      },
      getDefaultModel() {
        return undefined;
      },
    },
    { source: "network", refreshed: true, aborted: false, warnings: [] },
  );

  assert.deepEqual(result.models.map((model) => `${model.provider}/${model.id}`).sort(), [
    "broken/cached",
    "good/fresh",
  ]);
  assert.deepEqual(result.catalog.warnings, [
    {
      provider: "broken",
      code: "PROVIDER_AVAILABILITY_FAILED",
      message: "Unable to check broken model availability; the last known state remains available.",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /secret provider failure detail/);
});

test("model projection retains an unavailable default reference instead of authorizing a replacement implicitly", async () => {
  const { projectModelsList } = await loadHandlersModule();
  const model = { id: "other", name: "Other", provider: "other", reasoning: false };
  const result = await projectModelsList(
    { getProviders: () => [{ id: "other" }], getAvailableSnapshot: () => [model], getAvailable: async () => [model] },
    {
      getEnabledModels: () => undefined,
      getDefaultProvider: () => "azure-openai-responses",
      getDefaultModel: () => "legacy",
    },
    { source: "cache", refreshed: false, aborted: false, warnings: [] },
  );
  assert.deepEqual(result.defaultModel, { provider: "azure-openai-responses", modelId: "legacy" });
  assert.deepEqual(
    result.models.map((model) => model.provider),
    ["other"],
  );
});

test("automatic titles stay local when the selected provider/model cannot be resolved", async () => {
  const { generateSessionTitleWithFallback } = await loadHandlersModule();
  let requests = 0,
    fallthrough = 0;
  const title = await generateSessionTitleWithFallback(
    async () => ({
      modelRuntime: {
        getModel: () => undefined,
        getAvailableSnapshot() {
          fallthrough++;
          return [{ provider: "other", id: "other" }];
        },
        hasConfiguredAuth: () => true,
        completeSimple: async () => {
          requests++;
          return { content: [{ type: "text", text: "OTHER_PROVIDER_TITLE" }] };
        },
      },
      settingsManager: { getDefaultProvider: () => "azure-openai-responses", getDefaultModel: () => "legacy" },
    }),
    "Keep this message local",
    "azure-openai-responses",
    "legacy",
  );
  assert.equal(requests, 0);
  assert.equal(fallthrough, 0);
  assert.notEqual(title, "OTHER_PROVIDER_TITLE");
});

test("file, git, worktree, skill, plugin, and system handlers return contract-shaped results", async (t) => {
  const base = mkdtempSync(path.join(tmpdir(), "pi-handler-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = path.join(base, "project");
  mkdirSync(path.join(project, "nested"), { recursive: true });
  const textFile = path.join(project, "hello.txt");
  writeFileSync(textFile, "hello handler tests\n");
  const outsideFile = path.join(base, "outside.txt");
  writeFileSync(outsideFile, "must not become an allowed root\n");

  const { handlers } = await captureHandlers();
  assert.deepEqual(await handlers["system.allowRoot"]({ path: project }), { ok: true });
  assert.deepEqual(await handlers["system.validateCwd"]({ path: project }), { ok: true, path: project });
  assert.deepEqual(await handlers["system.validateCwd"]({ path: outsideFile }), {
    ok: false,
    reason: "not-directory",
    error: "Not a directory",
  });
  assert.equal((await handlers["system.validateCwd"]({ path: path.join(base, "missing") })).reason, "not-found");
  await assert.rejects(
    handlers["system.allowRoot"]({ path: outsideFile }),
    (error) => error.code === "BAD_REQUEST" && /Not a directory/.test(error.message),
  );
  await assert.rejects(
    handlers["system.allowRoot"]({ path: path.join(base, "missing") }),
    (error) => error.code === "BAD_REQUEST" && /Directory does not exist/.test(error.message),
  );

  const listed = await handlers["files.list"]({ path: project });
  assert.equal(
    listed.entries.some((entry) => entry.name === "hello.txt" && entry.type === "file"),
    true,
  );

  const read = await handlers["files.read"]({ path: textFile });
  assert.equal(read.encoding, "utf8");
  assert.equal(read.content, "hello handler tests\n");

  const downloaded = await handlers["files.download"]({ path: textFile });
  assert.equal(Buffer.from(downloaded.base64, "base64").toString("utf8"), "hello handler tests\n");
  assert.equal(downloaded.size, Buffer.byteLength("hello handler tests\n"));

  const oversizedFile = path.join(project, "oversized.bin");
  writeFileSync(oversizedFile, "");
  truncateSync(oversizedFile, 50 * 1024 * 1024 + 1);
  await assert.rejects(
    handlers["files.download"]({ path: oversizedFile }),
    (error) =>
      error.code === "RESULT_TOO_LARGE" &&
      error.detail?.size === 50 * 1024 * 1024 + 1 &&
      error.detail?.maxBytes === 50 * 1024 * 1024,
  );

  const meta = await handlers["files.meta"]({ path: textFile });
  assert.equal(meta.language, "text");
  assert.equal(meta.mime, "text/plain");

  const preview = await handlers["files.preview"]({ path: textFile });
  assert.equal(preview.kind, "text");
  assert.equal(preview.content, "hello handler tests\n");

  const index = await handlers["files.index"]({ root: project, query: "hello" });
  assert.equal(Array.isArray(index.files), true);
  assert.equal(index.files.includes("hello.txt"), true);
  await assert.rejects(
    handlers["files.index"]({ root: project, query: "../outside" }),
    (error) => error.code === "BAD_REQUEST" && /Parent traversal/.test(error.message),
  );

  let deepDirectory = project;
  for (let depth = 0; depth < 9; depth += 1) {
    deepDirectory = path.join(deepDirectory, `depth-${depth}`);
    mkdirSync(deepDirectory);
  }
  writeFileSync(path.join(deepDirectory, "beyond-depth.txt"), "too deep", "utf8");
  const directIndex = await handlers["files.index"]({ root: project });
  assert.equal(
    directIndex.matches.some(
      (entry) =>
        entry.path === "depth-0/depth-1/depth-2/depth-3/depth-4/depth-5/depth-6/depth-7/depth-8/beyond-depth.txt",
    ),
    false,
  );
  assert.equal(
    directIndex.matches.some((entry) => entry.path === "depth-0" && entry.isDir),
    true,
  );
  assert.equal(directIndex.truncated, false);

  const git = await handlers["git.status"]({ path: project });
  assert.equal(git.isGit, false);

  const worktrees = await handlers["worktrees.list"]({ projectRoot: project });
  assert.equal(Array.isArray(worktrees.worktrees), true);
  assert.equal(worktrees.projectRoot, project);

  const agentState = await handlers["agent.state"]({ sessionId: "missing-session" });
  assert.deepEqual(agentState, { running: false });

  const skills = await handlers["skills.list"]({ cwd: project });
  assert.equal(Array.isArray(skills.skills), true);

  const plugins = await handlers["plugins.list"]({ cwd: project });
  assert.equal(typeof plugins, "object");

  const running = await handlers["system.runningCount"]();
  assert.equal(running.count, running.sessionIds.length);

  await handlers["files.watchStart"]({ path: project });
  assert.deepEqual(await handlers["files.watchStop"]({ path: project }), { ok: true });
});

test("file routes retain canonical and exact-session-reference authorization after extraction", async (t) => {
  const base = mkdtempSync(path.join(tmpdir(), "pi-file-authority-"));
  let removeSession = async () => {};
  t.after(async () => {
    try {
      await removeSession();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  const project = path.join(base, "project"),
    outside = path.join(base, "outside");
  mkdirSync(project);
  mkdirSync(outside);
  const file = path.join(outside, "referenced.txt");
  writeFileSync(file, "reference-only fixture");
  const escape = path.join(project, "escape");
  symlinkSync(outside, escape, process.platform === "win32" ? "junction" : "dir");
  const { handlers } = await captureHandlers();
  await handlers["system.allowRoot"]({ path: project });
  for (const method of ["files.read", "files.preview", "files.meta", "files.download", "files.watchStart"]) {
    await assert.rejects(handlers[method]({ path: file }), (error) => error.code === "FORBIDDEN", method);
    await assert.rejects(
      handlers[method]({ path: path.join(escape, "referenced.txt") }),
      (error) => error.code === "FORBIDDEN",
      method,
    );
  }
  for (const [method, params] of [
    ["files.list", { path: outside }],
    ["files.index", { root: outside }],
    ["git.status", { path: outside }],
    ["worktrees.list", { projectRoot: outside }],
    ["worktrees.create", { projectRoot: outside, branch: "fixture" }],
    ["worktrees.remove", { path: outside }],
  ])
    await assert.rejects(handlers[method](params), (error) => error.code === "FORBIDDEN", method);

  const session = SessionManager.create(project, process.env.PI_CODING_AGENT_SESSION_DIR);
  session.appendMessage({ role: "user", content: "[" + file + "]", timestamp: Date.now() });
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Referenced fixture" }],
    api: "openai-completions",
    provider: "fixture",
    model: "fixture",
    stopReason: "stop",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const sourceSessionId = session.getSessionId();
  removeSession = () => handlers["sessions.delete"]({ id: sourceSessionId });
  assert.equal((await handlers["files.read"]({ path: file, sourceSessionId })).content, "reference-only fixture");
  assert.equal((await handlers["files.preview"]({ path: file, sourceSessionId })).content, "reference-only fixture");
  assert.equal(
    (await handlers["files.meta"]({ path: file, sourceSessionId })).size,
    Buffer.byteLength("reference-only fixture"),
  );
  assert.equal(
    Buffer.from((await handlers["files.download"]({ path: file, sourceSessionId })).base64, "base64").toString(),
    "reference-only fixture",
  );
  await handlers["files.watchStart"]({ path: file, sourceSessionId });
  await handlers["files.watchStop"]({ path: file });
  await assert.rejects(
    handlers["files.read"]({ path: file, sourceSessionId: "not-a-session" }),
    (error) => error.code === "FORBIDDEN",
  );
  await assert.rejects(
    handlers["files.list"]({ path: outside, sourceSessionId }),
    (error) => error.code === "FORBIDDEN",
  );
});

test("execution RPC validates budgets, exports original history and removes owned content with the session", async () => {
  const { handlers } = await captureHandlers();
  const { ExecutionLogStore } = await loadHandlersModule();
  for (const query of [{ limit: NaN }, { limit: 201 }, { maxContentBytes: -1 }, { includeContent: "yes" }])
    await assert.rejects(
      handlers["sessions.executions"]({ id: "missing", ...query }),
      (error) => error.code === "BAD_REQUEST",
    );
  const manager = SessionManager.create(isolatedAgentDirectory, process.env.PI_CODING_AGENT_SESSION_DIR);
  manager.appendMessage({ role: "user", content: "Original history fixture", timestamp: Date.now() });
  const id = manager.getSessionId(),
    store = new ExecutionLogStore(id);
  const result = await store.payload({ text: "RPC_ORIGINAL_" + "x".repeat(64 * 1024) });
  await store.append({
    executionId: "rpc-fixture",
    runId: "run",
    toolCallId: "call",
    rootToolCallId: "call",
    anchorEntryId: manager.getLeafId(),
    source: "local",
    toolName: "fixture",
    status: "succeeded",
    requestedAt: 1,
    result,
  });
  const page = await handlers["sessions.executions"]({ id, includeContent: true });
  assert.match(page.records[0].result.value.text, /^RPC_ORIGINAL_/);
  const content = await handlers["sessions.executionContent"]({ id, hash: result.ref.hash });
  assert.equal(content.value.text, page.records[0].result.value.text);
  await assert.rejects(
    handlers["sessions.executionContent"]({ id, hash: result.ref.hash, maxBytes: NaN }),
    (error) => error.code === "BAD_REQUEST",
  );
  const bundle = JSON.parse((await handlers["sessions.export"]({ id, format: "bundle" })).content);
  assert.match(bundle.sessionJsonl, /Original history fixture/);
  assert.equal(bundle.executionHistory.content[result.ref.hash].text, content.value.text);
  await handlers["sessions.delete"]({ id });
  assert.equal(existsSync(manager.getSessionFile()), false);
  assert.deepEqual((await store.readLatest()).records, []);
  await assert.rejects(store.readContent(result.ref.hash, 131072), /ENOENT/);
});

test("session, model configuration, and auth handlers isolate state and preserve error codes", async () => {
  const { handlers } = await captureHandlers();

  const sessions = await handlers["sessions.list"]();
  assert.deepEqual(sessions.sessions, []);
  assert.deepEqual(sessions.runningSessionIds, []);

  await assert.rejects(handlers["sessions.get"]({ id: "missing" }), (error) => error.code === "NOT_FOUND");
  await assert.rejects(handlers["agent.command"]({ sessionId: "missing", command: { type: "abort" } }), (error) =>
    ["NOT_FOUND", "BAD_REQUEST"].includes(error.code),
  );

  const initialModels = await handlers["modelsConfig.get"]();
  assert.deepEqual(initialModels.config, { providers: {} });
  assert.equal(initialModels.version, "missing");
  await assert.rejects(handlers["modelsConfig.set"]({}), (error) => error.code === "BAD_REQUEST");
  await assert.rejects(
    handlers["modelsConfig.set"]({ config: { providers: {} } }),
    (error) => error.code === "BAD_REQUEST",
  );
  const firstSave = await handlers["modelsConfig.set"]({
    config: { providers: {} },
    expectedVersion: initialModels.version,
  });
  assert.equal(firstSave.ok, true);
  assert.match(firstSave.version, /^sha256:/);

  const v087Config = {
    providers: {
      custom: {
        api: "openai-completions",
        baseUrl: "https://fixture.invalid/v1",
        headers: { Authorization: "Bearer test", "X-Remove-Me": null },
        models: [
          {
            id: "model-one",
            inputLimits: { maxRequestBytes: 4_000_000, images: { maxPerMessage: 4, maxPerRequest: 8 } },
            promptCache: { short: 300, long: 3600 },
            samplingParams: { temperature: 0.2, thinking_token_budget: 1024 },
            compat: { supportsStrictMode: false, supportsMidConvoSystemMessages: true },
            futureField: { preserved: true },
          },
        ],
      },
    },
    modelOverrides: {
      "openai/gpt-6-sol": { inputLimits: { maxRequestBytes: 2_000_000 }, promptCache: { long: 3600 } },
    },
    futureTopLevel: "preserved",
  };
  const editorOne = await handlers["modelsConfig.get"]();
  const editorTwo = await handlers["modelsConfig.get"]();
  await assert.rejects(
    handlers["modelsConfig.set"]({ config: v087Config, expectedVersion: editorOne.version }),
    (error) => error.code === "BAD_REQUEST" && error.detail.issues.some((issue) => issue.path.endsWith("/X-Remove-Me")),
  );
  assert.deepEqual(
    await handlers["modelsConfig.get"](),
    editorOne,
    "invalid legacy null headers must not overwrite configuration",
  );
  delete v087Config.providers.custom.headers["X-Remove-Me"];
  const winningSave = await handlers["modelsConfig.set"]({
    config: {
      ...v087Config,
      providers: {
        ...v087Config.providers,
        custom: {
          ...v087Config.providers.custom,
          headers: { ...v087Config.providers.custom.headers, "X-Remove-Me": undefined },
        },
      },
    },
    expectedVersion: editorOne.version,
  });
  assert.equal(winningSave.ok, true);
  assert.notEqual(winningSave.version, editorOne.version);
  await assert.rejects(
    handlers["modelsConfig.set"]({
      config: { providers: { stale: { api: "openai-completions" } } },
      expectedVersion: editorTwo.version,
    }),
    (error) =>
      error.code === "CONFLICT" &&
      error.detail.expectedVersion === editorTwo.version &&
      error.detail.currentVersion === winningSave.version,
  );
  const winningSnapshot = await handlers["modelsConfig.get"]();
  assert.deepEqual(winningSnapshot.config, v087Config);
  assert.equal(winningSnapshot.version, winningSave.version);

  const models = await handlers["models.list"]({ cwd: root });
  assert.equal(models.catalog.source, "offline");
  const refreshedModels = await handlers["models.refresh"]({ cwd: root, requestId: "offline-test" });
  assert.equal(refreshedModels.catalog.source, "offline");
  assert.deepEqual(await handlers["models.refreshCancel"]({ requestId: "offline-test" }), {
    ok: true,
    cancelled: false,
  });

  const invalidModelTest = await handlers["modelsConfig.test"]({});
  assert.deepEqual(invalidModelTest, { ok: false, error: "providerName is required" });

  const oauthProviders = await handlers["auth.providers"]();
  assert.equal(Array.isArray(oauthProviders.providers), true);
  const allProviders = await handlers["auth.allProviders"]();
  assert.equal(Array.isArray(allProviders.providers), true);

  assert.deepEqual(await handlers["auth.setApiKey"]({ provider: "openai", key: "secret" }), {
    ok: true,
    synchronized: true,
  });
  const preferences = await handlers["models.preferences.get"]({ cwd: root });
  assert.equal(Array.isArray(preferences.models), true);
  assert.equal(preferences.enabledModels, null);
  await assert.rejects(
    handlers["models.preferences.set"]({ cwd: root, enabledModels: [] }),
    (error) => error.code === "BAD_REQUEST",
  );
  const selectedModel = preferences.models.find((model) => model.provider === "openai");
  assert.ok(selectedModel, "setting an OpenAI credential should expose OpenAI models");
  const selectedReference = `${selectedModel.provider}/${selectedModel.id}`;
  const updatedPreferences = await handlers["models.preferences.set"]({
    cwd: root,
    enabledModels: [`${selectedReference}:high`, selectedReference],
  });
  assert.deepEqual(updatedPreferences.enabledModels, [selectedReference]);
  const filteredModels = await handlers["models.list"]({ cwd: root });
  assert.deepEqual(
    filteredModels.models.map((model) => `${model.provider}/${model.id}`),
    [selectedReference],
  );
  const resetPreferences = await handlers["models.preferences.set"]({ cwd: root, enabledModels: null });
  assert.equal(resetPreferences.enabledModels, null);
  await assert.rejects(
    handlers["auth.setApiKey"]({ provider: "amazon-bedrock", key: "not-a-bearer-token" }),
    (error) => error.code === "BAD_REQUEST" && /interactive, multi-field/.test(error.message),
  );
  assert.deepEqual(await handlers["auth.deleteApiKey"]({ provider: "openai" }), {
    ok: true,
    synchronized: true,
  });
  assert.deepEqual(await handlers["auth.logout"]({ provider: "openai" }), { ok: true, synchronized: true });
  assert.deepEqual(await handlers["auth.loginCancel"]({ provider: "handler-test" }), { ok: true });
  await assert.rejects(
    handlers["auth.loginSubmit"]({ provider: "one", token: "two-token", code: "code" }),
    (error) => error.code === "NOT_FOUND",
  );

  const modelsPath = path.join(isolatedAgentDirectory, "models.json");
  writeFileSync(modelsPath, "{broken json", "utf8");
  await assert.rejects(handlers["modelsConfig.get"](), (error) => error.code === "PARSE_ERROR");
  assert.equal(readFileSync(modelsPath, "utf8"), "{broken json");
});

test("sessions.get returns the contract shape without rescanning known session paths", async (t) => {
  const sessionDirectory = path.join(process.env.PI_CODING_AGENT_SESSION_DIR, "contract-fixture");
  mkdirSync(sessionDirectory, { recursive: true });
  const sessionId = "contract-session";
  const sessionPath = path.join(sessionDirectory, `2026-08-06T00-00-00-000Z_${sessionId}.jsonl`);
  const entries = [
    {
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-08-06T00:00:00.000Z",
      cwd: root,
    },
    {
      type: "message",
      id: "user-one",
      parentId: null,
      timestamp: "2026-08-06T00:00:01.000Z",
      message: { role: "user", content: "hello", timestamp: 1_786_060_801_000 },
    },
    {
      type: "message",
      id: "assistant-one",
      parentId: "user-one",
      timestamp: "2026-08-06T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hi" }],
        api: "test",
        provider: "test",
        model: "test",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
        stopReason: "stop",
        timestamp: 1_786_060_802_000,
      },
    },
    {
      type: "message",
      id: "user-two",
      parentId: "assistant-one",
      timestamp: "2026-08-06T00:00:03.000Z",
      message: { role: "user", content: "second", timestamp: 1_786_060_803_000 },
    },
    {
      type: "message",
      id: "assistant-two",
      parentId: "user-two",
      timestamp: "2026-08-06T00:00:04.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "second answer" }],
        api: "test",
        provider: "test",
        model: "test",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
        stopReason: "stop",
        timestamp: 1_786_060_804_000,
      },
    },
  ];
  writeFileSync(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");

  const { handlers } = await captureHandlers();
  const listed = await handlers["sessions.list"]();
  assert.equal(
    listed.sessions.some((session) => session.id === sessionId),
    true,
  );
  const filtered = await handlers["sessions.list"]({ cwd: path.join(root, ".") });
  assert.equal(
    filtered.sessions.some((session) => session.id === sessionId),
    true,
  );
  const excluded = await handlers["sessions.list"]({ cwd: isolatedAgentDirectory });
  assert.equal(
    excluded.sessions.some((session) => session.id === sessionId),
    false,
  );
  await assert.rejects(handlers["sessions.list"]({ cwd: "relative/project" }), (error) => error.code === "BAD_REQUEST");

  const originalListAll = SessionManager.listAll;
  SessionManager.listAll = async () => {
    throw new Error("global scan must not run");
  };
  t.after(() => {
    SessionManager.listAll = originalListAll;
  });

  const detail = await handlers["sessions.get"]({ id: sessionId });
  assert.deepEqual(Object.keys(detail).sort(), ["context", "filePath", "info", "leafId", "sessionId", "stats", "tree"]);
  assert.equal(detail.sessionId, sessionId);
  assert.equal(detail.filePath, sessionPath);
  assert.equal(detail.info.id, sessionId);
  assert.equal(detail.info.messageCount, 4);
  assert.equal(detail.info.firstMessage, "hello");
  assert.equal(detail.stats.totalMessages, 4);
  assert.equal(detail.stats.cost, 0);
  assert.deepEqual(detail.context.entryIds, ["user-one", "assistant-one", "user-two", "assistant-two"]);
  assert.equal(detail.context.messages.length, 4);
  const { setDesktopSessionToolNames } = await loadHandlersModule();
  setDesktopSessionToolNames(sessionId, []);
  const restoredSelection = await handlers["sessions.get"]({ id: sessionId, includeState: true });
  assert.deepEqual(restoredSelection.toolNames, []);
  assert.equal(restoredSelection.agentState.running, false);

  const paged = await handlers["sessions.get"]({ id: sessionId, historyWindow: { maxTurns: 1, maxBytes: 64 * 1024 } });
  assert.deepEqual(paged.context.entryIds, ["user-two", "assistant-two"]);
  assert.equal(paged.context.truncatedBefore, true);
  const older = await handlers["sessions.contextPage"]({ id: sessionId, cursor: paged.context.previousCursor });
  assert.deepEqual(older.context.entryIds, ["user-one", "assistant-one"]);
  const cursorPayload = JSON.parse(Buffer.from(paged.context.previousCursor, "base64url").toString("utf8"));
  const staleCursor = Buffer.from(
    JSON.stringify({ ...cursorPayload, historyRevision: "stale-revision" }),
    "utf8",
  ).toString("base64url");
  await assert.rejects(
    handlers["sessions.contextPage"]({ id: sessionId, cursor: staleCursor }),
    (error) => error.code === "STALE_CURSOR",
  );
  await assert.rejects(
    handlers["sessions.contextPage"]({ id: sessionId, cursor: "invalid" }),
    (error) => error.code === "BAD_REQUEST",
  );
  assert.deepEqual(await handlers["sessions.entryContent"]({ id: sessionId, entryId: "assistant-two" }), {
    content: { type: "text", text: "second answer" },
    deferredContent: {
      entryId: "assistant-two",
      blockIndex: 0,
      originalBytes: Buffer.byteLength(JSON.stringify({ type: "text", text: "second answer" }), "utf8"),
      contentType: "text",
    },
  });
  await assert.rejects(
    handlers["sessions.entryContent"]({ id: sessionId, entryId: "another-session-entry", blockIndex: 0 }),
    (error) => error.code === "NOT_FOUND",
  );
});

function writeOversizedHistoryFixture(sessionId, includeNewerTurn = true) {
  const entries = [];
  const timestamp = "2026-08-06T00:00:00.000Z";
  const append = (message) => {
    entries.push({
      type: "message",
      id: `entry-${entries.length}`,
      parentId: entries.at(-1)?.id ?? null,
      timestamp,
      message: { ...message, timestamp: Date.parse(timestamp) + entries.length },
    });
  };
  const assistant = (content, stopReason = "stop") =>
    append({
      role: "assistant",
      content,
      api: "test",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
      stopReason,
    });
  for (const [turn, count] of [17, 17, 18].entries()) {
    append({ role: "user", content: `older turn ${turn}` });
    for (let index = 1; index < count; index += 1) {
      assistant([{ type: "text", text: `older answer ${turn}-${index}` }]);
    }
  }
  const oversizedStart = entries.length;
  append({ role: "user", content: "run a long task" });
  for (let index = 0; index < 100; index += 1) {
    const calls = Array.from({ length: index < 75 ? 3 : 2 }, (_, callIndex) => ({
      type: "toolCall",
      id: `call-${index}-${callIndex}`,
      name: "read",
      arguments: { path: `fixture-${index}-${callIndex}.txt` },
    }));
    // One block exceeds the standard preview threshold, so a split page still defers content.
    assistant([{ type: "text", text: "a".repeat(index === 90 ? 200 * 1024 : 8192) }, ...calls], "toolUse");
    for (const call of calls) {
      append({
        role: "toolResult",
        toolCallId: call.id,
        toolName: "read",
        // These 275 blocks alone exceed 1 MiB and are too small for aggressive deferral.
        content: [{ type: "text", text: "r".repeat(4096) }],
        isError: false,
      });
    }
  }
  const oversizedEnd = entries.length;
  if (includeNewerTurn) {
    append({ role: "user", content: "latest small turn" });
    assistant([{ type: "text", text: "done" }]);
  }
  const directory = path.join(process.env.PI_CODING_AGENT_SESSION_DIR, sessionId);
  mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, `${sessionId}.jsonl`);
  const header = { type: "session", version: 3, id: sessionId, timestamp, cwd: root };
  writeFileSync(filePath, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
  return { entries, filePath, oversizedStart, oversizedEnd };
}

test("sessions.get restores a bounded tail of a turn that remains over 1 MiB after previews", async (t) => {
  const { handlers } = await captureHandlers();
  for (const includeNewerTurn of [true, false]) {
    await t.test(includeNewerTurn ? "followed by a small turn" : "as the newest turn", async () => {
      const id = `oversized-initial-${includeNewerTurn}`;
      const { entries, filePath, oversizedStart, oversizedEnd } = writeOversizedHistoryFixture(id, includeNewerTurn);
      const source = readFileSync(filePath, "utf8");
      const maxBytes = 1024 * 1024;
      const listed = await handlers["sessions.list"]();
      assert.equal(listed.sessions.find((session) => session.id === id).messageCount, entries.length);
      const { context, info } = await handlers["sessions.get"]({ id, historyWindow: { maxTurns: 20, maxBytes } });
      assert.equal(info.messageCount, entries.length);
      assert.equal(context.totalMessages, entries.length);
      assert.equal(context.loadedMessages, context.messages.length);
      assert.ok(context.loadedMessages > (includeNewerTurn ? 2 : 0));
      assert.ok(context.loadedMessages < entries.length);
      assert.ok(Buffer.byteLength(JSON.stringify(context)) <= maxBytes);
      assert.equal(context.truncatedBefore, true);
      assert.ok(context.previousCursor);
      const firstIndex = entries.findIndex((entry) => entry.id === context.entryIds[0]);
      assert.ok(firstIndex > oversizedStart && firstIndex < oversizedEnd);
      assert.deepEqual(
        context.entryIds,
        entries.slice(firstIndex).map((entry) => entry.id),
      );
      assert.equal(readFileSync(filePath, "utf8"), source);
    });
  }
});

test("sessions.contextPage crosses an oversized turn and recovers every earlier message", async () => {
  const { handlers } = await captureHandlers();
  const id = "oversized-history-pages";
  const { entries, filePath } = writeOversizedHistoryFixture(id);
  const source = readFileSync(filePath, "utf8");
  const maxBytes = 1024 * 1024;
  const full = await handlers["sessions.get"]({ id });
  const initial = await handlers["sessions.get"]({ id, historyWindow: { maxTurns: 1, maxBytes } });
  assert.equal(entries.length, 430);
  assert.deepEqual(initial.context.entryIds, full.context.entryIds.slice(-2));
  assert.ok(initial.context.previousCursor);
  const entryIds = [...initial.context.entryIds];
  const cursors = new Set();
  let cursor = initial.context.previousCursor;
  let endIndex = entries.length - entryIds.length;
  let restoredDeferredContent = false;
  while (cursor) {
    assert.equal(cursors.has(cursor), false, "history cursors must advance");
    cursors.add(cursor);
    const { context } = await handlers["sessions.contextPage"]({ id, cursor });
    assert.ok(context.loadedMessages > 0, "the oversized turn must not return an empty terminal page");
    assert.equal(context.loadedMessages, context.messages.length);
    assert.equal(context.totalMessages, entries.length);
    assert.ok(Buffer.byteLength(JSON.stringify(context)) <= maxBytes);
    assert.equal(context.truncatedBefore, Boolean(context.previousCursor));
    assert.deepEqual(context.entryIds, full.context.entryIds.slice(endIndex - context.loadedMessages, endIndex));
    endIndex -= context.loadedMessages;
    entryIds.unshift(...context.entryIds);
    const deferred = context.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block) => block.deferredContent)?.deferredContent;
    if (deferred && !restoredDeferredContent) {
      const { content } = await handlers["sessions.entryContent"]({
        id,
        entryId: deferred.entryId,
        blockIndex: deferred.blockIndex,
      });
      const originalMessage = full.context.messages[full.context.entryIds.indexOf(deferred.entryId)];
      assert.deepEqual(content, originalMessage.content[deferred.blockIndex]);
      restoredDeferredContent = true;
    }
    cursor = context.previousCursor;
  }
  assert.ok(cursors.size > 1, "split the oversized turn across multiple history requests");
  assert.equal(restoredDeferredContent, true);
  assert.equal(endIndex, 0);
  assert.deepEqual(entryIds, full.context.entryIds);
  assert.equal(readFileSync(filePath, "utf8"), source);
});

test("sessions.entryDetails returns omitted details from a history page", async () => {
  const { handlers } = await captureHandlers();
  const id = "deferred-details";
  const timestamp = "2026-08-06T00:00:00.000Z";
  const details = { diff: "d".repeat(200 * 1024) };
  const messages = [
    { role: "user", content: "edit", timestamp: 1 },
    {
      role: "toolResult",
      toolCallId: "call",
      toolName: "edit",
      content: [{ type: "text", text: "edited" }],
      details,
      isError: false,
      timestamp: 2,
    },
  ];
  const entries = messages.map((message, index) => ({
    type: "message",
    id: `entry-${index}`,
    parentId: index === 0 ? null : `entry-${index - 1}`,
    timestamp,
    message,
  }));
  const directory = path.join(process.env.PI_CODING_AGENT_SESSION_DIR, id);
  mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, `${id}.jsonl`);
  const header = { type: "session", version: 3, id, timestamp, cwd: root };
  writeFileSync(filePath, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
  const source = readFileSync(filePath, "utf8");

  const { context } = await handlers["sessions.get"]({ id, historyWindow: { maxTurns: 20 } });
  const deferred = context.messages[1].deferredDetails;
  assert.equal("details" in context.messages[1], false);
  assert.deepEqual(deferred, {
    entryId: "entry-1",
    originalBytes: Buffer.byteLength(JSON.stringify(details)),
    contentType: "details",
  });
  assert.deepEqual(await handlers["sessions.entryDetails"]({ id, entryId: deferred.entryId }), {
    details,
    deferredContent: deferred,
  });
  await assert.rejects(
    handlers["sessions.entryDetails"]({ id, entryId: "entry-0" }),
    (error) => error.code === "NOT_FOUND",
  );
  await assert.rejects(
    handlers["sessions.entryDetails"]({ id: "missing-session", entryId: "entry-1" }),
    (error) => error.code === "NOT_FOUND",
  );
  assert.equal(readFileSync(filePath, "utf8"), source);
});
