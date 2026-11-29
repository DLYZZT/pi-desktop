import { addAbortListener } from "node:events";
import type { AgentSession, AgentToolResult } from "@earendil-works/pi-coding-agent";
import { installStreamCancellation } from "./session-stream-cancellation";

/** How a stop request is bounded (issue #67). Tests shorten these; production uses the defaults. */
export interface SessionStopTiming {
  /** How long the stop command waits for the turn to settle before answering; settlement then arrives as events. */
  readonly abortResponseMs: number;
  /** How long a stopped tool may keep cleaning up before its result is recorded as an unknown outcome. */
  readonly toolGraceMs: number;
  /** The same for calls made through ctx.executeTool(). Shorter than toolGraceMs so children record first. */
  readonly nestedToolGraceMs: number;
  /** How long a stopped model request may take to end before it is finished as aborted. */
  readonly modelGraceMs: number;
}

export const DEFAULT_SESSION_STOP_TIMING: SessionStopTiming = Object.freeze({
  abortResponseMs: 2_000,
  // Cancellation-aware Desktop tools finish bounded cleanup inside this window and keep their own
  // result: forced Windows PowerShell tree termination takes at most ~7s (taskkill 5s plus two 1s
  // exit waits) and Herdr terminals 2s. Only a tool that ignores cancellation is cut off.
  toolGraceMs: 10_000,
  nestedToolGraceMs: 8_000,
  // A provider honoring the abort signal ends its request within about 0.1s. Shorter than
  // abortResponseMs, so the stop command still answers after the run has settled.
  modelGraceMs: 1_500,
});
type SessionAgent = AgentSession["agent"];
type SessionTool = SessionAgent["state"]["tools"][number];
type PendingNestedTools = WeakMap<AbortSignal, Set<Promise<unknown>>>;

/**
 * Stop is a signal, not a wait for idle: the SDK's abort() resolves only once the whole run settles,
 * which a hung provider request or extension hook can postpone indefinitely (issue #67). Answer within
 * the budget; prompt_done/agent_settled report the settlement whenever it happens.
 */
export async function abortWithinBudget(aborting: Promise<void>, budgetMs: number, sessionId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"pending">((resolve) => {
    timer = setTimeout(resolve, budgetMs, "pending");
  });
  try {
    // A failure before the deadline still reaches the caller.
    if ((await Promise.race([aborting, deadline])) !== "pending") return;
  } finally {
    clearTimeout(timer);
  }
  console.warn(`[pi-desktop] session ${sessionId} is still stopping after ${budgetMs}ms`);
  aborting.catch((error: unknown) => {
    const name = error instanceof Error ? error.name : "UnknownError";
    console.warn(`[pi-desktop] session ${sessionId} stop failed after responding: ${name}`);
  });
}

function withCancellation(tool: SessionTool, graceMs: number, nestedTools?: PendingNestedTools): SessionTool {
  return {
    ...tool,
    async execute(id, args, signal, onUpdate) {
      if (!signal) return tool.execute(id, args, signal, onUpdate);
      if (signal.aborted) throw new Error("Operation aborted");

      let finishCancellation!: (result: AgentToolResult) => void;
      const cancelled = new Promise<AgentToolResult>((resolve) => {
        finishCancellation = resolve;
      });
      let deadline: ReturnType<typeof setTimeout> | undefined;
      // Use a dependent signal so parallel calls do not add listeners to the same signal.
      const listener = addAbortListener(AbortSignal.any([signal]), () => {
        deadline = setTimeout(() => {
          finishCancellation({
            content: [{ type: "text", text: "Operation aborted before the tool returned. Its outcome is unknown." }],
            details: { outcomeUnknown: true },
            isError: true,
          });
        }, graceMs);
      });
      try {
        const execute = async () => {
          try {
            return await tool.execute(id, args, signal, onUpdate);
          } finally {
            // An outer tool (such as codemode) can return before its nested calls settle.
            const pending = nestedTools?.get(signal);
            if (signal.aborted && pending?.size) await Promise.allSettled(pending);
          }
        };
        // The SDK owns progress and result events. Resolving this wrapper ends that execution,
        // even if the tool eventually reports more progress or rejects after the deadline.
        return await Promise.race([execute(), cancelled]);
      } finally {
        listener[Symbol.dispose]();
        clearTimeout(deadline);
      }
    },
  };
}

