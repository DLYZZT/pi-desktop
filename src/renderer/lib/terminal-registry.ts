import { WebLinksAddon } from "@xterm/addon-web-links";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { TerminalInfo, TerminalOutput } from "@contract/terminal";
import { call, subscribe } from "./api-client";
import { copyText } from "./clipboard";
import {
  TerminalInputQueue,
  pasteNeedsConfirmation,
  pastedText,
  terminalClipboardAction,
  terminalTitle,
} from "./terminal-input";
import { loadTerminalTabs, saveTerminalTabs } from "./terminal-tab-state";
import { TerminalWriter } from "./terminal-output";
import { createXterm } from "./xterm-setup";

const RESIZE_DEBOUNCE_MS = 80;

export interface TerminalEntry {
  info: TerminalInfo;
  title: string;
  number: number;
  customTitle?: string;
  lastUsed: number;
  stalled: boolean;
  truncated: boolean;
  /** The Agent Host that owned this shell is gone. */
  disconnected: boolean;
}

export interface TerminalPrompts {
  openLink(url: string): boolean;
  paste(lines: number): boolean;
}

interface View {
  entry: TerminalEntry;
  terminal: Terminal;
  writer: TerminalWriter;
  fit: FitAddon;
  element: HTMLDivElement;
  opened: boolean;
  /** Output below this number is already part of the replay; null until attached. */
  nextSeq: number | null;
  early: TerminalOutput[];
  replaying: boolean;
  size: { cols: number; rows: number };
  resizeTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Keeps terminal screens outside React: switching tabs, sessions or projects must not lose their contents,
 * and the shells keep running while nobody looks at them.
 */
class TerminalRegistry {
  private readonly views = new Map<string, View>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly TerminalEntry[] = [];
  private connection: Promise<void> | null = null;
  private lastSize = { cols: 80, rows: 24 };
  private watchingHost = false;
  private readonly savedTabs = loadTerminalTabs();
  private readonly choices = new Map<string, { id: string | null; showAll: boolean }>();
  private nextNumber = Array.from(this.savedTabs.values()).reduce((next, tab) => Math.max(next, tab.number + 1), 1);
  private selectionOrder = this.savedTabs.size;
  private prompts: TerminalPrompts = { openLink: () => false, paste: () => false };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): readonly TerminalEntry[] => this.snapshot;

  setPrompts(prompts: TerminalPrompts): void {
    this.prompts = prompts;
  }

  /** Subscribes before listing, so output between both calls is not lost. */
  connect(): Promise<void> {
    if (!this.watchingHost) {
      this.watchingHost = true;
      window.piBridge?.onHostRestarted?.(() => this.handleHostLost());
    }
    this.connection ??= this.restore().catch((error: unknown) => {
      this.connection = null;
      throw error;
    });
    return this.connection;
  }

  async create(cwd: string, projectRoot: string): Promise<string> {
    await this.connect();
    const info = await call("terminal.create", { cwd, projectRoot, ...this.lastSize });
    await this.attach(info, false);
    return info.terminalId;
  }

  choice(root: string | null) {
    return root ? this.choices.get(root) : undefined;
  }

  // Filtering is not a selection. Keep the last shell without changing its recency or taking input.
  setProjectScope(root: string, showAll: boolean, id: string | null): void {
    this.choices.set(root, { id, showAll });
    this.publish();
  }

  select(terminalId: string, root?: string | null, showAll = false): void {
    const view = this.views.get(terminalId);
    if (!view) return;
    const project = root ?? view.entry.info.projectRoot;
    this.choices.set(project, { id: terminalId, showAll });
    this.update(view, { lastUsed: ++this.selectionOrder });
    saveTerminalTabs(this.snapshot);
  }

  rename(terminalId: string, value: string): void {
    const view = this.views.get(terminalId);
    if (!view) return;
    this.update(view, { customTitle: terminalTitle(value) || undefined });
    saveTerminalTabs(this.snapshot);
  }

  async close(terminalId: string): Promise<void> {
    const view = this.views.get(terminalId);
    if (!view) return;
    if (!view.entry.disconnected) await call("terminal.close", { terminalId });
    this.remove(terminalId);
  }

