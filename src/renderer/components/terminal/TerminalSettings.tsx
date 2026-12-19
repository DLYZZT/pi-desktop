import { useEffect, useId, useState } from "react";
import { useI18n } from "@/i18n";
import { SettingRow } from "../SettingRow";

/** The Host enforces this switch; the panel only explains a refused start. */
export function TerminalSettings() {
  const { t } = useI18n();
  const controlId = useId();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let disposed = false;
    window.piBridge?.getUiState().then(
      (state) => {
        if (!disposed) setEnabled(state.terminalEnabled !== false);
      },
      () => undefined,
    );
    return () => {
      disposed = true;
    };
  }, []);

  const save = async (next: boolean) => {
    setEnabled(next);
    setFailed(false);
    try {
      await window.piBridge?.setUiState({ terminalEnabled: next });
    } catch {
      setEnabled(!next);
      setFailed(true);
    }
  };

  return (
    <section style={{ maxWidth: 620 }}>
      <h2 style={{ margin: 0, fontSize: 14, color: "var(--text)" }}>{t("terminal", "Terminal")}</h2>
      <p style={{ margin: "6px 0 16px", fontSize: 12, lineHeight: 1.6, color: "var(--text-dim)" }}>
        {t(
          "terminalSettingDescription",
          "Use your own shell in the right panel. Turning this off prevents new terminals; open ones keep running until closed.",
        )}
      </p>
      <SettingRow label={t("terminalSettingEnable", "Enable terminal")} controlId={controlId}>
        <input
          id={controlId}
          type="checkbox"
          checked={enabled === true}
          disabled={enabled === null}
          onChange={(event) => void save(event.target.checked)}
          style={{ width: 18, height: 18, margin: 9, accentColor: "var(--accent)" }}
        />
      </SettingRow>
      {failed && (
        <p role="alert" style={{ margin: "8px 0 0", fontSize: 12, color: "#f87171" }}>
          {t("terminalSettingFailed", "The terminal setting could not be saved.")}
        </p>
      )}
    </section>
  );
}
