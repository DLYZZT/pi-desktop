import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type WheelEvent,
} from "react";
import { useI18n } from "@/i18n";
import { bindPanelTabReorder, type PanelTabMoveHandler } from "@/lib/panel-tab-reorder";
import type { RightPanelToolKind } from "@/lib/right-panel-tools";

export type { RightPanelToolKind };

export function useRightPanelToolCopy(): {
  labels: Record<RightPanelToolKind, string>;
  descriptions: Record<RightPanelToolKind, string>;
} {
  const { t } = useI18n();
  return {
    labels: {
      explorer: t("explorer", "Explorer"),
      browser: t("browser", "Browser"),
      terminal: t("terminal", "Terminal"),
      processes: t("processes", "Processes"),
      "herdr-terminal": t("herdrTerminal", "Herdr Terminal"),
    },
    descriptions: {
      explorer: t("panelHomeExplorerHint", "Browse the project's files and open them in tabs."),
      browser: t("panelHomeBrowserHint", "Built-in browser shared with the agent's browser tools."),
      terminal: t("panelHomeTerminalHint", "Your own shell in this project. Agents have no access to it."),
      processes: t("panelHomeProcessesHint", "Dev servers and watchers started for this project."),
      "herdr-terminal": t("panelHomeHerdrHint", "Watch or take over a Herdr agent pane."),
    },
  };
}

export function RightPanelCountBadge({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return (
    <span
      style={{
        minWidth: 16,
        height: 16,
        padding: "0 4px",
        display: "inline-grid",
        placeItems: "center",
        borderRadius: 8,
        background: alert ? "#dc2626" : "var(--accent)",
        color: "white",
        fontSize: 9,
        fontWeight: 700,
      }}
    >
      {children}
    </span>
  );
}

/**
 * The tab strip hides its scrollbar, so it fades the edge where more tabs are
 * hidden and turns a vertical mouse wheel into horizontal scrolling.
 */
export function usePanelTabStrip<T extends HTMLElement>(onMove: PanelTabMoveHandler) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const strip = ref.current;
    if (strip) return bindPanelTabReorder(strip, onMove);
  }, [onMove]);
  const [edges, setEdges] = useState({ left: false, right: false });
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((previous) => (previous.left === left && previous.right === right ? previous : { left, right }));
  }, []);
  // Tabs open, close and move on re-render; measuring is cheap and only updates on change.
  useLayoutEffect(() => {
    update();
  });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [update]);
  const onWheel = useCallback((event: WheelEvent<T>) => {
    const el = event.currentTarget;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || el.scrollWidth <= el.clientWidth) return;
    el.scrollLeft += event.deltaY;
  }, []);
  const mask =
    edges.left || edges.right
      ? `linear-gradient(to right, ${edges.left ? "transparent, black 24px" : "black"}, ${
          edges.right ? "black calc(100% - 24px), transparent" : "black"
        })`
      : undefined;
  const style: CSSProperties = mask ? { maskImage: mask, WebkitMaskImage: mask } : {};
  return { ref, onScroll: update, onWheel, style };
}

/** Scroll only the tab strip (never outer containers) so the given tab is fully visible. */
export function revealTabInStrip(tab: HTMLElement | null): void {
  const strip = tab?.closest<HTMLElement>(".right-panel-tab-strip");
  if (!tab || !strip) return;
  const tabRect = tab.getBoundingClientRect();
  const stripRect = strip.getBoundingClientRect();
  if (tabRect.left < stripRect.left) strip.scrollLeft -= stripRect.left - tabRect.left;
  else if (tabRect.right > stripRect.right) strip.scrollLeft += tabRect.right - stripRect.right;
}

export function RightPanelToolIcon({ kind, size = 13 }: { kind: RightPanelToolKind | "home"; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    style: { flexShrink: 0 },
  };
  switch (kind) {
    case "home":
      return (
        <svg {...common}>
          <path d="M3 10.5 12 3l9 7.5" />
          <path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5" />
        </svg>
      );
    case "explorer":
      return (
        <svg {...common}>
          <path d="M3 5a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
        </svg>
      );
    case "browser":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" />
        </svg>
      );
    case "terminal":
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="m7 9 3 3-3 3M13 15h4" />
        </svg>
      );
    case "processes":
      return (
        <svg {...common}>
          <path d="M3 12h4l3-8 4 16 3-8h4" />
        </svg>
      );
    case "herdr-terminal":
      return (
        <svg {...common}>
          <path d="m5 7 5 5-5 5" />
          <path d="M12 18h7" />
        </svg>
      );
  }
}