  mount(terminalId: string, container: HTMLElement): () => void {
    const view = this.views.get(terminalId);
    if (!view) return () => undefined;
    container.appendChild(view.element);
    if (!view.opened) {
      view.opened = true;
      view.terminal.open(view.element);
      const textarea = view.terminal.textarea;
      textarea?.addEventListener("focus", () => window.piBridge?.setTerminalFocused?.(true));
      textarea?.addEventListener("blur", () => window.piBridge?.setTerminalFocused?.(false));
    }
    const observer = new ResizeObserver(() => this.fit(view));
    observer.observe(container);
    this.fit(view);
    return () => {
      observer.disconnect();
      // Removing a focused element does not reliably fire blur.
      view.terminal.blur();
      window.piBridge?.setTerminalFocused?.(false);
      view.element.remove();
    };
  }

  focus(terminalId: string): void {
    this.views.get(terminalId)?.terminal.focus();
  }

  /** Full-screen programs own F2; the normal shell buffer leaves it for renaming the tab. */
  usingAlternateScreen(terminalId: string): boolean {
    return this.views.get(terminalId)?.terminal.buffer.active.type === "alternate";
  }

  private async restore(): Promise<void> {
    await Promise.all([
      subscribe("terminal.output", "*", (event) => this.handleOutput(event)),
      subscribe("terminal.status", "*", (info) => this.handleStatus(info)),
    ]);
    const { terminals } = await call("terminal.list");
    await Promise.all(terminals.map((info) => this.attach(info, true)));
  }

  private async attach(info: TerminalInfo, restored: boolean): Promise<void> {
    if (this.views.has(info.terminalId)) return;
    const view = this.createView(info);
    this.views.set(info.terminalId, view);
    const { terminalId } = info;
    try {
      const result = await call("terminal.attach", { terminalId });
      if (this.views.get(terminalId) !== view) return;
      // Keep the screen off-DOM and queue live output while historical sizes are replayed.
      // Old queries must not type their responses into the live shell.
      view.replaying = restored;
      this.update(view, { info: result.info, truncated: result.truncated });
      await view.writer.replay(result);
      if (this.views.get(terminalId) !== view) return;
      view.replaying = false;
      view.size = { cols: view.terminal.cols, rows: view.terminal.rows };
      view.nextSeq = result.nextSeq;
      const early = view.early;
      view.early = [];
      for (const event of early) this.write(view, event);
      if (restored) this.publish();
      else this.select(terminalId);
      if (result.truncated && view.entry.info.state === "running" && view.size.rows > 1) {
        // Only a size change makes full-screen programs redraw what the replay no longer contains.
        const { cols, rows } = view.size;
        await call("terminal.resize", { terminalId, cols, rows: rows - 1 });
        await call("terminal.resize", { terminalId, cols, rows });
      }
    } catch (error) {
      this.remove(terminalId);
      throw error;
    }
  }

  private createView(info: TerminalInfo): View {
    const openLink = (_event: MouseEvent, url: string) => {
      if (/^https?:\/\//iu.test(url) && this.prompts.openLink(url)) void window.piBridge?.openExternal(url);
    };
    const { terminal, fit } = createXterm({
      cursorBlink: true,
      cursorInactiveStyle: "outline",
      macOptionClickForcesSelection: true,
      linkHandler: { activate: openLink },
      ...this.lastSize,
    });
    terminal.loadAddon(new WebLinksAddon(openLink));
    const element = document.createElement("div");
    element.style.cssText = "width:100%;height:100%;overflow:hidden";
    const saved = this.savedTabs.get(info.terminalId);
    const view: View = {
      entry: {
        info,
        title: info.shellName,
        number: saved?.number ?? this.nextNumber++,
        customTitle: saved?.customTitle,
        lastUsed: saved?.lastUsed ?? 0,
        stalled: false,
        truncated: false,
        disconnected: false,
      },
      writer: new TerminalWriter(terminal, (stalled) => this.update(view, { stalled })),
      terminal,
      fit,
      element,
      opened: false,
      nextSeq: null,
      early: [],
      replaying: false,
      size: { ...this.lastSize },
      resizeTimer: null,
    };
    const accepts = () =>
      !view.replaying && !view.entry.stalled && !view.entry.disconnected && view.entry.info.state === "running";
    const input = new TerminalInputQueue(async (bytes) => {
      if (accepts()) await call("terminal.input", { terminalId: info.terminalId, bytes });
    });
    const encoder = new TextEncoder();
    terminal.onData((data) => {
      if (accepts()) input.push(encoder.encode(data));
    });
    terminal.onBinary((data) => {
      if (accepts()) input.push(Uint8Array.from(data, (char) => char.charCodeAt(0)));
    });
    terminal.onTitleChange((title) => this.update(view, { title: terminalTitle(title) || info.shellName }));

    let pasteGeneration = 0;
    const paste = (raw: string) => {
      const text = pastedText(raw);
      if (!text || !accepts()) return;
      if (
        pasteNeedsConfirmation(text, terminal.modes.bracketedPasteMode) &&
        !this.prompts.paste(text.split(/\r\n|\r|\n/u).length)
      )
        return;
      terminal.paste(text);
    };
    element.addEventListener(
      "paste",
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        // A keyboard paste may also raise this event. Prefer the event and ignore the later clipboard read.
        pasteGeneration += 1;
        paste(event.clipboardData?.getData("text/plain") ?? "");
      },
      true,
    );
    terminal.attachCustomKeyEventHandler((event) => {
      // Keep F2 out of the shell so the tab can be renamed. Full-screen programs still receive it.
      if (event.key === "F2" && terminal.buffer.active.type !== "alternate") return false;
      const action = terminalClipboardAction(event, window.piBridge?.platform, terminal.hasSelection());
      if (!action) return true;
      event.preventDefault();
      if (event.type !== "keydown" || event.repeat) return false;
      if (action === "paste") {
        const generation = ++pasteGeneration;
        void navigator.clipboard
          .readText()
          .then((text) => {
            if (generation === pasteGeneration) paste(text);
          })
          .catch(() => undefined);
      } else if (terminal.hasSelection()) {
        void copyText(terminal.getSelection()).catch(() => undefined);
        terminal.clearSelection();
      }
      return false;
    });
    return view;
  }

