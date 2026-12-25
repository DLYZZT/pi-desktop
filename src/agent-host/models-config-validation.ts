import { getApiProvider, getClassifierApiProvider, getImagesApiProvider } from "@earendil-works/pi-ai/compat";
import { composeModelProvider } from "./pi-sdk-core.ts";
import { getAllBuiltinModels, getBuiltinProviders, builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { emptyModelOverrides } from "../shared/model-overrides.ts";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { Compile } from "typebox/compile";
import type { TSchema } from "typebox";
import type { ModelKind, ModelsConfigIssue, OpenRouterImageSetting } from "../contract/types.ts";
import { RpcError } from "../contract/types.ts";

/** Match Pi's models.json syntax: BOM, line comments and trailing commas, without altering strings. */
export function parseModelsConfig(text: string): Record<string, unknown> {
  const json = text
    .replace(/^\uFEFF/u, "")
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ""))
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail: string | undefined) => tail ?? match);
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // JSON parser excerpts can contain API keys. Never forward them to the UI or logs.
    throw new RpcError({ code: "PARSE_ERROR", message: "models.json contains invalid JSON" });
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new RpcError({ code: "PARSE_ERROR", message: "models.json must contain a JSON object" });
  return value as Record<string, unknown>;
}

const pointer = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
// Consult Pi's initialized registries. Unknown APIs may be implemented by extensions.
function apiMismatch(api: string, type: ModelKind) {
  const registries = { chat: getApiProvider, image: getImagesApiProvider, classifier: getClassifierApiProvider };
  if (registries[type](api)) return;
  return (["chat", "image", "classifier"] as const).find((kind) => registries[kind](api));
}
const builtins = getBuiltinProviders();
const baseProviders = new Map(builtinProviders().map((p) => [p.id, p]));
export const builtinChatProviders = builtins.filter((id) =>
  getAllBuiltinModels(id).some((m) => (m.type ?? "chat") === "chat"),
);

function compositionIssue(provider: string, def: Record<string, unknown>): ModelsConfigIssue | undefined {
  try {
    composeModelProvider(provider, baseProviders.get(provider), { getProvider: () => def }, undefined);
  } catch {
    // SDK messages may contain raw field values. Only project the provider path.
    return {
      provider,
      path: "/providers/" + pointer(provider),
      code: "PROVIDER_CONFIG_INVALID",
      message: "The provider could not be loaded. Check its API, endpoint and model definitions.",
    };
  }
}

// Compile each alternative with the published definitions. Reporting every anyOf
// branch produces spurious missing fields and duplicate errors for one bad entry.
function loadValidators() {
  const schema = JSON.parse(readFileSync(path.join(getPackageDir(), "schemas", "models.schema.json"), "utf8"));
  const models = schema.properties.providers.patternProperties["^.*$"].properties.models;
  const entries = new Map<string, ReturnType<typeof Compile>>();
  for (const branch of models.items.anyOf)
    entries.set(branch.properties.type.const, Compile({ ...branch, $defs: schema.$defs } as TSchema));
  models.items = {};
  return { shape: Compile(schema as TSchema), entries };
}
let validators: ReturnType<typeof loadValidators> | undefined;
export function inspectModelsConfig(config: unknown): ModelsConfigIssue[] {
  const { shape, entries } = (validators ??= loadValidators());
  const issues: ModelsConfigIssue[] = shape
    .Errors(config)
    .map(({ instancePath, message }) => ({ path: instancePath || "/", message }));
  if (!isRecord(config) || !isRecord(config.providers)) return issues;
  for (const [provider, def] of Object.entries(config.providers)) {
    if (!isRecord(def) || emptyModelOverrides(def) || (baseProviders.has(provider) && emptyModelOverrides(def, true)))
      continue;
    const start = issues.length;
    const providerPath = "/providers/" + pointer(provider);
    if (def.oauth === "radius" && !def.baseUrl)
      issues.push({
        path: providerPath + "/baseUrl",
        provider,
        code: "MODEL_BASE_URL_REQUIRED",
        message: "Radius OAuth requires a base URL",
      });
    const models = Array.isArray(def.models) ? def.models : [];
    // Chat can inherit from a provider or a preceding chat model. Other
    // types can inherit only from a model with the same type AND ID.
    const builtin = builtins.find((id) => id === provider);
    const catalog = builtin ? getAllBuiltinModels(builtin) : [];
    let chatDefaults = catalog.some((m) => (m.type ?? "chat") === "chat");
    const prior = new Set(catalog.map((m) => JSON.stringify([m.type ?? "chat", m.id])));
    for (const [index, entry] of models.entries()) {
      const base = "/providers/" + pointer(provider) + "/models/" + index;
      const type = isRecord(entry) && entry.type !== undefined ? entry.type : "chat";
      if (type !== "chat" && type !== "image" && type !== "classifier") {
        issues.push({
          path: base + "/type",
          message: "Expected chat, image or classifier",
          code: "MODEL_SCHEMA",
          provider,
        });
        continue;
      }
      const errors = entries.get(type)!.Errors(entry);
      for (const { instancePath, message } of errors)
        issues.push({ path: base + instancePath, message, code: "MODEL_SCHEMA", provider, modelType: type });
      if (errors.length || !isRecord(entry) || typeof entry.id !== "string") continue;
      const api = entry.api ?? (type === "chat" ? def.api : undefined);
      const key = JSON.stringify([type, entry.id]);
      const hasDefault = type === "chat" ? chatDefaults : prior.has(key);
      if (!hasDefault) {
        if (api === undefined)
          issues.push({
            path: base + "/api",
            message: "Specify an API for this model",
            code: "MODEL_API_REQUIRED",
            provider,
            modelType: type,
          });
        else if (!def.baseUrl && !entry.baseUrl)
          issues.push({
            path: base + "/baseUrl",
            message: "Specify a base URL for this provider or model",
            code: "MODEL_BASE_URL_REQUIRED",
            provider,
            modelType: type,
          });
      }
      prior.add(key);
      if (type === "chat") chatDefaults = true;
      if (typeof api !== "string") continue;
      const expected = apiMismatch(api, type);
      if (expected)
        issues.push({
          path: base + "/type",
          message: "API requires model type " + expected,
          code: "MODEL_API_TYPE",
          provider,
          modelType: type,
          ...(type === "chat" && expected !== "chat"
            ? { repair: { index, api, modelId: entry.id, type: expected } }
            : {}),
        });
    }
    if (issues.length === start && !issues.some((issue) => issue.path.startsWith(providerPath + "/"))) {
      const issue = compositionIssue(provider, def);
      if (issue) issues.push(issue);
    }
  }
  return issues.sort((a, b) => a.path.localeCompare(b.path, "en", { numeric: true }));
}

