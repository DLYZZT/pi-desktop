import { useEffect, useRef } from "react";
import { useI18n } from "@/i18n";
import { getRelativeFilePath } from "@/lib/file-paths";
import { getFileIcon } from "./FileIcons";
import type { FileTab } from "@/lib/file-tab-state";
import { revealTabInStrip } from "./RightPanelTabs";

interface Props {
  tabs: FileTab[];
  projectRoot?: string;
  activeTabId: string;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
}

export function TabBar({ tabs, projectRoot, activeTabId, onSelectTab, onCloseTab }: Props) {
  const labelCounts = new Map<string, number>();
  for (const tab of tabs) labelCounts.set(tab.label, (labelCounts.get(tab.label) ?? 0) + 1);
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-end",
        background: "var(--bg-panel)",
        flexShrink: 0,
        height: 36,
      }}
    >
      {tabs.map((tab) => (
        <FileTabItem
          key={tab.id}
          tab={tab}
          label={labelCounts.get(tab.label) === 1 ? tab.label : getRelativeFilePath(tab.filePath, projectRoot)}
          isActive={tab.id === activeTabId}
          onSelectTab={onSelectTab}
          onCloseTab={onCloseTab}
        />
      ))}
    </div>
  );
}

function FileTabItem({
  tab,
  label,
  isActive,
  onSelectTab,
  onCloseTab,
}: {
  tab: FileTab;
  label: string;
  isActive: boolean;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
}) {
  const { t } = useI18n();
  const closeLabel = t("closePanelTab", "Close {tab}").replace("{tab}", () => label);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isActive) revealTabInStrip(ref.current);
  }, [isActive]);
  return (
    <div
      ref={ref}
      data-panel-tab-id={tab.id}
      data-panel-tab-kind="file"
      className="right-panel-tab"
      data-active={isActive || undefined}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        onCloseTab(tab.id);
      }}
      style={{
        display: "flex",
        alignItems: "center",
        height: 36,
        paddingRight: 6,
        borderRight: "1px solid var(--border)",
        background: isActive ? "var(--bg)" : "var(--bg-panel)",
        cursor: "pointer",
        fontSize: 12,
        color: isActive ? "var(--text)" : "var(--text-muted)",
        whiteSpace: "nowrap",
        maxWidth: 180,
        minWidth: 80,
        flexShrink: 0,
        userSelect: "none",
        transition: "background 0.1s, color 0.1s",
      }}
    >
      <button
        type="button"
        aria-pressed={isActive}
        title={tab.filePath}
        onClick={() => onSelectTab(tab.id)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          minWidth: 0,
          height: "100%",
          padding: "0 6px 0 12px",
          border: 0,
          background: "transparent",
          color: "inherit",
          font: "inherit",
          fontWeight: isActive ? 500 : 400,
          cursor: "pointer",
        }}
      >
        <span aria-hidden="true" style={{ flexShrink: 0, opacity: isActive ? 1 : 0.7, display: "flex" }}>
          {getFileIcon(tab.label, 13)}
        </span>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>
      </button>
      <button
        type="button"
        className="right-panel-tab-close"
        onClick={() => onCloseTab(tab.id)}
        aria-label={closeLabel}
        title={closeLabel}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: 16,
          height: 16,
          background: "transparent",
          border: "none",
          borderRadius: 3,
          color: "var(--text-dim)",
          cursor: "pointer",
          padding: 0,
          flexShrink: 0,
          transition: "background 0.1s, color 0.1s",
        }}
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        >
          <line x1="2" y1="2" x2="8" y2="8" />
          <line x1="8" y1="2" x2="2" y2="8" />
        </svg>
      </button>
    </div>
  );
}
