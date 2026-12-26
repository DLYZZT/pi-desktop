import type { AgentEvent } from "../../contract/types";
import type { ChannelTurnProgressEvent } from "./types";

export const CHANNEL_PROGRESS_INTERVAL_MS = 1_000;

/** Render the latest state only. A slow transport must not accumulate a backlog of stale drafts. */
export class ProgressScheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private sending?: Promise<void>;
  private dirty = false;
  private closed = false;

  constructor(
    private readonly timers: Pick<typeof globalThis, "setTimeout" | "clearTimeout">,
    private readonly interval: number,
    private readonly send: () => Promise<void>,
    private readonly onFailure: (error: unknown) => void,
  ) {}

  schedule(delay = this.interval): void {
    if (this.closed || this.timer !== undefined) return;
    if (this.sending) {
      this.dirty = true;
      return;
    }
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      this.dirty = false;
      this.sending = this.send()
        .catch((error) => {
          this.closed = true;
          this.onFailure(error);
        })
        .finally(() => {
          this.sending = undefined;
          if (this.dirty) this.schedule();
        });
    }, delay);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    await this.sending;
  }
}

/** A nested operation stays inside its parent's channel progress card. Raw detail lives in Host history. */
export function projectChannelToolProgress(event: AgentEvent): ChannelTurnProgressEvent | undefined {
  if (event.parentToolCallId) return undefined;
  const identity = { toolCallId: String(event.toolCallId ?? ""), toolName: String(event.toolName ?? "tool") };
  switch (event.type) {
    case "tool_execution_start":
      return { ...identity, type: "tool_start", args: event.args };
    case "tool_execution_update":
      return { ...identity, type: "tool_update", args: event.args, partialResult: event.partialResult };
    case "tool_execution_end":
      return { ...identity, type: "tool_end", result: event.result, isError: event.isError === true };
    default:
      return undefined;
  }
}