/** A right-panel tab for a tool (Explorer, Browser, …): select on click, close with × or middle click. */
export function RightPanelToolTab({
  kind,
  label,
  active,
  badge,
  onSelect,
  onClose,
}: {
  kind: RightPanelToolKind;
  label: string;
  active: boolean;
  badge?: ReactNode;
  onSelect: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tab = ref.current;
    if (!active || !tab) return;
    const reveal = () => revealTabInStrip(tab);
    reveal();
    const strip = tab.closest(".right-panel-tab-strip");
    if (!strip || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(tab);
    return () => observer.disconnect();
  }, [active]);
  const closeLabel =
    kind === "terminal"
      ? t("terminalHide", "Hide terminal panel (shells keep running)")
      : t("closePanelTab", "Close {tab}").replace("{tab}", label);
  return (
    <div
      ref={ref}
      data-panel-tab-id={kind}
      data-panel-tab-kind="tool"
      className="right-panel-tab"
      data-active={active ? "true" : undefined}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        onClose();
      }}
      style={{
        display: "flex",
        alignItems: "center",
        height: 36,
        flexShrink: 0,
        borderRight: "1px solid var(--border)",
        background: active ? "var(--bg)" : "var(--bg-panel)",
        color: active ? "var(--text)" : "var(--text-muted)",
      }}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={active}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          height: "100%",
          padding: "0 4px 0 12px",
          border: "none",
          background: "transparent",
          color: "inherit",
          cursor: "pointer",
          fontSize: 12,
          fontWeight: active ? 500 : 400,
          whiteSpace: "nowrap",
        }}
      >
        <RightPanelToolIcon kind={kind} />
        {label}
        {badge}
      </button>
      <button
        type="button"
        className="right-panel-tab-close"
        onClick={onClose}
        title={closeLabel}
        aria-label={closeLabel}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: 16,
          height: 16,
          marginRight: 6,
          padding: 0,
          border: "none",
          borderRadius: 3,
          background: "transparent",
          color: "var(--text-dim)",
          cursor: "pointer",
          flexShrink: 0,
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
          aria-hidden="true"
        >
          <line x1="2" y1="2" x2="8" y2="8" />
          <line x1="8" y1="2" x2="2" y2="8" />
        </svg>
      </button>
    </div>
  );
}

export interface RightPanelHomeItem {
  kind: RightPanelToolKind;
  label: string;
  description: string;
  open: boolean;
  badge?: ReactNode;
}

/** The pinned home page of the right panel: opens (or switches to) a tool tab. */
export function RightPanelHome({
  items,
  onOpen,
}: {
  items: RightPanelHomeItem[];
  onOpen: (kind: RightPanelToolKind) => void;
}) {
  const { t } = useI18n();
  return (
    <div style={{ height: "100%", overflowY: "auto", display: "flex", justifyContent: "center" }}>
      <div style={{ width: "100%", maxWidth: 520, padding: "56px 20px 24px" }}>
        <div style={{ fontSize: 15, fontWeight: 650, color: "var(--text)" }}>{t("panelHomeTitle", "Open a panel")}</div>
        <div style={{ marginTop: 4, fontSize: 12, color: "var(--text-dim)" }}>
          {t("panelHomeHint", "Closed tabs can be reopened here at any time.")}
        </div>
        <div
          style={{
            marginTop: 18,
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))",
            gap: 10,
          }}
        >
          {items.map((item) => (
            <button
              key={item.kind}
              type="button"
              className="right-panel-home-card"
              onClick={() => onOpen(item.kind)}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 10,
                padding: "12px 12px 13px",
                border: "1px solid var(--border)",
                borderRadius: 10,
                background: "var(--bg-panel)",
                color: "var(--text)",
                cursor: "pointer",
                textAlign: "left",
                font: "inherit",
              }}
            >
              <span
                style={{
                  display: "grid",
                  placeItems: "center",
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  flexShrink: 0,
                  background: "var(--bg-hover)",
                  color: "var(--text-muted)",
                }}
              >
                <RightPanelToolIcon kind={item.kind} size={15} />
              </span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 600 }}>
                  {item.label}
                  {item.badge}
                  {item.open && (
                    <span
                      style={{
                        marginLeft: "auto",
                        fontSize: 11,
                        fontWeight: 400,
                        color: "var(--text-dim)",
                      }}
                    >
                      {t("panelHomeTabOpen", "Open")}
                    </span>
                  )}
                </span>
                <span
                  style={{
                    display: "block",
                    marginTop: 3,
                    fontSize: 12,
                    lineHeight: 1.45,
                    color: "var(--text-dim)",
                  }}
                >
                  {item.description}
                </span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
