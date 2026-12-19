import { Buffer } from "node:buffer";

/**
 * Byte framing between the Host and one terminal worker: type (1 byte), payload length (4 bytes, big endian),
 * payload. Stdio carries it because the Windows containment helper forwards bytes, not Node IPC.
 */
export const TERMINAL_FRAME = {
  // Host -> worker
  start: 0x01,
  input: 0x02,
  resize: 0x03,
  pause: 0x04,
  resume: 0x05,
  close: 0x06,
  // worker -> Host
  spawned: 0x11,
  output: 0x12,
  exit: 0x13,
  error: 0x14,
} as const;

export const TERMINAL_FRAME_MAX_BYTES = 256 * 1024;
const HEADER_BYTES = 5;
const KNOWN_TYPES: ReadonlySet<number> = new Set(Object.values(TERMINAL_FRAME));

export interface TerminalWorkerStart {
  file: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  /** Environment of the shell. The worker itself runs with a minimal one so NODE_OPTIONS cannot alter it. */
  env: Record<string, string>;
}

export interface TerminalFrame {
  type: number;
  payload: Buffer;
}

export function encodeTerminalFrame(type: number, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  if (!KNOWN_TYPES.has(type)) throw new Error("Unknown terminal frame type");
  if (payload.byteLength > TERMINAL_FRAME_MAX_BYTES) throw new Error("Terminal frame is too large");
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(payload.byteLength, 1);
  frame.set(payload, HEADER_BYTES);
  return frame;
}

export function encodeTerminalJson(type: number, value: unknown): Buffer {
  return encodeTerminalFrame(type, Buffer.from(JSON.stringify(value), "utf8"));
}

export function parseTerminalJson(frame: TerminalFrame): Record<string, unknown> {
  const value: unknown = JSON.parse(frame.payload.toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid terminal control frame");
  return value as Record<string, unknown>;
}

export class TerminalFrameDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): TerminalFrame[] {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : Buffer.from(chunk);
    const frames: TerminalFrame[] = [];
    let offset = 0;
    while (this.buffered.length - offset >= HEADER_BYTES) {
      const type = this.buffered.readUInt8(offset);
      const length = this.buffered.readUInt32BE(offset + 1);
      if (!KNOWN_TYPES.has(type) || length > TERMINAL_FRAME_MAX_BYTES) throw new Error("Invalid terminal frame");
      const end = offset + HEADER_BYTES + length;
      if (this.buffered.length < end) break;
      frames.push({ type, payload: this.buffered.subarray(offset + HEADER_BYTES, end) });
      offset = end;
    }
    if (offset) this.buffered = this.buffered.subarray(offset);
    return frames;
  }
}
