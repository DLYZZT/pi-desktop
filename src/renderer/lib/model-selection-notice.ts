import type { ModelSelectionNotice } from "@contract/types";

export function modelSelectionNoticeText(
  notice: ModelSelectionNotice,
  t: (key: string, fallback: string) => string,
): string {
  if (notice.reason === "provider-invalid")
    return t(
      "modelProviderInvalid",
      "Provider settings could not be applied. Repair the configuration or choose another provider.",
    );
  if (notice.reason === "scope-unavailable")
    return t(
      "modelScopeUnavailable",
      "No enabled model is available. Refresh the catalog or enable another model in Settings.",
    );
  if (notice.reason === "route-unavailable")
    return t(
      "modelRouteUnavailable",
      "An Auto routing model is unavailable. Check all routing targets before sending.",
    );
  if (notice.reason === "radius-retired")
    return notice.radiusReplacementAvailable
      ? t(
          "radiusChooseReplacement",
          "Radius retired balanced. Choose a model before sending. We recommend deepseek-v4.1-flash.",
        )
      : t("radiusChooseModel", "Radius retired balanced. Choose an available model before sending.");
  if (notice.reason === "config-invalid")
    return t(
      "modelConfigInvalid",
      "models.json is invalid. All custom providers and overrides are inactive. Open Models settings to correct the configuration.",
    );
  const requested = notice.requested
      ? `${notice.requested.provider}/${notice.requested.modelId}`
      : t("modelSelectionNone", "No model"),
    actual = notice.actual ? `${notice.actual.provider}/${notice.actual.modelId}` : t("modelSelectionNone", "No model");
  const template = notice.requiresChoice
    ? t(
        "modelSelectionRequired",
        "Could not safely restore {requested}. Current model: {actual}. Choose a model explicitly before sending.",
      )
    : t(
        "modelAzureSelectionRenamed",
        "Azure provider ID updated: {requested} → {actual}. Original conversation history is preserved.",
      );
  return template.replace("{requested}", requested).replace("{actual}", actual);
}
