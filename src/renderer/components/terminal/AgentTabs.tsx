import { worktreePathsEqual } from "@shared/worktree-path";
import type { HerdrAgentState, HerdrPane } from "@contract/herdr";
import { useI18n } from "@/i18n";
import { getFileName } from "@/lib/file-paths";
import type { AgentTerminalTab } from "@/lib/agent-terminal-tabs";
import type { AgentLaunchModel } from "./NewTerminalMenu";
import { herdrAgentStateColor, herdrAgentStateLabel } from "../herdr/herdr-ui-copy";

export interface AgentTabView {
  tab: AgentTerminalTab;
  /** Absent while Herdr is disconnected. */
  pane?: HerdrPane;
  /** Started from this window and not confirmed by Herdr yet. */
  starting?: boolean;
}

/** What the terminal tab strip needs to know about Herdr. */
export interface AgentTabsModel {
  tabs: readonly AgentTabView[];
  activeId: string | null;
  /** Running Agents without a tab. */
  available: readonly HerdrPane[];
  launch: AgentLaunchModel;
  onSelect: (terminalId: string) => void;
  onOpen: (pane: HerdrPane) => void;
  onClose: (terminalId: string) => void;
}

type Translate = (key: string, fallback: string) => string;
export function agentTabState(pane: HerdrPane | undefined, starting: boolean | undefined, t: Translate) {
  const state = pane?.agent?.state;
  const launching = starting || (pane?.agent?.launchPending && state === "unknown");
  return launching
    ? t("agentStateLaunching", "Starting")
    : pane
      ? pane.agent
        ? herdrAgentStateLabel(pane.agent.state, t)
        : t("shellPane", "Shell pane")
      : t("terminalStateClosed", "Disconnected");
}

export function agentListLabel(
  label: string,
  paneId: string,
  pane: HerdrPane | undefined,
  starting: boolean | undefined,
  t: Translate,
) {
  const directory = pane?.cwd ?? pane?.foregroundCwd;
  return [
    label,
    directory && getFileName(directory),
    agentTabState(pane, starting, t),
    label === paneId ? null : paneId,
  ]
    .filter(Boolean)
    .join(" · ");
}

function AgentIcon({ state }: { state?: HerdrAgentState }) {
  return (
    <svg className="terminal-agent-icon" width="9" height="9" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M5 0 10 5 5 10 0 5Z" fill={herdrAgentStateColor(state)} />
    </svg>
  );
}

export function AgentTab({
  view,
  selected,
  cwd,
  onSelect,
  onClose,
  onMove,
}: {
  view: AgentTabView;
  selected: boolean;
  cwd: string | null;
  onSelect: () => void;
  onClose: () => void;
  onMove: (step: -1 | 1) => void;
}) {
  const { t } = useI18n();
  const { pane } = view;
  const { label, paneId } = view.tab;
  const state = pane?.agent?.state;
  const stateText = agentTabState(pane, view.starting, t);
  const directory = pane?.cwd ?? pane?.foregroundCwd;
  const stop = t("agentTabClose", "Stop watching (the Agent keeps running)");
  return (
    <div className="terminal-chip" data-agent-tab={view.tab.terminalId} data-selected={selected}>
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        title={[`${label} · ${paneId}`, pane?.title, stateText, directory].filter(Boolean).join("\n")}
        onClick={onSelect}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          onMove(event.key === "ArrowLeft" ? -1 : 1);
        }}
      >
        <AgentIcon state={state} />
        <span className="terminal-label">{label}</span>
        <span className="terminal-agent-state" data-blocked={state === "blocked"}>
          {stateText}
        </span>
        {directory && cwd && !worktreePathsEqual(directory, cwd) && (
          <span className="terminal-directory">{getFileName(directory)}</span>
        )}
      </button>
      <button type="button" className="terminal-unwatch" title={stop} aria-label={`${stop} ${label}`} onClick={onClose}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <path d="M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8ZM2.5 13.5l11-11" />
        </svg>
      </button>
    </div>
  );
}
