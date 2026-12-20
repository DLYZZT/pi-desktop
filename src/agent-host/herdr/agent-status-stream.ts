import type { HerdrBridgeError } from "./errors";
import type { HerdrSocketClient } from "./socket-client";

type StatusClient = Pick<HerdrSocketClient, "subscribe">;

const RETRY_DELAYS_MS = [500, 1_000, 2_000, 5_000] as const;

/**
 * Follows Agent state changes, which Herdr publishes only per pane.
 *
 * Herdr rejects a whole subscription when any of its panes is already gone and never replays the
 * current state, so this runs on its own connection: failures here are retried without touching the
 * main event stream, and every (re)subscription asks for a fresh snapshot.
 */
export class HerdrAgentStatusStream {
  private client: StatusClient | null = null;
  private panes: readonly string[] = [];
  private key = "";
  private attempt = 0;
  private stopActive: (() => void) | null = null;
  private stopPending: (() => void) | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly onChange: () => void,
    private readonly retryDelayMs = (attempt: number) =>
      RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)] ?? 5_000,
  ) {}

  /** Follow exactly these panes. Repeating the current set is free. */
  update(client: StatusClient, paneIds: readonly string[]): void {
    const panes = [...paneIds].sort();
    const key = JSON.stringify(panes);
    if (client === this.client && key === this.key) return;
    if (client !== this.client) this.stop();
    this.client = client;
    this.panes = panes;
    this.key = key;
    this.attempt = 0;
    this.open();
  }

  stop(): void {
    this.cancelPending();
    this.stopActive?.();
    this.stopActive = null;
    this.client = null;
    this.panes = [];
    this.key = "";
    this.attempt = 0;
  }

  private cancelPending(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.stopPending?.();
    this.stopPending = null;
  }

  private open(): void {
    this.cancelPending();
    const client = this.client;
    if (!client) return;
    if (this.panes.length === 0) {
      this.stopActive?.();
      this.stopActive = null;
      return;
    }
    let live = true;
    let ready = false;
    let stopUnderlying: () => void = () => undefined;
    const stop = () => {
      live = false;
      stopUnderlying();
    };
    this.stopPending = stop;
    stopUnderlying = client.subscribe(
      this.panes.map((paneId) => ({ type: "pane.agent_status_changed", pane_id: paneId })),
      () => {
        if (live) this.onChange();
      },
      (error) => {
        if (!live) return;
        live = false;
        if (ready) this.stopActive = null;
        else this.stopPending = null;
        this.scheduleRetry(error);
      },
      () => {
        if (!live) return;
        ready = true;
        // The previous subscription keeps covering its panes until this one has started.
        this.stopActive?.();
        this.stopActive = stop;
        this.stopPending = null;
        this.attempt = 0;
        this.onChange();
      },
    );
    if (!live) stopUnderlying();
  }

  private scheduleRetry(error: HerdrBridgeError | undefined): void {
    // A missing pane means the snapshot is behind; refreshing it normally replaces the pane set.
    if (error?.code === "HERDR_PANE_NOT_FOUND") this.onChange();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, this.retryDelayMs(this.attempt++));
    this.retryTimer.unref();
  }
}
