import type { InlineExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ModelSelectionNotice } from "../contract/types";
import { RpcError } from "../contract/types";
import type { AgentSessionLike, ModelLike } from "../shared/pi-types";
import type { createDesktopAgentSessionServices } from "./desktop-session-services";
import { LEGACY_AZURE_PROVIDER } from "./azure-upgrade";
import { getBranchModelSelection } from "./branch-model-selection";
import { readProviderRenames, renamedSessionProvider } from "./provider-renames";
import { radiusSelectionError, retiredRadiusSelection, retiredRadius, radiusAvailable } from "./radius-retirement";

type Services = Awaited<ReturnType<typeof createDesktopAgentSessionServices>>;

import { AUTO_ROUTING_PROVIDER } from "../contract/model-settings";
import { getModelConfigRevision } from "./model-config-revision";
import { missingRoute } from "./auto-routing";
import { localModelChoice } from "./new-session-default";
import { brokenProviders, invalidConfig, assertProviderReady } from "./runtime-safety";
/** A fallback is displayable, but cannot send a request until the user chooses a model. */
export class SessionModelSelection {
  private notice?: ModelSelectionNotice;
  // Renames are projected onto the new route before a live session reloads
  // its catalog. Compare route targets only against the matching revision.
  private catalogRevision = getModelConfigRevision();
  catalogRefreshed(revision: number) {
    this.catalogRevision = revision;
  }
  private runtime?: Services["modelRuntime"];
  private requested?: { provider: string; modelId: string };
  private trackBranch = false;
  private renamed = false;
  private configRecoveryPending = false;
  private agentDir?: string;
  private providerRenamed = false;

  resolveProvider(provider: string, modelId: string, manager: SessionManager): string {
    return renamedSessionProvider(provider, modelId, manager.getBranch(), readProviderRenames(this.agentDir));
  }

