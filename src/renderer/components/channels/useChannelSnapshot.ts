import { useCallback, useEffect, useRef, useState } from "react";
import type { ChannelsSnapshot, ChannelLoginEvent } from "@shared/channel-types";
import type { SessionInfo } from "@contract/types";
import { withChannelBinding, withChannelStatus } from "@/lib/channel-snapshot";
import { call, listSessions, subscribe } from "@/lib/api-client";

const EMPTY: ChannelsSnapshot = { accounts: [], statuses: [], pairings: [], bindings: [], activities: [] };

export function useChannelSnapshot(onSnapshotChange?: (snapshot: ChannelsSnapshot) => void) {
  const [snapshot, setSnapshot] = useState<ChannelsSnapshot>(EMPTY);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [login, setLogin] = useState<ChannelLoginEvent | null>(null);
  const refreshId = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++refreshId.current;
    try {
      const channels = await call("channels.list");
      if (id !== refreshId.current) return;
      setSnapshot(channels);
      onSnapshotChange?.(channels);
      setError("");
    } catch (cause) {
      if (id === refreshId.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (id === refreshId.current) setLoading(false);
    }
  }, [onSnapshotChange]);

  useEffect(() => {
    const cancelRefresh = () => {
      refreshId.current++;
    };
    void refresh();
    const unsubs: Array<() => void> = [];
    let disposed = false;
    // The session list has its own lifetime. A connection result may replace
    // the channel snapshot while the first listSessions request is still pending.
    let sessionRequest = 0;
    // Preserve session changes delivered while a list request is in flight.
    let deltas: Map<string, SessionInfo | undefined> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loadSessions = () => {
      const request = ++sessionRequest;
      const changes = new Map<string, SessionInfo | undefined>();
      deltas = changes;
      void listSessions()
        .then((result) => {
          if (disposed || request !== sessionRequest) return;
          const updated = [...changes.values()].filter((s): s is SessionInfo => !!s).reverse();
          setSessions([...updated, ...result.sessions.filter((s) => !changes.has(s.id))]);
        })
        .catch((cause) => {
          if (!disposed && request === sessionRequest) setError(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(() => {
          if (request === sessionRequest) deltas = undefined;
        });
    };
    loadSessions();
    for (const subscription of [
      subscribe("channels.status", "*", (status) => setSnapshot((current) => withChannelStatus(current, status))),
      subscribe("channels.pairing", "*", (pairing) =>
        setSnapshot((current) => ({
          ...current,
          pairings: [
            ...current.pairings.filter(
              (item) =>
                item.id !== pairing.id && !(item.accountId === pairing.accountId && item.peerId === pairing.peerId),
            ),
            pairing,
          ],
        })),
      ),
      subscribe("channels.binding", "*", (change) => setSnapshot((current) => withChannelBinding(current, change))),
      subscribe("sessions.changed", "*", (event) => {
        if (disposed) return;
        if (event.fullRefresh || (!event.session && !event.deleted)) {
          if (!timer)
            timer = setTimeout(() => {
              timer = undefined;
              loadSessions();
            }, 200);
        } else if (event.deleted && event.sessionId) {
          deltas?.set(event.sessionId, undefined);
          setSessions((current) => current.filter((item) => item.id !== event.sessionId));
        } else if (event.session) {
          const next = event.session;
          deltas?.set(next.id, next);
          setSessions((current) => [next, ...current.filter((item) => item.id !== next.id)]);
        }
      }),
      subscribe("channels.activity", "*", (event) =>
        setSnapshot((current) => ({
          ...current,
          activities: [event, ...current.activities.filter((item) => item.id !== event.id)].slice(0, 100),
        })),
      ),
      subscribe("channels.login", "*", (event) => setLogin(event)),
    ]) {
      void subscription
        .then((unsubscribe) => {
          if (disposed) unsubscribe();
          else unsubs.push(unsubscribe);
        })
        .catch((cause) => {
          if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
        });
    }
    return () => {
      disposed = true;
      cancelRefresh();
      clearTimeout(timer);
      unsubs.forEach((unsubscribe) => unsubscribe());
    };
  }, [refresh]);

  const applySnapshot = useCallback(
    (next: ChannelsSnapshot) => {
      refreshId.current++;
      setLoading(false);
      setSnapshot(next);
      onSnapshotChange?.(next);
    },
    [onSnapshotChange],
  );
  return { snapshot, applySnapshot, sessions, loading, error, setError, login, setLogin, refresh };
}
