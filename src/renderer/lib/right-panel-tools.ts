export type RightPanelToolKind = "explorer" | "browser" | "terminal" | "processes" | "herdr-terminal";

export const EXPLORER_TAB_ID = "explorer";
export const BROWSER_TAB_ID = "browser";
export const TERMINAL_TAB_ID = "terminal";
export const PROCESSES_TAB_ID = "processes";
export const HERDR_TERMINAL_TAB_ID = "herdr-terminal";

export const RIGHT_PANEL_TOOL_IDS: RightPanelToolKind[] = [
  EXPLORER_TAB_ID,
  BROWSER_TAB_ID,
  TERMINAL_TAB_ID,
  PROCESSES_TAB_ID,
  HERDR_TERMINAL_TAB_ID,
];

export type RightPanelWidthKind = "files" | "browser" | "processes" | "terminal";

/** Tabs of one kind share a remembered panel width; both terminal views need room for about 80 columns. */
export function rightPanelWidthKind(tabId: string): RightPanelWidthKind {
  if (tabId === BROWSER_TAB_ID) return "browser";
  if (tabId === PROCESSES_TAB_ID) return "processes";
  return tabId === HERDR_TERMINAL_TAB_ID || tabId === TERMINAL_TAB_ID ? "terminal" : "files";
}
