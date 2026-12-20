import {
  HERDR_PROTOCOL_VERSION,
  isHerdrAgentKind,
  isHerdrObjectId,
  type HerdrAgentKindDisplay,
  type HerdrAgentState,
  type HerdrFleetSnapshot,
  type HerdrPane,
  type HerdrTab,
} from "../../contract/herdr";
import { HerdrBridgeError } from "./errors";
import { isRecord, numberField, stringField, type JsonRecord } from "./protocol-v22";

const MAX_WORKSPACES = 128;
const MAX_TABS = 512;
const MAX_PANES = 1_024;

// The snapshot layout is optional on older fixtures. Bad geometry must not take down the fleet.
function paneGrids(layouts: unknown) {
  const grids = new Map<string, { cols: number; rows: number }>();
  if (!Array.isArray(layouts)) return grids;
  for (const layout of layouts.slice(0, MAX_TABS)) {
    if (!isRecord(layout) || !Array.isArray(layout.panes)) continue;
    for (const item of layout.panes.slice(0, MAX_PANES)) {
      if (!isRecord(item) || !isRecord(item.rect) || !isHerdrObjectId(item.pane_id)) continue;
      const { width, height } = item.rect;
      if (validGridSize(width) && validGridSize(height)) grids.set(item.pane_id, { cols: width, rows: height });
    }
  }
  return grids;
}

function validGridSize(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 1000;
}

export function idField(value: JsonRecord, name: string): string {
  const id = stringField(value, name, 256);
  if (!isHerdrObjectId(id)) {
    throw new HerdrBridgeError("HERDR_SCHEMA_INVALID", `Herdr field ${name} is not a safe identifier.`);
  }
  return id;
}

/**
 * Labels and titles come from users and programs, and Herdr accepts any length or control character.
 * They are only shown, so clean them instead of rejecting the snapshot every other pane depends on.
 */
function displayField(value: JsonRecord, name: string, max = 256): string | undefined {
  const field = value[name];
  if (typeof field !== "string") return undefined;
  const text = field.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return text.slice(0, max).replace(/[\ud800-\udbff]$/, "") || undefined;
}

/** A path must stay exact to be usable, so an unusable one is omitted. */
function pathField(value: JsonRecord, name: string): string | undefined {
  const field = value[name];
  return typeof field === "string" && field && field.length <= 4_096 && !/[\0\r\n]/.test(field) ? field : undefined;
}

export function agentState(value: unknown): HerdrAgentState {
  return ["blocked", "working", "done", "idle", "unknown"].includes(String(value))
    ? (value as HerdrAgentState)
    : "unknown";
}

export function agentKind(value: unknown): HerdrAgentKindDisplay {
  const normalized = String(value ?? "unknown")
    .toLowerCase()
    .replace(/^qwen(?:[-_ ]?code)?$/, "qwen")
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 64);
  return isHerdrAgentKind(normalized) ? normalized : `unknown:${normalized || "agent"}`;
}

export function safeSessionDisplay(value: string, kind: "id" | "path"): string | undefined {
  if (!value) return undefined;
  if (kind === "path") {
    const parts = value.replace(/\\/g, "/").split("/").filter(Boolean);
    return parts.at(-1)?.slice(0, 80);
  }
  return value.length <= 12 ? value : `${value.slice(0, 6)}…${value.slice(-4)}`;
}

