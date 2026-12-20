import { Buffer } from "node:buffer";
import {
  TERMINAL_REPLAY_BYTES,
  type TerminalAttachResult,
  type TerminalInfo,
  type TerminalOutput,
  type TerminalState,
} from "../../contract/terminal.ts";
import { deferred } from "../managed-process/deferred.ts";
import { TerminalError } from "./errors.ts";
import type { LaunchedTerminalWorker } from "./launch.ts";
import {
  TERMINAL_FRAME,
  TerminalFrameDecoder,
  encodeTerminalFrame,
  encodeTerminalJson,
  parseTerminalJson,
  type TerminalFrame,
  type TerminalWorkerStart,
} from "./worker-protocol.ts";

const PAUSE_ABOVE_BYTES = 2 * 1024 * 1024;
const RESUME_BELOW_BYTES = 1024 * 1024;
const MAX_PENDING_INPUT_BYTES = 1024 * 1024;

export interface TerminalSessionOptions {
  info: Omit<TerminalInfo, "state">;
  worker: LaunchedTerminalWorker;
  emitOutput(event: TerminalOutput): void;
  emitStatus(info: TerminalInfo): void;
  terminateShell(shellPid: number | null): Promise<void>;
  startTimeoutMs?: number;
  closeTimeoutMs?: number;
}

type Size = { cols: number; rows: number };
type Chunk = { seq: number; bytes: Uint8Array; size: Size };

/** One terminal: its worker, a bounded replay of recent output and flow control towards the attached Renderer. */
export class TerminalSession {
  private readonly decoder = new TerminalFrameDecoder();
  private readonly started = deferred();
  private readonly finished = deferred();
  private state: TerminalState | "starting" = "starting";
  private exitCode: number | undefined;
  private shellPid: number | null = null;
  private shellExited = false;
  private removed = false;
  private closing: Promise<void> | null = null;
  private nextSeq = 0;
  private size!: Size;
  private replay: Chunk[] = [];
  private replayBytes = 0;
  private truncated = false;
  private attachment: object | null = null;
  private unacked: Chunk[] = [];
  private unackedBytes = 0;
  private paused = false;
  private pendingInputBytes = 0;

