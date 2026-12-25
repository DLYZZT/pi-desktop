import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { emptyModelOverrides } from "../shared/model-overrides";
import { RpcError } from "../contract/types";

// Pi 1.11.0's public getError() combines startup, composition and availability errors.
// Keep the pinned adapter here: never infer a provider identity from human-readable text.
type Provider = ReturnType<ModelRuntime["getProvider"]>;
interface Composition {
  compositionErrors: Map<string, string>;
  config: { getError(): string | undefined; getProvider(id: string): unknown };
  extensionProviders: Map<string, unknown>;
  composeProvider(id: string): Provider;
  rebuildProviders(): void;
}
function internals(runtime: object) {
  return runtime as unknown as Composition;
}
export function brokenProviders(runtime: object): string[] {
  const errors = internals(runtime).compositionErrors;
  return errors instanceof Map ? [...errors.keys()] : [];
}
export function invalidConfig(runtime: { getError?: () => string | undefined }): boolean {
  const internal = internals(runtime);
  if (internal.config?.getError) return !!internal.config.getError();
  const error = runtime.getError?.();
  return !!error && !error.startsWith("Availability refresh:") && !brokenProviders(runtime).length;
}
export function assertProviderReady(runtime: { getError?: () => string | undefined }, provider: string) {
  if (invalidConfig(runtime) || brokenProviders(runtime).includes(provider))
    throw new RpcError({
      code: "MODEL_CONFIG_INVALID",
      message:
        "MODEL_CONFIG_INVALID: The configured provider could not be loaded. Repair models.json and reload the session before sending.",
    });
}

/** Install only on Desktop-created runtimes, before the first credentials/catalog refresh. */
export function protectModelRuntime(runtime: ModelRuntime) {
  const sdk = internals(runtime);
  if (
    !(sdk.compositionErrors instanceof Map) ||
    typeof sdk.composeProvider !== "function" ||
    typeof sdk.rebuildProviders !== "function" ||
    typeof sdk.config.getError !== "function" ||
    typeof sdk.config.getProvider !== "function" ||
    !(sdk.extensionProviders instanceof Map)
  )
    throw new Error("Incompatible Pi provider composition contract");
  const compose = sdk.composeProvider.bind(runtime);
  sdk.composeProvider = (id) => {
    const provider = compose(id);
    if (sdk.compositionErrors.has(id)) {
      // A legacy empty overlay alone cannot redirect traffic. Keep the builtin
      // without silencing unrelated extension or endpoint failures.
      if (!provider || sdk.extensionProviders.has(id) || !emptyModelOverrides(sdk.config.getProvider(id), true))
        return undefined;
      sdk.compositionErrors.delete(id);
    }
    if (provider && sdk.config.getError()) return { ...provider, refreshModels: undefined };
    return provider;
  };
  sdk.rebuildProviders();
  type AuthArgs = Parameters<ModelRuntime["getAuth"]>;
  const getAuth = runtime.getAuth.bind(runtime) as (
    target: string | AuthArgs[0],
    options?: AuthArgs[1],
  ) => ReturnType<ModelRuntime["getAuth"]>;
  runtime.getAuth = async (target, options) => {
    const id = typeof target === "string" ? target : target.provider;
    assertProviderReady(runtime, id);
    const auth = await getAuth(target, options);
    assertProviderReady(runtime, id);
    return auth;
  };
  // SDK resolution of a missing default may call refresh without a network policy.
  // Only an explicit refresh may request an authenticated remote catalog.
  const refresh = runtime.refresh.bind(runtime);
  runtime.refresh = (options = {}) =>
    refresh({ ...options, allowNetwork: options.allowNetwork === true && process.env.PI_OFFLINE === undefined });
}

const tracked = new Set<Promise<void>>();
export function ownRuntime(runtime: Pick<ModelRuntime, "dispose">) {
  let completion: Promise<void> | undefined;
  return () => {
    if (!completion) {
      completion = Promise.resolve().then(() => runtime.dispose());
      tracked.add(completion);
      const done = () => tracked.delete(completion!);
      void completion.then(done, done);
    }
    return completion;
  };
}
export async function settleRetiredRuntimes() {
  while (tracked.size) await Promise.allSettled([...tracked]);
}
