import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ModelRuntime, ResolveModelScopeResult } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, SessionEntry } from "../shared/types";

// These helpers are shipped with the pinned SDK but are not root exports. Resolve from the
// actual SDK entry so development, nested packages and the packaged ASAR use the same code.
const requirePi = createRequire(import.meta.url);
function sdkModule(relativePath: string) {
  return requirePi(fileURLToPath(new URL(relativePath, import.meta.resolve("@earendil-works/pi-coding-agent"))));
}
type NativeProvider = Parameters<ModelRuntime["registerNativeProvider"]>[0];
export const { createLlamaProvider } = sdkModule("./extensions/llama/provider.js") as {
  createLlamaProvider(): { provider: NativeProvider };
};

type ChatModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;
export const { defaultModelPerProvider, resolveModelScopeFromModels } = sdkModule("./core/model-resolver.js") as {
  defaultModelPerProvider: Readonly<Record<string, string>>;
  resolveModelScopeFromModels(patterns: string[], models: readonly ChatModel[]): ResolveModelScopeResult;
};

type CachePrices = { getModel(provider: string, id: string): { cost: { cacheRead: number } } | undefined };
export const { collectCacheMisses, detectCacheMiss } = sdkModule("./core/cache-stats.js") as {
  collectCacheMisses(
    entries: SessionEntry[],
    prices: CachePrices,
  ): Map<AssistantMessage, { missedTokens: number; missedCost: number }>;
  /** `entries` must not contain `message`: Pi emits message_end before persisting it. */
  detectCacheMiss(
    entries: SessionEntry[],
    message: AssistantMessage,
    prices: CachePrices,
  ): { missedTokens: number; missedCost: number } | undefined;
};

/** The Desktop owns locking and atomic writes. Use Pi's credential value syntax and command cache. */
export const { resolveConfigValue, clearConfigValueCacheEntry } = sdkModule("./core/resolve-config-value.js") as {
  resolveConfigValue(config: string, env?: Record<string, string>): string | undefined;
  clearConfigValueCacheEntry(config: string): void;
};

export const { getRadiusCreditPool } = sdkModule("./core/radius.js") as {
  getRadiusCreditPool(session: object, model: ChatModel): "plan" | "payg" | undefined;
};

// Pi 1.11's pure provider composer eagerly checks model definitions. Its
// config view only needs getProvider; no auth store or transport is involved.
export const { composeModelProvider } = sdkModule("./core/provider-composer.js") as {
  composeModelProvider(
    id: string,
    base: NativeProvider | undefined,
    config: { getProvider: (id: string) => Record<string, unknown> | undefined },
    extension: undefined,
  ): NativeProvider;
};
