export type RightPanelToolKind = "explorer" | "browser" | "terminal" | "processes";

export const EXPLORER_TAB_ID = "explorer";
export const BROWSER_TAB_ID = "browser";
export const TERMINAL_TAB_ID = "terminal";
export const PROCESSES_TAB_ID = "processes";

/** Herdr terminals had a tool of their own before they moved into the terminal panel. */
export function currentPanelTabId(savedId: string): string {
  return savedId === "herdr-terminal" ? TERMINAL_TAB_ID : savedId;
}

export const RIGHT_PANEL_TOOL_IDS: RightPanelToolKind[] = [
  EXPLORER_TAB_ID,
  BROWSER_TAB_ID,
  TERMINAL_TAB_ID,
  PROCESSES_TAB_ID,
];

export type RightPanelWidthKind = "files" | "browser" | "processes" | "terminal";

/** Tabs of one kind share a remembered panel width; terminals need room for about 80 columns. */
export function rightPanelWidthKind(tabId: string): RightPanelWidthKind {
  if (tabId === BROWSER_TAB_ID) return "browser";
  if (tabId === PROCESSES_TAB_ID) return "processes";
  return tabId === TERMINAL_TAB_ID ? "terminal" : "files";
}
