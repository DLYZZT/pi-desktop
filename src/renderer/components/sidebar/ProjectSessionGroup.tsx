import { memo, useMemo, useState } from "react";
import type { SessionInfo } from "@/lib/types";
import { useI18n } from "@/i18n";
import { abbreviateHomePath } from "@/lib/display-path";
import type { ProjectSessionGroup as ProjectGroupData } from "@/lib/project-session-groups";
import { buildSessionTree, PinIcon, SessionTreeItem, type SessionTreeNode } from "./SessionTree";

/** Root sessions shown per project before "Show more". */
const COLLAPSED_SESSION_LIMIT = 6;

interface Props {
  group: ProjectGroupData;
  name: string;
  parentName: string | null;
  homeDir: string;
  isActiveProject: boolean;
  collapsed: boolean;
  /** While searching every matching session is shown and groups stay open. */
  filterActive: boolean;
  selectedSessionId: string | null;
  snippets?: ReadonlyMap<string, string>;
  runningSessionIds: Set<string>;
  waitingSessionIds: Set<string>;
  unreadSessionIds: Set<string>;
  onToggleCollapsed: (key: string) => void;
  onNewSession: (root: string) => void;
  onSelectSession: (session: SessionInfo) => void;
  onRenamed?: () => void;
  onSessionDeleted?: (id: string) => void;
  onToggleProjectPinned: (root: string) => void;
  pinnedSessionIds: ReadonlySet<string>;
  onToggleSessionPinned: (id: string) => void;
}

