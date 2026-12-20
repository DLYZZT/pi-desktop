import type { FileTab } from "./file-tab-state";
import { currentPanelTabId } from "./right-panel-tools.ts";

/** File tabs and the selected right-panel tab remembered for one project. */
export interface ProjectPanelTabs {
  tabs: FileTab[];
  activeTabId: string | null;
  savedAt: number;
}

export const PANEL_PROJECT_TABS_KEY = "pi-desktop:rightPanelProjectTabs";
export const MAX_REMEMBERED_PROJECTS = 30;
export const MAX_REMEMBERED_TABS = 20;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function isFileTab(value: unknown): value is FileTab {
  if (!value || typeof value !== "object") return false;
  const tab = value as Record<string, unknown>;
  return (
    typeof tab.id === "string" &&
    typeof tab.label === "string" &&
    typeof tab.filePath === "string" &&
    (tab.sourceSessionId === undefined || tab.sourceSessionId === null || typeof tab.sourceSessionId === "string")
  );
}

export function readProjectPanelTabs(storage: StorageLike): Record<string, ProjectPanelTabs> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(storage.getItem(PANEL_PROJECT_TABS_KEY) ?? "{}");
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const result: Record<string, ProjectPanelTabs> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    if (!Array.isArray(entry.tabs)) continue;
    result[key] = {
      tabs: entry.tabs.filter(isFileTab).slice(0, MAX_REMEMBERED_TABS),
      activeTabId: typeof entry.activeTabId === "string" ? currentPanelTabId(entry.activeTabId) : null,
      savedAt: typeof entry.savedAt === "number" ? entry.savedAt : 0,
    };
  }
  return result;
}

/** Store one project's tabs, keeping only the most recently used projects. */
export function writeProjectPanelTabs(
  storage: StorageLike,
  projectKey: string,
  tabs: readonly FileTab[],
  activeTabId: string | null,
  now = Date.now(),
): void {
  const all = readProjectPanelTabs(storage);
  all[projectKey] = { tabs: tabs.slice(-MAX_REMEMBERED_TABS), activeTabId, savedAt: now };
  const kept = Object.entries(all)
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .slice(0, MAX_REMEMBERED_PROJECTS);
  storage.setItem(PANEL_PROJECT_TABS_KEY, JSON.stringify(Object.fromEntries(kept)));
}
