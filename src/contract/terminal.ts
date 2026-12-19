/** Local user terminals. These belong to the user and are never exposed to the Agent or IM channels. */

export const MAX_TERMINALS = 8;
export const MAX_TERMINAL_INPUT_BYTES = 64 * 1024;
export const MAX_TERMINAL_DIMENSION = 1_000;
export const TERMINAL_REPLAY_BYTES = 1024 * 1024;

export type TerminalState = "running" | "exited" | "failed" | "closed";

export type TerminalErrorCode =
  | "TERMINAL_INVALID_REQUEST"
  | "TERMINAL_DISABLED"
  | "TERMINAL_LIMIT"
  | "TERMINAL_CWD_UNAVAILABLE"
  | "TERMINAL_SHELL_UNAVAILABLE"
  | "TERMINAL_CONTAINMENT_UNAVAILABLE"
  | "TERMINAL_START_FAILED"
  | "TERMINAL_NOT_FOUND"
  | "TERMINAL_NOT_RUNNING";

/** Public view: executable paths, environment and PIDs stay in the Host. */
export interface TerminalInfo {
  terminalId: string;
  cwd: string;
  /** Opaque project key supplied by the Renderer so worktrees of one project share a list. */
  projectRoot: string;
  shellName: string;
  state: TerminalState;
  exitCode?: number;
  createdAt: number;
}

export interface TerminalCreateParams {
  cwd: string;
  projectRoot: string;
  cols: number;
  rows: number;
}

export interface TerminalAttachResult {
  info: TerminalInfo;
  /** Most recent output; the Renderer writes it before any live output. */
  replay: Uint8Array;
  /** Grid changes at byte offsets in replay. The final size is the current PTY size. */
  replaySizes: Array<{ offset: number; cols: number; rows: number }>;
  /** Live output with a lower sequence number is already part of `replay`. */
  nextSeq: number;
  /** Older output was dropped from the replay buffer. */
  truncated: boolean;
}

export interface TerminalOutput {
  terminalId: string;
  seq: number;
  bytes: Uint8Array;
}
