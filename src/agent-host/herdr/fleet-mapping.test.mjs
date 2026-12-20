import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { importTestBundle } from "#test-bundle";
const { mapFleet } = await importTestBundle("herdr-fleet-grid", {
  entryPoints: [path.join(import.meta.dirname, "fleet-mapping.ts")],
});

test("each pane gets its layout rectangle, not the whole workspace or an invalid grid", () => {
  const rect = (n, width, height) => ({ pane_id: "w1:p" + n, rect: { width, height } });
  const panes = [1, 2, 3, 4].map((n) => ({
    pane_id: "w1:p" + n,
    terminal_id: "t" + n,
    workspace_id: "w1",
    tab_id: "w1:t1",
    revision: 1,
  }));
  panes[1].scroll = { viewport_rows: 32 };
  const snapshot = {
    protocol: 22,
    workspaces: [],
    tabs: [],
    panes,
    layouts: [{ panes: [null, rect(2, 155, 40), rect(1, 74, 40), rect(3, -1, 32), rect(4, 1001, 40)] }],
  };
  const fleet = mapFleet({ type: "session_snapshot", snapshot }, 0);
  assert.deepEqual(
    fleet.panes.map((x) => x.terminalGrid),
    [{ cols: 74, rows: 40 }, { cols: 155, rows: 32 }, undefined, undefined],
  );
});
