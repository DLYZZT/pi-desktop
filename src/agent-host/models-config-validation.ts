import { readFileSync } from "node:fs";
import path from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { Compile } from "typebox/compile";
import type { TSchema } from "typebox";
import type { ModelsConfigIssue, OpenRouterImageSetting } from "../contract/types.ts";
import { RpcError } from "../contract/types.ts";

let validator: ReturnType<typeof Compile> | undefined;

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

/** Read the published schema from the installed SDK; diagnostics contain field paths, never values. */
export function inspectModelsConfig(config: unknown): ModelsConfigIssue[] {
  validator ??= Compile(
    JSON.parse(readFileSync(path.join(getPackageDir(), "schemas", "models.schema.json"), "utf8")) as TSchema,
  );
  return validator.Errors(config).map(({ instancePath, message }) => ({ path: instancePath || "/", message }));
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
  const pointer = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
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
        if (isRecord(model) && typeof model.id === "string" && (model.api ?? config.api) === "openrouter-images")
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
