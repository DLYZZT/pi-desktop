import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useI18n } from "@/i18n";
import { worktreePathsEqual } from "@shared/worktree-path";
import { herdrRuntimeStatusLabel } from "../herdr/herdr-ui-copy";
import { useAgentLaunch } from "@/hooks/useAgentLaunch";
import { useHerdrFleet } from "@/hooks/useHerdrFleet";
import { useHerdrRuntime } from "@/hooks/useHerdrRuntime";
import { agentTerminalTabs, type AgentTerminalNotice } from "@/lib/agent-terminal-tabs";
import { TerminalDock } from "../herdr/TerminalDock";
import type { AgentTabsModel } from "./AgentTabs";
import { TerminalPanel, toolButtonStyle } from "./TerminalPanel";

/** One panel for the user's own shells and the Herdr Agents they opened. The two never share a connection. */
export function TerminalWorkspace({
  cwd,
  projectRoot,
  visible,
  expanded,
  onToggleExpanded,
  onNewWorktree,
  onHerdrSettings,
}: {
  cwd: string | null;
  projectRoot: string | null;
  visible: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  onNewWorktree: () => void;
  onHerdrSettings: () => void;
}) {
  const { tabs, activeId, notice } = useSyncExternalStore(agentTerminalTabs.subscribe, agentTerminalTabs.getSnapshot);
  const { runtime } = useHerdrRuntime();
  const ready = runtime?.status === "ready";
  const session = runtime?.sessionName ?? "";
  const { fleet, refresh } = useHerdrFleet(ready);
  const panes = ready && fleet && !fleet.stale ? fleet.panes : null;
  // Until the status is known, a restored Agent tab must not give way to a shell.
  const enabled = runtime?.status !== "disabled";
  const { t } = useI18n();
  const unavailable = !ready
    ? herdrRuntimeStatusLabel(runtime?.status, t)
    : !runtime.capabilities.agentControl
      ? t("terminalNoAgentControl", "Agent launch is unavailable")
      : null;
  const { kinds, preparing, starting, error, launch, dismissError } = useAgentLaunch(runtime, cwd, refresh);
  const attached = runtime?.mode === "attach";

  useEffect(() => {
    if (panes) agentTerminalTabs.reconcile(panes, session);
  }, [panes, session]);

  const agents = useMemo<AgentTabsModel | null>(() => {
    if (!enabled) return null;
    const live = new Map(panes?.map((pane) => [pane.terminalId, pane]));
    const opened = new Set(tabs.map((tab) => tab.terminalId));
    return {
      tabs: tabs.map((tab) => {
        const pane = tab.session === session ? live.get(tab.terminalId) : undefined;
        // Until Herdr names the Agent, the pane is still an unnamed shell.
        const kind = pane && !pane.agent ? starting.get(pane.id) : undefined;
        return kind ? { tab: { ...tab, label: kind }, pane, starting: true } : { tab, pane };
      }),
      activeId,
      available: (panes ?? []).filter((pane) => pane.agent && !opened.has(pane.terminalId)),
      launch: {
        kinds: unavailable ? [] : kinds,
        unavailable,
        onHerdrSettings,
        attached,
        neighbours: (panes ?? []).filter((pane) => pane.agent && worktreePathsEqual(pane.cwd, cwd)).length,
        preparing,
        error,
        onLaunch: (kind) => void launch(kind),
        onDismissError: dismissError,
        onNewWorktree,
      },
      onSelect: (terminalId) => agentTerminalTabs.select(terminalId),
      onOpen: (pane) => agentTerminalTabs.open(pane, session),
      onClose: (terminalId) => agentTerminalTabs.close(terminalId),
    };
  }, [
    activeId,
    attached,
    cwd,
    dismissError,
    enabled,
    error,
    kinds,
    launch,
    onNewWorktree,
    onHerdrSettings,
    unavailable,
    panes,
    preparing,
    session,
    starting,
    tabs,
  ]);

  const active = agents?.tabs.find(({ tab }) => tab.terminalId === activeId);
  const gridKey = active ? JSON.stringify([active.tab.session, active.tab.terminalId]) : "";
  const showsAgent = Boolean(active || notice);
  // Only Agent views offer the wide layout, so a shell must not be left in it.
  useEffect(() => {
    if (expanded && !active) onToggleExpanded();
  }, [active, expanded, onToggleExpanded]);

  return (
    <TerminalPanel
      cwd={cwd}
      projectRoot={projectRoot}
      visible={visible}
      agents={agents}
      onShowShell={agentTerminalTabs.showShell}
    >
      {!showsAgent ? null : active ? (
        <TerminalDock
          key={gridKey}
          gridKey={gridKey}
          onHerdrSettings={onHerdrSettings}
          paneId={active.tab.paneId}
          label={active.tab.label}
          pane={active.pane ?? null}
          runtime={runtime}
          refreshFleet={refresh}
          visible={visible}
          expanded={expanded}
          onToggleExpanded={onToggleExpanded}
        />
      ) : (
        notice && <AgentNotice notice={notice} />
      )}
    </TerminalPanel>
  );
}

function AgentNotice({ notice }: { notice: AgentTerminalNotice }) {
  const { t } = useI18n();
  return (
    <div style={{ height: "100%", display: "grid", placeItems: "center", padding: 24, textAlign: "center" }}>
      <div
        role="status"
        data-agent-notice={notice}
        style={{ maxWidth: 300, fontSize: 12, lineHeight: 1.65, color: "#a9bad0" }}
      >
        <div style={{ color: "#edf5fd", fontSize: 13, fontWeight: 650 }}>
          {notice === "opening"
            ? t("herdrPaneOpening", "Opening the Agent…")
            : notice === "closed"
              ? t("herdrPaneClosed", "This Agent's pane was closed")
              : t("herdrPaneMissing", "This Agent could not be opened")}
        </div>
        {notice !== "opening" && (
          <>
            <p style={{ margin: "7px 0 14px" }}>
              {notice === "closed"
                ? t("herdrPaneClosedHint", "Open another Agent from the list in the tab bar or from Agent Fleet.")
                : t(
                    "herdrPaneMissingHint",
                    "Its pane was closed, or Herdr is not connected. Check Agent Fleet for what is running now.",
                  )}
            </p>
            <button type="button" style={toolButtonStyle} onClick={agentTerminalTabs.showShell}>
              {t("terminalReturnLocal", "Back to local terminals")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
