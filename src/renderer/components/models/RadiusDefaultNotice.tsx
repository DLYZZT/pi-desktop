import { useState } from "react";
import type { ModelPreferencesResult } from "@contract/types";
import { useI18n } from "@/i18n";
import { call } from "@/lib/api-client";
import { Field, Select } from "../form-controls";

export function RadiusDefaultNotice({
  cwd,
  preferences,
  retired,
  previous,
  onSaved,
  onReload,
}: {
  cwd?: string;
  preferences: ModelPreferencesResult;
  previous?: ModelPreferencesResult["unavailableDefault"];
  retired: NonNullable<ModelPreferencesResult["retiredRadiusDefault"]>;
  onSaved(result: ModelPreferencesResult): void;
  onReload(): Promise<void>;
}) {
  const { t } = useI18n();
  const [choice, setChoice] = useState("");
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const key = (m: ModelPreferencesResult["models"][number]) => JSON.stringify([m.provider, m.id]);
  const models = preferences.models.filter((m) => !m.virtual);
  const selected = models.find((m) => key(m) === choice);
  const save = async () => {
    if (!selected || saving) return;
    setSaving(true);
    try {
      const target = {
        scope: retired.scope,
        expectedVersion: retired.version,
        provider: selected.provider,
        modelId: selected.id,
      };
      const result = await call(
        "models.preferences.set",
        previous
          ? {
              cwd,
              replaceUnavailableDefault: {
                ...target,
                previous: { provider: previous.provider, modelId: previous.modelId },
              },
            }
          : { cwd, replaceRetiredDefault: target },
      );
      onSaved(result);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  };
  return (
    <section
      role="alert"
      style={{
        padding: "10px 16px",
        borderBottom: "1px solid var(--border)",
        background: "var(--warning-soft)",
        display: "grid",
        gap: 6,
        fontSize: 12,
      }}
    >
      <span>
        {previous
          ? t(
              "modelDefaultUnavailable",
              "Default model {model} is unavailable. Select a new default for future chats.",
            ).replace("{model}", previous.provider + "/" + previous.modelId)
          : t(
              "radiusDefaultRetired",
              "Radius retired balanced. Choose a new default for future chats. Existing conversations are preserved.",
            )}
        {!previous &&
          models.some((m) => m.provider === "radius" && m.id === "deepseek-v4.1-flash") &&
          " " + t("radiusRecommend", "We recommend deepseek-v4.1-flash.")}
      </span>
      <div style={{ display: "flex", alignItems: "end", gap: 10, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 200px", minWidth: 0 }}>
          <Field
            label={
              retired.scope === "project"
                ? t("radiusProjectDefault", "Project default model")
                : t("radiusGlobalDefault", "Global default model")
            }
          >
            <Select
              required
              value={choice}
              onChange={setChoice}
              options={[
                { value: "", label: t("modelChooseAvailable", "Select an available model") },
                ...models.map((m) => ({ value: key(m), label: m.provider + "/" + m.id })),
              ]}
            />
          </Field>
        </div>
        <button
          type="button"
          disabled={!selected || saving || error}
          onClick={() => void save()}
          style={{
            padding: "8px 12px",
            color: "var(--accent-contrast)",
            background: "var(--accent)",
            opacity: selected && !error ? 1 : 0.55,
            borderRadius: 6,
          }}
        >
          {t("radiusSaveDefault", "Save default")}
        </button>
      </div>
      {error && (
        <span>
          {t("radiusSaveConflict", "Could not save. Reload the models and check the current default.")}{" "}
          <button
            type="button"
            onClick={() => {
              setError(false);
              setChoice("");
              void onReload();
            }}
          >
            {t("reload", "Reload")}
          </button>
        </span>
      )}
    </section>
  );
}
