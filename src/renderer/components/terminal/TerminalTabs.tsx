import { type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";
import { worktreePathsEqual } from "@shared/worktree-path";
import { useI18n } from "@/i18n";
import { getFileName } from "@/lib/file-paths";
import { terminalRegistry, type TerminalEntry } from "@/lib/terminal-registry";
import { agentPaneLabel } from "@/lib/agent-terminal-tabs";
import { agentListLabel, AgentTab, type AgentTabsModel } from "./AgentTabs";
import { NewTerminalMenu } from "./NewTerminalMenu";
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
  agents,
  onSelect,
  onClose,
  onNew,
  onToggleProjects,
  agentMenuRef,
}: {
  entries: readonly TerminalEntry[];
  activeId: string | null;
  cwd: string | null;
  otherCount: number;
  showAll: boolean;
  creating: boolean;
  /** Null while Herdr is turned off. */
  agents: AgentTabsModel | null;
  onSelect: (id: string, focusShell?: boolean) => void;
  onClose: (entry: TerminalEntry) => void;
  onNew: () => void;
  onToggleProjects: () => void;
  agentMenuRef: Ref<() => void>;
}) {
  const { t } = useI18n();
  const strip = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const overflow = edges.left || edges.right;
  const scroll = (direction: number) => {
    const list = strip.current;
    if (list) list.scrollLeft += direction * Math.max(48, list.clientWidth - 32);
  };
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => {
    const renameActive = (event: KeyboardEvent) => {
      if (event.key !== "F2" || event.defaultPrevented || event.repeat || !activeId || editing) return;
      const panel = strip.current?.closest("[data-terminal-panel]");
      const target = event.target;
      if (!panel || !(target instanceof Node) || !panel.contains(target)) return;
      // Vim and other full-screen programs keep F2. At the shell prompt, F2 renames the tab.
      if (terminalRegistry.usingAlternateScreen(activeId)) return;
      event.preventDefault();
      setEditing(activeId);
    };
    window.addEventListener("keydown", renameActive);
    return () => window.removeEventListener("keydown", renameActive);
  }, [activeId, editing]);
  const listLabel = t("terminalList", "Open terminals");
  const rename = t("terminalRename", "Rename terminal");
  const filterLabel = showAll
    ? t("terminalThisProject", "This project only")
    : t("terminalOtherProjects", "Other projects ({count})").replace("{count}", String(otherCount));

  useLayoutEffect(() => {
    const list = strip.current;
    const tab = list?.querySelector<HTMLElement>('[data-selected="true"]');
    if (!list) return;
    const update = () => {
      const wide = list.scrollWidth > (list.parentElement?.clientWidth ?? list.clientWidth) + 1;
      const left = wide && list.scrollLeft > 1;
      const right = wide && list.scrollLeft + list.clientWidth < list.scrollWidth - 1;
      setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    const reveal = () => {
      update();
      if (!tab) return;
      const bounds = list.getBoundingClientRect();
      const rect = tab.getBoundingClientRect();
      if (rect.left < bounds.left) list.scrollLeft -= bounds.left - rect.left;
      else if (rect.right > bounds.right) list.scrollLeft += rect.right - bounds.right;
    };
    reveal();
    list.addEventListener("scroll", update);
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    for (const child of list.children) observer.observe(child);
    return () => {
      list.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [activeId, agents?.activeId, agents?.tabs.length, entries.length, editing]);

  const agentTabs = agents?.tabs ?? [];
  // Stay in the tab list: the next arrow key must not go to a terminal.
  const moveFrom = (index: number, step: -1 | 1) => {
    const count = entries.length + agentTabs.length;
    const next = (index + step + count) % count;
    if (next < entries.length) onSelect(entries[next].info.terminalId, false);
    else agents?.onSelect(agentTabs[next - entries.length].tab.terminalId);
    strip.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };

  // An untouched name stays automatic and keeps following the shell's title.
  const finishRename = (id: string, input: HTMLInputElement) => {
    if (input.value !== input.defaultValue) terminalRegistry.rename(id, input.value);
    setEditing(null);
  };

  return (
    <div className="terminal-toolbar">
      <div className="terminal-nav">
        {overflow && (
          <button
            type="button"
            className="terminal-scroll"
            aria-label={t("terminalScrollLeft", "Show earlier tabs")}
            disabled={!edges.left}
            onClick={() => scroll(-1)}
          >
            ‹
          </button>
        )}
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
                        moveFrom(index, e.key === "ArrowLeft" ? -1 : 1);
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
          {entries.length > 0 && agentTabs.length > 0 && <span className="terminal-divider" aria-hidden="true" />}
          {agentTabs.map((view, index) => {
            const { terminalId } = view.tab;
            return (
              <AgentTab
                key={terminalId}
                view={view}
                selected={terminalId === agents?.activeId}
                cwd={cwd}
                onSelect={() => agents?.onSelect(terminalId)}
                onClose={() => agents?.onClose(terminalId)}
                onMove={(step) => moveFrom(entries.length + index, step)}
              />
            );
          })}
        </div>
        {overflow && (
          <button
            type="button"
            className="terminal-scroll"
            aria-label={t("terminalScrollRight", "Show later tabs")}
            disabled={!edges.right}
            onClick={() => scroll(1)}
          >
            ›
          </button>
        )}
      </div>
      {(entries.length + agentTabs.length > 1 ||
        !!agents?.available.length ||
        (!activeId && !agents?.activeId && entries.length > 0)) && (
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
          <select
            aria-label={listLabel}
            value={activeId ?? agents?.activeId ?? ""}
            onChange={(e) => {
              const id = e.currentTarget.value;
              const unopened = agents?.available.find((pane) => pane.terminalId === id);
              if (unopened) agents?.onOpen(unopened);
              else if (agentTabs.some(({ tab }) => tab.terminalId === id)) agents?.onSelect(id);
              else if (id) onSelect(id);
            }}
          >
            {!activeId && !agents?.activeId && <option value="" />}
            {entries.map((entry) => (
              <option key={entry.info.terminalId} value={entry.info.terminalId}>
                {terminalLabel(entry)} · {getFileName(entry.info.cwd)}
              </option>
            ))}
            {agentTabs.length > 0 && (
              <optgroup label={t("agentTabsOpen", "Open Agents")}>
                {agentTabs.map(({ tab, pane, starting }) => (
                  <option key={tab.terminalId} value={tab.terminalId}>
                    {agentListLabel(tab.label, tab.paneId, pane, starting, t)}
                  </option>
                ))}
              </optgroup>
            )}
            {!!agents?.available.length && (
              <optgroup label={t("agentTabsAvailable", "Other running Agents")}>
                {agents.available.map((pane) => (
                  <option key={pane.terminalId} value={pane.terminalId}>
                    {agentListLabel(agentPaneLabel(pane), pane.id, pane, false, t)}
                  </option>
                ))}
              </optgroup>
            )}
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
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onToggleProjects();
          }}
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
      <NewTerminalMenu
        agentMenuRef={agentMenuRef}
        cwd={cwd}
        creating={creating}
        launch={agents?.launch ?? null}
        onNewShell={onNew}
      />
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
        <bdi className="terminal-confirm-target">{entry.info.cwd}</bdi>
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
