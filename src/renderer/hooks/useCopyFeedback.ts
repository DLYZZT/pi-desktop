import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/i18n";
import { copyText } from "@/lib/clipboard";
import { CopyFeedbackTimer, performCopyWithFeedback, type CopyFeedback } from "@/lib/copy-feedback";

export function useCopyFeedback(durationMs = 1_500) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<CopyFeedback>("idle");
  const [timer] = useState(() => new CopyFeedbackTimer());
  useEffect(() => () => timer.dispose(), [timer]);
  const copy = useCallback(
    (text: string) => performCopyWithFeedback(text, copyText, timer, setFeedback, durationMs),
    [durationMs, timer],
  );
  const copied = feedback === "copied";
  const label = copied
    ? t("copied", "Copied")
    : feedback === "failed"
      ? t("copyFailed", "Copy failed")
      : t("chatCopy", "Copy");
  return { copied, label, copy };
}
