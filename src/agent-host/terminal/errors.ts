import type { TerminalErrorCode } from "../../contract/terminal.ts";

/** Messages are fixed text: they never carry paths, environment values or terminal content. */
export class TerminalError extends Error {
  readonly code: TerminalErrorCode;

  constructor(code: TerminalErrorCode, message: string) {
    super(message);
    this.name = "TerminalError";
    this.code = code;
  }
}
