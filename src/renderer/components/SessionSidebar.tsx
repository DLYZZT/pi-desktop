import { useSessionBodySearch } from "@/hooks/useSessionBodySearch";
import { call, subscribeRunning } from "@/lib/api-client";
import { useEffect, useState, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { SessionInfo } from "@/lib/types";
import { useI18n } from "@/i18n";
import {
  loadUnreadSessionIds as loadStoredUnreadSessionIds,
  saveUnreadSessionIds as saveStoredUnreadSessionIds,
} from "@/lib/unread-session-storage";
import { filterSessionsForQuery, resolveInitialSessionRestore } from "@/lib/session-list";
import type { SessionListStore } from "@/lib/session-list-store";
import { groupSessionsByProject, projectDisplayName, projectDisplayNames } from "@/lib/project-session-groups";
import { normalizeWorktreePathForComparison, worktreePathsEqual } from "@shared/worktree-path";
import { ProjectSessionGroup } from "./sidebar/ProjectSessionGroup";
import { buildSessionTree, PinIcon, SessionTreeItem } from "./sidebar/SessionTree";
import { PiAgentTitle } from "./sidebar/PiAgentTitle";
import { ProjectPicker } from "./sidebar/ProjectPicker";
import { WorktreePicker, type NewWorktreeRequest } from "./sidebar/WorktreePicker";
import { useSidebarWorkspace, getRecentProjects } from "@/hooks/useSidebarWorkspace";

interface Props {
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onNewSession?: (sessionId: string, cwd: string) => void;
  initialSessionId?: string | null;
  onInitialRestoreDone?: () => void;
  sessionList: SessionListStore;
  worktreesRefreshKey?: number;
  newWorktreeRequest: NewWorktreeRequest | null;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot?: string | null) => void;
}

function loadUnreadSessionIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    return loadStoredUnreadSessionIds(window.localStorage);
  } catch {
    return new Set();
  }
}

