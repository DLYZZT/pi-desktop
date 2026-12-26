import type { ModelInfo } from "@contract/types";

import { stripThinkingSuffix } from "@shared/thinking-levels";

export function modelRef(model: Pick<ModelInfo, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

function acceptsBareId(model: ModelInfo): boolean {
  return !model.id.includes("/") || model.id.toLowerCase().startsWith(model.provider.toLowerCase() + "/");
}

type AliasMatches = Record<string, string[]>;
export function isModelEnabled(model: ModelInfo, enabledModels: string[] | null, aliases?: AliasMatches): boolean {
  if (enabledModels === null) return true;
  const ref = modelRef(model);
  return enabledModels.some((raw) => {
    const pattern = stripThinkingSuffix(raw);
    if (aliases && Object.hasOwn(aliases, pattern)) return aliases[pattern].includes(ref);
    const key = pattern.toLowerCase();
    return ref.toLowerCase() === key || (acceptsBareId(model) && model.id.toLowerCase() === key);
  });
}

function updateModelSelection(
  models: ModelInfo[],
  enabledModels: string[] | null,
  update: (selected: Set<string>) => void,
  aliases?: AliasMatches,
): string[] | null {
  const knownRefs = new Set(models.map((m) => modelRef(m).toLowerCase()));
  const knownIds = new Set(models.filter(acceptsBareId).map((model) => model.id.toLowerCase()));
  const preservedUnknown = (enabledModels ?? [])
    .map(stripThinkingSuffix)
    .filter(
      (ref, index, refs) =>
        ref &&
        refs.indexOf(ref) === index &&
        !(aliases && Object.hasOwn(aliases, ref)) &&
        !knownRefs.has(ref.toLowerCase()) &&
        !knownIds.has(ref.toLowerCase()),
    );
  const selected = new Set(models.filter((model) => isModelEnabled(model, enabledModels, aliases)).map(modelRef));

  update(selected);

  // Preserve unrelated CLI shorthand or globs on edit. If the user deselects
  // part of a pattern, retain only the remaining explicit identities.
  if (aliases) {
    for (const [pattern, refs] of Object.entries(aliases)) {
      if (refs.length && refs.every((ref) => selected.has(ref))) {
        preservedUnknown.push(pattern);
        for (const ref of refs) selected.delete(ref);
      }
    }
  }
  if (selected.size === knownRefs.size && preservedUnknown.length === 0) return null;
  return [...preservedUnknown, ...selected].sort((a, b) => a.localeCompare(b));
}

export function toggleModelEnabled(
  models: ModelInfo[],
  enabledModels: string[] | null,
  target: ModelInfo,
  enabled: boolean,
  aliases?: AliasMatches,
): string[] | null {
  return updateModelSelection(
    models,
    enabledModels,
    (selected) => {
      if (enabled) selected.add(modelRef(target));
      else selected.delete(modelRef(target));
    },
    aliases,
  );
}

export function setProviderModelsEnabled(
  models: ModelInfo[],
  enabledModels: string[] | null,
  providerId: string,
  enabled: boolean,
  aliases?: AliasMatches,
): string[] | null {
  return updateModelSelection(
    models,
    enabledModels,
    (selected) => {
      for (const model of models) {
        if (model.provider !== providerId) continue;
        if (enabled) selected.add(modelRef(model));
        else selected.delete(modelRef(model));
      }
    },
    aliases,
  );
}
