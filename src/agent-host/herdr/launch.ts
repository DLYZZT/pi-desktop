import { realpath, stat } from "node:fs/promises";
import { isHerdrStartableAgentKind } from "../../contract/herdr";
import { worktreePathsEqual } from "../../shared/worktree-path";
import type { HerdrBridge } from "./bridge";
import { HerdrBridgeError } from "./errors";

type LaunchBridge = Pick<HerdrBridge, "getDiagnostics" | "refreshSnapshot" | "createTab" | "createWorkspace">;

async function resolveDirectory(cwd: unknown, assertAllowed: (target: string) => Promise<void>): Promise<string> {
  if (typeof cwd !== "string" || !cwd || cwd.length > 4_096 || /[\0\r\n]/.test(cwd))
    throw new HerdrBridgeError("HERDR_INVALID_REQUEST", "The Agent working directory is invalid.");
  try {
    await assertAllowed(cwd);
    // Herdr would start in another directory instead of rejecting one that is gone.
    if ((await stat(cwd)).isDirectory()) return await realpath(cwd);
  } catch {
    // Reported below without telling which check failed.
  }
  throw new HerdrBridgeError("HERDR_CWD_FORBIDDEN", "The Agent working directory is unavailable.");
}

/**
 * Makes an empty pane for an Agent the user starts from the app. The caller names a project directory and
 * an Agent kind; where the pane goes is decided here, and Herdr's own focus stays where it is.
 */
export function createAgentPanePreparer(bridge: LaunchBridge, assertAllowed: (target: string) => Promise<void>) {
  let previous: Promise<unknown> = Promise.resolve();

  const prepare = async (cwd: unknown, kind: unknown): Promise<{ paneId: string }> => {
    if (!isHerdrStartableAgentKind(kind))
      throw new HerdrBridgeError("HERDR_AGENT_KIND_UNSUPPORTED", "Agent kind is unsupported.");
    const directory = await resolveDirectory(cwd, assertAllowed);
    const { agentClis } = await bridge.getDiagnostics();
    if (!agentClis.some((cli) => cli.kind === kind && cli.available))
      throw new HerdrBridgeError("HERDR_AGENT_BINARY_MISSING", "The Agent executable was not found.");

    const { panes, focusedWorkspaceId } = await bridge.refreshSnapshot();
    const matches = panes.filter(
      (pane) => worktreePathsEqual(pane.cwd, cwd as string) || worktreePathsEqual(pane.cwd, directory),
    );
    const match = matches.find((pane) => pane.workspaceId === focusedWorkspaceId) ?? matches[0];
    const { rootPaneId } = match
      ? await bridge.createTab(match.workspaceId, cwd as string)
      : await bridge.createWorkspace(cwd as string, undefined, false);
    return { paneId: rootPaneId };
  };

  // One at a time, so two quick starts in a new project share the workspace the first one creates.
  return (cwd: unknown, kind: unknown): Promise<{ paneId: string }> => {
    const result = previous.then(() => prepare(cwd, kind));
    previous = result.catch(() => undefined);
    return result;
  };
}
