import { localModelChoice, enabledScope, clearRecommendation, rememberRecommendation } from "../new-session-default";
import path from "node:path";
import { radiusDefaultVersion, replaceStoredDefault } from "../model-settings-store";
import { retiredRadius, retiredRadiusSelection, radiusAvailable } from "../radius-retirement";
import { assertSessionWorkingDirectory } from "../directory-validation";
import { getAgentDir, type ModelRuntime, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ApiHandler } from "../../contract/rpc";
import {
  RpcError,
  type ModelInfo,
  type ModelCatalogStatus,
  type ModelCatalogWarning,
  type ModelPreferencesResult,
  type ModelsListResult,
} from "../../contract/types";
import { modelCatalogRefreshCoordinator } from "../model-runtime";
import { createDesktopAgentSessionServices as createAgentSessionServices } from "../desktop-session-services";
import { stripThinkingSuffix } from "../../shared/thinking-levels";
import { AUTO_ROUTING_MODEL, AUTO_ROUTING_PROVIDER } from "../../contract/model-settings";

import { missingRoute } from "../auto-routing";
import { brokenProviders, invalidConfig } from "../runtime-safety";
function projectModel(model: ModelInfo & { api?: string }): ModelInfo {
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    ...(model.api === "pi-virtual" ? { virtual: true } : {}),
    ...(model.label ? { label: model.label } : {}),
    ...(typeof model.rank === "number" && Number.isFinite(model.rank) ? { rank: model.rank } : {}),
  };
}

function projectModelPreferences(
  available: readonly AvailableModel[],
  enabledModels: string[] | undefined,
): ModelPreferencesResult {
  const models = available.map(projectModel);
  const normalized = [...new Set((enabledModels ?? []).map(stripThinkingSuffix).filter(Boolean))];
  const { unavailable: unavailableRefs, aliases } = enabledScope(available, normalized);
  return {
    models,
    enabledModels: normalized.length > 0 ? normalized : null,
    ...(unavailableRefs.length ? { unavailableRefs } : {}),
    ...(Object.keys(aliases).length ? { enabledMatches: aliases } : {}),
  };
}

function normalizeEnabledModelsInput(value: unknown): string[] | undefined {
  if (value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 2000) {
    throw new RpcError({
      code: "BAD_REQUEST",
      message: "enabledModels must be null or a non-empty array with at most 2000 entries",
    });
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const valueEntry of value) {
    if (typeof valueEntry !== "string") {
      throw new RpcError({ code: "BAD_REQUEST", message: "Every enabled model reference must be a string" });
    }
    const modelReference = stripThinkingSuffix(valueEntry);
    if (!modelReference || modelReference.length > 512) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Invalid enabled model reference" });
    }
    if (!seen.has(modelReference)) {
      seen.add(modelReference);
      normalized.push(modelReference);
    }
  }
  return normalized;
}

function resolveModelsCwd(params: { cwd?: string } | void): string {
  const cwd = params?.cwd || process.cwd();
  assertSessionWorkingDirectory(cwd);
  return cwd;
}

export type AvailableModel = Awaited<ReturnType<ModelRuntime["getAvailable"]>>[number];

