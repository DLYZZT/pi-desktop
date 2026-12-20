import { useEffect, useId, useState } from "react";
import { useI18n } from "@/i18n";
import { HERDR_NOTIFICATION_LEVELS, isHerdrNotificationLevel, type HerdrNotificationLevel } from "@contract/herdr";
import { SettingRow } from "../SettingRow";

/** Saved on its own: changing it must not reconnect Herdr. */
export function HerdrNotificationSettings() {
  const { t } = useI18n();
  const controlId = useId();
  const [level, setLevel] = useState<HerdrNotificationLevel | null>(null);
  const [failed, setFailed] = useState(false);
  const labels: Record<HerdrNotificationLevel, string> = {
    off: t("herdrNotifyOff", "Off"),
    blocked: t("herdrNotifyBlocked", "When an Agent needs input"),
    all: t("herdrNotifyAll", "When an Agent needs input or finishes"),
  };

  useEffect(() => {
    let disposed = false;
    window.piBridge?.getUiState().then(
      (state) => {
        if (!disposed)
          setLevel(isHerdrNotificationLevel(state.herdrNotifications) ? state.herdrNotifications : "blocked");
      },
      () => undefined,
    );
    return () => {
      disposed = true;
    };
  }, []);

  const save = async (next: HerdrNotificationLevel) => {
    const previous = level;
    setLevel(next);
    setFailed(false);
    try {
      await window.piBridge.setUiState({ herdrNotifications: next });
    } catch {
      setLevel(previous);
      setFailed(true);
    }
  };

  return (
    <section>
      <SettingRow label={t("herdrNotifications", "Agent notifications")} controlId={controlId}>
        <select
          id={controlId}
          data-testid="herdr-notifications"
          value={level ?? "blocked"}
          disabled={level === null}
          onChange={(event) => {
            const next = event.currentTarget.value;
            if (isHerdrNotificationLevel(next)) void save(next);
          }}
          style={{ height: 32, maxWidth: 300, fontSize: 13, fontFamily: "inherit" }}
        >
          {HERDR_NOTIFICATION_LEVELS.map((value) => (
            <option key={value} value={value}>
              {labels[value]}
            </option>
          ))}
        </select>
      </SettingRow>
      <p style={{ margin: "8px 2px 0", fontSize: 12, lineHeight: 1.6, color: "var(--text-dim)" }}>
        {t(
          "herdrNotificationsDescription",
          "Sent only while Pi Desktop is in the background. Herdr reads the Agent's screen to detect this, so it can miss or misjudge a prompt. Herdr has its own notifications; with both on you may be notified twice.",
        )}
      </p>
      {failed && (
        <p role="alert" style={{ margin: "8px 2px 0", fontSize: 12, color: "#f87171" }}>
          {t("herdrNotificationsFailed", "The notification setting could not be saved.")}
        </p>
      )}
    </section>
  );
}
