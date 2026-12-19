import { useLayoutEffect, useRef, useState } from "react";
import { worktreePathsEqual } from "@shared/worktree-path";
import { useI18n } from "@/i18n";
import { getFileName } from "@/lib/file-paths";
import { terminalRegistry, type TerminalEntry } from "@/lib/terminal-registry";
import "./terminal-tabs.css";

export function terminalLabel(entry: TerminalEntry): string {
  return `${entry.number} · ${entry.customTitle ?? entry.title}`;
}

export function isRunning(entry: TerminalEntry): boolean {
  return entry.info.state === "running" && !entry.disconnected;
}

export function TerminalTabs({
  entries,
  activeId,
  cwd,
  otherCount,
  showAll,
  creating,
  onSelect,
  onClose,
  onNew,
  onToggleProjects,
}: {
  entries: readonly TerminalEntry[];
  activeId: string | null;
  cwd: string | null;
  otherCount: number;
  showAll: boolean;
  creating: boolean;
  onSelect: (id: string, focusShell?: boolean) => void;
  onClose: (entry: TerminalEntry) => void;
  onNew: () => void;
  onToggleProjects: () => void;
}) {
  const { t } = useI18n();
  const strip = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const listLabel = t("terminalList", "Open terminals");
  const rename = t("terminalRename", "Rename terminal");
  const filterLabel = showAll
    ? t("terminalThisProject", "This project only")
    : t("terminalOtherProjects", "Other projects ({count})").replace("{count}", String(otherCount));

  useLayoutEffect(() => {
    const list = strip.current;
    const tab = list?.querySelector<HTMLElement>('[data-selected="true"]');
    if (!list || !tab) return;
    const reveal = () => {
      const bounds = list.getBoundingClientRect();
      const rect = tab.getBoundingClientRect();
      if (rect.left < bounds.left) list.scrollLeft -= bounds.left - rect.left;
      else if (rect.right > bounds.right) list.scrollLeft += rect.right - bounds.right;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    for (const child of list.children) observer.observe(child);
    return () => observer.disconnect();
  }, [activeId, entries.length, editing]);

  // An untouched name stays automatic and keeps following the shell's title.
  const finishRename = (id: string, input: HTMLInputElement) => {
    if (input.value !== input.defaultValue) terminalRegistry.rename(id, input.value);
    setEditing(null);
  };

  return (
    <div className="terminal-toolbar">
      <div
        ref={strip}
        role="tablist"
        aria-label={listLabel}
        className="terminal-tabs"
        onWheel={(event) => {
          if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY;
        }}
      >
        {entries.map((entry, index) => {
          const { terminalId: id, cwd: initialDirectory } = entry.info;
          const selected = id === activeId;
          const label = terminalLabel(entry);
          const running = isRunning(entry);
          const closeLabel = running ? t("terminalEnd", "End terminal") : t("terminalClose", "Close terminal");
          const launch = t("terminalStartedIn", "Started in {path}").replace("{path}", initialDirectory);
          const elsewhere = !worktreePathsEqual(initialDirectory, cwd);
          return (
            <div key={id} className="terminal-chip" data-selected={selected}>
              {editing === id ? (
                <input
                  aria-label={rename}
                  maxLength={48}
                  autoFocus
                  defaultValue={entry.customTitle ?? entry.title}
                  onFocus={(e) => e.currentTarget.select()}
                  onBlur={(e) => finishRename(id, e.currentTarget)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key !== "Enter" && e.key !== "Escape") return;
                    e.preventDefault();
                    e.stopPropagation();
                    // Moving the focus blurs this field, and blur saves.
                    if (e.key === "Escape") e.currentTarget.value = e.currentTarget.defaultValue;
                    finishRename(id, e.currentTarget);
                    terminalRegistry.focus(id);
                  }}
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  title={`${label}\n${launch}\n${t("terminalRenameHint", "Double-click or press F2 to rename")}`}
                  onClick={() => onSelect(id)}
                  onDoubleClick={() => setEditing(id)}
                  onKeyDown={(e) => {
                    if (e.key === "F2") {
                      e.preventDefault();
                      setEditing(id);
                    } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                      e.preventDefault();
                      const step = e.key === "ArrowLeft" ? -1 : 1;
                      const next = (index + step + entries.length) % entries.length;
                      // Stay in the tab list: the next arrow key must not go to the shell.
                      onSelect(entries[next].info.terminalId, false);
                      strip.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
                    }
                  }}
                >
                  <span className="terminal-dot" aria-hidden="true" data-running={running && !entry.stalled} />
                  <span className="terminal-label">{label}</span>
                  {elsewhere && <span className="terminal-directory">{getFileName(initialDirectory)}</span>}
                </button>
              )}
              <button
                type="button"
                className="terminal-close"
                title={closeLabel}
                aria-label={`${closeLabel} ${label}`}
                onClick={() => onClose(entry)}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
      {entries.length > 1 && (
        <label className="terminal-tool terminal-picker" title={listLabel}>
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            aria-hidden="true"
          >
            <path d="m4 6 4 4 4-4" />
          </svg>
          <select aria-label={listLabel} value={activeId ?? ""} onChange={(e) => onSelect(e.currentTarget.value)}>
            {entries.map((entry) => (
              <option key={entry.info.terminalId} value={entry.info.terminalId}>
                {terminalLabel(entry)} · {getFileName(entry.info.cwd)}
              </option>
            ))}
          </select>
        </label>
      )}
      {cwd && (otherCount > 0 || showAll) && (
        <button
          type="button"
          className="terminal-tool terminal-projects"
          aria-label={filterLabel}
          title={filterLabel}
          aria-pressed={showAll}
          onClick={onToggleProjects}
        >
          <span>{filterLabel}</span>
          <span aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
              <path d="M1.5 3h5l1.5 2h6.5v8h-13Z" />
            </svg>
            {showAll ? "−" : otherCount}
          </span>
        </button>
      )}
      <button
        type="button"
        disabled={creating || !cwd}
        className="terminal-tool terminal-add"
        title={t("terminalNew", "New terminal")}
        aria-label={t("terminalNew", "New terminal")}
        onClick={onNew}
      >
        +
      </button>
    </div>
  );
}

/** Keep Enter on Cancel. The PTY may be running an editor or a long-lived foreground job. */
export function EndTerminalDialog({
  entry,
  onCancel,
  onEnd,
}: {
  entry: TerminalEntry;
  onCancel: () => void;
  onEnd: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const cancel = () => {
    ref.current?.close();
    onCancel();
  };
  return (
    <dialog
      ref={ref}
      className="terminal-confirm"
      aria-labelledby="end-terminal-title"
      aria-describedby="end-terminal-detail"
      onCancel={(e) => {
        e.preventDefault();
        cancel();
      }}
    >
      <h3 id="end-terminal-title">{t("terminalEndConfirm", "End {name}?").replace("{name}", terminalLabel(entry))}</h3>
      <p id="end-terminal-detail">
        {t(
          "terminalEndDetail",
          "This ends the shell and interrupts running commands. Unsaved changes may be lost. Hide the panel to keep working in the background.",
        )}
      </p>
      <div>
        <button type="button" onClick={cancel}>
          {t("cancel", "Cancel")}
        </button>
        <button type="button" className="terminal-end" onClick={onEnd}>
          {t("terminalEnd", "End terminal")}
        </button>
      </div>
    </dialog>
  );
}
