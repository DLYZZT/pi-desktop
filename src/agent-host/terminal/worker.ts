/**
 * One process per terminal, and the only module that loads node-pty: a native crash ends this terminal, not the Host.
 * Stdout carries protocol frames only. Losing stdin means the Host is gone, so the shell is closed as well.
 */
import { Buffer } from "node:buffer";
import * as nodePty from "node-pty";
import {
  TERMINAL_FRAME,
  TerminalFrameDecoder,
  encodeTerminalFrame,
  encodeTerminalJson,
  parseTerminalJson,
  type TerminalFrame,
  type TerminalWorkerStart,
} from "./worker-protocol.ts";

const OUTPUT_BATCH_MS = 5;
const OUTPUT_BATCH_BYTES = 64 * 1024;
const CLOSE_GRACE_MS = 1_500;
// Main's reaper escalates from SIGINT to SIGKILL within 1.5 s; a shell that ignores SIGHUP must be gone before that,
// because the PTY shell leads its own session and is not part of this worker's process group.
const ORPHAN_GRACE_MS = 600;
const windows = process.platform === "win32";

let terminal: nodePty.IPty | null = null;
let closing = false;
let killTimer: ReturnType<typeof setTimeout> | null = null;
let exited = false;
// Two independent reasons to stop reading; output resumes only when neither applies.
let pausedByHost = false;
let pausedByPipe = false;
let reading = true;
let batch: Buffer[] = [];
let batchBytes = 0;
let batchTimer: ReturnType<typeof setTimeout> | null = null;

function applyFlow(): void {
  const next = !pausedByHost && !pausedByPipe;
  if (!terminal || next === reading) return;
  reading = next;
  if (next) terminal.resume();
  else terminal.pause();
}

function send(frame: Buffer): void {
  if (process.stdout.write(frame) || pausedByPipe) return;
  pausedByPipe = true;
  applyFlow();
  process.stdout.once("drain", () => {
    pausedByPipe = false;
    applyFlow();
  });
}

function flush(): void {
  if (batchTimer) clearTimeout(batchTimer);
  batchTimer = null;
  if (!batchBytes) return;
  const bytes = batch.length === 1 ? batch[0] : Buffer.concat(batch);
  batch = [];
  batchBytes = 0;
  for (let offset = 0; offset < bytes.length; offset += OUTPUT_BATCH_BYTES) {
    send(encodeTerminalFrame(TERMINAL_FRAME.output, bytes.subarray(offset, offset + OUTPUT_BATCH_BYTES)));
  }
}

function finish(frame?: Buffer): void {
  if (exited) return;
  exited = true;
  flush();
  // A pipe write is asynchronous on POSIX; exit only after the last frame has left this process.
  process.stdout.write(frame ?? Buffer.alloc(0), () => process.exit(0));
  setTimeout(() => process.exit(0), 1_000).unref();
}

function start(value: TerminalWorkerStart): void {
  if (terminal) throw new Error("Terminal was already started");
  terminal = nodePty.spawn(value.file, value.args, {
    name: "xterm-256color",
    cwd: value.cwd,
    cols: value.cols,
    rows: value.rows,
    env: value.env,
    // Raw bytes keep split UTF-8 sequences intact; ConPTY only delivers decoded strings.
    ...(windows ? {} : { encoding: null }),
  });
  terminal.onData((data: string | Buffer) => {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    batch.push(bytes);
    batchBytes += bytes.length;
    if (batchBytes >= OUTPUT_BATCH_BYTES) flush();
    else batchTimer ??= setTimeout(flush, OUTPUT_BATCH_MS);
  });
  terminal.onExit(({ exitCode, signal }) => {
    finish(encodeTerminalJson(TERMINAL_FRAME.exit, { exitCode, ...(signal ? { signal } : {}) }));
  });
  send(encodeTerminalJson(TERMINAL_FRAME.spawned, { pid: terminal.pid }));
}

function forceExit(): void {
  if (terminal && !windows) {
    try {
      process.kill(-terminal.pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
  setTimeout(() => finish(), 200);
}

function close(graceMs = CLOSE_GRACE_MS): void {
  if (!terminal || exited) {
    finish();
    return;
  }
  if (!closing) {
    closing = true;
    // Keep draining so a full PTY buffer cannot block the shell from exiting.
    pausedByHost = false;
    applyFlow();
    try {
      terminal.kill(windows ? undefined : "SIGHUP");
    } catch {
      // Already exited.
    }
  }
  // Losing the Host during a requested close shortens the remaining grace period.
  if (killTimer) clearTimeout(killTimer);
  killTimer = setTimeout(forceExit, graceMs);
}

const closeOrphan = (): void => close(ORPHAN_GRACE_MS);

function dimension(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 1_000)
    throw new Error("Invalid terminal size");
  return value as number;
}

function handle(frame: TerminalFrame): void {
  if (frame.type === TERMINAL_FRAME.start) {
    const value = parseTerminalJson(frame) as unknown as TerminalWorkerStart;
    start({ ...value, cols: dimension(value.cols), rows: dimension(value.rows) });
  } else if (frame.type === TERMINAL_FRAME.input) {
    if (!closing && !exited) terminal?.write(windows ? frame.payload.toString("utf8") : frame.payload);
  } else if (frame.type === TERMINAL_FRAME.resize) {
    const value = parseTerminalJson(frame);
    if (!closing && !exited) terminal?.resize(dimension(value.cols), dimension(value.rows));
  } else if (frame.type === TERMINAL_FRAME.pause || frame.type === TERMINAL_FRAME.resume) {
    pausedByHost = !closing && frame.type === TERMINAL_FRAME.pause;
    applyFlow();
  } else if (frame.type === TERMINAL_FRAME.close) close();
  else throw new Error("Unexpected terminal frame");
}

const decoder = new TerminalFrameDecoder();
process.stdin.on("data", (chunk: Buffer) => {
  try {
    for (const frame of decoder.push(chunk)) handle(frame);
  } catch {
    // Codes only: exception text can contain paths or terminal content.
    if (terminal) close();
    else finish(encodeTerminalJson(TERMINAL_FRAME.error, { code: "TERMINAL_START_FAILED" }));
  }
});
process.stdin.on("end", closeOrphan);
process.stdin.on("error", closeOrphan);
process.stdout.on("error", closeOrphan);
process.on("SIGTERM", closeOrphan);
process.on("SIGINT", closeOrphan);
