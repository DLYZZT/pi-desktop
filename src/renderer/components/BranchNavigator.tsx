import { useImperativeHandle, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionTreeEntry, SessionTreeNode } from "@/lib/types";
import {
  buildActivePath,
  flattenBranchTree,
  shouldDismissBranchNavigator,
  type BranchTreeRow,
} from "@/lib/branch-navigator-model";
import { useI18n } from "@/i18n";
import { formatNumber } from "@/lib/locale-format";

interface Props {
  tree: SessionTreeNode[];
  activeLeafId: string | null;
  onLeafChange: (leafId: string | null, restoresText?: boolean) => void;
  onOpen: () => void;
  openRef?: React.Ref<() => void>;
}

function getLabel(entry: SessionTreeEntry, t: (key: string, fallback: string) => string): string {
  if (entry.preview) return entry.preview.length > 40 ? `${entry.preview.slice(0, 40)}…` : entry.preview;
  if (entry.role === "assistant") return t("assistantBranch", "[assistant]");
  return entry.type;
}

interface BranchTreeRowProps {
  row: BranchTreeRow;
  activePathIds: Set<string>;
  onSelect: (id: string, restoresText: boolean) => void;
}

function BranchTreeRowView({ row, activePathIds, onSelect }: BranchTreeRowProps) {
  const { language, t } = useI18n();
  const rep = row.representative;
  const isActive = activePathIds.has(rep.entry.id);
  const isOnPath = activePathIds.has(row.node.entry.id) || activePathIds.has(rep.entry.id);
  const label = getLabel(rep.entry, t);
  const role = rep.entry.role ?? null;

  return (
    <button
      type="button"
      className="session-menu-item"
      style={{
        width: "100%",
        textAlign: "left",
        background: "transparent",
        border: 0,
        display: "flex",
        alignItems: "center",
        height: 24,
        cursor: "pointer",
      }}
      onClick={() => onSelect(rep.entry.id, rep.entry.type === "custom_message" || rep.entry.role === "user")}
    >
      {/* Indent guide lines are capped so pathological depth has bounded per-row work. */}
      {row.guideLines.map((hasLine, index) => (
        <div
          key={index}
          style={{
            width: 16,
            flexShrink: 0,
            position: "relative",
            height: "100%",
            alignSelf: "stretch",
          }}
        >
          {hasLine && (
            <div
              style={{
                position: "absolute",
                left: 7,
                top: 0,
                bottom: 0,
                width: 1,
                background: "var(--border)",
              }}
            />
          )}
        </div>
      ))}

      {row.depth > row.guideLines.length && (
        <div
          title={t("branchDepth", "Branch depth {depth}").replace("{depth}", formatNumber(row.depth + 1, language))}
          style={{ width: 16, flexShrink: 0, color: "var(--text-dim)", fontSize: 10, textAlign: "center" }}
        >
          …
        </div>
      )}

      {/* Branch connector */}
      <div style={{ width: 16, flexShrink: 0, position: "relative", height: "100%", alignSelf: "stretch" }}>
        {/* vertical line up (to parent) */}
        <div
          style={{
            position: "absolute",
            left: 7,
            top: 0,
            bottom: row.isLast ? "50%" : 0,
            width: 1,
            background: "var(--border)",
          }}
        />
        {/* horizontal line to node */}
        <div
          style={{
            position: "absolute",
            left: 7,
            top: "50%",
            width: 9,
            height: 1,
            background: "var(--border)",
          }}
        />
      </div>

      {/* Node dot */}
      <div
        style={{
          width: 7,
          height: 7,
          borderRadius: "50%",
          flexShrink: 0,
          background: isActive ? "var(--accent)" : isOnPath ? "var(--text-muted)" : "var(--border)",
          border: isActive ? "none" : "1px solid var(--text-dim)",
          marginRight: 6,
          transition: "background 0.12s",
        }}
      />

      {/* Role badge */}
      {role && (
        <span
          style={{
            fontSize: 9,
            fontFamily: "var(--font-mono)",
            color: role === "user" ? "var(--accent)" : "var(--text-dim)",
            background: role === "user" ? "var(--accent-soft)" : "var(--bg-hover)",
            border: `1px solid ${role === "user" ? "var(--accent-soft-border)" : "var(--border)"}`,
            borderRadius: 3,
            padding: "0 4px",
            marginRight: 5,
            flexShrink: 0,
            lineHeight: "16px",
          }}
        >
          {role === "user" ? "U" : "A"}
        </span>
      )}

      {/* Skipped indicator */}
      {row.skipped > 0 && (
        <span style={{ fontSize: 10, color: "var(--text-dim)", marginRight: 5, flexShrink: 0 }}>+{row.skipped}</span>
      )}

      {/* Label */}
      <span
        style={{
          fontSize: 11,
          color: isActive ? "var(--text)" : isOnPath ? "var(--text-muted)" : "var(--text-dim)",
          fontWeight: isActive ? 500 : 400,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          flex: 1,
          minWidth: 0,
        }}
      >
        {label}
      </span>
    </button>
  );
}

function BranchTreeRows({
  rows,
  activePathIds,
  onSelect,
}: {
  rows: BranchTreeRow[];
  activePathIds: Set<string>;
  onSelect: (id: string, restoresText: boolean) => void;
}) {
  return rows.map((row) => (
    <BranchTreeRowView key={row.key} row={row} activePathIds={activePathIds} onSelect={onSelect} />
  ));
}

export function BranchNavigator({ tree, activeLeafId, onLeafChange, onOpen, openRef }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useImperativeHandle(openRef, () => () => {
    onOpen();
    setOpen(true);
    buttonRef.current?.focus();
  });
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const button = buttonRef.current;
    const toolbar = panel?.offsetParent;
    if (!open || !panel || !button || !(toolbar instanceof HTMLElement)) return;

    const position = () => {
      const offset = button.getBoundingClientRect().left - toolbar.getBoundingClientRect().left;
      panel.style.left = Math.max(8, Math.min(offset, toolbar.clientWidth - panel.offsetWidth - 8)) + "px";
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [open]);

  useEffect(() => {
    const root = rootRef.current;
    if (!open || !root) return;
    const handleDismiss = (event: Event) => {
      if (!shouldDismissBranchNavigator(event, root)) return;
      setOpen(false);
      if (event.type === "keydown") buttonRef.current?.focus();
    };
    document.addEventListener("keydown", handleDismiss);
    document.addEventListener("pointerdown", handleDismiss, true);
    return () => {
      document.removeEventListener("keydown", handleDismiss);
      document.removeEventListener("pointerdown", handleDismiss, true);
    };
  }, [open]);

  const activePathIds = useMemo(
    () => (open ? buildActivePath(tree, activeLeafId) : new Set<string>()),
    [open, tree, activeLeafId],
  );
  const rows = useMemo(() => (open ? flattenBranchTree(tree) : []), [open, tree]);
  const label = t("branches", "Branches");

  return (
    <div
      ref={rootRef}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="session-branch-trigger"
        title={label}
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          if (!open) onOpen();
          setOpen(!open);
        }}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <line x1="6" y1="3" x2="6" y2="15" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </svg>
      </button>
      {open && (
        <div id={panelId} ref={panelRef} className="session-branch-popover" role="region" aria-label={label}>
          <BranchTreeRows
            rows={rows}
            activePathIds={activePathIds}
            onSelect={(id, restoresText) => {
              setOpen(false);
              buttonRef.current?.focus();
              onLeafChange(id, restoresText);
            }}
          />
        </div>
      )}
    </div>
  );
}