function saveUnreadSessionIds(ids: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    saveStoredUnreadSessionIds(window.localStorage, ids);
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

const COLLAPSED_PROJECTS_KEY = "pi-desktop:collapsedProjects";
const PINNED_PROJECTS_KEY = "pi-desktop:pinnedProjects";
const PINNED_SESSIONS_KEY = "pi-desktop:pinnedSessions";

function loadStoredStrings(key: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function saveStoredStrings(key: string, values: Iterable<string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify([...values]));
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

function createTemporarySessionId(): string {
  // Generated client-side — no backend call needed. Pi is spawned lazily
  // when the user sends the first message.
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function SessionSidebar({
  selectedSessionId,
  onSelectSession,
  onNewSession,
  initialSessionId,
  onInitialRestoreDone,
  sessionList,
  worktreesRefreshKey,
  newWorktreeRequest,
  onSessionDeleted,
  selectedCwd: selectedCwdProp,
  onCwdChange,
}: Props) {
  const { t } = useI18n();
  const {
    sessions: allSessions,
    loading,
    error: listError,
    runningSessionIds: fallbackRunningIds,
    waitingSessionIds: fallbackWaitingIds,
    projectInfoRevision,
  } = useSyncExternalStore(sessionList.subscribe, sessionList.getSnapshot, sessionList.getSnapshot);
  const error =
    listError == null
      ? null
      : (listError instanceof Error ? listError.message : String(listError)) ||
        t("sessionListLoadFailed", "Failed to load sessions.");
  const {
    selectedCwd,
    setSelectedCwd,
    selectedProject,
    homeDir,
    worktreeState,
    worktreeLoadingCwd,
    registerCreatedWorktree,
    refreshWorktrees,
  } = useSidebarWorkspace({
    allSessions,
    selectedCwd: selectedCwdProp,
    onCwdChange,
    worktreesRefreshKey,
    projectInfoRevision,
  });
  const [searchBody, setSearchBody] = useState(false);
  const [sessionFilter, setSessionFilter] = useState("");
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  const [waitingSessionIds, setWaitingSessionIds] = useState<Set<string>>(() => new Set());
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(
    () => new Set(loadStoredStrings(COLLAPSED_PROJECTS_KEY)),
  );
  // Pinned projects are stored by root path (so an empty pinned project can still be
  // shown); pinned sessions by id.
  const [pinnedProjectRoots, setPinnedProjectRoots] = useState<string[]>(() => loadStoredStrings(PINNED_PROJECTS_KEY));
  const [pinnedSessionIds, setPinnedSessionIds] = useState<Set<string>>(
    () => new Set(loadStoredStrings(PINNED_SESSIONS_KEY)),
  );
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  // Once the live stream has delivered a frame it is the source of truth for
  // running state; late session responses must not overwrite it.
  const streamAuthoritativeRef = useRef(false);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sidebarMountedRef = useRef(false);
  useEffect(() => {
    sidebarMountedRef.current = true;
    return () => {
      sidebarMountedRef.current = false;
      if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
    };
  }, []);

  const loadSessions = useCallback(
    async (showLoading = false) => {
      await sessionList.refresh(showLoading).catch(() => {});
      if (!sidebarMountedRef.current) return;
      if (!showLoading && sessionList.getSnapshot().error === null) {
        setSessionRefreshDone(true);
        if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
        sessionRefreshTimerRef.current = setTimeout(() => {
          sessionRefreshTimerRef.current = null;
          setSessionRefreshDone(false);
        }, 2000);
      }
    },
    [sessionList],
  );

  useEffect(() => {
    if (streamAuthoritativeRef.current) return;
    setRunningSessionIds(new Set(fallbackRunningIds));
    setWaitingSessionIds(new Set(fallbackWaitingIds));
  }, [fallbackRunningIds, fallbackWaitingIds]);

  useEffect(() => {
    if (loading || listError !== null) return;
    const existingIds = new Set(allSessions.map((session) => session.id));
    const prune = (previous: Set<string>) => {
      const next = new Set([...previous].filter((id) => existingIds.has(id)));
      return next.size === previous.size ? previous : next;
    };
    setUnreadSessionIds(prune);
    setPinnedSessionIds(prune);
  }, [allSessions, listError, loading]);

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(unreadSessionIds);
  }, [unreadSessionIds]);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void subscribeRunning((event) => {
      if (disposed) return;
      streamAuthoritativeRef.current = true;
      setRunningSessionIds(new Set(event.sessionIds));
      setWaitingSessionIds(new Set(event.waitingSessionIds));
    })
      .then((off) => {
        if (disposed) off();
        else unsubscribe = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    return sessionList.subscribeDeleted((id) => {
      setUnreadSessionIds((previous) => {
        if (!previous.has(id)) return previous;
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
      setPinnedSessionIds((previous) => {
        if (!previous.has(id)) return previous;
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
      onSessionDeleted?.(id);
    });
  }, [sessionList, onSessionDeleted]);

  useEffect(() => {
    const previous = previousRunningSessionIdsRef.current;
    const completedInBackground = [...previous].filter((id) => !runningSessionIds.has(id) && id !== selectedSessionId);
    const newlyRunning = [...runningSessionIds];

    if (completedInBackground.length > 0 || newlyRunning.length > 0) {
      setUnreadSessionIds((prev) => {
        const next = new Set(prev);
        newlyRunning.forEach((id) => next.delete(id));
        completedInBackground.forEach((id) => next.add(id));
        return next;
      });
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
  }, [runningSessionIds, selectedSessionId]);

  useEffect(() => {
    if (!selectedSessionId) return;
    setUnreadSessionIds((prev) => {
      if (!prev.has(selectedSessionId)) return prev;
      const next = new Set(prev);
      next.delete(selectedSessionId);
      return next;
    });
  }, [selectedSessionId]);

  const restoredRef = useRef(false);

  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    const restore = resolveInitialSessionRestore(
      allSessions,
      initialSessionId,
      loading,
      error !== null,
      restoredRef.current,
    );
    if (restore.status === "wait") return;
    if (restore.status === "restore") {
      restoredRef.current = true;
      setSelectedCwd(restore.session.cwd);
      onSelectSession(restore.session, true);
      return;
    }
    if (restore.status === "not-found") {
      restoredRef.current = true;
      onInitialRestoreDone?.();
    }

    if (selectedCwd !== null) return;
    const projects = getRecentProjects(allSessions);
    if (projects.length > 0) {
      setSelectedCwd(projects[0]);
      return;
    }
    // A project opened before any session exists is not in the session list.
    // Reload would otherwise drop it, and the terminal would ask for a project again.
    let cancelled = false;
    void (async () => {
      try {
        const recent = (await window.piBridge?.getUiState())?.recentCwds?.[0];
        if (cancelled || !recent) return;
        const result = await call("system.validateCwd", { path: recent });
        if (!cancelled && result.ok) setSelectedCwd(result.path);
      } catch {
        // The folder may have been removed since it was opened.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    allSessions,
    error,
    initialSessionId,
    loading,
    onInitialRestoreDone,
    onSelectSession,
    selectedCwd,
    setSelectedCwd,
  ]);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees.
  const handleSessionDeletedFromList = useCallback(
    (id: string) => sessionList.applyChange({ cwd: null, sessionId: id, deleted: true }),
    [sessionList],
  );

  const handleSelectSessionFromList = useCallback(
    (s: SessionInfo) => {
      if (s.cwd) setSelectedCwd(s.cwd);
      onSelectSession(s);
    },
    [onSelectSession, setSelectedCwd],
  );

  const expandProject = useCallback((root: string | null | undefined) => {
    if (!root) return;
    const key = normalizeWorktreePathForComparison(root);
    setCollapsedProjects((previous) => {
      if (!previous.has(key)) return previous;
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
  }, []);

  const toggleProjectCollapsed = useCallback((key: string) => {
    setCollapsedProjects((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  useEffect(() => {
    saveStoredStrings(COLLAPSED_PROJECTS_KEY, collapsedProjects);
  }, [collapsedProjects]);
  useEffect(() => {
    saveStoredStrings(PINNED_PROJECTS_KEY, pinnedProjectRoots);
  }, [pinnedProjectRoots]);
  useEffect(() => {
    saveStoredStrings(PINNED_SESSIONS_KEY, pinnedSessionIds);
  }, [pinnedSessionIds]);

  const toggleProjectPinned = useCallback((root: string) => {
    setPinnedProjectRoots((previous) =>
      previous.some((item) => worktreePathsEqual(item, root))
        ? previous.filter((item) => !worktreePathsEqual(item, root))
        : [...previous, root],
    );
  }, []);
  const toggleSessionPinned = useCallback((id: string) => {
    setPinnedSessionIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // The project of the open session is always expanded, including deep links.
  const selectedSessionRoot = useMemo(() => {
    const session = selectedSessionId ? allSessions.find((s) => s.id === selectedSessionId) : undefined;
    return session ? (session.projectRoot ?? session.cwd) : null;
  }, [allSessions, selectedSessionId]);
  useEffect(() => {
    expandProject(selectedSessionRoot);
  }, [expandProject, selectedSessionRoot]);

  const handleNewSession = useCallback(() => {
    if (!selectedCwd) return;
    expandProject(selectedProject ?? selectedCwd);
    onNewSession?.(createTemporarySessionId(), selectedCwd);
  }, [selectedCwd, selectedProject, expandProject, onNewSession]);

  // A project's "+" keeps the current worktree when it is the active project,
  // otherwise starts in the project root.
  const handleNewSessionInProject = useCallback(
    (root: string) => {
      const cwd = selectedCwd && worktreePathsEqual(selectedProject, root) ? selectedCwd : root;
      setSelectedCwd(cwd);
      expandProject(root);
      onNewSession?.(createTemporarySessionId(), cwd);
    },
    [selectedCwd, selectedProject, setSelectedCwd, expandProject, onNewSession],
  );

  const filterActive = sessionFilter.trim().length > 0;
  const bodySearch = useSessionBodySearch(allSessions, sessionFilter, searchBody);
  const filteredSessions = useMemo(
    () => filterSessionsForQuery(allSessions, sessionFilter, bodySearch.matches, t),
    [allSessions, sessionFilter, bodySearch.matches, t],
  );
  // Sessions of every worktree in a project share one group. Paths come from
  // mixed sources (session files, git output) and may differ in separators or
  // casing on Windows, so grouping uses the normalized comparison key.
  // Pinned sessions move to their own section above the projects.
  const pinnedSessions = useMemo(
    () => filteredSessions.filter((session) => pinnedSessionIds.has(session.id)),
    [filteredSessions, pinnedSessionIds],
  );
  const pinnedTree = useMemo(() => buildSessionTree(pinnedSessions), [pinnedSessions]);
  const pinnedProjectKeys = useMemo(
    () => new Set(pinnedProjectRoots.map((root) => normalizeWorktreePathForComparison(root))),
    [pinnedProjectRoots],
  );
  const projectGroups = useMemo(
    () =>
      groupSessionsByProject(
        filteredSessions,
        filterActive ? [] : [selectedProject, ...pinnedProjectRoots],
        pinnedProjectKeys,
      ),
    [filteredSessions, filterActive, selectedProject, pinnedProjectRoots, pinnedProjectKeys],
  );
  const projectNames = useMemo(() => projectDisplayNames(projectGroups.map((group) => group.root)), [projectGroups]);
  const projectNameOf = useCallback(
    (session: SessionInfo) => projectDisplayName(session.projectRoot ?? session.cwd),
    [],
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Header */}
      <div
        style={{
          padding: "16px 16px 12px",
          borderBottom: "1px solid var(--border)",
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <PiAgentTitle />
          <button
            onClick={() => loadSessions(false)}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: sessionRefreshDone
                ? "color-mix(in srgb, var(--success) 18%, transparent)"
                : "var(--bg-hover)",
              border: `1px solid ${sessionRefreshDone ? "color-mix(in srgb, var(--success) 40%, transparent)" : "var(--border)"}`,
              color: sessionRefreshDone ? "var(--success)" : "var(--text-muted)",
              cursor: "pointer",
              width: 32,
              height: 32,
              borderRadius: 7,
              padding: 0,
              flexShrink: 0,
              transition: "background 0.3s, color 0.3s, border-color 0.3s",
            }}
            onMouseEnter={(e) => {
              if (sessionRefreshDone) return;
              e.currentTarget.style.background = "var(--bg-selected)";
              e.currentTarget.style.color = "var(--accent)";
              e.currentTarget.style.borderColor = "var(--accent-soft-border)";
            }}
            onMouseLeave={(e) => {
              if (sessionRefreshDone) return;
              e.currentTarget.style.background = "var(--bg-hover)";
              e.currentTarget.style.color = "var(--text-muted)";
              e.currentTarget.style.borderColor = "var(--border)";
            }}
            title={t("refresh", "Refresh")}
          >
            {sessionRefreshDone ? (
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="var(--success)"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
            )}
          </button>
        </div>

        <button
          onClick={handleNewSession}
          disabled={!selectedCwd}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
            width: "100%",
            padding: "8px 10px",
            background: selectedCwd ? "var(--text)" : "var(--bg-hover)",
            border: "none",
            color: selectedCwd ? "var(--bg)" : "var(--text-dim)",
            cursor: selectedCwd ? "pointer" : "not-allowed",
            borderRadius: 7,
            fontSize: 12.5,
            fontWeight: 600,
            fontFamily: "var(--font-mono)",
            flexShrink: 0,
            transition: "opacity 0.12s",
            opacity: selectedCwd ? 1 : 0.7,
          }}
          title={
            selectedCwd
              ? `${t("newSessionIn", "New session in selected project")}: ${selectedCwd}`
              : t("selectProjectFirst", "Select a project first")
          }
          onMouseEnter={(e) => {
            if (!selectedCwd) return;
            e.currentTarget.style.opacity = "0.9";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.opacity = selectedCwd ? "1" : "0.7";
          }}
        >
          <span style={{ fontSize: 14, lineHeight: 1 }}>+</span>
          {t("newSession", "new session")}
        </button>
        <WorktreePicker
          selectedCwd={selectedCwd}
          selectedProject={selectedProject}
          homeDir={homeDir}
          worktreeState={worktreeState}
          worktreeLoadingCwd={worktreeLoadingCwd}
          setSelectedCwd={setSelectedCwd}
          onCreated={registerCreatedWorktree}
          onRefresh={refreshWorktrees}
          newRequest={newWorktreeRequest}
        />
      </div>

      {/* Search + project actions (outside the scroll area so the picker can overlay the list) */}
      <div style={{ padding: "10px 10px 6px", flexShrink: 0, position: "relative", zIndex: 5 }}>
        <div
          style={{
            padding: "0 2px 7px 4px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            color: "var(--text-dim)",
            letterSpacing: "0.5px",
            textTransform: "uppercase",
          }}
        >
          <span>{t("projects", "Projects")}</span>
          <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span
              aria-label={t("projectCount", "{count} projects").replace("{count}", String(projectGroups.length))}
              title={t("projectCount", "{count} projects").replace("{count}", String(projectGroups.length))}
            >
              {projectGroups.length}
            </span>
            <ProjectPicker
              variant="icon"
              selectedCwd={selectedCwd}
              selectedProject={selectedProject}
              homeDir={homeDir}
              allSessions={allSessions}
              restoringInitialSession={Boolean(initialSessionId && !restoredRef.current)}
              setSelectedCwd={setSelectedCwd}
            />
          </span>
        </div>
        <div style={{ position: "relative" }}>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
            style={{
              position: "absolute",
              left: 10,
              top: "50%",
              transform: "translateY(-50%)",
              color: "var(--text-dim)",
              pointerEvents: "none",
            }}
          >
            <circle cx="11" cy="11" r="7" />
            <line x1="20" y1="20" x2="16.5" y2="16.5" />
          </svg>
          <input
            type="search"
            maxLength={256}
            value={sessionFilter}
            onChange={(event) => setSessionFilter(event.target.value)}
            placeholder={t("searchSessions", "Search sessions")}
            aria-label={t("searchSessions", "Search sessions")}
            aria-description={t("sessionSearchMetadata", "Title, first message, path, branch or ID")}
            title={t("sessionSearchMetadata", "Title, first message, path, branch or ID")}
            style={{
              width: "100%",
              height: 32,
              padding: sessionFilter ? "0 60px 0 32px" : "0 34px 0 32px",
              border: "1px solid var(--border)",
              borderRadius: 8,
              background: "var(--bg-panel)",
              color: "var(--text)",
              fontSize: 13,
              outline: "none",
            }}
          />
          <button
            type="button"
            onClick={() => setSearchBody((value) => !value)}
            aria-pressed={searchBody}
            title={t("sessionSearchIncludeBody", "Include message text")}
            aria-label={t("sessionSearchIncludeBody", "Include message text")}
            className="sidebar-icon-button"
            style={{
              position: "absolute",
              top: 4,
              right: sessionFilter ? 31 : 4,
              width: 24,
              height: 24,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 0,
              border: 0,
              borderRadius: 6,
              background: searchBody ? "var(--accent-soft)" : "transparent",
              color: searchBody ? "var(--accent)" : "var(--text-dim)",
              cursor: "pointer",
            }}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              <path d="M8 9h8M8 13h5" />
            </svg>
          </button>
          {sessionFilter && (
            <button
              type="button"
              onClick={() => setSessionFilter("")}
              title={t("clearSessionSearch", "Clear session search")}
              aria-label={t("clearSessionSearch", "Clear session search")}
              style={{
                position: "absolute",
                top: 1,
                right: 1,
                width: 30,
                height: 30,
                border: 0,
                borderRadius: 7,
                background: "transparent",
                color: "var(--text-dim)",
                cursor: "pointer",
                fontSize: 18,
                lineHeight: 1,
              }}
            >
              ×
            </button>
          )}
        </div>
        {(bodySearch.pending || bodySearch.incomplete) && (
          <div role="status" style={{ marginTop: 6, padding: "0 4px", fontSize: 12, color: "var(--text-dim)" }}>
            {bodySearch.pending
              ? t("searching", "Searching…")
              : t("sessionSearchIncomplete", "Some conversations could not be searched.")}
          </div>
        )}
      </div>

      {/* Sessions grouped by project */}
      <nav
        aria-label={t("sessions", "Sessions")}
        style={{ flex: "1 1 auto", overflowY: "auto", padding: "2px 6px 10px", minHeight: 80 }}
      >
        {loading && (
          <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 12 }}>
            {t("loading", "Loading…")}
          </div>
        )}
        {error && <div style={{ padding: "12px 14px", color: "var(--danger)", fontSize: 12 }}>{error}</div>}
        {!loading &&
          !error &&
          !bodySearch.pending &&
          !bodySearch.incomplete &&
          projectGroups.length === 0 &&
          pinnedTree.length === 0 && (
            <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 13 }}>
              {filterActive
                ? t("noMatchingSessions", "No matching sessions")
                : t("noSessionsFound", "No sessions found")}
            </div>
          )}
        {pinnedTree.length > 0 && (
          <section aria-labelledby="pinned-sessions-heading" style={{ marginBottom: 6 }}>
            <div
              id="pinned-sessions-heading"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                height: 30,
                margin: "0 4px",
                padding: "0 6px",
                color: "var(--text-muted)",
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              <span style={{ display: "flex", color: "var(--text-dim)" }}>
                <PinIcon size={11} />
              </span>
              {t("pinnedSessions", "Pinned")}
            </div>
            <div role="list" style={{ display: "flex", flexDirection: "column", marginTop: 1 }}>
              {pinnedTree.map((node) => (
                <SessionTreeItem
                  key={node.session.id}
                  node={node}
                  selectedSessionId={selectedSessionId}
                  snippets={bodySearch.matches}
                  waitingSessionIds={waitingSessionIds}
                  runningSessionIds={runningSessionIds}
                  unreadSessionIds={unreadSessionIds}
                  onSelectSession={handleSelectSessionFromList}
                  onRenamed={sessionList.refreshIfDisconnected}
                  onSessionDeleted={handleSessionDeletedFromList}
                  pinnedSessionIds={pinnedSessionIds}
                  onTogglePinned={toggleSessionPinned}
                  contextLabelOf={projectNameOf}
                  depth={0}
                />
              ))}
            </div>
          </section>
        )}
        {projectGroups.map((group) => {
          const display = projectNames.get(group.root);
          return (
            <ProjectSessionGroup
              key={group.key}
              group={group}
              name={display?.name ?? group.root}
              parentName={display?.parent ?? null}
              homeDir={homeDir}
              isActiveProject={worktreePathsEqual(group.root, selectedProject)}
              collapsed={collapsedProjects.has(group.key)}
              filterActive={filterActive}
              selectedSessionId={selectedSessionId}
              snippets={bodySearch.matches}
              runningSessionIds={runningSessionIds}
              waitingSessionIds={waitingSessionIds}
              unreadSessionIds={unreadSessionIds}
              onToggleCollapsed={toggleProjectCollapsed}
              onNewSession={handleNewSessionInProject}
              onSelectSession={handleSelectSessionFromList}
              onRenamed={sessionList.refreshIfDisconnected}
              onSessionDeleted={handleSessionDeletedFromList}
              onToggleProjectPinned={toggleProjectPinned}
              pinnedSessionIds={pinnedSessionIds}
              onToggleSessionPinned={toggleSessionPinned}
            />
          );
        })}
      </nav>
    </div>
  );
}