export const ProjectSessionGroup = memo(function ProjectSessionGroup({
  group,
  name,
  parentName,
  homeDir,
  isActiveProject,
  collapsed: collapsedPreference,
  filterActive,
  selectedSessionId,
  snippets,
  runningSessionIds,
  waitingSessionIds,
  unreadSessionIds,
  onToggleCollapsed,
  onNewSession,
  onSelectSession,
  onRenamed,
  onSessionDeleted,
  onToggleProjectPinned,
  pinnedSessionIds,
  onToggleSessionPinned,
}: Props) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const collapsed = collapsedPreference && !filterActive;
  const tree = useMemo(
    () => buildSessionTree(group.sessions.filter((session) => !pinnedSessionIds.has(session.id))),
    [group.sessions, pinnedSessionIds],
  );
  const fullPath = abbreviateHomePath(group.root, homeDir);
  const headingId = `project-group-${encodeURIComponent(group.key)}`;

  const limit = showAll || filterActive ? tree.length : COLLAPSED_SESSION_LIMIT;
  // Keep the open session visible even when it falls beyond the limit.
  const visible = tree.filter((node, index) => index < limit || containsSession(node, selectedSessionId));
  const hiddenCount = tree.length - visible.length;

  const hasActivity = group.sessions.some(
    (session) =>
      runningSessionIds.has(session.id) || waitingSessionIds.has(session.id) || unreadSessionIds.has(session.id),
  );
  const newSessionLabel = t("newSessionInProject", "New session in {project}").replace("{project}", name);
  const pinLabel = (group.pinned ? t("unpinProject", "Unpin {project}") : t("pinProject", "Pin {project}")).replace(
    "{project}",
    name,
  );

  return (
    <section aria-labelledby={headingId} style={{ marginBottom: 6 }}>
      <div
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
        }}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 2,
          height: 30,
          margin: "0 4px",
          paddingRight: 4,
          borderRadius: 7,
          background: hovered ? "var(--bg-hover)" : "transparent",
        }}
      >
        <button
          type="button"
          id={headingId}
          onClick={() => onToggleCollapsed(group.key)}
          aria-expanded={!collapsed}
          title={fullPath}
          style={{
            flex: 1,
            minWidth: 0,
            height: "100%",
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "0 6px",
            border: 0,
            background: "transparent",
            color: isActiveProject ? "var(--text)" : "var(--text-muted)",
            cursor: "pointer",
            textAlign: "left",
            font: "inherit",
          }}
        >
          <svg
            width="10"
            height="10"
            viewBox="0 0 10 10"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{
              flexShrink: 0,
              color: "var(--text-dim)",
              transform: collapsed ? "rotate(-90deg)" : "none",
              transition: "transform 0.15s",
            }}
          >
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
          <span
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              minWidth: 0,
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            {name}
          </span>
          {parentName && (
            <span
              style={{
                flexShrink: 1,
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                color: "var(--text-dim)",
                fontSize: 11,
              }}
            >
              {parentName}
            </span>
          )}
          {collapsed && hasActivity && (
            <span
              aria-label={t("newSessionActivity", "New activity")}
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                flexShrink: 0,
                background: "var(--accent)",
              }}
            />
          )}
        </button>
        {/* Header actions take no space while hidden, so long names keep the full width. */}
        {(hovered || focused || group.pinned) && (
          <button
            type="button"
            onClick={() => onToggleProjectPinned(group.root)}
            title={pinLabel}
            aria-label={pinLabel}
            aria-pressed={group.pinned}
            className="sidebar-icon-button"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 24,
              height: 24,
              padding: 0,
              flexShrink: 0,
              border: "none",
              borderRadius: 6,
              background: "transparent",
              color: group.pinned ? "var(--accent)" : "var(--text-dim)",
              cursor: "pointer",
            }}
          >
            <PinIcon size={13} filled={group.pinned} />
          </button>
        )}
        {(hovered || focused || isActiveProject) && (
          <button
            type="button"
            onClick={() => onNewSession(group.root)}
            title={newSessionLabel}
            aria-label={newSessionLabel}
            className="sidebar-icon-button"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 24,
              height: 24,
              padding: 0,
              flexShrink: 0,
              border: "none",
              borderRadius: 6,
              background: "transparent",
              color: "var(--text-dim)",
              cursor: "pointer",
            }}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
        )}
      </div>
      {!collapsed && (
        <div role="list" style={{ display: "flex", flexDirection: "column", marginTop: 1 }}>
          {visible.map((node) => (
            <SessionTreeItem
              key={node.session.id}
              node={node}
              selectedSessionId={selectedSessionId}
              snippets={snippets}
              waitingSessionIds={waitingSessionIds}
              runningSessionIds={runningSessionIds}
              unreadSessionIds={unreadSessionIds}
              onSelectSession={onSelectSession}
              onRenamed={onRenamed}
              onSessionDeleted={onSessionDeleted}
              pinnedSessionIds={pinnedSessionIds}
              onTogglePinned={onToggleSessionPinned}
              depth={0}
            />
          ))}
          {tree.length === 0 && (
            <div style={{ padding: "4px 12px 6px 28px", color: "var(--text-dim)", fontSize: 12 }}>
              {group.sessions.length
                ? t("projectSessionsInPinned", "Sessions are shown under Pinned.")
                : t("projectNoSessions", "No sessions yet")}
            </div>
          )}
          {!filterActive && (hiddenCount > 0 || (showAll && tree.length > COLLAPSED_SESSION_LIMIT)) && (
            <button
              type="button"
              onClick={() => setShowAll((value) => !value)}
              className="sidebar-text-button"
              style={{
                alignSelf: "flex-start",
                margin: "0 4px",
                padding: "4px 8px 4px 26px",
                border: 0,
                borderRadius: 6,
                background: "transparent",
                color: "var(--text-dim)",
                cursor: "pointer",
                fontSize: 12,
              }}
            >
              {showAll
                ? t("projectShowFewer", "Show less")
                : t("projectShowMore", "Show {count} more").replace("{count}", String(hiddenCount))}
            </button>
          )}
        </div>
      )}
    </section>
  );
});

function containsSession(node: SessionTreeNode, id: string | null): boolean {
  if (!id) return false;
  if (node.session.id === id) return true;
  return node.children.some((child) => containsSession(child, id));
}
