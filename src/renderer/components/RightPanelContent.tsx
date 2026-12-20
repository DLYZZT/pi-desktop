import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useI18n } from "@/i18n";
import { call, subscribe } from "@/lib/api-client";
import type { FileTab } from "@/lib/file-tab-state";
import { RIGHT_PANEL_TOOL_IDS } from "@/lib/right-panel-tools";
import { BrowserDock } from "./browser/BrowserDock";
import { TerminalWorkspace } from "./DeferredPanels";
import { FileExplorer } from "./FileExplorer";
import { FileViewer } from "./FileViewer";
import { ProcessPanel } from "./ProcessPanel";
import { RightPanelHome, useRightPanelToolCopy, type RightPanelToolKind } from "./RightPanelTabs";

/** Shells keep running after their tab is closed, so the home page shows how many are left. */
export function useRunningTerminalCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    const refresh = () => {
      void call("terminal.list")
        .then(({ terminals }) => {
          if (!disposed) setCount(terminals.filter((terminal) => terminal.state === "running").length);
        })
        .catch(() => undefined);
    };
    void subscribe("terminal.status", "*", refresh)
      .then((value) => {
        if (disposed) value();
        else {
          unsubscribe = value;
          refresh();
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);
  return count;
}

function Home({
  openTools,
  processBadge,
  terminalBadge,
  onOpenTool,
}: {
  openTools: string[];
  processBadge: ReactNode;
  terminalBadge: ReactNode;
  onOpenTool: (kind: RightPanelToolKind) => void;
}) {
  const { labels, descriptions } = useRightPanelToolCopy();
  const badges: Partial<Record<RightPanelToolKind, ReactNode>> = {
    processes: processBadge,
    terminal: terminalBadge,
  };
  return (
    <RightPanelHome
      items={RIGHT_PANEL_TOOL_IDS.map((kind) => ({
        kind,
        label: labels[kind],
        description: descriptions[kind],
        open: openTools.includes(kind),
        badge: badges[kind],
      }))}
      onOpen={onOpenTool}
    />
  );
}

/** The body of the right panel for the selected tab: one tool, one file, or the home page. */
export function RightPanelContent({
  activeTabId,
  activeFileTab,
  openTools,
  visible,
  ownerSessionId,
  explorerCwd,
  projectRoot,
  fileCwd,
  explorer,
  terminalExpanded,
  onToggleTerminalExpanded,
  processBadge,
  terminalBadge,
  onProcessCountChange,
  onOpenTool,
  onNewWorktree,
  onHerdrSettings,
}: {
  activeTabId: string;
  activeFileTab: FileTab | null;
  openTools: string[];
  visible: boolean;
  ownerSessionId: string | null;
  explorerCwd: string | null;
  projectRoot: string | null;
  fileCwd: string | undefined;
  explorer: Omit<ComponentProps<typeof FileExplorer>, "cwd">;
  terminalExpanded: boolean;
  onToggleTerminalExpanded: () => void;
  processBadge: ReactNode;
  terminalBadge: ReactNode;
  onProcessCountChange: (count: number) => void;
  onOpenTool: (kind: RightPanelToolKind) => void;
  onNewWorktree: () => void;
  onHerdrSettings: () => void;
}) {
  const { t } = useI18n();
  switch (activeTabId as RightPanelToolKind) {
    case "browser":
      return <BrowserDock visible={visible} ownerSessionId={ownerSessionId} />;
    case "terminal":
      return (
        <TerminalWorkspace
          cwd={explorerCwd}
          projectRoot={projectRoot}
          visible={visible}
          expanded={terminalExpanded}
          onToggleExpanded={onToggleTerminalExpanded}
          onNewWorktree={onNewWorktree}
          onHerdrSettings={onHerdrSettings}
        />
      );
    case "processes":
      return <ProcessPanel onActiveCountChange={onProcessCountChange} onOpenBrowser={() => onOpenTool("browser")} />;
    case "explorer":
      return explorerCwd ? (
        <div style={{ height: "100%", overflowY: "auto", overflowX: "hidden", paddingTop: 4 }}>
          <FileExplorer {...explorer} cwd={explorerCwd} />
        </div>
      ) : (
        <div
          style={{
            height: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "var(--text-dim)",
            fontSize: 12,
          }}
        >
          {t("selectProjectToBrowseFiles", "Select a project to browse files")}
        </div>
      );
  }
  return activeFileTab?.filePath ? (
    <FileViewer
      key={activeFileTab.id ?? activeFileTab.filePath}
      filePath={activeFileTab.filePath}
      cwd={fileCwd}
      sourceSessionId={activeFileTab.sourceSessionId}
    />
  ) : (
    <Home openTools={openTools} terminalBadge={terminalBadge} processBadge={processBadge} onOpenTool={onOpenTool} />
  );
}
