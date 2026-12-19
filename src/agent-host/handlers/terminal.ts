import path from "node:path";
import type { ApiHandler } from "../../contract/rpc";
import { MAX_TERMINAL_DIMENSION, MAX_TERMINAL_INPUT_BYTES } from "../../contract/terminal";
import { RpcError } from "../../contract/types";
import { TerminalError } from "../terminal/errors";
import type { TerminalService } from "../terminal/service";

type Handler<M extends keyof ApiHandler> = NonNullable<ApiHandler[M]>;
type TerminalHandlers = {
  create: Handler<"terminal.create">;
  list: Handler<"terminal.list">;
  attach: Handler<"terminal.attach">;
  input: Handler<"terminal.input">;
  resize: Handler<"terminal.resize">;
  ack: Handler<"terminal.ack">;
  close: Handler<"terminal.close">;
};

function invalid(): never {
  throw new TerminalError("TERMINAL_INVALID_REQUEST", "Invalid terminal request");
}

function exactParams(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const params = value as Record<string, unknown>;
  if (Object.keys(params).some((key) => !keys.includes(key))) invalid();
  return params;
}

function terminalId(value: unknown): string {
  return typeof value === "string" && /^[a-f0-9-]{36}$/u.test(value) ? value : invalid();
}

function dimension(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_TERMINAL_DIMENSION
    ? (value as number)
    : invalid();
}

function absolutePath(value: unknown): string {
  return typeof value === "string" && value.length <= 4_096 && !value.includes("\0") && path.isAbsolute(value)
    ? value
    : invalid();
}

async function terminalCall<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof TerminalError) throw new RpcError({ code: error.code, message: error.message });
    throw error;
  }
}

export function createTerminalHandlers(
  service: Pick<TerminalService, "create" | "list" | "attach" | "input" | "resize" | "ack" | "close">,
) {
  return {
    create: (value) =>
      terminalCall(() => {
        // Only a directory and a size: the Host chooses the executable, arguments and environment.
        const params = exactParams(value, ["cwd", "projectRoot", "cols", "rows"]);
        return service.create({
          cwd: absolutePath(params.cwd),
          projectRoot: absolutePath(params.projectRoot),
          cols: dimension(params.cols),
          rows: dimension(params.rows),
        });
      }),
    list: () => ({ terminals: service.list() }),
    attach: (value, context) =>
      terminalCall(() => {
        const params = exactParams(value, ["terminalId", "cols", "rows"]);
        const id = terminalId(params.terminalId);
        const { result, detach } =
          "cols" in params || "rows" in params
            ? service.attach(id, dimension(params.cols), dimension(params.rows))
            : service.attach(id);
        context.setLease(`terminal:${id}`, detach);
        return result;
      }),
    input: (value) =>
      terminalCall(async () => {
        const params = exactParams(value, ["terminalId", "bytes"]);
        const bytes = params.bytes;
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_TERMINAL_INPUT_BYTES) invalid();
        await service.input(terminalId(params.terminalId), bytes);
        return { accepted: true as const };
      }),
    resize: (value) =>
      terminalCall(() => {
        const params = exactParams(value, ["terminalId", "cols", "rows"]);
        service.resize(terminalId(params.terminalId), dimension(params.cols), dimension(params.rows));
        return { accepted: true as const };
      }),
    ack: (value) =>
      terminalCall(() => {
        const params = exactParams(value, ["terminalId", "seq"]);
        if (!Number.isSafeInteger(params.seq)) invalid();
        service.ack(terminalId(params.terminalId), params.seq as number);
        return { ok: true as const };
      }),
    close: (value, context) =>
      terminalCall(async () => {
        const id = terminalId(exactParams(value, ["terminalId"]).terminalId);
        await service.close(id);
        context.releaseLease(`terminal:${id}`);
        return { ok: true as const };
      }),
  } satisfies TerminalHandlers;
}
