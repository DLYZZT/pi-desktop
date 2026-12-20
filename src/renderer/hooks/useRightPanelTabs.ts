import { useEffect, useRef, type Dispatch, type RefObject } from "react";
import { PANEL_HOME_TAB_ID, type FileTab, type FileTabAction, type FileTabState } from "@/lib/file-tab-state";
import { currentPanelTabId } from "@/lib/right-panel-tools";
import { readProjectPanelTabs, writeProjectPanelTabs } from "@/lib/panel-project-tabs";
import { normalizeWorktreePathForComparison, worktreePathsEqual } from "@shared/worktree-path";

const RIGHT_PANEL_TOOLS_STORAGE_KEY = "pi-desktop:rightPanelTools";

function loadOpenTools<T extends string>(toolIds: readonly T[]): T[] {
  try {
    const raw = window.localStorage.getItem(RIGHT_PANEL_TOOLS_STORAGE_KEY);
    if (raw === null) return [...toolIds];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...toolIds];
    const saved = parsed.map((id) => currentPanelTabId(String(id)));
    return toolIds.filter((id) => saved.includes(id)).sort((a, b) => saved.indexOf(a) - saved.indexOf(b));
  } catch {
    return [...toolIds];
  }
}

/**
 * Initial right-panel tab state (for `useReducer`): the open tool tabs and
 * their order are remembered across launches; all tools open on first launch.
 */
export function initialRightPanelTabState<T extends string>(toolIds: readonly T[]): FileTabState {
  const tools = loadOpenTools(toolIds);
  return { tools, tabs: [], activeTabId: tools[0] ?? PANEL_HOME_TAB_ID };
}

/** Remember which tool tabs are open, in order. */
export function usePersistedRightPanelTools(tools: readonly string[]) {
  useEffect(() => {
    try {
      window.localStorage.setItem(RIGHT_PANEL_TOOLS_STORAGE_KEY, JSON.stringify(tools));
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }, [tools]);
}

/**
 * Moving to another directory selects Explorer; moving to another project also
 * restores that project's file tabs and selected tab (worktrees share their
 * repo's tabs), so the restored selection wins over Explorer.
 */
export function useProjectPanelTabs({
  dispatch,
  fileTabs,
  activeTabId,
  activeCwd,
  activeProjectRoot,
  explorerTabId,
  selectExplorerOnCwdChange,
  keepTabForCwdRef,
}: {
  dispatch: Dispatch<FileTabAction>;
  fileTabs: FileTab[];
  activeTabId: string;
  activeCwd: string | null;
  activeProjectRoot: string | null;
  explorerTabId: string;
  selectExplorerOnCwdChange: boolean;
  /** A directory whose next selection leaves the current tab in front. */
  keepTabForCwdRef: RefObject<string | null>;
}) {
  useEffect(() => {
    const keep = worktreePathsEqual(keepTabForCwdRef.current, activeCwd);
    keepTabForCwdRef.current = null;
    if (!activeCwd || !selectExplorerOnCwdChange || keep) return;
    dispatch({ type: "select", tabId: explorerTabId });
  }, [activeCwd, dispatch, explorerTabId, keepTabForCwdRef, selectExplorerOnCwdChange]);

  const projectKey = activeProjectRoot ? normalizeWorktreePathForComparison(activeProjectRoot) : null;
  const restoredKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!projectKey || projectKey === restoredKeyRef.current) return;
    restoredKeyRef.current = projectKey;
    let saved: ReturnType<typeof readProjectPanelTabs>[string] | undefined;
    try {
      saved = readProjectPanelTabs(window.localStorage)[projectKey];
    } catch {
      saved = undefined;
    }
    dispatch({
      type: "restoreFiles",
      tabs: saved?.tabs ?? [],
      activeTabId: saved?.activeTabId ?? null,
      fallbackTabId: explorerTabId,
    });
  }, [projectKey, dispatch, explorerTabId]);

  useEffect(() => {
    const key = restoredKeyRef.current;
    if (!key) return;
    try {
      writeProjectPanelTabs(window.localStorage, key, fileTabs, activeTabId);
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }, [fileTabs, activeTabId]);
}
