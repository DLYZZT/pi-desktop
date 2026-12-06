import { normalizeWorktreePathForComparison } from "@shared/worktree-path";
import type { SessionInfo } from "./types";

export interface ProjectSessionGroup {
  /** Comparison key (normalized project root). */
  key: string;
  /** Project root as first seen — worktrees collapse into their main repo. */
  root: string;
  /** Sessions of this project, newest first. */
  sessions: SessionInfo[];
  /** Most recent session activity, or "" for a project without sessions. */
  latest: string;
  /** Pinned projects are listed before the others. */
  pinned: boolean;
}

/**
 * Group sessions by project root (worktrees share their main repo's root),
 * ordered by most recent activity. `extraRoots` keeps projects without
 * sessions visible — e.g. a folder the user has just opened. Projects whose
 * normalized root is in `pinnedKeys` are listed first.
 */
export function groupSessionsByProject(
  sessions: readonly SessionInfo[],
  extraRoots: readonly (string | null | undefined)[] = [],
  pinnedKeys: ReadonlySet<string> = new Set(),
): ProjectSessionGroup[] {
  const groups = new Map<string, ProjectSessionGroup>();
  for (const session of sessions) {
    const root = session.projectRoot ?? session.cwd;
    if (!root) continue;
    const key = normalizeWorktreePathForComparison(root);
    let group = groups.get(key);
    if (!group) {
      group = { key, root, sessions: [], latest: "", pinned: pinnedKeys.has(key) };
      groups.set(key, group);
    }
    group.sessions.push(session);
    if (session.modified > group.latest) group.latest = session.modified;
  }
  for (const root of extraRoots) {
    if (!root) continue;
    const key = normalizeWorktreePathForComparison(root);
    if (!groups.has(key)) groups.set(key, { key, root, sessions: [], latest: "", pinned: pinnedKeys.has(key) });
  }
  const ordered = [...groups.values()];
  for (const group of ordered) group.sessions.sort((a, b) => b.modified.localeCompare(a.modified));
  // Empty projects (just opened) sort first so the user sees where a new session will go.
  ordered.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (!a.latest !== !b.latest) return a.latest ? 1 : -1;
    return b.latest.localeCompare(a.latest);
  });
  return ordered;
}

/** Last path segment of a project root, for the group heading. */
export function projectDisplayName(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  const segment = trimmed.split(/[\\/]/).pop();
  return segment || root;
}

/**
 * Display names for every group; when two projects share a folder name, the
 * parent folder is added so the headings stay distinguishable.
 */
export function projectDisplayNames(roots: readonly string[]): Map<string, { name: string; parent: string | null }> {
  const counts = new Map<string, number>();
  for (const root of roots) {
    const name = projectDisplayName(root);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const result = new Map<string, { name: string; parent: string | null }>();
  for (const root of roots) {
    const name = projectDisplayName(root);
    let parent: string | null = null;
    if ((counts.get(name) ?? 0) > 1) {
      const trimmed = root.replace(/[\\/]+$/, "");
      const parentPath = trimmed.slice(0, Math.max(0, trimmed.length - name.length)).replace(/[\\/]+$/, "");
      parent = parentPath ? projectDisplayName(parentPath) : null;
    }
    result.set(root, { name, parent });
  }
  return result;
}
