import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { PosixManagedProcessReaperRecord } from "../../contract/processes.ts";
import { getProcessStartFingerprint, terminatePosixProcessGroup } from "../../shared/node/process-tree.ts";
import { getManagedProcessOwnerIdentity } from "../managed-process/owner-identity.ts";
import { WindowsByteProcessChild } from "../managed-process/windows-byte-child.ts";
import { callMain } from "../parent-rpc.ts";
import { TerminalError } from "./errors.ts";

export interface TerminalWorkerProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface LaunchedTerminalWorker {
  child: TerminalWorkerProcess;
  /** Drops the crash-recovery record once the worker and its shell are known to be gone. */
  release(): Promise<void>;
}

const WORKER_ENVIRONMENT_KEYS = new Set([
  "path",
  "home",
  "tmpdir",
  "temp",
  "tmp",
  "systemroot",
  "windir",
  "systemdrive",
  "comspec",
  "pathext",
  "userprofile",
  "appdata",
  "localappdata",
]);

function workerEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && WORKER_ENVIRONMENT_KEYS.has(key.toLowerCase())) environment[key] = value;
  }
  return environment;
}

function waitForSpawn(child: EventEmitter): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
    child.once("close", () => reject(new Error("Terminal worker exited during startup")));
  });
}

/** Starts a worker under the same crash recovery as other app-owned processes, or not at all. */
export async function launchTerminalWorker(terminalId: string, cwd: string): Promise<LaunchedTerminalWorker> {
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "terminal-worker.mjs");
  if (process.platform === "win32") {
    // Registers its Job with Main before the worker is allowed to run.
    const child = new WindowsByteProcessChild(process.execPath, [entry], terminalId, {
      cwd,
      env: workerEnvironment(),
      processPrefix: "terminal",
      capabilityScope: "transport",
      electronNodeMode: true,
    });
    // Later failures arrive as "close"; an unhandled "error" would end the Host.
    child.on("error", () => undefined);
    try {
      await waitForSpawn(child);
    } catch {
      child.kill("SIGKILL");
      throw new TerminalError("TERMINAL_CONTAINMENT_UNAVAILABLE", "Terminal process protection is unavailable");
    }
    return { child, release: async () => undefined };
  }

  const owner = getManagedProcessOwnerIdentity();
  if (!owner) throw new TerminalError("TERMINAL_CONTAINMENT_UNAVAILABLE", "Terminal owner identity is unavailable");
  const child = spawn(process.execPath, [entry], {
    cwd,
    env: { ...workerEnvironment(), ELECTRON_RUN_AS_NODE: "1" },
    detached: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.on("error", () => undefined);
  child.stdin.on("error", () => undefined);
  try {
    await waitForSpawn(child);
  } catch {
    throw new TerminalError("TERMINAL_START_FAILED", "The terminal process could not be started");
  }
  const pid = child.pid!;
  const startFingerprint = await getProcessStartFingerprint(pid);
  const record: PosixManagedProcessReaperRecord = {
    version: 2,
    platform: "posix",
    processId: `terminal-${terminalId}`,
    runId: randomUUID(),
    hostInstanceId: owner.hostInstanceId,
    pid,
    pgid: pid,
    startFingerprint: startFingerprint ?? "",
    nonce: randomUUID(),
    createdAt: Date.now(),
  };
  const release = async () => {
    const { hostInstanceId, processId, runId, nonce } = record;
    await callMain("managedProcesses.unregister", { hostInstanceId, processId, runId, nonce });
  };
  try {
    if (!startFingerprint) throw new Error("Terminal worker identity could not be verified");
    await callMain("managedProcesses.register", { record });
  } catch {
    child.kill("SIGKILL");
    // Main keeps a record in memory even when persisting it fails.
    await release().catch(() => undefined);
    throw new TerminalError("TERMINAL_CONTAINMENT_UNAVAILABLE", "Terminal process protection is unavailable");
  }
  return { child, release };
}

/** A killed worker cannot close its shell, and a shell may ignore the hangup from the closed PTY. */
export async function terminateOrphanedShell(shellPid: number | null): Promise<void> {
  if (!shellPid || process.platform === "win32") return;
  await terminatePosixProcessGroup(shellPid, { interruptMs: 200, terminateMs: 300, forceMs: 1_000 });
}
