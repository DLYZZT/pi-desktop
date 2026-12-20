import type { HerdrPane } from "@contract/herdr";

const STORAGE_KEY = "pi-desktop:agentTerminalTabs";
const MAX_SAVED_TABS = 32;

/** An open view of one Herdr terminal. Closing it never ends the Agent. */
export interface AgentTerminalTab {
  /** Herdr Session that owns the terminal. */
  session: string;
  /** Herdr's own terminal identity. Pane ids follow the layout and may later name another terminal. */
  terminalId: string;
  paneId: string;
  label: string;
}

/** Shown instead of a terminal: a notification is being resolved, could not be, or the viewed pane ended. */
export type AgentTerminalNotice = "opening" | "missing" | "closed";

export interface AgentTerminalState {
  tabs: readonly AgentTerminalTab[];
  /** Terminal id of the selected Agent tab; null while a shell is selected. */
  activeId: string | null;
  notice: AgentTerminalNotice | null;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** Program-provided titles change constantly and stay out of storage, so they are not used as labels. */
export function agentPaneLabel(pane: HerdrPane): string {
  return pane.agent?.name || pane.agent?.kind.replace(/^unknown:/, "") || pane.id;
}

function tabFor(pane: HerdrPane, session: string): AgentTerminalTab {
  return { session, terminalId: pane.terminalId, paneId: pane.id, label: agentPaneLabel(pane) };
}

function load(storage: StorageLike | null): AgentTerminalState {
  const empty: AgentTerminalState = { tabs: [], activeId: null, notice: null };
  try {
    const saved = JSON.parse(storage?.getItem(STORAGE_KEY) ?? "null") as Record<string, unknown> | null;
    if (!Array.isArray(saved?.tabs)) return empty;
    const tabs = new Map<string, AgentTerminalTab>();
    for (const tab of saved.tabs.slice(0, MAX_SAVED_TABS) as Array<Record<string, unknown> | null>) {
      const { session, terminalId, paneId, label } = tab ?? {};
      if (
        typeof session === "string" &&
        typeof terminalId === "string" &&
        typeof paneId === "string" &&
        typeof label === "string"
      )
        tabs.set(terminalId, { session, terminalId, paneId, label });
    }
    const activeId = typeof saved.activeId === "string" && tabs.has(saved.activeId) ? saved.activeId : null;
    return { ...empty, tabs: [...tabs.values()], activeId };
  } catch {
    return empty;
  }
}

/**
 * Open Agent tabs of this window. Kept outside React because the fleet list and notifications open them
 * while the panel is not mounted. Shells have their own registry: they are live streams, these are not.
 */
export class AgentTerminalTabs {
  private readonly listeners = new Set<() => void>();
  private readonly storage: StorageLike | null;
  private state: AgentTerminalState;

  constructor(storage: StorageLike | null) {
    this.storage = storage;
    this.state = load(storage);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): AgentTerminalState => this.state;

  open(pane: HerdrPane, session: string): void {
    const tab = tabFor(pane, session);
    const known = this.state.tabs.some((item) => item.terminalId === tab.terminalId);
    this.set({
      tabs: known
        ? this.state.tabs.map((item) => (item.terminalId === tab.terminalId ? tab : item))
        : [...this.state.tabs, tab],
      activeId: tab.terminalId,
      notice: null,
    });
  }

  select(terminalId: string): void {
    if (this.state.tabs.some((tab) => tab.terminalId === terminalId))
      this.set({ ...this.state, activeId: terminalId, notice: null });
  }

  /** Gives the panel back to the shells. */
  readonly showShell = (): void => {
    if (this.state.activeId || this.state.notice) this.set({ ...this.state, activeId: null, notice: null });
  };

  /** Never falls through to a shell: what the user types next was not meant for it. */
  showNotice(notice: AgentTerminalNotice): void {
    this.set({ ...this.state, activeId: null, notice });
  }

  close(terminalId: string): void {
    const index = this.state.tabs.findIndex((tab) => tab.terminalId === terminalId);
    if (index < 0) return;
    const tabs = this.state.tabs.filter((tab) => tab.terminalId !== terminalId);
    const activeId =
      this.state.activeId === terminalId ? (tabs[Math.max(0, index - 1)]?.terminalId ?? null) : this.state.activeId;
    this.set({ ...this.state, tabs, activeId });
  }

  /** Applies a current snapshot: follows moved panes and drops the ones that are gone. */
  reconcile(panes: readonly HerdrPane[], session: string): void {
    const live = new Map(panes.map((pane) => [pane.terminalId, pane]));
    let changed = false;
    const tabs = this.state.tabs.flatMap((tab) => {
      const pane = tab.session === session ? live.get(tab.terminalId) : undefined;
      if (!pane) {
        changed = true;
        return [];
      }
      const next = tabFor(pane, session);
      if (next.paneId === tab.paneId && next.label === tab.label) return [tab];
      changed = true;
      return [next];
    });
    if (!changed) return;
    const { activeId, notice } = this.state;
    const lost = activeId !== null && !tabs.some((tab) => tab.terminalId === activeId);
    this.set({ tabs, activeId: lost ? null : activeId, notice: lost ? "closed" : notice });
  }

  private set(state: AgentTerminalState): void {
    this.state = state;
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify({ tabs: state.tabs, activeId: state.activeId }));
    } catch {
      // Without storage the tabs last until the window reloads.
    }
    for (const listener of this.listeners) listener();
  }
}

function windowStorage(): StorageLike | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export const agentTerminalTabs = new AgentTerminalTabs(windowStorage());
