import { MAX_TERMINAL_INPUT_BYTES } from "@contract/terminal";

/** Sends input strictly in order, one call at a time, so large pastes follow the shell's own pace. */
export class TerminalInputQueue {
  private pending: Uint8Array[] = [];
  private sending = false;

  constructor(private readonly send: (bytes: Uint8Array) => Promise<unknown>) {}

  push(bytes: Uint8Array): void {
    if (!bytes.byteLength) return;
    this.pending.push(bytes);
    if (!this.sending) void this.drain();
  }

  private take(): Uint8Array {
    const parts: Uint8Array[] = [];
    let length = 0;
    while (this.pending.length && length < MAX_TERMINAL_INPUT_BYTES) {
      const next = this.pending[0];
      const room = MAX_TERMINAL_INPUT_BYTES - length;
      if (next.byteLength <= room) this.pending.shift();
      else this.pending[0] = next.subarray(room);
      const part = next.subarray(0, room);
      parts.push(part);
      length += part.byteLength;
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return bytes;
  }

  private async drain(): Promise<void> {
    this.sending = true;
    try {
      while (this.pending.length) await this.send(this.take());
    } catch {
      // The terminal ended; its status event tells the user.
      this.pending = [];
    } finally {
      this.sending = false;
    }
  }
}

/** Programs choose their title, so show it as short plain text. */
export function terminalTitle(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .trim()
    .slice(0, 120);
}

/** Removes escape characters: they could end a bracketed paste early and run the rest as commands. */
export function pastedText(value: string): string {
  return value.replaceAll("\x1b", "");
}

export function pasteNeedsConfirmation(text: string, bracketedPaste: boolean): boolean {
  return !bracketedPaste && /[\r\n]/u.test(text);
}

/** Linux and Windows paste with Ctrl+V. Ctrl+Shift+V stays available for terminal users. */
export function terminalClipboardAction(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">,
  platform: string | undefined,
  hasSelection: boolean,
): "copy" | "paste" | null {
  if (platform === "darwin" || !event.ctrlKey || event.altKey || event.metaKey) return null;
  const key = event.key.toLowerCase();
  if (key === "c" && (event.shiftKey || hasSelection)) return "copy";
  if (key === "v") return "paste";
  return null;
}
