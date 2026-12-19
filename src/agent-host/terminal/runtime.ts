import type { RpcServer } from "../../contract/rpc";
import { callMain } from "../parent-rpc";
import { assertPathAllowed } from "../path-authorization";
import { toolchainRuntime } from "../toolchain-runtime";
import { launchTerminalWorker, terminateOrphanedShell } from "./launch";
import { TerminalService } from "./service";
import { resolvePosixShell, terminalEnvironment, windowsTerminalShell, type TerminalShell } from "./shell-resolver";

/** The user's own shell, independent of the "Agent default shell" setting. */
async function resolveShell(cwd: string): Promise<TerminalShell | null> {
  if (process.platform !== "win32") return resolvePosixShell(process.platform, process.env);
  const resolution = await toolchainRuntime.prepare(cwd, "project-command");
  const powershell = resolution.commands["shell.powershell"];
  return powershell ? windowsTerminalShell(powershell.executable) : null;
}

export function createTerminalService(server: Pick<RpcServer, "emit">): TerminalService {
  return new TerminalService(server, {
    enabled: async () =>
      (await callMain<{ terminalEnabled?: boolean }>("managedProcesses.getSettings")).terminalEnabled !== false,
    assertAllowedPath: (target) => assertPathAllowed(target),
    resolveShell,
    environment: () => terminalEnvironment(process.platform, process.env, process.env.PI_DESKTOP_VERSION),
    launch: launchTerminalWorker,
    terminateShell: terminateOrphanedShell,
  });
}