  prepare(services: Services, manager: SessionManager) {
    this.runtime = services.modelRuntime;
    this.agentDir = services.agentDir;
    this.trackBranch = true;
    const saved = getBranchModelSelection(manager.getBranch(), (provider, id) =>
      services.modelRuntime.getModel(provider, id),
    );
    const provider = services.settingsManager.getDefaultProvider(),
      modelId = services.settingsManager.getDefaultModel();
    this.requested =
      saved ??
      (provider && (modelId || provider === LEGACY_AZURE_PROVIDER) ? { provider, modelId: modelId ?? "" } : undefined);
    if (saved) {
      const renamed = this.resolveProvider(saved.provider, saved.modelId, manager);
      if (renamed !== saved.provider) {
        this.providerRenamed = true;
        this.requested = { ...saved, provider: renamed };
        return services.modelRuntime.getModel(renamed, saved.modelId);
      }
    }
    if (this.requested?.provider !== LEGACY_AZURE_PROVIDER) return;
    const model = services.modelRuntime.getModel("azure", this.requested.modelId);
    this.renamed =
      services.azureUpgrade.status !== "review" &&
      Boolean(model) &&
      !services.modelRuntime.getModel(LEGACY_AZURE_PROVIDER, this.requested.modelId) &&
      services.modelRuntime.hasConfiguredAuth("azure");
    this.notice = {
      requiresChoice: !this.renamed,
      reason: this.renamed ? "azure-renamed" : "azure-review",
      requested: this.requested,
    };
    return this.renamed ? model : undefined;
  }
  initialModel(services: Services, manager: SessionManager, explicit?: { provider: string; modelId: string }) {
    const restored = this.prepare(services, manager);
    const { modelRuntime: runtime, settingsManager: settings } = services;
    if (explicit) {
      assertProviderReady(runtime, explicit.provider);
      const model = runtime.getModel(explicit.provider, explicit.modelId);
      if (retiredRadiusSelection(explicit, (p, id) => runtime.getModel(p, id)))
        throw radiusSelectionError(radiusAvailable(runtime.getAvailableSnapshot()));
      if (!model || !runtime.hasConfiguredAuth(explicit.provider))
        throw new RpcError({
          code: "MODEL_SELECTION_REQUIRED",
          message: "MODEL_SELECTION_REQUIRED: Select an available model before sending.",
        });
      this.selected(model);
      return model;
    }
    if (restored || this.requested) return restored;
    const { model, unavailable } = localModelChoice(runtime, settings);
    if (!model && unavailable.length)
      throw new RpcError({
        code: "MODEL_SELECTION_REQUIRED",
        message:
          "MODEL_SELECTION_REQUIRED: No enabled model is available. Refresh the catalog or update enabled models.",
      });
    return model;
  }
  finish(inner: AgentSessionLike, fallbackMessage?: string): void {
    const model = inner.model;
    if (
      this.providerRenamed &&
      model &&
      model.provider === this.requested?.provider &&
      model.id === this.requested?.modelId
    ) {
      const saved = getBranchModelSelection(inner.sessionManager.getBranch(), (provider, id) =>
        inner.modelRuntime.getModel(provider, id),
      );
      if (saved?.provider !== model.provider) inner.sessionManager.appendModelChange(model.provider, model.id);
    }
    if (
      this.renamed &&
      inner.model?.provider === "azure" &&
      inner.model.id === this.requested?.modelId &&
      inner.sessionManager.buildSessionContext().model?.provider === LEGACY_AZURE_PROVIDER
    )
      inner.sessionManager.appendModelChange("azure", inner.model.id);
    if (
      (fallbackMessage && (this.requested || !inner.model)) ||
      (!this.renamed &&
        this.requested &&
        inner.model &&
        (inner.model.provider !== this.requested.provider ||
          (this.requested.modelId && inner.model.id !== this.requested.modelId)))
    )
      this.notice = {
        requiresChoice: true,
        reason: this.requested?.provider === LEGACY_AZURE_PROVIDER ? "azure-review" : "restore-fallback",
        requested: this.requested,
      };
    this.snapshot(inner);
  }
  snapshot(inner: AgentSessionLike, purpose: "user" | "direct" = "user"): ModelSelectionNotice | undefined {
    if (invalidConfig(inner.modelRuntime)) {
      this.configRecoveryPending = true;
      return {
        requiresChoice: true,
        reason: "config-invalid",
        requested: this.requested,
        actual: inner.model ? { provider: inner.model.provider, modelId: inner.model.id } : undefined,
      };
    }
    const failed = brokenProviders(inner.modelRuntime);
    if (failed.some((id) => id === this.requested?.provider || id === inner.model?.provider)) {
      this.configRecoveryPending = true;
      return {
        requiresChoice: true,
        reason: "provider-invalid",
        requested: this.requested,
        actual: inner.model ? { provider: inner.model.provider, modelId: inner.model.id } : undefined,
      };
    }
    if (
      purpose === "user" &&
      inner.model?.provider === AUTO_ROUTING_PROVIDER &&
      this.runtime &&
      this.catalogRevision === getModelConfigRevision() &&
      missingRoute(this.runtime)
    ) {
      return {
        requiresChoice: true,
        reason: "route-unavailable",
        actual: { provider: inner.model.provider, modelId: inner.model.id },
      };
    }
    if (this.configRecoveryPending)
      return {
        requiresChoice: true,
        reason: "restore-fallback",
        requested: this.requested,
        actual: inner.model ? { provider: inner.model.provider, modelId: inner.model.id } : undefined,
      };
    const model = inner.model;
    const find = (provider: string, id: string) => inner.modelRuntime.getModel(provider, id);
    const saved = this.trackBranch ? getBranchModelSelection(inner.sessionManager.getBranch(), find) : undefined;
    if (retiredRadius(model) || retiredRadiusSelection(this.requested, find) || retiredRadiusSelection(saved, find)) {
      this.notice = {
        requiresChoice: true,
        reason: "radius-retired",
        requested: { provider: "radius", modelId: "balanced" },
        radiusReplacementAvailable: radiusAvailable(inner.modelRuntime.getAvailableSnapshot?.() ?? []),
      };
    } else if (
      saved?.provider === LEGACY_AZURE_PROVIDER &&
      model?.provider !== LEGACY_AZURE_PROVIDER &&
      !(model?.provider === "azure" && model.id === saved.modelId)
    )
      this.notice = { requiresChoice: true, reason: "azure-review", requested: saved };
    if (!this.notice) return;
    if (this.notice.reason === "azure-renamed" && (model?.provider !== "azure" || model.id !== this.requested?.modelId))
      this.notice = { ...this.notice, requiresChoice: true, reason: "restore-fallback" };
    return { ...this.notice, actual: model ? { provider: model.provider, modelId: model.id } : undefined };
  }
  assertReady(inner: AgentSessionLike, purpose: "user" | "direct" = "user"): void {
    const notice = this.snapshot(inner, purpose);
    if (notice?.reason === "provider-invalid")
      throw new RpcError({
        code: "MODEL_CONFIG_INVALID",
        message:
          "MODEL_CONFIG_INVALID: The provider configuration is invalid. Repair models.json or choose a different provider.",
      });
    if (notice?.reason === "config-invalid")
      throw new RpcError({
        code: "MODEL_CONFIG_INVALID",
        message:
          "MODEL_CONFIG_INVALID: models.json is invalid. All custom providers and overrides are inactive. Correct the configuration in Models settings and reload the session before sending.",
      });
    if (!notice?.requiresChoice) return;
    if (notice.reason === "route-unavailable")
      throw new RpcError({
        code: "MODEL_SELECTION_REQUIRED",
        message: "MODEL_SELECTION_REQUIRED: Review the unavailable Auto routing targets in model settings.",
        detail: { reason: notice.reason },
      });
    if (notice.reason === "radius-retired") throw radiusSelectionError(!!notice.radiusReplacementAvailable);
    const saved = notice.requested ? `${notice.requested.provider}/${notice.requested.modelId}` : "the saved model";
    const azureHint =
      notice.requested?.provider === LEGACY_AZURE_PROVIDER
        ? " Azure's provider ID is now azure; its Responses API ID remains azure-openai-responses."
        : "";
    throw new RpcError({
      code: "MODEL_SELECTION_REQUIRED",
      message: `MODEL_SELECTION_REQUIRED: Could not safely restore ${saved}. Select a model explicitly before sending.${azureHint}`,
      ...(notice.reason === "restore-fallback" && notice.requested && !azureHint
        ? { detail: { reason: notice.reason, model: saved } }
        : {}),
    });
  }
  selected(_model: ModelLike): void {
    this.notice = undefined;
    this.requested = undefined;
    this.renamed = false;
    this.configRecoveryPending = false;
  }
  prepareConfigRecovery(inner: AgentSessionLike): boolean {
    this.snapshot(inner);
    if (!this.configRecoveryPending) return false;
    this.requested ??= inner.model ? { provider: inner.model.provider, modelId: inner.model.id } : undefined;
    // Keep sends and warming blocked while refresh replaces stale endpoint/override objects.
    if (this.notice?.reason !== "azure-review")
      this.notice = { requiresChoice: true, reason: "restore-fallback", requested: this.requested };
    return true;
  }
  async restoreAfterConfigRepair(inner: AgentSessionLike): Promise<void> {
    await inner.modelRuntime.refresh?.({ allowNetwork: false });
    if (invalidConfig(inner.modelRuntime) || this.notice?.reason === "azure-review") return;
    const model = this.requested && inner.modelRuntime.getModel(this.requested.provider, this.requested.modelId);
    // Missing models or failed authentication still require an explicit choice. Never unlock a fallback.
    if (!model || retiredRadius(model)) return;
    await inner.setModel(model);
    this.selected(model);
  }
  extension(): InlineExtension {
    return {
      name: "pi-desktop-model-selection",
      hidden: true,
      factory: (pi) => {
        pi.on("cache_warming_decision", (_event, ctx) => {
          const runtime = this.runtime ?? ctx.modelRegistry;
          if (invalidConfig(runtime)) this.configRecoveryPending = true;
          if (ctx.model && brokenProviders(runtime).includes(ctx.model.provider)) return { action: "stop" };
          return this.configRecoveryPending || this.notice?.requiresChoice || retiredRadius(ctx.model)
            ? { action: "stop" }
            : undefined;
        });
      },
    };
  }
}