async function resolveAvailableModels(
  modelRuntime: ModelRuntime,
  signal?: AbortSignal,
): Promise<{ models: AvailableModel[]; warnings: ModelCatalogWarning[] }> {
  const snapshot = [...modelRuntime.getAvailableSnapshot()];
  const snapshotByProvider = new Map<string, AvailableModel[]>();
  for (const model of snapshot) {
    const models = snapshotByProvider.get(model.provider) ?? [];
    models.push(model);
    snapshotByProvider.set(model.provider, models);
  }

  const results = await Promise.all(
    [...modelRuntime.getProviders()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(async (provider) => {
        try {
          const models = [...(await modelRuntime.getAvailable(provider.id, { signal }))];
          return { models, warning: undefined };
        } catch (error) {
          if (signal?.aborted) throw signal.reason ?? error;
          return {
            models: snapshotByProvider.get(provider.id) ?? [],
            warning: {
              provider: provider.id,
              code: "PROVIDER_AVAILABILITY_FAILED" as const,
              message: `Unable to check ${provider.id} model availability; the last known state remains available.`,
            },
          };
        }
      }),
  );
  signal?.throwIfAborted();
  return {
    models: results.flatMap((result) => result.models).filter((m) => !retiredRadius(m)),
    warnings: results.flatMap((result) => (result.warning ? [result.warning] : [])),
  };
}

export async function projectModelsList(
  modelRuntime: ModelRuntime,
  settings: SettingsManager,
  catalog: ModelCatalogStatus,
  options: { signal?: AbortSignal; cachedOnly?: boolean } = {},
): Promise<ModelsListResult> {
  const availability = options.cachedOnly
    ? { models: [...modelRuntime.getAvailableSnapshot()], warnings: [] }
    : await resolveAvailableModels(modelRuntime, options.signal);
  const available = availability.models.filter((m) => !retiredRadius(m));
  for (const provider of brokenProviders(modelRuntime)) {
    availability.warnings.push({
      provider,
      code: "PROVIDER_CONFIG_INVALID",
      message: "Provider settings could not be applied. Review the model configuration.",
    });
  }
  const enabledModels = settings.getEnabledModels();
  if (
    catalog.source === "network" &&
    catalog.refreshed &&
    !catalog.aborted &&
    !options.signal?.aborted &&
    ![...catalog.warnings, ...availability.warnings].some((w) => w.provider === "radius" || w.provider === "*")
  )
    rememberRecommendation(modelRuntime, available);
  const scoped = enabledScope(available, enabledModels);
  const allowed = new Set(scoped.models);
  const visible = enabledModels?.length
    ? available.filter(
        (m) =>
          allowed.has(m) ||
          (scoped.models.length > 0 && m.provider === AUTO_ROUTING_PROVIDER && m.id === AUTO_ROUTING_MODEL),
      )
    : available;
  const choice = localModelChoice(modelRuntime, settings, available);
  const models = visible.map(projectModel);

  let defaultModel: { provider: string; modelId: string } | null = null;
  const provider = settings.getDefaultProvider();
  const modelId = settings.getDefaultModel();
  if (provider && modelId) {
    defaultModel = { provider, modelId };
  } else {
    const model = choice.model;
    if (model) defaultModel = { provider: model.provider, modelId: model.id };
  }

  const retiredDefault = retiredRadiusSelection(defaultModel ?? undefined, (p, id) => modelRuntime.getModel(p, id));
  const nameMap: Record<string, string> = {};
  const thinkingLevels: Record<string, string[]> = {};
  const thinkingLevelMaps: Record<string, Record<string, string | null>> = {};
  // A valid saved default may be outside the picker filter. Describe it without making an unavailable fallback selectable.
  const selected = available.find((m) => m.provider === defaultModel?.provider && m.id === defaultModel.modelId);
  for (const model of selected && !visible.includes(selected) ? [...visible, selected] : visible) {
    const key = `${model.provider}:${model.id}`;
    nameMap[key] = model.name;
    thinkingLevels[key] = getSupportedThinkingLevels(model);
    if (model.thinkingLevelMap) thinkingLevelMaps[key] = model.thinkingLevelMap;
  }

  return {
    models,
    imageInputs: Object.fromEntries(
      available.flatMap((m) => {
        const input =
          m.api === "pi-virtual"
            ? "routed"
            : Array.isArray(m.input)
              ? m.input.includes("image")
                ? "image"
                : "text"
              : undefined;
        return input ? [[`${m.provider}:${m.id}`, input]] : [];
      }),
    ),
    defaultModel,
    defaultSource: provider && modelId ? "saved" : choice.source,
    selectionNotice: invalidConfig(modelRuntime)
      ? { reason: "config-invalid", requiresChoice: true }
      : retiredDefault
        ? { reason: "radius-retired", requiresChoice: true, radiusReplacementAvailable: radiusAvailable(visible) }
        : provider && brokenProviders(modelRuntime).includes(provider)
          ? { reason: "provider-invalid", requiresChoice: true, requested: defaultModel ?? undefined }
          : defaultModel && !selected
            ? { reason: "restore-fallback", requiresChoice: true, requested: defaultModel }
            : defaultModel?.provider === AUTO_ROUTING_PROVIDER && missingRoute(modelRuntime)
              ? { reason: "route-unavailable", requiresChoice: true }
              : !defaultModel && enabledModels?.length
                ? { reason: "scope-unavailable", requiresChoice: true }
                : undefined,
    ...(retiredDefault ? { retiredRadiusDefault: true, radiusReplacementAvailable: radiusAvailable(visible) } : {}),
    thinkingLevels,
    thinkingLevelMaps,
    nameMap,
    catalog: availability.warnings.length
      ? { ...catalog, warnings: [...catalog.warnings, ...availability.warnings] }
      : catalog,
  };
}

type ModelCatalogHandlers = {
  list: NonNullable<ApiHandler["models.list"]>;
  refresh: NonNullable<ApiHandler["models.refresh"]>;
  cancelRefresh: NonNullable<ApiHandler["models.refreshCancel"]>;
  getPreferences: NonNullable<ApiHandler["models.preferences.get"]>;
  setPreferences: NonNullable<ApiHandler["models.preferences.set"]>;
};

function retiredDefault(services: Awaited<ReturnType<typeof createAgentSessionServices>>, cwd: string) {
  const { settingsManager: settings, modelRuntime } = services;
  if (
    settings.getDefaultProvider() !== "radius" ||
    settings.getDefaultModel() !== "balanced" ||
    !retiredRadiusSelection({ provider: "radius", modelId: "balanced" }, (p, id) => modelRuntime.getModel(p, id))
  )
    return;
  const project = settings.getProjectSettings();
  const local = project.defaultProvider !== undefined || project.defaultModel !== undefined;
  if (local && !settings.isProjectTrusted()) return;
  const scope = local ? ("project" as const) : ("global" as const);
  const directory = local ? path.join(cwd, ".pi") : services.agentDir;
  return { directory, scope, version: radiusDefaultVersion(directory) };
}

function preferences(
  services: Awaited<ReturnType<typeof createAgentSessionServices>>,
  cwd: string,
  available: AvailableModel[],
) {
  const result = projectModelPreferences(available, services.settingsManager.getEnabledModels());
  const unavailableProviders = brokenProviders(services.modelRuntime);
  if (unavailableProviders.length) result.unavailableProviders = unavailableProviders;
  const retired = retiredDefault(services, cwd);
  if (retired) result.retiredRadiusDefault = { scope: retired.scope, version: retired.version };
  const { settingsManager: settings, modelRuntime } = services;
  const provider = settings.getDefaultProvider(),
    modelId = settings.getDefaultModel();
  if (
    !retired &&
    provider &&
    modelId &&
    !invalidConfig(modelRuntime) &&
    !brokenProviders(modelRuntime).includes(provider) &&
    !available.some((m) => m.provider === provider && m.id === modelId)
  ) {
    const project = settings.getProjectSettings(),
      local = project.defaultProvider !== undefined || project.defaultModel !== undefined;
    if (!local || settings.isProjectTrusted())
      result.unavailableDefault = {
        provider,
        modelId,
        scope: local ? "project" : "global",
        version: radiusDefaultVersion(local ? path.join(cwd, ".pi") : services.agentDir),
      };
  }
  return result;
}

export const modelCatalogHandlers = {
  list: async (params) => {
    const cwd = resolveModelsCwd(params as { cwd?: string } | void);
    const agentDir = getAgentDir();
    const services = await createAgentSessionServices({ cwd, agentDir });
    try {
      return await projectModelsList(services.modelRuntime, services.settingsManager, {
        source: process.env.PI_OFFLINE === undefined ? "cache" : "offline",
        refreshed: false,
        aborted: false,
        warnings: [],
      });
    } finally {
      await services.releaseRuntime?.();
    }
  },

  refresh: async (params) => {
    const { requestId } = params as { cwd?: string; requestId: string };
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(requestId)) {
      throw new RpcError({ code: "BAD_REQUEST", message: "Invalid model refresh request id" });
    }
    const cwd = resolveModelsCwd(params);
    const agentDir = getAgentDir();
    clearRecommendation(cwd);
    return modelCatalogRefreshCoordinator.refresh(
      cwd,
      requestId,
      (signal) => createAgentSessionServices({ cwd, agentDir, modelRuntimeSignal: signal }),
      ({ services, catalog }, signal) =>
        projectModelsList(services.modelRuntime, services.settingsManager, catalog, {
          signal,
          cachedOnly: catalog.aborted,
        }),
    );
  },

  cancelRefresh: (params) => {
    const { requestId } = params as { requestId: string };
    return { ok: true as const, cancelled: modelCatalogRefreshCoordinator.cancel(requestId) };
  },

  getPreferences: async (params) => {
    const cwd = resolveModelsCwd(params as { cwd?: string } | void);
    const services = await createAgentSessionServices({ cwd, agentDir: getAgentDir() });
    try {
      const { models: available } = await resolveAvailableModels(services.modelRuntime);
      return preferences(services, cwd, available);
    } finally {
      await services.releaseRuntime?.();
    }
  },

  setPreferences: async (params) => {
    const cwd = resolveModelsCwd(params);
    const services = await createAgentSessionServices({ cwd, agentDir: getAgentDir() });
    try {
      const { models: available } = await resolveAvailableModels(services.modelRuntime);
      if ("replaceUnavailableDefault" in params) {
        const change = params.replaceUnavailableDefault,
          current = preferences(services, cwd, available).unavailableDefault;
        if (
          !change ||
          "replaceRetiredDefault" in params ||
          "enabledModels" in params ||
          !available.some((m) => m.provider === change.provider && m.id === change.modelId && m.api !== "pi-virtual")
        )
          throw new RpcError({ code: "BAD_REQUEST", message: "Select an available physical model" });
        if (
          !current ||
          current.version !== change.expectedVersion ||
          current.scope !== change.scope ||
          current.provider !== change.previous?.provider ||
          current.modelId !== change.previous?.modelId
        )
          throw new RpcError({
            code: "CONFLICT",
            message: "The default changed. Reload before choosing a replacement.",
          });
        await replaceStoredDefault(
          current.scope === "project" ? path.join(cwd, ".pi") : services.agentDir,
          current.version,
          change.provider,
          change.modelId,
          change.previous,
        );
        await services.settingsManager.reload();
        return preferences(services, cwd, available);
      }
      if ("replaceRetiredDefault" in params) {
        const change = params.replaceRetiredDefault;
        const retired = retiredDefault(services, cwd);
        if (!retired || !change || change.scope !== retired.scope || change.expectedVersion !== retired.version)
          throw new RpcError({
            code: "CONFLICT",
            message: "Default model settings changed. Reload before choosing a replacement.",
          });
        if (
          "enabledModels" in params ||
          !available.some((m) => m.provider === change.provider && m.id === change.modelId && m.api !== "pi-virtual")
        )
          throw new RpcError({ code: "BAD_REQUEST", message: "Choose an available model to replace radius/balanced." });
        await replaceStoredDefault(retired.directory, retired.version, change.provider, change.modelId);
        await services.settingsManager.reload();
        return preferences(services, cwd, available);
      }
      const enabledModels = normalizeEnabledModelsInput(params.enabledModels);
      if (enabledModels && !enabledScope(available, enabledModels).models.length) {
        throw new RpcError({ code: "BAD_REQUEST", message: "At least one available model must remain enabled" });
      }
      services.settingsManager.setEnabledModels(enabledModels);
      await services.settingsManager.flush();
      return preferences(services, cwd, available);
    } finally {
      await services.releaseRuntime?.();
    }
  },
} satisfies ModelCatalogHandlers;