export function preflightModelsConfig(filename: string): ModelsConfigIssue[] {
  let raw: string;
  try {
    raw = readFileSync(filename, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return inspectModelsConfig(parseModelsConfig(raw));
}

const KIMI_CODING_DEFAULT_BASE_URL = "https://api.kimi.com/coding/v1";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function openRouterImageWarnings(providers: Record<string, unknown>): ModelsConfigIssue[] {
  const warnings: ModelsConfigIssue[] = [];
  function warn(path: string, target: OpenRouterImageSetting) {
    warnings.push({
      path,
      openRouterImage: target,
      message:
        "Check the endpoint. Use openrouter-chat-images for /chat/completions or keep openrouter-images for /images. A shared Pi CLI must be 1.8.0 or newer to use the renamed API.",
    });
  }
  for (const [provider, config] of Object.entries(providers)) {
    if (!isRecord(config)) continue;
    const base = "/providers/" + pointer(provider);
    if (config.api === "openrouter-images") warn(base + "/api", { provider, scope: "provider" });
    if (Array.isArray(config.models)) {
      config.models.forEach((model, index) => {
        if (
          isRecord(model) &&
          model.type !== "image" &&
          typeof model.id === "string" &&
          (model.api ?? config.api) === "openrouter-images"
        )
          warn(base + "/models/" + index + "/api", { provider, scope: "model", index, modelId: model.id });
      });
    }
    if (isRecord(config.modelOverrides)) {
      for (const [id, override] of Object.entries(config.modelOverrides)) {
        if (isRecord(override) && (override.api ?? config.api) === "openrouter-images")
          warn(base + "/modelOverrides/" + pointer(id) + "/api", { provider, scope: "override", modelId: id });
      }
    }
  }
  return warnings;
}

/**
 * Schema-valid settings that the installed SDK no longer interprets as before. These are warnings only:
 * proxies may use other path conventions, so the configuration is neither blocked nor rewritten.
 */
export function inspectModelsConfigCompatibility(config: unknown): ModelsConfigIssue[] {
  const providers = (config as { providers?: unknown } | null)?.providers;
  if (!isRecord(providers)) return [];
  const warnings = openRouterImageWarnings(providers);
  for (const [provider, config] of Object.entries(providers)) {
    if (!isRecord(config) || !Array.isArray(config.models)) continue;
    const seen = new Set<string>();
    for (const [index, model] of config.models.entries()) {
      if (!isRecord(model) || typeof model.id !== "string") continue;
      const type = model.type ?? "chat";
      if (type !== "chat" && type !== "image" && type !== "classifier") continue;
      const api = model.api ?? (type === "chat" ? config.api : undefined);
      if (typeof api === "string" && apiMismatch(api, type)) continue;
      const key = JSON.stringify([type, model.id]);
      if (seen.has(key))
        warnings.push({
          code: "MODEL_DUPLICATE",
          provider,
          modelType: type,
          path: "/providers/" + pointer(provider) + "/models/" + index + "/id",
          message: "Duplicate model ID for this type. Pi uses the last definition.",
        });
      seen.add(key);
    }
  }
  const kimi = providers["kimi-coding"];
  if (!isRecord(kimi)) return warnings;
  const { baseUrl, api } = kimi as { baseUrl?: unknown; api?: unknown };
  // Schema validation reports malformed URLs.
  if (
    typeof baseUrl === "string" &&
    URL.canParse(baseUrl) &&
    !new URL(baseUrl).pathname.replace(/\/+$/u, "").endsWith("/v1")
  )
    warnings.push({
      path: "/providers/kimi-coding/baseUrl",
      message: `Kimi Code now uses OpenAI Chat Completions; a base URL override must end with /v1 (default ${KIMI_CODING_DEFAULT_BASE_URL})`,
    });
  if (api === "anthropic-messages")
    warnings.push({
      path: "/providers/kimi-coding/api",
      message:
        "This override keeps the previous Anthropic Messages protocol; Kimi Code now defaults to openai-completions",
    });
  return warnings;
}