  constructor(private readonly options: TerminalSessionOptions) {
    const { child } = options.worker;
    this.started.promise.catch(() => undefined);
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const frame of this.decoder.push(chunk)) this.handleFrame(frame);
      } catch {
        child.kill("SIGKILL");
      }
    });
    // Native diagnostics may contain paths; drain them without logging.
    child.stderr.resume();
    child.once("close", () => void this.handleClose());
  }

  get id(): string {
    return this.options.info.terminalId;
  }

  get cwd(): string {
    return this.options.info.cwd;
  }

  get active(): boolean {
    return this.state === "starting" || this.state === "running";
  }

  info(): TerminalInfo {
    return {
      ...this.options.info,
      state: this.removed ? "closed" : this.state === "starting" ? "running" : this.state,
      ...(this.exitCode === undefined ? {} : { exitCode: this.exitCode }),
    };
  }

  async start(value: TerminalWorkerStart): Promise<void> {
    this.size = { cols: value.cols, rows: value.rows };
    this.write(encodeTerminalJson(TERMINAL_FRAME.start, value));
    // The first launch on a machine can take seconds while the OS verifies the native module.
    const timer = setTimeout(() => {
      this.started.reject(new TerminalError("TERMINAL_START_FAILED", "The shell did not start in time"));
    }, this.options.startTimeoutMs ?? 60_000);
    try {
      await this.started.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  attach(cols?: number, rows?: number): { result: TerminalAttachResult; detach: () => void } {
    const attachment = {};
    this.attachment = attachment;
    this.clearUnacked();
    const replay = new Uint8Array(this.replayBytes);
    const replaySizes: TerminalAttachResult["replaySizes"] = [];
    let offset = 0;
    const recordSize = (size: Size) => {
      const previous = replaySizes.at(-1);
      if (previous?.cols !== size.cols || previous.rows !== size.rows) replaySizes.push({ offset, ...size });
    };
    for (const chunk of this.replay) {
      recordSize(chunk.size);
      replay.set(chunk.bytes, offset);
      offset += chunk.bytes.byteLength;
    }
    // Reattaching an unmounted screen must not resize the live PTY to a guessed 80x24.
    if (cols !== undefined && rows !== undefined) this.resize(cols, rows);
    recordSize(this.size);
    return {
      result: { info: this.info(), replay, replaySizes, nextSeq: this.nextSeq, truncated: this.truncated },
      // A reloaded Renderer attaches before the old port reports its close; only the current owner may detach.
      detach: () => {
        if (this.attachment !== attachment) return;
        this.attachment = null;
        this.clearUnacked();
      },
    };
  }

  /** Resolves once the worker pipe accepted the bytes, so a caller that waits cannot outrun the shell. */
  input(bytes: Uint8Array): Promise<void> {
    if (!this.active || this.closing)
      return Promise.reject(new TerminalError("TERMINAL_NOT_RUNNING", "The terminal is not running"));
    if (this.pendingInputBytes + bytes.byteLength > MAX_PENDING_INPUT_BYTES)
      return Promise.reject(new TerminalError("TERMINAL_INVALID_REQUEST", "Too much terminal input is pending"));
    this.pendingInputBytes += bytes.byteLength;
    return new Promise((resolve, reject) => {
      this.options.worker.child.stdin.write(encodeTerminalFrame(TERMINAL_FRAME.input, bytes), (error) => {
        this.pendingInputBytes -= bytes.byteLength;
        if (error) reject(new TerminalError("TERMINAL_NOT_RUNNING", "The terminal is not running"));
        else resolve();
      });
    });
  }

  resize(cols: number, rows: number): void {
    if (!this.active || (cols === this.size.cols && rows === this.size.rows)) return;
    this.size = { cols, rows };
    this.write(encodeTerminalJson(TERMINAL_FRAME.resize, this.size));
  }

  ack(seq: number): void {
    while (this.unacked.length && this.unacked[0].seq <= seq) {
      this.unackedBytes -= this.unacked.shift()!.bytes.byteLength;
    }
    this.applyFlow();
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      if (this.active) {
        this.write(encodeTerminalFrame(TERMINAL_FRAME.close));
        const timer = setTimeout(() => this.options.worker.child.kill("SIGKILL"), this.options.closeTimeoutMs ?? 4_000);
        await this.finished.promise;
        clearTimeout(timer);
      }
      this.removed = true;
      this.options.emitStatus(this.info());
    })());
  }

  private write(frame: Buffer): void {
    const { stdin } = this.options.worker.child;
    if (stdin.writable) stdin.write(frame, () => undefined);
  }

  private clearUnacked(): void {
    this.unacked = [];
    this.unackedBytes = 0;
    this.applyFlow();
  }

  private applyFlow(): void {
    const paused = this.paused ? this.unackedBytes > RESUME_BELOW_BYTES : this.unackedBytes > PAUSE_ABOVE_BYTES;
    if (paused === this.paused) return;
    this.paused = paused;
    this.write(encodeTerminalFrame(paused ? TERMINAL_FRAME.pause : TERMINAL_FRAME.resume));
  }

  private handleFrame(frame: TerminalFrame): void {
    if (frame.type === TERMINAL_FRAME.output) {
      // Copy: structured clone would otherwise send the whole pooled buffer behind this view.
      const chunk = { seq: this.nextSeq++, bytes: new Uint8Array(frame.payload), size: this.size };
      this.replay.push(chunk);
      this.replayBytes += chunk.bytes.byteLength;
      while (this.replayBytes > TERMINAL_REPLAY_BYTES) {
        this.replayBytes -= this.replay.shift()!.bytes.byteLength;
        this.truncated = true;
      }
      // Without a Renderer the shell keeps running and only the replay is updated.
      if (this.attachment) {
        this.unacked.push(chunk);
        this.unackedBytes += chunk.bytes.byteLength;
        this.applyFlow();
      }
      this.options.emitOutput({ terminalId: this.id, seq: chunk.seq, bytes: chunk.bytes });
    } else if (frame.type === TERMINAL_FRAME.spawned) {
      const { pid } = parseTerminalJson(frame);
      // node-pty's Windows ConPTY backend reports PID 0 until its data pipe is
      // ready. Windows cleanup is owned by the helper Job, so there is no shell
      // process group to terminate from this value. POSIX still requires a
      // verified process-group leader for orphan cleanup.
      const valid =
        Number.isSafeInteger(pid) && (process.platform === "win32" ? (pid as number) >= 0 : (pid as number) > 1);
      if (!valid) throw new Error("Invalid shell process");
      this.shellPid = pid as number;
      this.state = "running";
      this.started.resolve();
    } else if (frame.type === TERMINAL_FRAME.exit) {
      const { exitCode } = parseTerminalJson(frame);
      this.shellExited = true;
      this.exitCode = Number.isSafeInteger(exitCode) ? (exitCode as number) : undefined;
    } else if (frame.type === TERMINAL_FRAME.error) {
      this.started.reject(new TerminalError("TERMINAL_START_FAILED", "The shell could not be started"));
    } else throw new Error("Unexpected terminal frame");
  }

  private async handleClose(): Promise<void> {
    this.started.reject(new TerminalError("TERMINAL_START_FAILED", "The shell could not be started"));
    this.state = this.shellExited ? "exited" : "failed";
    this.clearUnacked();
    try {
      if (!this.shellExited) await this.options.terminateShell(this.shellPid);
      await this.options.worker.release();
    } catch {
      // Main's crash recovery still owns the record.
    }
    this.finished.resolve();
    if (!this.closing) this.options.emitStatus(this.info());
  }
}
