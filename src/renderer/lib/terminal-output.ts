import type { Terminal } from "@xterm/xterm";
import type { TerminalAttachResult } from "@contract/terminal";

/** A PTY can still accept commands if xterm stops parsing. Block input until output catches up. */
export class TerminalWriter {
  private pending = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stalled = false;
  private disposed = false;
  private interruptedReplay = false;
  private resumeReplay?: () => void;

  constructor(
    private readonly terminal: Pick<Terminal, "write" | "resize">,
    private readonly onStall: (stalled: boolean) => void,
    private readonly timeoutMs = 5_000,
  ) {}

  private progress(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed) return;
    if (this.pending) {
      this.timer = setTimeout(() => {
        // If playback was abandoned we can no longer assert that a late write
        // reproduces the current screen. Keep input blocked on that view.
        if (this.resumeReplay) this.interruptedReplay = true;
        this.stalled = true;
        this.onStall(true);
        this.resumeReplay?.();
      }, this.timeoutMs);
    } else if (this.stalled && !this.interruptedReplay) {
      this.stalled = false;
      this.onStall(false);
    }
  }

  write(bytes: Uint8Array, done: () => void): void {
    if (this.disposed) return;
    if (++this.pending === 1) this.progress();
    try {
      this.terminal.write(bytes, () => {
        this.pending--;
        this.progress();
        if (!this.disposed) done();
      });
    } catch {
      clearTimeout(this.timer);
      this.stalled = true;
      this.onStall(true);
      this.resumeReplay?.();
    }
  }

  /** Resize is synchronous but write isn't. Finish each span at its original grid size. */
  async replay({ replay, replaySizes }: Pick<TerminalAttachResult, "replay" | "replaySizes">): Promise<void> {
    for (const [index, { offset, cols, rows }] of replaySizes.entries()) {
      if (this.disposed || this.stalled) return;
      this.terminal.resize(cols, rows);
      const end = replaySizes[index + 1]?.offset ?? replay.byteLength;
      if (end <= offset) continue;
      await new Promise<void>((resolve) => {
        this.resumeReplay = resolve;
        this.write(replay.subarray(offset, end), resolve);
      });
      this.resumeReplay = undefined;
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.resumeReplay?.();
  }
}
