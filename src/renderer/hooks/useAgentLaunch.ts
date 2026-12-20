import { useCallback, useEffect, useRef, useState } from "react";
import type { HerdrFleetSnapshot, HerdrRuntimeSnapshot, HerdrStartableAgentKind } from "@contract/herdr";
import { herdrErrorLabel } from "@/components/herdr/herdr-ui-copy";
import { useI18n } from "@/i18n";
import { agentTerminalTabs } from "@/lib/agent-terminal-tabs";
import { call } from "@/lib/api-client";

/** Starts an Agent in `cwd` and opens its tab at once, so a slow or failed start can be watched there. */
export function useAgentLaunch(
  runtime: HerdrRuntimeSnapshot | null,
  cwd: string | null,
  refreshFleet: () => Promise<HerdrFleetSnapshot | null>,
) {
  const { t } = useI18n();
  const ready = runtime?.status === "ready";
  const descriptorRevision = runtime?.descriptorRevision;
  const session = runtime?.sessionName ?? "";
  const [kinds, setKinds] = useState<readonly HerdrStartableAgentKind[]>([]);
  const [preparing, setPreparing] = useState(false);
  const preparingRef = useRef(false);
  /** Panes whose Agent Herdr has not confirmed yet. */
  const [starting, setStarting] = useState<ReadonlyMap<string, HerdrStartableAgentKind>>(new Map());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!ready) {
      setKinds([]);
      return;
    }
    let cancelled = false;
    call("herdr.diagnostics").then(
      ({ agentClis }) => {
        if (!cancelled) setKinds(agentClis.filter((cli) => cli.available).map((cli) => cli.kind));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [descriptorRevision, ready]);

  const launch = useCallback(
    async (kind: HerdrStartableAgentKind) => {
      if (!cwd || preparingRef.current) return;
      const prepared = (value: boolean) => {
        preparingRef.current = value;
        setPreparing(value);
      };
      prepared(true);
      setError(null);
      let paneId: string | undefined;
      try {
        ({ paneId } = await call("herdr.agent.prepare", { cwd, kind }));
        const started = paneId;
        setStarting((current) => new Map(current).set(started, kind));
        const pane = (await refreshFleet())?.panes.find((item) => item.id === started);
        if (pane) agentTerminalTabs.open(pane, session);
        prepared(false);
        await call("herdr.agent.start", { paneId, kind });
      } catch (nextError) {
        // The pane stays open: it shows what went wrong, and a slow start may still succeed there.
        setError(herdrErrorLabel(nextError, t));
      } finally {
        if (!paneId) prepared(false);
        setStarting((current) => {
          const next = new Map(current);
          if (paneId) next.delete(paneId);
          return next;
        });
      }
    },
    [cwd, refreshFleet, session, t],
  );

  return { kinds, preparing, starting, error, launch, dismissError: useCallback(() => setError(null), []) };
}
