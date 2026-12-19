import { terminalTitle } from "./terminal-input";
import type { TerminalEntry } from "./terminal-registry";

const STORAGE_KEY = "pi-desktop:terminalTabs";
type SavedTab = Pick<TerminalEntry, "number" | "customTitle" | "lastUsed">;

/** Only per-window UI choices, never shell-provided text, output or paths. */
export function saveTerminalTabs(entries: readonly TerminalEntry[]): void {
  const tabs = [...entries]
    .sort((a, b) => a.lastUsed - b.lastUsed)
    .map(({ info, number, customTitle }) => ({ id: info.terminalId, number, customTitle }));
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(tabs));
  } catch {
    // The live registry still remembers tab choices when storage is unavailable.
  }
}

export function loadTerminalTabs(): Map<string, SavedTab> {
  const saved = new Map<string, SavedTab>();
  const numbers = new Set<number>();
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return saved;
    for (const tab of parsed) {
      if (typeof tab?.id !== "string" || !Number.isSafeInteger(tab.number) || tab.number < 1 || numbers.has(tab.number))
        continue;
      numbers.add(tab.number);
      saved.set(tab.id, {
        number: tab.number,
        customTitle:
          typeof tab.customTitle === "string" ? terminalTitle(tab.customTitle).slice(0, 48) || undefined : undefined,
        lastUsed: saved.size + 1,
      });
    }
  } catch {
    // A stale value must never prevent a shell from reconnecting.
  }
  return saved;
}

export function preferredTerminal(entries: readonly TerminalEntry[]): TerminalEntry | null {
  return entries.reduce<TerminalEntry | null>(
    (current, entry) => (!current || entry.lastUsed >= current.lastUsed ? entry : current),
    null,
  );
}