export function mapFleet(result: JsonRecord, previousRevision: number, sourceGeneration = 0): HerdrFleetSnapshot {
  if (result.type !== "session_snapshot" || !isRecord(result.snapshot)) {
    throw new HerdrBridgeError("HERDR_SCHEMA_INVALID", "Herdr snapshot response is invalid.");
  }
  const snapshot = result.snapshot;
  if (snapshot.protocol !== HERDR_PROTOCOL_VERSION) {
    throw new HerdrBridgeError(
      "HERDR_PROTOCOL_UNSUPPORTED",
      "The Herdr snapshot protocol is incompatible with this Pi Desktop release.",
    );
  }
  if (!Array.isArray(snapshot.workspaces) || !Array.isArray(snapshot.tabs) || !Array.isArray(snapshot.panes)) {
    throw new HerdrBridgeError("HERDR_SCHEMA_INVALID", "Herdr snapshot collections are invalid.");
  }
  if (
    snapshot.workspaces.length > MAX_WORKSPACES ||
    snapshot.tabs.length > MAX_TABS ||
    snapshot.panes.length > MAX_PANES
  ) {
    throw new HerdrBridgeError("HERDR_PROTOCOL_LIMIT_EXCEEDED", "Herdr snapshot exceeded object limits.");
  }
  const wireAgents = Array.isArray(snapshot.agents) ? snapshot.agents.filter(isRecord) : [];
  const agentsByPane = new Map(wireAgents.map((item) => [String(item.pane_id ?? ""), item]));
  const grids = paneGrids(snapshot.layouts);
  const panes: HerdrPane[] = snapshot.panes.filter(isRecord).map((wire) => {
    const id = idField(wire, "pane_id");
    const layout = grids.get(id);
    // A direct controller can change the PTY without changing the tab's layout.
    const rows = isRecord(wire.scroll) ? wire.scroll.viewport_rows : undefined;
    const grid = validGridSize(rows) ? { cols: layout?.cols ?? 120, rows } : layout;
    const wireAgent = agentsByPane.get(id);
    const detected = wireAgent ?? wire;
    // Until Herdr recognises the process of an Agent it just started, it reports only the name that was
    // given to it. The pane is taken by then, so show it; the kind follows with the next snapshot.
    const launching = wireAgent?.launch_pending === true;
    const detectedName =
      displayField(detected, "agent", 128) ??
      displayField(detected, "display_agent", 128) ??
      (launching ? "launching" : undefined);
    let session: { kind: "id" | "path"; displayValue?: string } | undefined;
    if (wireAgent && isRecord(wireAgent.agent_session)) {
      const kind =
        wireAgent.agent_session.kind === "path" ? "path" : wireAgent.agent_session.kind === "id" ? "id" : null;
      const value = typeof wireAgent.agent_session.value === "string" ? wireAgent.agent_session.value : "";
      if (kind) session = { kind, displayValue: safeSessionDisplay(value, kind) };
    }
    return {
      id,
      terminalId: idField(wire, "terminal_id"),
      ...(grid ? { terminalGrid: grid } : {}),
      workspaceId: idField(wire, "workspace_id"),
      tabId: idField(wire, "tab_id"),
      title:
        displayField(wire, "label") ?? displayField(wire, "title") ?? displayField(wire, "terminal_title_stripped"),
      cwd: pathField(wire, "cwd"),
      foregroundCwd: pathField(wire, "foreground_cwd"),
      focused: wire.focused === true,
      alive: true,
      revision: numberField(wire, "revision"),
      ...(detectedName
        ? {
            agent: {
              name: wireAgent ? displayField(wireAgent, "name") : undefined,
              kind: agentKind(detectedName),
              state: agentState(detected.agent_status),
              ...(session ? { session } : {}),
              launchPending: launching,
              interactiveReady: wireAgent?.interactive_ready === true,
              stateChangeSeq:
                wireAgent && Number.isSafeInteger(wireAgent.state_change_seq)
                  ? Number(wireAgent.state_change_seq)
                  : undefined,
              completionSeq: Number.isSafeInteger(wireAgent?.completion_seq)
                ? Number(wireAgent?.completion_seq)
                : undefined,
            },
          }
        : {}),
    };
  });
  const paneIdsByTab = new Map<string, string[]>();
  for (const pane of panes) {
    const paneIds = paneIdsByTab.get(pane.tabId);
    if (paneIds) paneIds.push(pane.id);
    else paneIdsByTab.set(pane.tabId, [pane.id]);
  }
  const tabs = snapshot.tabs.filter(isRecord).map((wire) => {
    const id = idField(wire, "tab_id");
    return {
      id,
      workspaceId: idField(wire, "workspace_id"),
      name: displayField(wire, "label"),
      focused: wire.focused === true,
      paneIds: paneIdsByTab.get(id) ?? [],
    };
  });
  const tabsByWorkspace = new Map<string, HerdrTab[]>();
  for (const tab of tabs) {
    const workspaceTabs = tabsByWorkspace.get(tab.workspaceId);
    if (workspaceTabs) workspaceTabs.push(tab);
    else tabsByWorkspace.set(tab.workspaceId, [tab]);
  }
  const workspaces = snapshot.workspaces.filter(isRecord).map((wire) => {
    const id = idField(wire, "workspace_id");
    const workspaceTabs = tabsByWorkspace.get(id) ?? [];
    const activeTab = workspaceTabs.find((tab) => tab.focused) ?? workspaceTabs[0];
    return {
      id,
      name: displayField(wire, "label"),
      focused: wire.focused === true,
      rootPaneId: activeTab?.paneIds[0],
      tabs: workspaceTabs,
    };
  });
  return {
    sourceGeneration,
    revision: previousRevision + 1,
    receivedAt: Date.now(),
    stale: false,
    focusedWorkspaceId: typeof snapshot.focused_workspace_id === "string" ? snapshot.focused_workspace_id : undefined,
    focusedTabId: typeof snapshot.focused_tab_id === "string" ? snapshot.focused_tab_id : undefined,
    focusedPaneId: typeof snapshot.focused_pane_id === "string" ? snapshot.focused_pane_id : undefined,
    workspaces,
    panes,
  };
}
