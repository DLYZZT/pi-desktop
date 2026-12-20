import type { HerdrAgentAttention, HerdrPane } from "../../contract/herdr";

const BLOCKED_DELAY_MS = 1_000;
const MIN_WORK_MS = 10_000;

interface PaneRecord {
  identity: string;
  /** Set for the whole wait, so one wait asks for attention at most once. */
  waiting: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  workingSince: number | null;
  completionSeq?: number;
}

/**
 * Decides when an Agent needs the user, by comparing successive snapshots.
 *
 * The first snapshot after a (re)connection only records what is already true: restarting Herdr or the
 * app must not repeat old notifications.
 */
export class HerdrAttentionTracker {
  private readonly records = new Map<string, PaneRecord>();
  private primed = false;

  constructor(
    private readonly onAttention: (attention: HerdrAgentAttention) => void,
    private readonly timing: { now?: () => number; blockedDelayMs?: number } = {},
  ) {}

  observe(panes: readonly HerdrPane[]): void {
    const baseline = !this.primed;
    this.primed = true;
    const now = (this.timing.now ?? Date.now)();
    const present = new Set<string>();
    for (const pane of panes) {
      const { agent } = pane;
      // A launching Agent has not shown anything yet; it is picked up once Herdr recognises it.
      if (!agent || agent.launchPending) continue;
      present.add(pane.id);
      const identity = `${pane.terminalId}\n${agent.kind}`;
      let record = this.records.get(pane.id);
      const known = record?.identity === identity;
      if (!record || !known) {
        if (record) this.cancel(record);
        record = { identity, waiting: false, timer: null, workingSince: null };
        this.records.set(pane.id, record);
      }

      if (agent.state === "blocked") {
        if (!record.waiting) {
          record.waiting = true;
          if (!baseline) this.startWait(record, pane);
        }
      } else if (agent.state === "unknown") {
        // No information: an unconfirmed wait starts over, a reported one is not reported again.
        if (this.cancel(record)) record.waiting = false;
        continue;
      } else {
        this.cancel(record);
        record.waiting = false;
      }

      if (agent.state === "working") record.workingSince ??= now;
      const finished = agent.completionSeq !== undefined && agent.completionSeq !== record.completionSeq;
      record.completionSeq = agent.completionSeq ?? record.completionSeq;
      if (agent.state === "idle" || agent.state === "done") {
        const worked = record.workingSince === null ? 0 : now - record.workingSince;
        record.workingSince = null;
        if (finished && known && !baseline && worked >= MIN_WORK_MS) this.report(pane, "completed");
      }
    }
    for (const [paneId, record] of this.records) {
      if (present.has(paneId)) continue;
      this.cancel(record);
      this.records.delete(paneId);
    }
  }

  reset(): void {
    for (const record of this.records.values()) this.cancel(record);
    this.records.clear();
    this.primed = false;
  }

  private startWait(record: PaneRecord, pane: HerdrPane): void {
    record.timer = setTimeout(() => {
      record.timer = null;
      this.report(pane, "blocked");
    }, this.timing.blockedDelayMs ?? BLOCKED_DELAY_MS);
    record.timer.unref();
  }

  private cancel(record: PaneRecord): boolean {
    if (!record.timer) return false;
    clearTimeout(record.timer);
    record.timer = null;
    return true;
  }

  private report(pane: HerdrPane, reason: HerdrAgentAttention["reason"]): void {
    if (!pane.agent) return;
    const { name, kind } = pane.agent;
    this.onAttention({ paneId: pane.id, kind, ...(name ? { name } : {}), reason });
  }
}
