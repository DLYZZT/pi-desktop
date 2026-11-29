import { addAbortListener } from "node:events";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

type SessionAgent = AgentSession["agent"];
type StreamFunction = SessionAgent["streamFunction"];
type ResponseStream = Awaited<ReturnType<StreamFunction>>;
type RequestModel = Parameters<StreamFunction>[0];
type LifecycleExecutor = (signal: AbortSignal) => Promise<void>;

/** Resolves `expired` once `graceMs` have passed since `signal` aborted; dispose to stop watching. */
function abortGrace(signal: AbortSignal, graceMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expire!: () => void;
  const expired = new Promise<void>((resolve) => {
    expire = resolve;
  });
  // A dependent signal keeps one run's many requests from piling listeners onto the run signal.
  const listener = addAbortListener(AbortSignal.any([signal]), () => {
    timer = setTimeout(expire, graceMs);
  });
  return {
    expired,
    dispose() {
      listener[Symbol.dispose]();
      clearTimeout(timer);
    },
  };
}

function abortedEvent(model: RequestModel) {
  return {
    type: "error" as const,
    reason: "aborted" as const,
    error: {
      role: "assistant" as const,
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "aborted" as const,
      errorMessage: "Request was aborted",
      timestamp: Date.now(),
    },
  };
}

/**
 * End a response the provider keeps open after the abort. pi-ai streams complete on their first
 * error/done event and ignore everything pushed later, so the late response cannot reach the session.
 */
function closeAfterGrace(stream: ResponseStream, model: RequestModel, grace: ReturnType<typeof abortGrace>) {
  if (typeof stream?.result !== "function" || typeof stream.push !== "function") {
    grace.dispose();
    return stream;
  }
  void Promise.race([stream.result().then(() => false), grace.expired.then(() => true)]).then((expired) => {
    grace.dispose();
    if (!expired) return;
    stream.push(abortedEvent(model));
    stream.end();
  });
  return stream;
}

function withAbortGrace(streamFunction: StreamFunction, graceMs: number): StreamFunction {
  return (model, context, options) => {
    const response = streamFunction(model, context, options);
    const signal = options?.signal;
    if (!signal) return response;
    const grace = abortGrace(signal, graceMs);
    if (!(response instanceof Promise)) return closeAfterGrace(response, model, grace);
    // The adapter may also hang before it hands back a stream.
    const stream = response.then(
      (opened) => closeAfterGrace(opened, model, grace),
      (error: unknown) => {
        grace.dispose();
        throw error;
      },
    );
    return Promise.race([
      stream,
      grace.expired.then(() => {
        const aborted = createAssistantMessageEventStream();
        aborted.push(abortedEvent(model));
        aborted.end();
        return aborted;
      }),
    ]);
  };
}

/**
 * A provider adapter that ignores the abort signal keeps the run, and the "waiting for model" state,
 * alive until it answers (issue #67). Give each request of a stopped run `graceMs` to end on its own,
 * then finish it as aborted.
 *
 * The wrapper is visible only to the loop: Pi reads agent.streamFunction once, synchronously, when a
 * run starts, while other SDK paths (summaries, compaction, request auth) compare its identity and
 * must keep seeing the original function.
 */
export function installStreamCancellation(agent: SessionAgent, graceMs: number): void {
  const target = agent as unknown as { runWithLifecycle: (executor: LifecycleExecutor) => Promise<void> };
  const runWithLifecycle = target.runWithLifecycle.bind(agent);
  target.runWithLifecycle = (executor) =>
    runWithLifecycle((signal) => {
      const streamFunction = agent.streamFunction;
      agent.streamFunction = withAbortGrace(streamFunction, graceMs);
      try {
        return executor(signal);
      } finally {
        agent.streamFunction = streamFunction;
      }
    });
}
