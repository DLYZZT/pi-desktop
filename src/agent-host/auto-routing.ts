import { RpcError } from "../contract/types";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Usage, ClassifierResult } from "@earendil-works/pi-ai";
import type { InlineExtension, ModelRouteRequest, ExtensionContext, ModelRoute } from "@earendil-works/pi-coding-agent";
import type { AutoRoutingConfig, ModelReference } from "../contract/model-settings";
import { AUTO_ROUTING_MODEL, AUTO_ROUTING_PROVIDER } from "../contract/model-settings";
import { THINKING_LEVELS } from "../shared/thinking-levels";
import { getModelConfigRevision } from "./model-config-revision";
import { readRoutingSettings } from "./model-settings-store";
import { migrateRoutingSettings, readProviderRenames } from "./provider-renames";
import { radiusSelectionError, retiredRadiusSelection, radiusReplacement } from "./radius-retirement";
import { assertImageTargets } from "./image-input";
import type { AgentSessionLike } from "../shared/pi-types";

const currentRoutes = new WeakMap<AgentSessionLike["modelRuntime"], () => AutoRoutingConfig>();

/** Run before prompt(), while a rejection can still leave the user's draft intact. */
export function checkImageSubmission({ model, modelRuntime }: Pick<AgentSessionLike, "model" | "modelRuntime">) {
  if (model?.provider !== AUTO_ROUTING_PROVIDER || model.id !== AUTO_ROUTING_MODEL) {
    assertImageTargets(model);
    return;
  }
  const config = currentRoutes.get(modelRuntime)?.();
  const resolve = (ref?: ModelReference) => ref && modelRuntime.getModel(ref.provider, ref.modelId);
  assertImageTargets(resolve(config?.fast), resolve(config?.strong));
}

export function missingRoute(runtime: ModelRuntime) {
  const config = currentRoutes.get(runtime)?.();
  if (!config?.enabled) return false;
  const available = runtime.getAvailableSnapshot();
  if (
    [config.fast, config.strong].some(
      (ref) =>
        !ref || !available.some((m) => m.api !== "pi-virtual" && ref.provider === m.provider && ref.modelId === m.id),
    )
  )
    return true;
  return (
    config.strategy === "classifier" &&
    (!config.classifier ||
      !runtime.getModelOfType("classifier", config.classifier.provider, config.classifier.modelId) ||
      !runtime.hasConfiguredAuth(config.classifier.provider))
  );
}

type UsageRecorder = (provider: string, model: string, usage: Usage) => void;

export type DesktopRouteState = {
  target: ModelReference;
  reason: string;
  retryFrom?: ModelReference;
  hasImages?: true;
};

// Pi converts custom messages (including nextTurn attachment notes) to user
// messages. Keep the same turn boundary Pi uses before that conversion.
function currentUserMessages(messages: ModelRouteRequest["messages"] = []) {
  const lastReply = messages.findLastIndex((message) => message.role === "assistant");
  return messages.slice(lastReply + 1).filter((message) => message.role === "user");
}

