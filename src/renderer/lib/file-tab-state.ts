export interface FileTab {
  id: string;
  label: string;
  filePath: string;
  sourceSessionId?: string | null;
}

/** The pinned right-panel home page; it is always available and cannot be closed. */
export const PANEL_HOME_TAB_ID = "home";

export interface FileTabState {
  /** Open tool tabs (Explorer, Browser, …) in display order; they precede file tabs. */
  tools: string[];
  tabs: FileTab[];
  activeTabId: string;
}

export type FileTabAction =
  | { type: "open"; tab: FileTab }
  /** Opens a tool tab if it is closed, then selects it. */
  | { type: "openTool"; toolId: string }
  /** Selects an already open tab (or home); a closed tab id is ignored. */
  | { type: "select"; tabId: string }
  | { type: "close"; tabId: string; fallbackTabId: string }
  /** Moves a tab next to another tab of the same kind (tool or file). */
  | { type: "move"; tabId: string; targetTabId: string; after: boolean }
  /** Replaces the file tabs, e.g. with the tabs remembered for another project. */
  | { type: "restoreFiles"; tabs: FileTab[]; activeTabId: string | null; fallbackTabId: string };

function moveWithin<T>(items: T[], idOf: (item: T) => string, tabId: string, targetTabId: string, after: boolean) {
  const from = items.findIndex((item) => idOf(item) === tabId);
  if (from < 0 || tabId === targetTabId || !items.some((item) => idOf(item) === targetTabId)) return items;
  const rest = items.filter((_, index) => index !== from);
  const target = rest.findIndex((item) => idOf(item) === targetTabId);
  const insertAt = after ? target + 1 : target;
  if (insertAt === from) return items;
  return [...rest.slice(0, insertAt), items[from], ...rest.slice(insertAt)];
}

function tabOrder(state: Pick<FileTabState, "tools" | "tabs">): string[] {
  return [...state.tools, ...state.tabs.map((tab) => tab.id)];
}

export function reduceFileTabState(state: FileTabState, action: FileTabAction): FileTabState {
  if (action.type === "select") {
    if (state.activeTabId === action.tabId) return state;
    if (action.tabId !== PANEL_HOME_TAB_ID && !tabOrder(state).includes(action.tabId)) return state;
    return { ...state, activeTabId: action.tabId };
  }

  if (action.type === "openTool") {
    const tools = state.tools.includes(action.toolId) ? state.tools : [...state.tools, action.toolId];
    if (tools === state.tools && state.activeTabId === action.toolId) return state;
    return { ...state, tools, activeTabId: action.toolId };
  }

  if (action.type === "move") {
    const tools = moveWithin(state.tools, (id) => id, action.tabId, action.targetTabId, action.after);
    const tabs = moveWithin(state.tabs, (tab) => tab.id, action.tabId, action.targetTabId, action.after);
    return tools === state.tools && tabs === state.tabs ? state : { ...state, tools, tabs };
  }

  if (action.type === "restoreFiles") {
    const isOpen = (id: string | null): id is string =>
      id !== null && (id === PANEL_HOME_TAB_ID || state.tools.includes(id) || action.tabs.some((tab) => tab.id === id));
    const activeTabId = isOpen(action.activeTabId)
      ? action.activeTabId
      : isOpen(action.fallbackTabId)
        ? action.fallbackTabId
        : (state.tools[0] ?? action.tabs[0]?.id ?? PANEL_HOME_TAB_ID);
    return { ...state, tabs: action.tabs, activeTabId };
  }

  if (action.type === "open") {
    const existing = state.tabs.find((tab) => tab.id === action.tab.id);
    const tabs = !existing
      ? [...state.tabs, action.tab]
      : action.tab.sourceSessionId && existing.sourceSessionId !== action.tab.sourceSessionId
        ? state.tabs.map((tab) =>
            tab.id === action.tab.id ? { ...tab, sourceSessionId: action.tab.sourceSessionId } : tab,
          )
        : state.tabs;
    return { ...state, tabs, activeTabId: action.tab.id };
  }

  const order = tabOrder(state);
  const closedIndex = order.indexOf(action.tabId);
  if (closedIndex < 0) return state;
  const next = {
    tools: state.tools.filter((id) => id !== action.tabId),
    tabs: state.tabs.filter((tab) => tab.id !== action.tabId),
  };
  if (state.activeTabId !== action.tabId) return { ...state, ...next };
  // Select the neighbour on the left (or the new first tab), like a browser.
  const remaining = tabOrder(next);
  const neighbour = remaining[Math.max(0, closedIndex - 1)];
  return { ...next, activeTabId: neighbour ?? action.fallbackTabId };
}
