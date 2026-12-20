import type { HerdrFleetSnapshot, HerdrPane, HerdrRuntimeSnapshot } from "@contract/herdr";

export interface FoundHerdrPane {
  pane: HerdrPane;
  sessionName: string;
}

/**
 * A notification can be clicked while the app is still starting or Herdr is reconnecting, so a failed
 * read is retried. A successful one without the pane is final.
 */
export async function findHerdrPane(
  paneId: string,
  read: () => Promise<[Pick<HerdrFleetSnapshot, "panes">, Pick<HerdrRuntimeSnapshot, "sessionName">]>,
  options: { isCurrent?: () => boolean; attempts?: number; delayMs?: number } = {},
): Promise<FoundHerdrPane | null> {
  const { isCurrent = () => true, attempts = 20, delayMs = 500 } = options;
  for (let attempt = 1; isCurrent(); attempt += 1) {
    try {
      const [fleet, runtime] = await read();
      const pane = fleet.panes.find((item) => item.id === paneId);
      return pane ? { pane, sessionName: runtime.sessionName ?? "" } : null;
    } catch {
      if (attempt >= attempts) return null;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return null;
}
