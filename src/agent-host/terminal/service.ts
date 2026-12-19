import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import type { RpcServer } from "../../contract/rpc.ts";
import {
  MAX_TERMINALS,
  type TerminalAttachResult,
  type TerminalCreateParams,
  type TerminalInfo,
} from "../../contract/terminal.ts";
import { canonicalPath, isFilePathAllowed } from "../file-access-core.ts";
import { TerminalError } from "./errors.ts";
import type { LaunchedTerminalWorker } from "./launch.ts";
import { TerminalSession } from "./session.ts";
import type { TerminalShell } from "./shell-resolver.ts";

export interface TerminalServiceDependencies {
  enabled(): Promise<boolean>;
  assertAllowedPath(target: string): Promise<void>;
  resolveShell(cwd: string): Promise<TerminalShell | null>;
  environment(): Record<string, string>;
  launch(terminalId: string, cwd: string): Promise<LaunchedTerminalWorker>;
  terminateShell(shellPid: number | null): Promise<void>;
}

/** Terminals opened by the user in the Desktop window. Not reachable from Agent tools or IM channels. */
export class TerminalService {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly creations = new Set<Promise<TerminalInfo>>();
  private stopped = false;

  constructor(
    private readonly server: Pick<RpcServer, "emit">,
    private readonly dependencies: TerminalServiceDependencies,
  ) {}

  list(): TerminalInfo[] {
    return [...this.sessions.values()].map((session) => session.info());
  }

  create(params: TerminalCreateParams): Promise<TerminalInfo> {
    if (this.stopped) return Promise.reject(new TerminalError("TERMINAL_NOT_RUNNING", "Agent Host is shutting down"));
    if (this.activeCount() + this.creations.size >= MAX_TERMINALS)
      return Promise.reject(new TerminalError("TERMINAL_LIMIT", `At most ${MAX_TERMINALS} terminals may be open`));
    const creation = this.start(params).finally(() => this.creations.delete(creation));
    this.creations.add(creation);
    return creation;
  }

  attach(terminalId: string, cols?: number, rows?: number): { result: TerminalAttachResult; detach: () => void } {
    return this.require(terminalId).attach(cols, rows);
  }

  input(terminalId: string, bytes: Uint8Array): Promise<void> {
    return this.require(terminalId).input(bytes);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    this.require(terminalId).resize(cols, rows);
  }

  ack(terminalId: string, seq: number): void {
    this.sessions.get(terminalId)?.ack(seq);
  }

  async close(terminalId: string): Promise<void> {
    const session = this.sessions.get(terminalId);
    if (!session) return;
    await session.close();
    this.sessions.delete(terminalId);
  }

  activeWithin(directory: string): number {
    const windows = process.platform === "win32";
    const root = new Set([canonicalPath(directory, windows)]);
    return [...this.sessions.values()].filter((session) => session.active && isFilePathAllowed(session.cwd, root))
      .length;
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.creations]);
    await Promise.allSettled([...this.sessions.keys()].map((terminalId) => this.close(terminalId)));
  }

  private activeCount(): number {
    return [...this.sessions.values()].filter((session) => session.active).length;
  }

  private require(terminalId: string): TerminalSession {
    const session = this.sessions.get(terminalId);
    if (!session) throw new TerminalError("TERMINAL_NOT_FOUND", "The terminal no longer exists");
    return session;
  }

  private async start(params: TerminalCreateParams): Promise<TerminalInfo> {
    if (!(await this.dependencies.enabled()))
      throw new TerminalError("TERMINAL_DISABLED", "The terminal is turned off in settings");
    let cwd: string;
    try {
      cwd = await realpath(params.cwd);
      if (!(await stat(cwd)).isDirectory()) throw new Error("Not a directory");
    } catch {
      throw new TerminalError("TERMINAL_CWD_UNAVAILABLE", "The project directory is unavailable");
    }
    // Authorize the resolved path so a symbolic link cannot point outside the allowed roots.
    await this.dependencies.assertAllowedPath(cwd);
    const shell = await this.dependencies.resolveShell(cwd);
    if (!shell) throw new TerminalError("TERMINAL_SHELL_UNAVAILABLE", "No usable shell was found");

    const terminalId = randomUUID();
    const worker = await this.dependencies.launch(terminalId, cwd);
    const session = new TerminalSession({
      info: {
        terminalId,
        cwd: params.cwd,
        projectRoot: params.projectRoot,
        shellName: shell.name,
        createdAt: Date.now(),
      },
      worker,
      emitOutput: (event) => this.server.emit("terminal.output", terminalId, event),
      emitStatus: (info) => this.server.emit("terminal.status", terminalId, info),
      terminateShell: this.dependencies.terminateShell,
    });
    try {
      await session.start({
        file: shell.file,
        args: shell.args,
        cwd,
        cols: params.cols,
        rows: params.rows,
        env: { ...this.dependencies.environment(), ...(process.platform === "win32" ? {} : { PWD: cwd }) },
      });
    } catch (error) {
      await session.close();
      throw error;
    }
    if (this.stopped) {
      await session.close();
      throw new TerminalError("TERMINAL_NOT_RUNNING", "Agent Host is shutting down");
    }
    this.sessions.set(terminalId, session);
    const info = session.info();
    this.server.emit("terminal.status", terminalId, info);
    return info;
  }
}
