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

const currentRoutes = new WeakMap<ModelRuntime, () => AutoRoutingConfig>();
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

export type DesktopRouteState = { target: ModelReference; reason: string; retryFrom?: ModelReference };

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
    const strong = model.provider === config.strong?.provider && model.id === config.strong?.modelId;
    return {
      model,
      thinkingLevel: (strong ? config.strongThinking : config.fastThinking) as ModelRoute["thinkingLevel"],
      state: { target: { provider: model.provider, modelId: model.id }, reason, ...(retryFrom ? { retryFrom } : {}) },
    };
  };
  if (request.reason === "retry" && request.failed && config.retryFallback) {
    const failed = request.failed.model;
    const wasStrong = failed.provider === config.strong?.provider && failed.id === config.strong?.modelId;
    return choose(wasStrong ? config.fast : config.strong, "retry", { provider: failed.provider, modelId: failed.id });
  }
  const sticky = request.failed ?? request.previous;
  if (request.reason !== "user" && sticky) {
    const model = physical({ provider: sticky.model.provider, modelId: sticky.model.id });
    return { model, thinkingLevel: sticky.thinkingLevel ?? request.thinkingLevel, state: request.state };
  }
  if (request.reason === "direct") return choose(config.strong, "summary");
  if (request.reason !== "user") return choose(request.state?.target, "continuation");
  // A new user turn must have both configured targets before paying for classification.
  physical(config.fast);
  physical(config.strong);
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
  let result: ClassifierResult;
  try {
    const user = request.messages.findLast((message) => message.role === "user");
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
