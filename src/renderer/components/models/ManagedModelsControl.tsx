import { useModelPicker, ModelPickerControls, ModelLabel, FavoriteModelButton } from "./ModelPickerControls";
import { useState, useEffect } from "react";
import { SectionTitle } from "../form-controls";
import { useI18n } from "@/i18n";
import { isModelEnabled, setProviderModelsEnabled, toggleModelEnabled } from "@/lib/model-selection";
import type { ModelPreferencesResult } from "@contract/types";

export interface ModelSelectionControl {
  preferences: ModelPreferencesResult | null;
  loading: boolean;
  saving: boolean;
  error: string | null;
  onChange: (enabledModels: string[] | null) => Promise<void>;
}

export function ManagedModelsControl({
  providerId,
  preferences,
  loading,
  saving,
  error,
  onChange,
}: ModelSelectionControl & { providerId: string }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  useEffect(() => setQuery(""), [providerId]);

  const providerModels = (preferences?.models ?? []).filter((model) => model.provider === providerId);
  const picker = useModelPicker(providerModels, query);
  const visibleModels = picker.groups[0]?.options ?? [];
  const enabledCount = preferences
    ? providerModels.filter((model) => isModelEnabled(model, preferences.enabledModels, preferences.enabledMatches))
        .length
    : 0;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 10,
        paddingTop: 16,
        borderTop: "1px solid var(--border)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <SectionTitle>{t("models", "Models")}</SectionTitle>
        {!loading && preferences && (
          <span style={{ fontSize: 11, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
            {t("modelEnabledCount", "{enabled} of {total} enabled")
              .replace("{enabled}", String(enabledCount))
              .replace("{total}", String(providerModels.length))}
          </span>
        )}
      </div>

      <p style={{ margin: 0, fontSize: 11, color: "var(--text-muted)", lineHeight: 1.5 }}>
        {t(
          "modelSelectionDescription",
          "Choose which models appear in the model picker. The active model in an existing session is not changed.",
        )}
      </p>

      {loading && (
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
          {t("modelLoadingModels", "Loading models…")}
        </p>
      )}
      {!loading && preferences && providerModels.length === 0 && (
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
          {t("modelNoAvailableModels", "No models are currently available for this provider.")}
        </p>
      )}

      {!loading && preferences && providerModels.length > 0 && (
        <>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              disabled={saving || enabledCount === providerModels.length}
              onClick={() =>
                void onChange(
                  setProviderModelsEnabled(
                    preferences.models,
                    preferences.enabledModels,
                    providerId,
                    true,
                    preferences.enabledMatches,
                  ),
                )
              }
              style={{
                padding: "4px 9px",
                background: "none",
                border: "1px solid var(--border)",
                borderRadius: 5,
                color: "var(--text-muted)",
                cursor: saving || enabledCount === providerModels.length ? "not-allowed" : "pointer",
                fontSize: 11,
              }}
            >
              {t("modelEnableAll", "Enable all")}
            </button>
            <button
              type="button"
              disabled={saving || enabledCount === 0}
              onClick={() =>
                void onChange(
                  setProviderModelsEnabled(
                    preferences.models,
                    preferences.enabledModels,
                    providerId,
                    false,
                    preferences.enabledMatches,
                  ),
                )
              }
              style={{
                padding: "4px 9px",
                background: "none",
                border: "1px solid var(--border)",
                borderRadius: 5,
                color: "var(--text-muted)",
                cursor: saving || enabledCount === 0 ? "not-allowed" : "pointer",
                fontSize: 11,
              }}
            >
              {t("modelDisableAll", "Disable all")}
            </button>
          </div>

          <ModelPickerControls picker={picker} query={query} onQuery={setQuery} />
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              maxHeight: 300,
              overflowY: "auto",
              border: "1px solid var(--border)",
              borderRadius: 6,
            }}
          >
            {visibleModels.map((model, index) => {
              const enabled = isModelEnabled(model, preferences.enabledModels, preferences.enabledMatches);
              return (
                <div
                  key={model.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    borderTop: index > 0 ? "1px solid var(--border)" : undefined,
                    paddingRight: 6,
                  }}
                >
                  <label
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 9,
                      padding: "8px 10px",
                      flex: 1,
                      minWidth: 0,
                      cursor: saving ? "not-allowed" : "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={enabled}
                      disabled={saving}
                      onChange={(event) =>
                        void onChange(
                          toggleModelEnabled(
                            preferences.models,
                            preferences.enabledModels,
                            model,
                            event.target.checked,
                            preferences.enabledMatches,
                          ),
                        )
                      }
                      style={{ margin: "2px 0 0", accentColor: "var(--accent)", flexShrink: 0 }}
                    />
                    <span style={{ minWidth: 0 }}>
                      <span
                        style={{
                          display: "block",
                          color: "var(--text)",
                          fontSize: 12,
                          lineHeight: 1.35,
                          overflowWrap: "anywhere",
                        }}
                      >
                        {model.name}
                        <ModelLabel label={model.label} />
                      </span>
                      {model.name !== model.id && (
                        <code
                          style={{
                            display: "block",
                            marginTop: 2,
                            color: "var(--text-dim)",
                            fontSize: 10,
                            fontFamily: "var(--font-mono)",
                            overflowWrap: "anywhere",
                          }}
                        >
                          {model.id}
                        </code>
                      )}
                    </span>
                  </label>
                  <FavoriteModelButton model={model} favorites={picker.favorites} />
                </div>
              );
            })}
            {visibleModels.length === 0 && (
              <span style={{ padding: "10px", color: "var(--text-muted)", fontSize: 12 }}>
                {t("modelNoMatchingModels", "No matching models.")}
              </span>
            )}
          </div>
        </>
      )}

      {saving && (
        <p style={{ margin: 0, fontSize: 11, color: "var(--text-muted)" }}>
          {t("modelSavingSelection", "Saving selection…")}
        </p>
      )}
      {error && <p style={{ margin: 0, fontSize: 11, color: "#f87171", lineHeight: 1.4 }}>{error}</p>}
    </div>
  );
}