  private fit(view: View): void {
    if (!view.element.clientWidth || !view.element.clientHeight) return;
    view.fit.fit();
    const { cols, rows } = view.terminal;
    if (cols === view.size.cols && rows === view.size.rows) return;
    view.size = { cols, rows };
    this.lastSize = view.size;
    if (view.resizeTimer) clearTimeout(view.resizeTimer);
    view.resizeTimer = setTimeout(() => {
      view.resizeTimer = null;
      if (view.entry.disconnected || view.entry.info.state !== "running") return;
      void call("terminal.resize", { terminalId: view.entry.info.terminalId, ...view.size }).catch(() => undefined);
    }, RESIZE_DEBOUNCE_MS);
  }

  private handleOutput(event: TerminalOutput): void {
    const view = this.views.get(event.terminalId);
    if (!view) return;
    if (view.nextSeq === null) view.early.push(event);
    else this.write(view, event);
  }

  private write(view: View, event: TerminalOutput): void {
    if (event.seq < view.nextSeq!) return;
    view.nextSeq = event.seq + 1;
    // Acknowledged once xterm has processed it: this is what slows a flooding program down.
    view.writer.write(event.bytes, () => {
      if (view.entry.disconnected) return;
      void call("terminal.ack", { terminalId: event.terminalId, seq: event.seq }).catch(() => undefined);
    });
  }

  private handleStatus(info: TerminalInfo): void {
    const view = this.views.get(info.terminalId);
    if (!view) return;
    if (info.state === "closed") this.remove(info.terminalId);
    else this.update(view, { info });
  }

  private handleHostLost(): void {
    this.connection = null;
    for (const view of this.views.values()) this.update(view, { disconnected: true });
  }

  private update(view: View, patch: Partial<TerminalEntry>): void {
    view.entry = { ...view.entry, ...patch };
    view.terminal.options.disableStdin =
      view.entry.stalled || view.entry.disconnected || view.entry.info.state !== "running";
    if (view.nextSeq !== null) this.publish();
  }

  private remove(terminalId: string): void {
    const view = this.views.get(terminalId);
    if (!view) return;
    this.views.delete(terminalId);
    this.savedTabs.delete(terminalId);
    for (const [root, choice] of this.choices) if (choice.id === terminalId) this.choices.delete(root);
    if (view.resizeTimer) clearTimeout(view.resizeTimer);
    view.element.remove();
    view.writer.dispose();
    view.terminal.dispose();
    this.publish();
    saveTerminalTabs(this.snapshot);
  }

  private publish(): void {
    this.snapshot = [...this.views.values()]
      .filter((view) => view.nextSeq !== null)
      .map((view) => view.entry)
      .sort((left, right) => left.info.createdAt - right.info.createdAt);
    for (const listener of this.listeners) listener();
  }
}

export const terminalRegistry = new TerminalRegistry();
