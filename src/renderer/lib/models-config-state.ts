import type { DiscoveredModel, OpenRouterImageSetting } from "@contract/types";

export interface ModelEntry {
  type?: "chat" | "image" | "classifier";
  output?: string[];
  baseUrl?: string;
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  compat?: Record<string, unknown>;
  samplingParams?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ProviderEntry {
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string | null>;
  compat?: Record<string, unknown>;
  models?: ModelEntry[];
  modelOverrides?: Record<string, unknown>;
  imageModelOverrides?: Record<string, unknown>;
  classifierModelOverrides?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Add newly discovered IDs without replacing any manually configured model fields. */
export function mergeDiscoveredModels(
  provider: ProviderEntry,
  discovered: DiscoveredModel[],
  baseUrl: string,
): { provider: ProviderEntry; added: number } {
  const models = [...(provider.models ?? [])];
  const ids = new Set(models.filter((m) => !m.type || m.type === "chat").map((model) => model.id));
  let added = 0;
  for (const model of discovered) {
    if (ids.has(model.id)) continue;
    ids.add(model.id);
    models.push({ id: model.id, ...(model.name ? { name: model.name } : {}) });
    added++;
  }
  return { provider: { ...provider, baseUrl, models }, added };
}

export interface ModelsJson {
  providers?: Record<string, ProviderEntry>;
  [key: string]: unknown;
}

export type ModelsConfigSelection =
  | { type: "routing" }
  | { type: "advanced" }
  | { type: "provider"; name: string }
  | { type: "model"; providerName: string; index: number }
  | { type: "oauth"; providerId: string }
  | { type: "apikey"; providerId: string };

export interface ModelsConfigEditorState {
  config: ModelsJson;
  selection: ModelsConfigSelection | null;
  providerNameDrafts?: Record<string, string>;
}

export type ModelsConfigUpdate = ModelsJson | ((current: ModelsJson) => ModelsJson);

export type ModelsConfigEditorAction =
  | { type: "config.replace"; config: ModelsJson; selection: ModelsConfigSelection | null }
  | { type: "config.update"; update: ModelsConfigUpdate }
  | { type: "selection.set"; selection: ModelsConfigSelection | null }
  | { type: "provider.name.set"; name: string; value: string }
  | { type: "provider.addCustom" };

const RESERVED_PROVIDER_NAMES = new Set(["__proto__", "prototype", "constructor"]);

export type ProviderNamesResult =
  | { ok: true; config: ModelsJson; renames: Record<string, string> }
  | { ok: false; provider: string; name: string; reason: "empty" | "reserved" | "duplicate" };

/** Resolve name drafts together at Save, keeping provider identities stable while typing. */
export function applyProviderNameDrafts(config: ModelsJson, drafts: Record<string, string>): ProviderNamesResult {
  const used = new Map<string, string>();
  const entries: [string, ProviderEntry][] = [];
  const renames: Record<string, string> = {};
  for (const [provider, value] of Object.entries(config.providers ?? {})) {
    const name = Object.hasOwn(drafts, provider) ? drafts[provider].trim() : provider;
    if (!name) return { ok: false, provider, name, reason: "empty" };
    if (RESERVED_PROVIDER_NAMES.has(name)) return { ok: false, provider, name, reason: "reserved" };
    const previous = used.get(name);
    if (previous !== undefined)
      return { ok: false, provider: Object.hasOwn(drafts, provider) ? provider : previous, name, reason: "duplicate" };
    used.set(name, provider);
    entries.push([name, value]);
    if (name !== provider) renames[provider] = name;
  }
  return {
    ok: true,
    config: Object.keys(renames).length ? { ...config, providers: Object.fromEntries(entries) } : config,
    renames,
  };
}

export type RenameProviderResult =
  { ok: true; config: ModelsJson; name: string } | { ok: false; config: ModelsJson; error: string };

export function renameProviderEntry(config: ModelsJson, oldName: string, requestedName: string): RenameProviderResult {
  const name = requestedName.trim();
  if (!name) return { ok: false, config, error: "Provider name cannot be empty." };
  if (RESERVED_PROVIDER_NAMES.has(name)) {
    return { ok: false, config, error: `Provider name “${name}” is reserved.` };
  }

  const providers = config.providers ?? {};
  if (!Object.prototype.hasOwnProperty.call(providers, oldName)) {
    return { ok: false, config, error: `Provider “${oldName}” no longer exists.` };
  }
  if (name !== oldName && Object.prototype.hasOwnProperty.call(providers, name)) {
    return { ok: false, config, error: `Provider “${name}” already exists.` };
  }
  if (name === oldName) return { ok: true, config, name };

  const entries = Object.entries(providers);
  const index = entries.findIndex(([providerName]) => providerName === oldName);
  entries[index] = [name, entries[index][1]];
  return { ok: true, config: { ...config, providers: Object.fromEntries(entries) }, name };
}

export function selectionAfterProviderRename(
  selection: ModelsConfigSelection | null,
  oldName: string,
  newName: string,
): ModelsConfigSelection | null {
  if (selection?.type === "provider" && selection.name === oldName) return { type: "provider", name: newName };
  if (selection?.type === "model" && selection.providerName === oldName) {
    return { ...selection, providerName: newName };
  }
  return selection;
}

export function deleteProviderTransition(
  config: ModelsJson,
  selection: ModelsConfigSelection | null,
  providerName: string,
): { config: ModelsJson; selection: ModelsConfigSelection | null } {
  const currentProviders = config.providers ?? {};
  if (!Object.prototype.hasOwnProperty.call(currentProviders, providerName)) return { config, selection };

  const providers = { ...currentProviders };
  delete providers[providerName];
  const selectionWasDeleted =
    (selection?.type === "provider" && selection.name === providerName) ||
    (selection?.type === "model" && selection.providerName === providerName);
  const nextProviderName = Object.keys(providers)[0];
  return {
    config: { ...config, providers },
    selection: selectionWasDeleted
      ? nextProviderName
        ? { type: "provider", name: nextProviderName }
        : null
      : selection,
  };
}

export function addModelTransition(
  config: ModelsJson,
  providerName: string,
): { config: ModelsJson; selection: ModelsConfigSelection } {
  const provider = config.providers?.[providerName] ?? {};
  const models = [...(provider.models ?? []), { id: "" }];
  return {
    config: {
      ...config,
      providers: { ...(config.providers ?? {}), [providerName]: { ...provider, models } },
    },
    selection: { type: "model", providerName, index: models.length - 1 },
  };
}

export function addCustomProviderTransition(config: ModelsJson): {
  config: ModelsJson;
  selection: ModelsConfigSelection;
} {
  const providers = config.providers ?? {};
  let name = "new-provider";
  let suffix = 1;
  while (Object.prototype.hasOwnProperty.call(providers, name)) name = `new-provider-${suffix++}`;
  return {
    config: {
      ...config,
      providers: { ...providers, [name]: { api: "openai-completions" } },
    },
    selection: { type: "provider", name },
  };
}

export function modelsConfigEditorReducer(
  state: ModelsConfigEditorState,
  action: ModelsConfigEditorAction,
): ModelsConfigEditorState {
  switch (action.type) {
    case "config.replace":
      return { config: action.config, selection: action.selection };
    case "config.update": {
      const config = typeof action.update === "function" ? action.update(state.config) : action.update;
      return {
        ...state,
        config,
        providerNameDrafts: Object.fromEntries(
          Object.entries(state.providerNameDrafts ?? {}).filter(([name]) =>
            Object.hasOwn(config.providers ?? {}, name),
          ),
        ),
      };
    }
    case "selection.set":
      return { ...state, selection: action.selection };
    case "provider.name.set": {
      if (!Object.hasOwn(state.config.providers ?? {}, action.name)) return state;
      const providerNameDrafts = { ...state.providerNameDrafts };
      if (action.value === action.name) delete providerNameDrafts[action.name];
      else providerNameDrafts[action.name] = action.value;
      return { ...state, providerNameDrafts };
    }
    case "provider.addCustom":
      return { ...state, ...addCustomProviderTransition(state.config) };
  }
}

export function setProviderBaseUrl(config: ModelsJson, providerName: string, baseUrl: string): ModelsJson {
  const providers = { ...(config.providers ?? {}) };
  const provider = { ...(providers[providerName] ?? {}) };
  const normalized = baseUrl.trim();

  if (normalized) {
    provider.baseUrl = normalized;
    providers[providerName] = provider;
  } else {
    delete provider.baseUrl;
    if (Object.keys(provider).length > 0) providers[providerName] = provider;
    else delete providers[providerName];
  }

  return { ...config, providers };
}

export function replaceModelEntry(
  config: ModelsJson,
  providerName: string,
  index: number,
  model: ModelEntry,
): ModelsJson {
  const provider = config.providers?.[providerName] ?? {};
  const models = [...(provider.models ?? [])];
  models[index] = model;
  return {
    ...config,
    providers: {
      ...(config.providers ?? {}),
      [providerName]: { ...provider, models },
    },
  };
}

export function hasOpenRouterImageSetting(config: ModelsJson, target: OpenRouterImageSetting): boolean {
  const provider = config.providers?.[target.provider];
  if (!provider) return false;
  if (target.scope === "provider") return provider.api === "openrouter-images";
  if (target.scope === "model") {
    const model = provider.models?.[target.index];
    return model?.id === target.modelId && (model.api ?? provider.api) === "openrouter-images";
  }
  const entry = provider.modelOverrides?.[target.modelId];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  return (("api" in entry ? entry.api : undefined) ?? provider.api) === "openrouter-images";
}

/** Stage only the reviewed model. Other edits may have renamed or reordered it since the warning was loaded. */
export function reviewOpenRouterImageApi(config: ModelsJson, target: OpenRouterImageSetting): ModelsJson {
  if (target.scope === "provider" || !hasOpenRouterImageSetting(config, target)) return config;
  const provider = config.providers![target.provider];
  const api = "openrouter-chat-images";
  if (target.scope === "model") {
    return replaceModelEntry(config, target.provider, target.index, { ...provider.models![target.index], api });
  }
  const overrides = provider.modelOverrides!;
  return {
    ...config,
    providers: {
      ...config.providers,
      [target.provider]: {
        ...provider,
        modelOverrides: { ...overrides, [target.modelId]: { ...(overrides[target.modelId] as object), api } },
      },
    },
  };
}

export function hasTypedModels(config: ModelsJson) {
  return Object.values(config.providers ?? {}).some(
    (p) =>
      p.classifierModelOverrides ||
      p.imageModelOverrides ||
      p.models?.some((m) => m.type === "image" || m.type === "classifier"),
  );
}
export function repairTypedEntry(config: ModelsJson, issue: import("@contract/types").ModelsConfigIssue): ModelsJson {
  const { repair, provider } = issue;
  if (!repair || !provider) return config;
  const def = config.providers?.[provider];
  const current = def?.models?.[repair.index];
  if (
    !current ||
    current.id !== repair.modelId ||
    (current.type ?? "chat") !== "chat" ||
    (current.api ?? def?.api) !== repair.api
  )
    return config;
  return replaceModelEntry(config, provider, repair.index, { ...current, type: repair.type, api: repair.api });
}