export async function routeDesktopModel(
  config: AutoRoutingConfig,
  request: ModelRouteRequest<DesktopRouteState>,
  ctx: ExtensionContext,
  recordUsage: UsageRecorder,
): Promise<ModelRoute<DesktopRouteState>> {
  request.signal?.throwIfAborted();
  // Validate only the model that will actually execute a continuation. Re-resolve
  // it in case the provider was changed or removed while the tool was running.
  const available = ctx.modelRegistry.getAvailable?.();
  const users = request.reason === "user" || request.reason === "retry" ? currentUserMessages(request.messages) : [];
  // A retry can lose the original input after compaction. A new user turn
  // must never inherit the previous turn's image requirement.
  const needsImages =
    ((request.reason === "retry" || request.reason === "continuation") && request.state?.hasImages) ||
    users.some(({ content }) => Array.isArray(content) && content.some((block) => block.type === "image"));
  function physical(ref: ModelReference | undefined) {
    if (retiredRadiusSelection(ref, (p, id) => ctx.modelRegistry.find(p, id)))
      throw radiusSelectionError(!!ctx.modelRegistry.find("radius", radiusReplacement), true);
    const model = ref && ctx.modelRegistry.find(ref.provider, ref.modelId);
    if (
      !model ||
      model.api === "pi-virtual" ||
      (available && !available.some((m) => m.provider === model.provider && m.id === model.id))
    )
      throw new RpcError({
        code: "MODEL_SELECTION_REQUIRED",
        message: "MODEL_SELECTION_REQUIRED: Auto requires an available physical model. Review Auto routing settings.",
      });
    return model;
  }
  const choose = (
    reference: ModelReference | undefined,
    reason: string,
    retryFrom?: ModelReference,
  ): ModelRoute<DesktopRouteState> => {
    const model = physical(reference);
    if (needsImages) assertImageTargets(model);
    const strong = model.provider === config.strong?.provider && model.id === config.strong?.modelId;
    return {
      model,
      thinkingLevel: (strong ? config.strongThinking : config.fastThinking) as ModelRoute["thinkingLevel"],
      state: {
        target: { provider: model.provider, modelId: model.id },
        reason,
        ...(retryFrom ? { retryFrom } : {}),
        ...(needsImages ? { hasImages: true } : {}),
      },
    };
  };
  if (request.reason === "retry" && request.failed && config.retryFallback) {
    const failed = request.failed.model;
    const wasStrong = failed.provider === config.strong?.provider && failed.id === config.strong?.modelId;
    const alternate = wasStrong ? config.fast : config.strong;
    // Let the SDK own the budget. Fall through to the failed model if the alternate lost vision.
    if (
      !needsImages ||
      (alternate && ctx.modelRegistry.find(alternate.provider, alternate.modelId)?.input?.includes("image"))
    )
      return choose(alternate, "retry", { provider: failed.provider, modelId: failed.id });
  }
  if (needsImages && request.reason === "retry" && !request.failed)
    throw new RpcError({
      code: "MODEL_SELECTION_REQUIRED",
      message: "Cannot safely retry an image request without its original model.",
    });
  const sticky = request.failed ?? request.previous;
  if (request.reason !== "user" && sticky) {
    const model = physical({ provider: sticky.model.provider, modelId: sticky.model.id });
    if (needsImages) assertImageTargets(model);
    return { model, thinkingLevel: sticky.thinkingLevel ?? request.thinkingLevel, state: request.state };
  }
  if (request.reason === "direct") return choose(config.strong, "summary");
  if (request.reason !== "user") return choose(request.state?.target, "continuation");
  // A new user turn must have both configured targets before paying for classification.
  const fast = physical(config.fast);
  const strong = physical(config.strong);
  if (needsImages) assertImageTargets(fast, strong);
  if (config.strategy === "thinking")
    return choose(["high", "xhigh", "max"].includes(request.thinkingLevel) ? config.strong : config.fast, "thinking");
  // Only a new classification consumes the decision model. Tool continuations,
  // direct calls and retries already have a physical route.
  const classifier =
    config.classifier &&
    ctx.modelRegistry.findOfType("classifier", config.classifier.provider, config.classifier.modelId);
  if (
    !classifier ||
    (ctx.modelRegistry.getAvailableOfType &&
      !(await ctx.modelRegistry.getAvailableOfType("classifier", classifier.provider, { signal: request.signal })).some(
        (model) => model.id === classifier.id,
      ))
  )
    throw new RpcError({
      code: "MODEL_SELECTION_REQUIRED",
      message:
        "MODEL_SELECTION_REQUIRED: Auto decision model is unavailable. Choose a decision model before continuing.",
    });
  // Only ambiguous inputs need the role-preserving projection. Never classify
  // an extension's instructions or attachment paths as the user's prompt.
  const lastInput =
    users.length > 1
      ? ctx.sessionManager
          .buildSessionProjection()
          .messages.findLast((m) => m.role === "user" || m.role === "assistant")
      : users[0];
  const user = lastInput?.role === "user" ? lastInput : undefined;
  let result: ClassifierResult;
  try {
    const text =
      typeof user?.content === "string"
        ? user.content
        : (user?.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n") ?? "");
    result = await ctx.modelRegistry.classify(
      classifier,
      {
        state: { prompt: text.slice(0, 32_000) },
        questions: {
          complexity: {
            type: "choice",
            instructions:
              "Classify the difficulty of the user's request. Choose complex for ambiguity, multi-file changes, architecture, or difficult debugging.",
            criteria: {
              simple: "Routine explanation or a small well-defined edit",
              complex: "Demanding analysis, planning, implementation, or debugging",
            },
          },
        },
      },
      { signal: request.signal, timeoutMs: 15_000, maxRetries: 0 },
    );
  } catch {
    request.signal?.throwIfAborted();
    return choose(config.strong, "classifier-error");
  }
  // Accounting failures are fatal: never hide a paid request whose usage could not be saved.
  if (result.usage) recordUsage(classifier.provider, classifier.id, result.usage);
  request.signal?.throwIfAborted();
  const answer = result.stopReason === "stop" ? result.answers.complexity : undefined;
  if (answer?.type !== "choice") return choose(config.strong, "classifier-error");
  const probability = answer.probabilities.complex;
  if (!Number.isFinite(probability) || probability < 0 || probability > 1)
    return choose(config.strong, "classifier-error");
  const complex = probability >= 0.5;
  return choose(complex ? config.strong : config.fast, complex ? "complex" : "simple");
}

export function createAutoRoutingExtension(
  agentDir: string,
  recordUsage: UsageRecorder = () => {
    throw new Error("Auto routing usage recorder is unavailable");
  },
  runtime?: ModelRuntime,
): InlineExtension {
  return {
    name: "pi-desktop:auto-routing",
    hidden: true,
    factory(pi) {
      const { config: loaded } = readRoutingSettings(agentDir);
      if (runtime) currentRoutes.delete(runtime);
      if (!loaded.enabled) return;
      const loadedAt = Date.now();
      let config = loaded;
      let revision = getModelConfigRevision();
      // A provider renamed after these resources loaded keeps routing to the same physical models.
      const current = () => {
        if (revision !== getModelConfigRevision()) {
          revision = getModelConfigRevision();
          const events = readProviderRenames(agentDir).filter((event) => event.at > loadedAt);
          config = migrateRoutingSettings(loaded, events);
        }
        return config;
      };
      if (runtime) currentRoutes.set(runtime, current);
      pi.registerVirtualModel<DesktopRouteState>({
        provider: AUTO_ROUTING_PROVIDER,
        id: AUTO_ROUTING_MODEL,
        name: "Auto",
        thinkingLevels: [...THINKING_LEVELS],
        route: (request, ctx) => routeDesktopModel(current(), request, ctx, recordUsage),
      });
    },
  };
}
