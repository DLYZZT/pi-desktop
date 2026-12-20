import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { HerdrPane } from "@contract/herdr";
import { useI18n } from "@/i18n";

/** A confirmation is valid only for the target and directory it actually displayed. */
export function useControlConfirmation(allowed: boolean, label: string, pane: HerdrPane | null) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const pending = useRef<((accepted: boolean) => void) | null>(null);
  const [busy, setBusy] = useState(false);
  const directory = pane?.cwd ?? pane?.foregroundCwd;
  const finish = useCallback((accepted: boolean) => {
    const resolve = pending.current;
    pending.current = null;
    if (ref.current?.open) ref.current.close();
    resolve?.(accepted);
  }, []);
  useLayoutEffect(() => () => finish(false), [allowed, directory, finish, label, pane?.id, pane?.terminalId]);

  const confirm = useCallback(
    (takeover: boolean) => {
      const dialog = ref.current;
      if (!allowed || !dialog || pending.current) return false;
      setBusy(takeover);
      return new Promise<boolean>((resolve) => {
        pending.current = resolve;
        dialog.showModal();
      });
    },
    [allowed],
  );

  const dialog = allowed && pane && (
    <dialog
      ref={ref}
      className="terminal-confirm"
      aria-labelledby="take-control-title"
      aria-describedby="take-control-detail"
      onCancel={(event) => {
        event.preventDefault();
        finish(false);
      }}
    >
      <h3 id="take-control-title">
        {t("takeTerminalControlConfirm", "Take keyboard control of {name}?").replace("{name}", () => label)}
      </h3>
      <p id="take-control-detail">
        <bdi className="terminal-confirm-target">{[directory, pane.id].filter(Boolean).join(" · ")}</bdi>
        {busy
          ? t(
              "takeTerminalControlBusyConfirm",
              "Another client controls this pane. Take over and disconnect that controller?",
            )
          : t(
              "terminalControlDetail",
              "Your keystrokes will go to this terminal until you leave the view or release control.",
            )}
      </p>
      <div>
        <button type="button" onClick={() => finish(false)}>
          {t("cancel", "Cancel")}
        </button>
        <button type="button" data-confirm-control="" className="terminal-confirm-control" onClick={() => finish(true)}>
          {busy ? t("terminalTakeOver", "Take over") : t("takeControl", "Take control")}
        </button>
      </div>
    </dialog>
  );
  return { confirm, dialog };
}
