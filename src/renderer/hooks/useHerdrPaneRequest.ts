import { useEffect, useRef } from "react";
import { call } from "@/lib/api-client";
import { findHerdrPane, type FoundHerdrPane } from "@/lib/herdr-pane-request";

/** Resolves the pane behind a clicked notification. `null` means it is gone or Herdr stayed unreachable. */
export function useHerdrPaneRequest(onRequest: () => void, onResolved: (found: FoundHerdrPane | null) => void) {
  const handlersRef = useRef({ onRequest, onResolved });
  useEffect(() => {
    handlersRef.current = { onRequest, onResolved };
  });

  useEffect(() => {
    let latest = 0;
    const off = window.piBridge?.onOpenHerdrPane?.((paneId) => {
      const request = ++latest;
      const isCurrent = () => request === latest;
      handlersRef.current.onRequest();
      const read = () => Promise.all([call("herdr.snapshot"), call("herdr.runtime.get")]);
      void findHerdrPane(paneId, read, { isCurrent }).then((found) => {
        if (isCurrent()) handlersRef.current.onResolved(found);
      });
    });
    return () => {
      latest += 1;
      off?.();
    };
  }, []);
}
