import { statSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { defaultModelPerProvider, resolveModelScopeFromModels } from "./pi-sdk-core";
import { retiredRadius } from "./radius-retirement";
import { stripThinkingSuffix } from "../shared/thinking-levels";
import { AUTO_ROUTING_PROVIDER } from "../contract/model-settings";
import { getModelConfigRevision } from "./model-config-revision";

type Chat = ReturnType<ModelRuntime["getAvailableSnapshot"]>[number];
type Scope = { cwd: string; agentDir: string };
const scopes = new WeakMap<ModelRuntime, Scope>();
const recommendations = new Map<string, { id: string; revision: string }>();
export function bindModelScope(runtime: ModelRuntime, cwd: string, agentDir: string) {
  scopes.set(runtime, { cwd: path.resolve(cwd), agentDir });
}
function revision({ agentDir }: Scope) {
  const files = ["auth.json", "models.json", "models-store.json"].map((name) => {
    try {
      const s = statSync(path.join(agentDir, name));
      return [s.ino, s.mtimeMs, s.ctimeMs, s.size];
    } catch {
      return null;
    }
  });
  return createHash("sha256")
    .update(
      JSON.stringify([
        agentDir,
        getModelConfigRevision(),
        files,
        process.env.PI_RADIUS_GATEWAY,
        process.env.RADIUS_API_KEY,
      ]),
    )
    .digest("hex");
}
export function clearRecommendation(cwd: string) {
  recommendations.delete(path.resolve(cwd));
}
export function rememberRecommendation(runtime: ModelRuntime, available: readonly Chat[]) {
  const scope = scopes.get(runtime);
  if (!scope) return;
  const id = runtime.getProvider("radius")?.getDefaultModelId?.();
  if (!id || !available.some((m) => m.provider === "radius" && m.id === id && !retiredRadius(m))) return;
  if (recommendations.size >= 64) recommendations.delete(recommendations.keys().next().value!);
  recommendations.set(scope.cwd, { id, revision: revision(scope) });
}
function currentRecommendation(runtime: ModelRuntime) {
  const scope = scopes.get(runtime);
  if (!scope || process.env.PI_OFFLINE !== undefined) return;
  const stored = recommendations.get(scope.cwd);
  if (!stored) return;
  if (stored.revision !== revision(scope)) {
    recommendations.delete(scope.cwd);
    return;
  }
  return stored.id;
}

// Qualified references are identities. Only explicit globs and bare CLI shorthand
// use the SDK's resolver, so a missing provider/gpt-5 cannot turn into gpt-5.6.
export function enabledScope(available: readonly Chat[], patterns?: readonly string[]) {
  const matches = new Set<Chat>();
  const unavailable: string[] = [];
  const aliases: [string, string[]][] = [];
  const ref = (m: Chat) => m.provider + "/" + m.id;
  if (!patterns?.length) return { models: [...available], unavailable, aliases: {} as Record<string, string[]> };
  const exact = new Map<string, Chat[]>(),
    folded = new Map<string, Chat[]>(),
    bare = new Map<string, Chat[]>();
  const add = (index: Map<string, Chat[]>, key: string, model: Chat) => {
    const list = index.get(key);
    if (list) list.push(model);
    else index.set(key, [model]);
  };
  for (const model of available) {
    add(exact, ref(model), model);
    add(folded, ref(model).toLowerCase(), model);
    add(bare, model.id.toLowerCase(), model);
  }
  for (const raw of patterns) {
    const pattern = stripThinkingSuffix(raw);
    const key = pattern.toLowerCase();
    let items = exact.get(pattern) ?? folded.get(key) ?? bare.get(key) ?? [];
    if (!items.length && pattern && (!pattern.includes("/") || /[*?[]/.test(pattern))) {
      items = resolveModelScopeFromModels([pattern], available).scopedModels.map((s) => s.model);
    }
    if (!items.length) unavailable.push(raw);
    else if (items.some((m) => ref(m) !== pattern && m.id !== pattern)) aliases.push([pattern, items.map(ref)]);
    for (const item of items) matches.add(item);
  }
  return {
    models: [...matches],
    unavailable,
    aliases: Object.fromEntries(aliases),
  };
}

export function localModelChoice(
  runtime: ModelRuntime,
  settings: SettingsManager,
  available: readonly Chat[] = runtime.getAvailableSnapshot(),
) {
  const patterns = settings.getEnabledModels?.();
  const { models, unavailable } = enabledScope(
    available.filter((m) => !retiredRadius(m)),
    patterns,
  );
  if (patterns?.length) return { model: models[0] as Chat | undefined, source: "scope" as const, unavailable };
  const recommendation = currentRecommendation(runtime);
  for (const [provider, id] of Object.entries(defaultModelPerProvider)) {
    if (provider === "radius" && recommendation) {
      const recommended = models.find((m) => m.provider === provider && m.id === recommendation);
      if (recommended) return { model: recommended, source: "recommendation" as const, unavailable };
    }
    const model = models.find((m) => m.provider === provider && m.id === id);
    if (model) return { model, source: "builtin" as const, unavailable };
  }
  return {
    model: models.find((m) => m.provider !== AUTO_ROUTING_PROVIDER) ?? models.at(0),
    source: "builtin" as const,
    unavailable,
  };
}
export async function implicitSessionModel(runtime: ModelRuntime, settings: SettingsManager) {
  return localModelChoice(runtime, settings).model;
}