function trackNestedTools(
  runner: AgentSession["extensionRunner"],
  agent: SessionAgent,
  nestedTools: PendingNestedTools,
) {
  const createToolContext = runner.createToolContext.bind(runner);
  runner.createToolContext = (id, callerSignal) => {
    const context = createToolContext(id, callerSignal);
    const turnSignal = agent.signal;
    if (!callerSignal || !turnSignal) return context;

    const executeTool: typeof context.executeTool = async (name, args, options) => {
      if (callerSignal.aborted || turnSignal.aborted) {
        return {
          toolCall: { type: "toolCall", id: `${id}/0`, name, arguments: {} },
          result: { content: [{ type: "text", text: "Operation aborted" }], details: {} },
          isError: true,
        };
      }
      // A nested call can have its own deadline, but still belongs to the calling turn.
      const signal = options?.signal ? AbortSignal.any([callerSignal, options.signal]) : callerSignal;
      const execution = context.executeTool(name, args, { ...options, signal });
      const pending = nestedTools.get(turnSignal) ?? new Set<Promise<unknown>>();
      nestedTools.set(turnSignal, pending);
      pending.add(execution);
      try {
        return await execution;
      } finally {
        pending.delete(execution);
      }
    };
    // Keep the SDK's lazy context properties and replace only executeTool.
    return Object.defineProperties(
      {},
      {
        ...Object.getOwnPropertyDescriptors(context),
        executeTool: { value: executeTool },
      },
    ) as typeof context;
  };
}

export function installToolCancellation(
  session: AgentSession,
  timing: SessionStopTiming = DEFAULT_SESSION_STOP_TIMING,
): void {
  if (!(timing.nestedToolGraceMs < timing.toolGraceMs))
    throw new RangeError("Nested tool cancellation grace must be shorter than the tool grace");
  const { agent } = session;
  installStreamCancellation(agent, timing.modelGraceMs);
  const nestedTools: PendingNestedTools = new WeakMap();
  let currentRunner: AgentSession["extensionRunner"] | undefined;
  // Pi resolves ctx.executeTool() through this registry, outside prepareRequest. Give
  // nested calls time to finish recording their outcome before their parent stops waiting.
  const getCallableTools: (active?: Set<string>) => SessionTool[] = session["_getCallableTools"].bind(session);
  session["_getCallableTools"] = (active?: Set<string>) =>
    getCallableTools(active).map((tool) => withCancellation(tool, timing.nestedToolGraceMs));

  const prepareRequest = agent.prepareRequest;
  agent.prepareRequest = async (request, signal) => {
    if (session.extensionRunner !== currentRunner) {
      currentRunner = session.extensionRunner;
      trackNestedTools(currentRunner, agent, nestedTools);
    }
    const prepared = await prepareRequest?.call(agent, request, signal);
    const context = prepared?.context ?? request.context;
    if (!context.tools?.length) return prepared ?? undefined;
    // Pi rebuilds the loadout between requests, including after extension registration and reload.
    return {
      ...prepared,
      context: {
        ...context,
        tools: context.tools.map((tool) => withCancellation(tool, timing.toolGraceMs, nestedTools)),
      },
    };
  };

  const finishTurn = agent.finishTurn;
  agent.finishTurn = async (turn, signal) => {
    const decision = await finishTurn?.call(agent, turn, signal);
    // Let Pi persist tool results and dispatch its lifecycle events before the run settles.
    return signal?.aborted ? { action: "end" } : (decision ?? undefined);
  };
}
