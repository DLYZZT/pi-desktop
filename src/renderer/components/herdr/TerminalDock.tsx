import { useCallback, useEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { createTerminalViewport, observationGrid, rememberControlGrid, panObservation } from "./terminal-viewport";
import { useControlConfirmation } from "./ControlConfirmation";
import { getFileName } from "@/lib/file-paths";
import "@xterm/xterm/css/xterm.css";
import { call, subscribe } from "@/lib/api-client";
import { copyText } from "@/lib/clipboard";
import { createXterm } from "@/lib/xterm-setup";
import { useI18n } from "@/i18n";
import { runTerminalControlFlow } from "./terminal-control-flow";
import { getTerminalViewState, terminalCloseOwnershipState, terminalFrameDisposition } from "./terminal-view-state";
import { herdrErrorLabel, herdrRuntimeStatusLabel } from "./herdr-ui-copy";
import type { HerdrPane, HerdrRuntimeSnapshot, HerdrTerminalState, HerdrTerminalStatus } from "@contract/herdr";

const TERMINAL_RESIZE_DEBOUNCE_MS = 180;
const COPY_BUFFER_LINES = 240;
type TerminalFrameEvent = { terminalId: string; seq: number; full: boolean; bytes: Uint8Array };

interface TerminalDockProps {
  paneId: string;
  gridKey: string;
  label: string;
  /** The pane in the current snapshot; null while Herdr is disconnected. Nothing is opened without it. */
  pane: HerdrPane | null;
  runtime: HerdrRuntimeSnapshot | null;
  refreshFleet: () => Promise<unknown>;
  visible: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  onHerdrSettings: () => void;
}

/** One Herdr terminal, read-only until the user takes control. Mount a new one for each terminal. */
export function TerminalDock({
  paneId,
  gridKey,
  label,
  pane,
  runtime,
  refreshFleet,
  visible,
  expanded,
  onToggleExpanded,
  onHerdrSettings,
}: TerminalDockProps) {
  const { t } = useI18n();
  const connectable = runtime?.status === "ready" && pane?.alive === true && pane.id === paneId;
  const canControl = connectable && runtime.capabilities.terminalControl && runtime.capabilities.terminalObserve;
  const connectionRef = useRef({ connectable, canControl });
  connectionRef.current = { connectable, canControl };
  const { confirm, dialog } = useControlConfirmation(visible && canControl, label, pane);
  const source = observationGrid(gridKey, pane?.terminalGrid);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [scale, setScale] = useState(1);
  const [original, setOriginal] = useState(false);
  const snapshotMode = Boolean(
    runtime?.status === "ready" && runtime.capabilities.readOnly && !runtime.capabilities.terminalObserve,
  );
  const mountRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const displayRef = useRef<ReturnType<typeof createTerminalViewport> | null>(null);
  const terminalIdRef = useRef<string | null>(null);
  const modeRef = useRef<"observe" | "control">("observe");
  const releaseControlOnViewCloseRef = useRef(runtime?.releaseControlOnViewClose ?? true);
  const visibleRef = useRef(visible);
  const paneIdRef = useRef(paneId);
  const openGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reopenObserveRef = useRef<() => Promise<void>>(async () => undefined);
  const followingRef = useRef(true);
  const dimensionsRef = useRef({ cols: 0, rows: 0 });
  const renderedPaneIdRef = useRef<string | null>(null);
  const snapshotPaneIdRef = useRef<string | null>(null);
  const lastSeqRef = useRef<number | null>(null);
  const streamRecoveryRef = useRef(false);
  const openingStreamRef = useRef(false);
  const earlyFramesRef = useRef<TerminalFrameEvent[]>([]);
  const frameHandlerRef = useRef<(frame: TerminalFrameEvent) => void>(() => undefined);
  const snapshotTextRef = useRef("");
  const frameSubscriptionRef = useRef<(() => void) | null>(null);
  const statusSubscriptionRef = useRef<(() => void) | null>(null);
  const frameSubscriptionGenerationRef = useRef(0);
  const statusSubscriptionGenerationRef = useRef(0);
  const [status, setStatus] = useState<HerdrTerminalStatus | null>(null);
  const [ownershipState, setOwnershipState] = useState<"controlled-elsewhere" | "controller-lost" | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [frameSubscriptionReady, setFrameSubscriptionReady] = useState(false);
  const [statusSubscriptionReady, setStatusSubscriptionReady] = useState(false);
  const subscriptionsReady = frameSubscriptionReady && statusSubscriptionReady;
  const [dimensions, setDimensions] = useState({ cols: 0, rows: 0 });
  const [following, setFollowing] = useState(true);
  const [copied, setCopied] = useState(false);
  const [snapshotText, setSnapshotText] = useState("");
  const [snapshotRefreshToken, setSnapshotRefreshToken] = useState(0);
  visibleRef.current = visible;
  paneIdRef.current = paneId;
  releaseControlOnViewCloseRef.current = runtime?.releaseControlOnViewClose ?? true;

  const setFollowingState = useCallback((next: boolean) => {
    followingRef.current = next;
    setFollowing(next);
  }, []);

  // While this terminal takes input, menu shortcuts such as Ctrl+W must reach it on Windows and Linux.
  const reportFocus = useCallback(() => {
    const textarea = terminalRef.current?.textarea;
    window.piBridge?.setTerminalFocused?.(
      modeRef.current === "control" &&
        terminalIdRef.current !== null &&
        textarea !== undefined &&
        document.activeElement === textarea,
    );
  }, []);

  const closeTerminalById = useCallback(async (terminalId: string, release: boolean) => {
    try {
      await call("herdr.terminal.close", { terminalId, release });
    } catch {
      // Host shutdown and pane closure are already terminal conditions.
    }
  }, []);

  const close = useCallback(
    async (release = true) => {
      const operation = ++openGenerationRef.current;
      const terminalId = terminalIdRef.current;
      openingStreamRef.current = false;
      earlyFramesRef.current = [];
      terminalIdRef.current = null;
      lastSeqRef.current = null;
      streamRecoveryRef.current = false;
      if (resizeTimerRef.current) {
        clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      if (terminalRef.current) {
        terminalRef.current.options.disableStdin = true;
        terminalRef.current.options.cursorBlink = false;
        terminalRef.current.options.cursorInactiveStyle = "none";
      }
      reportFocus();
      if (terminalId) await closeTerminalById(terminalId, release);
      if (mountedRef.current && operation === openGenerationRef.current) {
        setOpening(false);
        setStatus(null);
      }
    },
    [closeTerminalById, reportFocus],
  );

  const open = useCallback(
    async (mode: "observe" | "control", takeover = false, preserveOwnership = false) => {
      if (
        !visibleRef.current ||
        !mountedRef.current ||
        !terminalRef.current ||
        !displayRef.current ||
        !connectionRef.current.connectable ||
        (mode === "control" && !connectionRef.current.canControl)
      )
        return "HERDR_ENDPOINT_UNAVAILABLE";
      const operation = ++openGenerationRef.current;
      openingStreamRef.current = false;
      earlyFramesRef.current = [];
      const requestedPaneId = paneId;
      setOpening(true);
      setStatus(null);
      setError(null);
      if (!preserveOwnership) setOwnershipState(null);
      const previousTerminalId = terminalIdRef.current;
      terminalIdRef.current = null;
      if (previousTerminalId) await closeTerminalById(previousTerminalId, true);
      if (operation !== openGenerationRef.current || !visibleRef.current || requestedPaneId !== paneIdRef.current) {
        if (operation === openGenerationRef.current && mountedRef.current) setOpening(false);
        return;
      }
      const terminal = terminalRef.current;
      const display = displayRef.current;
      if (
        !terminal ||
        !display ||
        !connectionRef.current.connectable ||
        (mode === "control" && !connectionRef.current.canControl)
      ) {
        if (operation === openGenerationRef.current && mountedRef.current) setOpening(false);
        return;
      }
      if (renderedPaneIdRef.current !== requestedPaneId) {
        terminal.reset();
        renderedPaneIdRef.current = requestedPaneId;
      }
      const next = display.setMode(mode === "observe" ? sourceRef.current : null);
      dimensionsRef.current = next;
      setDimensions(dimensionsRef.current);
      setFollowingState(true);
      try {
        openingStreamRef.current = true;
        const result = await call("herdr.terminal.open", {
          paneId: requestedPaneId,
          mode,
          cols: Math.max(1, terminal.cols),
          rows: Math.max(1, terminal.rows),
          takeover,
        });
        if (
          operation !== openGenerationRef.current ||
          !visibleRef.current ||
          requestedPaneId !== paneIdRef.current ||
          !connectionRef.current.connectable ||
          (mode === "control" && !connectionRef.current.canControl)
        ) {
          await closeTerminalById(result.terminalId, true);
          return;
        }
        terminalIdRef.current = result.terminalId;
        lastSeqRef.current = null;
        streamRecoveryRef.current = false;
        openingStreamRef.current = false;
        const initialFrames = earlyFramesRef.current.filter((frame) => frame.terminalId === result.terminalId);
        earlyFramesRef.current = [];
        const ownsKeyboard = mode === "control" && result.controller;
        modeRef.current = ownsKeyboard ? "control" : "observe";
        terminal.options.disableStdin = !ownsKeyboard;
        terminal.options.cursorBlink = ownsKeyboard;
        terminal.options.cursorInactiveStyle = ownsKeyboard ? "outline" : "none";
        if (ownsKeyboard) {
          rememberControlGrid(gridKey, next);
          terminal.focus();
        } else terminal.blur();
        reportFocus();
        const nextState =
          mode === "control" ? (result.controller ? "controlling" : "controlled-elsewhere") : "observing";
        setOwnershipState(nextState === "controlled-elsewhere" ? nextState : null);
        setStatus({
          terminalId: result.terminalId,
          paneId: requestedPaneId,
          state: nextState,
          mode,
          controller: result.controller,
          ansiOnly: true,
        });
        for (const frame of initialFrames) frameHandlerRef.current(frame);
      } catch (nextError) {
        if (operation === openGenerationRef.current && mountedRef.current) {
          setError(herdrErrorLabel(nextError, t));
        }
        return typeof nextError === "object" && nextError !== null && "code" in nextError
          ? String((nextError as { code?: unknown }).code)
          : "HERDR_INTERNAL";
      } finally {
        if (operation === openGenerationRef.current) {
          openingStreamRef.current = false;
          earlyFramesRef.current = [];
          if (mountedRef.current) setOpening(false);
        }
      }
    },
    [closeTerminalById, gridKey, paneId, reportFocus, setFollowingState, t],
  );

  const takeControl = useCallback(async () => {
    await runTerminalControlFlow({
      confirmInitial: () => confirm(false),
      confirmTakeover: () => confirm(true),
      openControl: (takeover) => open("control", takeover),
      restoreObserve: () => open("observe", false, true),
      onBusy: () => setOwnershipState("controlled-elsewhere"),
    });
  }, [open, confirm]);

  useEffect(() => {
    reopenObserveRef.current = async () => {
      await open("observe");
    };
  }, [open]);

  useEffect(() => {
    const mount = mountRef.current;
    const viewport = viewportRef.current;
    const stage = stageRef.current;
    if (!mount || !viewport || !stage) return;
    const { terminal, fit } = createXterm({
      cursorBlink: false,
      cursorInactiveStyle: "none",
      disableStdin: true,
    });
    terminal.open(mount);
    terminalRef.current = terminal;
    const display = createTerminalViewport(viewport, stage, mount, terminal, fit, setScale);
    displayRef.current = display;
    terminal.attachCustomKeyEventHandler((event) => modeRef.current === "control" || event.key !== "Tab");
    const { textarea } = terminal;
    textarea?.addEventListener("focus", reportFocus);
    textarea?.addEventListener("blur", reportFocus);

    const publishDimensions = () => {
      try {
        display.layout();
      } catch {
        return;
      }
      if (modeRef.current !== "control" || !visibleRef.current) return;
      const next = { cols: terminal.cols, rows: terminal.rows };
      if (next.cols === dimensionsRef.current.cols && next.rows === dimensionsRef.current.rows) return;
      dimensionsRef.current = next;
      setDimensions(next);
      const terminalId = terminalIdRef.current;
      if (!terminalId) return;
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = setTimeout(() => {
        if (terminalIdRef.current !== terminalId) return;
        if (modeRef.current !== "control") return;
        void call("herdr.terminal.resize", { terminalId, ...next }).then(
          () => rememberControlGrid(gridKey, next),
          (nextError: unknown) => {
            if (terminalIdRef.current === terminalId) setError(herdrErrorLabel(nextError, t));
          },
        );
      }, TERMINAL_RESIZE_DEBOUNCE_MS);
    };

    const resizeObserver = new ResizeObserver(publishDimensions);
    resizeObserver.observe(viewport);
    const inputDisposable = terminal.onData((data) => {
      const terminalId = terminalIdRef.current;
      if (!terminalId || !connectionRef.current.canControl || modeRef.current !== "control") return;
      void call("herdr.terminal.input", { terminalId, bytes: new TextEncoder().encode(data) }).catch((nextError) => {
        setError(herdrErrorLabel(nextError, t));
      });
    });
    const renderDisposable = terminal.onRender(() => {
      if (terminalIdRef.current && modeRef.current === "observe") display.updateContent();
    });
    const scrollDisposable = terminal.onScroll(() => {
      const buffer = terminal.buffer.active;
      setFollowingState(buffer.viewportY >= buffer.baseY);
    });
    return () => {
      resizeObserver.disconnect();
      inputDisposable.dispose();
      scrollDisposable.dispose();
      renderDisposable.dispose();
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      textarea?.removeEventListener("focus", reportFocus);
      textarea?.removeEventListener("blur", reportFocus);
      terminal.dispose();
      terminalRef.current = null;
      displayRef.current = null;
      window.piBridge?.setTerminalFocused?.(false);
    };
  }, [gridKey, reportFocus, setFollowingState, t]);

  const handleTerminalFrame = useCallback(
    (frame: TerminalFrameEvent) => {
      const terminal = terminalRef.current;
      if (frame.terminalId !== terminalIdRef.current || !terminal) {
        if (openingStreamRef.current && earlyFramesRef.current.length < 32) earlyFramesRef.current.push(frame);
        return;
      }
      const previousSeq = lastSeqRef.current;
      const disposition = terminalFrameDisposition(previousSeq, frame.seq, frame.full);
      if (disposition === "duplicate") {
        void call("herdr.terminal.ack", { terminalId: frame.terminalId, seq: frame.seq }).catch(() => undefined);
        return;
      }
      if (disposition === "gap") {
        if (!streamRecoveryRef.current) {
          streamRecoveryRef.current = true;
          setError(herdrErrorLabel({ code: "HERDR_TERMINAL_STREAM_INVALID" }, t));
          const terminalId = frame.terminalId;
          terminalIdRef.current = null;
          lastSeqRef.current = null;
          void closeTerminalById(terminalId, true).finally(() => {
            if (!visibleRef.current) return;
            void reopenObserveRef.current();
          });
        }
        return;
      }
      lastSeqRef.current = frame.seq;
      if (frame.full) terminal.write("\x1b[2J\x1b[H");
      terminal.write(frame.bytes, () => {
        if (followingRef.current) terminal.scrollToBottom();
        void call("herdr.terminal.ack", { terminalId: frame.terminalId, seq: frame.seq }).catch(() => undefined);
      });
    },
    [closeTerminalById, t],
  );
  frameHandlerRef.current = handleTerminalFrame;

  const handleTerminalStatus = useCallback(
    (nextStatus: HerdrTerminalStatus) => {
      if (nextStatus.terminalId !== terminalIdRef.current) return;
      const recoveryMessage = nextStatus.error ? herdrErrorLabel(nextStatus.error, t) : null;
      const controllerWasHeld = modeRef.current === "control";
      setStatus(nextStatus);
      modeRef.current = nextStatus.mode === "control" && nextStatus.controller ? "control" : "observe";
      if (nextStatus.state === "controlling" && !nextStatus.controller) {
        setOwnershipState("controlled-elsewhere");
      } else if (nextStatus.state === "controlling") {
        setOwnershipState(null);
      }
      if (nextStatus.error) setError(recoveryMessage);
      if (nextStatus.state === "closed" || nextStatus.state === "error") {
        setOwnershipState(terminalCloseOwnershipState(controllerWasHeld ? "control" : "observe", nextStatus.state));
        terminalIdRef.current = null;
        lastSeqRef.current = null;
        if (terminalRef.current) {
          terminalRef.current.options.disableStdin = true;
          terminalRef.current.options.cursorBlink = false;
          terminalRef.current.options.cursorInactiveStyle = "none";
        }
        reportFocus();
        if (visibleRef.current) void refreshFleet();
        if (nextStatus.recovery === "reopen-observe" && visibleRef.current) {
          setTimeout(() => {
            if (!visibleRef.current) return;
            void reopenObserveRef.current().finally(() => {
              if (mountedRef.current && recoveryMessage) setError(recoveryMessage);
            });
          }, 0);
        }
      }
    },
    [refreshFleet, reportFocus, t],
  );

  useEffect(() => {
    const generation = ++frameSubscriptionGenerationRef.current;
    let disposed = false;
    // Stay on the wildcard while a replacement terminal opens: its first full
    // frame can arrive before the open RPC returns with the new terminal ID.
    void subscribe("herdr.terminal.frame", "*", handleTerminalFrame)
      .then((release) => {
        if (disposed || generation !== frameSubscriptionGenerationRef.current) {
          release();
          return;
        }
        const previous = frameSubscriptionRef.current;
        frameSubscriptionRef.current = release;
        previous?.();
        setFrameSubscriptionReady(true);
      })
      .catch((nextError) => {
        if (!disposed) setError(herdrErrorLabel(nextError, t));
      });
    return () => {
      disposed = true;
    };
  }, [handleTerminalFrame, t]);

  useEffect(() => {
    const generation = ++statusSubscriptionGenerationRef.current;
    let disposed = false;
    void subscribe("herdr.terminal.status", "*", handleTerminalStatus)
      .then((release) => {
        if (disposed || generation !== statusSubscriptionGenerationRef.current) {
          release();
          return;
        }
        const previous = statusSubscriptionRef.current;
        statusSubscriptionRef.current = release;
        previous?.();
        setStatusSubscriptionReady(true);
      })
      .catch((nextError) => {
        if (!disposed) setError(herdrErrorLabel(nextError, t));
      });
    return () => {
      disposed = true;
    };
  }, [handleTerminalStatus, t]);

  useEffect(
    () => () => {
      frameSubscriptionGenerationRef.current += 1;
      statusSubscriptionGenerationRef.current += 1;
      frameSubscriptionRef.current?.();
      statusSubscriptionRef.current?.();
      frameSubscriptionRef.current = null;
      statusSubscriptionRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!visible || !connectable || !terminalRef.current || !subscriptionsReady || snapshotMode) {
      if (modeRef.current === "control" && terminalIdRef.current) setOwnershipState("controller-lost");
      void close(releaseControlOnViewCloseRef.current);
      return;
    }
    void open("observe");
  }, [close, connectable, open, snapshotMode, subscriptionsReady, visible]);

  // Only a change to the source grid needs a new observe stream. Resizing the panel is local.
  useEffect(() => {
    if (!visible || !connectable || status?.state !== "observing" || snapshotMode) return;
    if (source.cols === dimensions.cols && source.rows === dimensions.rows) return;
    const timer = setTimeout(() => {
      if (modeRef.current === "observe" && terminalIdRef.current === status.terminalId) void open("observe");
    }, TERMINAL_RESIZE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [visible, connectable, status, snapshotMode, source.cols, source.rows, dimensions, open]);

  useEffect(() => {
    if (!snapshotMode || !visible || !connectable) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const selectedPaneId = paneId;
    renderedPaneIdRef.current = null;
    if (snapshotPaneIdRef.current !== selectedPaneId) {
      snapshotPaneIdRef.current = selectedPaneId;
      snapshotTextRef.current = "";
      setSnapshotText("");
    }
    setOpening(true);
    const readSnapshot = async () => {
      try {
        const result = await call("herdr.pane.read", { paneId: selectedPaneId });
        if (disposed || selectedPaneId !== paneIdRef.current || !visibleRef.current) return;
        if (snapshotTextRef.current !== result.text) {
          snapshotTextRef.current = result.text;
          setSnapshotText(result.text);
        }
        setStatus({
          terminalId: `pane-read:${selectedPaneId}`,
          paneId: selectedPaneId,
          state: "observing",
          mode: "observe",
          controller: false,
          ansiOnly: true,
        });
        setError(null);
      } catch (nextError) {
        if (disposed) return;
        setStatus(null);
        setError(herdrErrorLabel(nextError, t));
      } finally {
        if (!disposed) {
          setOpening(false);
          timer = setTimeout(() => void readSnapshot(), 1_000);
        }
      }
    };
    void readSnapshot();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [connectable, paneId, snapshotMode, snapshotRefreshToken, t, visible]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void close(releaseControlOnViewCloseRef.current);
    };
  }, [close]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const onPaste = (event: ClipboardEvent) => {
      if (modeRef.current !== "control") return;
      const text = event.clipboardData?.getData("text") ?? "";
      if (text.length <= 4_096) return;
      if (
        !window.confirm(
          t("largeTerminalPasteConfirm", "Paste {count} characters into the Herdr pane?").replace(
            "{count}",
            text.length.toLocaleString(),
          ),
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    mount.addEventListener("paste", onPaste, true);
    return () => mount.removeEventListener("paste", onPaste, true);
  }, [t]);

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  const copyRecentOutput = useCallback(async () => {
    if (snapshotMode) {
      const text = snapshotTextRef.current.trimEnd();
      if (!text) return;
      try {
        await copyText(text);
        setCopied(true);
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => setCopied(false), 1_400);
      } catch (nextError) {
        setError(nextError instanceof Error ? nextError.message : String(nextError));
      }
      return;
    }
    const terminal = terminalRef.current;
    if (!terminal) return;
    const buffer = terminal.buffer.active;
    const start = Math.max(0, buffer.length - COPY_BUFFER_LINES);
    const lines: string[] = [];
    for (let index = start; index < buffer.length; index += 1) {
      lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
    }
    const text = lines.join("\n").trimEnd();
    if (!text) return;
    try {
      await copyText(text);
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1_400);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    }
  }, [snapshotMode]);

  const jumpToLatest = useCallback(() => {
    terminalRef.current?.scrollToBottom();
    setFollowingState(true);
  }, [setFollowingState]);

  const state: HerdrTerminalState = connectable ? getTerminalViewState({ opening, ownershipState, status }) : "closed";
  const stateText = terminalStateLabel(state, t);
  const controlling = canControl && state === "controlling";
  const controlDisabled =
    !canControl || opening || !subscriptionsReady || !status || state === "closed" || state === "error";
  const directory = pane?.cwd ?? pane?.foregroundCwd;
  const offline =
    runtime && runtime.status !== "ready"
      ? herdrRuntimeStatusLabel(runtime.status, t)
      : t("terminalStateClosed", "Disconnected");
  const detail = [
    pane?.agent?.kind ?? label,
    paneId,
    directory ? getFileName(directory) : t("herdrTerminalViewport", "Herdr terminal viewport"),
  ].join(" · ");

  return (
    <div
      style={{
        height: "100%",
        display: "grid",
        gridTemplateRows: "auto minmax(0, 1fr) auto",
        background: "#09101d",
      }}
    >
      <div
        style={{
          minHeight: 52,
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 9,
          padding: "7px 9px 7px 11px",
          borderBottom: "1px solid #243247",
          background: "#111a2a",
        }}
      >
        <div style={{ minWidth: 150, flex: "1 1 180px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
            <span
              style={{
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                color: "#edf5fd",
                fontSize: 12,
                fontWeight: 650,
              }}
            >
              {label}
            </span>
            <span role="status" aria-live="polite" data-terminal-state={state} style={statusBadgeStyle(state)}>
              <span aria-hidden="true" style={{ ...statusDotStyle, background: terminalStateColor(state) }} />
              {stateText}
            </span>
          </div>
          <div
            title={[directory, paneId].filter(Boolean).join(" · ")}
            style={{
              marginTop: 3,
              color: "#8496ad",
              fontFamily: "var(--font-mono)",
              fontSize: 11,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {detail}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {!snapshotMode &&
            (controlling ? (
              <button
                type="button"
                disabled={opening}
                style={toolbarButtonStyle("neutral", opening)}
                onClick={() => void open("observe")}
              >
                {t("releaseControl", "Release control")}
              </button>
            ) : (
              <button
                type="button"
                disabled={controlDisabled}
                data-testid="herdr-take-control"
                style={toolbarButtonStyle(controlDisabled ? "neutral" : "control", controlDisabled)}
                onClick={() => void takeControl()}
              >
                {t("takeControl", "Take control")}
              </button>
            ))}
          <button
            type="button"
            disabled={opening}
            style={toolbarButtonStyle("neutral", opening)}
            onClick={() => {
              if (!connectable) onHerdrSettings();
              else if (snapshotMode) setSnapshotRefreshToken((token) => token + 1);
              else void open("observe");
            }}
          >
            {!connectable
              ? t("terminalConnectionSettings", "Connection settings")
              : snapshotMode
                ? t("refreshTerminalSnapshot", "Refresh")
                : t("reconnectTerminal", "Reconnect")}
          </button>
          <button type="button" style={toolbarButtonStyle("neutral", false)} onClick={onToggleExpanded}>
            {expanded ? t("restoreTerminal", "Restore") : t("expandTerminal", "Expand")}
          </button>
        </div>
      </div>

      <div style={{ minHeight: 0, position: "relative", background: "#09101d" }}>
        <div
          ref={viewportRef}
          tabIndex={original && !controlling && !snapshotMode && scale < 1 ? 0 : -1}
          onKeyDownCapture={(event) => {
            if (!original || controlling || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
            if (panObservation(event.currentTarget, event.key)) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          aria-label={t("herdrTerminalViewport", "Herdr terminal viewport")}
          style={{
            position: "absolute",
            inset: 10,
            overflow: "hidden",
            borderRadius: 5,
            opacity: visible && !snapshotMode ? (connectable ? 1 : 0.53) : 0,
            pointerEvents: visible && !snapshotMode ? "auto" : "none",
          }}
        >
          <div ref={stageRef} style={{ position: "relative", overflow: "hidden", width: "100%", height: "100%" }}>
            <div ref={mountRef} style={{ width: "100%", height: "100%", transformOrigin: "top left" }} />
          </div>
        </div>
        {dialog}
        {!connectable && visible && (
          <div
            role="status"
            style={{
              position: "absolute",
              top: 12,
              left: 12,
              right: 12,
              background: "#172235",
              padding: "8px 12px",
              borderRadius: 6,
              color: "#e0eaf6",
              fontSize: 12,
            }}
          >
            {t("terminalOfflineHint", "Herdr · {status}. The display is not live.").replace("{status}", offline)}
          </div>
        )}
        {snapshotMode && visible && (
          <div
            role="log"
            aria-label={t("herdrTerminalViewport", "Herdr terminal viewport")}
            style={{
              position: "absolute",
              inset: 10,
              overflow: "auto",
              padding: 8,
              color: "#dbe7f3",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              fontSize: 13,
              lineHeight: 1.22,
            }}
          >
            <pre style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{snapshotText}</pre>
          </div>
        )}
        {connectable && error && (
          <div
            role="alert"
            style={{
              position: "absolute",
              left: 12,
              right: 12,
              bottom: 12,
              padding: "9px 10px",
              border: "1px solid rgba(248,113,113,.35)",
              borderRadius: 7,
              background: "rgba(69,10,10,.94)",
              boxShadow: "0 8px 22px rgba(0,0,0,.24)",
              color: "#fecaca",
              fontSize: 11,
              lineHeight: 1.45,
            }}
          >
            {error}
          </div>
        )}
      </div>

      <div
        style={{
          minHeight: 30,
          padding: "0 10px",
          display: "flex",
          alignItems: "center",
          gap: 9,
          borderTop: "1px solid #243247",
          background: "#0f1827",
          color: "#8496ad",
          fontFamily: "var(--font-mono)",
          fontSize: 11,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        <span style={{ color: controlling ? "#fbbf24" : "#93c5fd", fontWeight: 700 }}>
          {!connectable
            ? offline
            : controlling
              ? t("terminalControlMode", "CONTROL")
              : t("terminalObserveMode", "OBSERVE")}
        </span>
        <span>
          {!snapshotMode && dimensions.cols > 0 && dimensions.rows > 0 ? `${dimensions.cols}×${dimensions.rows}` : "—"}
        </span>
        <span>
          {snapshotMode
            ? t("terminalTextLabel", "TEXT")
            : scale < 1 && !controlling
              ? original
                ? "100%"
                : Math.round(scale * 100) + "%"
              : t("terminalAnsiLabel", "ANSI")}
        </span>
        <span style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {!connectable
            ? t("terminalNotLive", "Not live")
            : snapshotMode
              ? t("terminalTextSnapshot", "Read-only text snapshot, refreshed every second")
              : controlling
                ? t("terminalKeyboardEnabled", "Keyboard input enabled")
                : t("terminalReadOnly", "Read-only observation")}
        </span>
        {connectable && !snapshotMode && !controlling && scale < 1 && (
          <button
            type="button"
            style={footerButtonStyle}
            data-viewport-zoom=""
            onClick={() => {
              if (!original) viewportRef.current?.focus({ preventScroll: true });
              displayRef.current?.setOriginal(!original);
              setOriginal(!original);
            }}
          >
            {original ? t("terminalFit", "Fit to window") : t("terminalActualSize", "Actual size")}
          </button>
        )}
        <button type="button" style={footerButtonStyle} onClick={() => void copyRecentOutput()}>
          {copied ? t("copied", "Copied") : t("copyRecentOutput", "Copy output")}
        </button>
        {!snapshotMode && !following && (
          <button type="button" style={footerButtonStyle} onClick={jumpToLatest}>
            {t("jumpToLatest", "Jump to latest")}
          </button>
        )}
      </div>
    </div>
  );
}

function terminalStateLabel(state: HerdrTerminalState, t: (key: string, fallback: string) => string): string {
  if (state === "opening") return t("terminalStateOpening", "Connecting");
  if (state === "observing") return t("terminalStateObserving", "Read-only");
  if (state === "controlling") return t("terminalStateControlling", "Keyboard active");
  if (state === "controlled-elsewhere") return t("terminalStateControlledElsewhere", "Controlled elsewhere");
  if (state === "controller-lost") return t("terminalStateControllerLost", "Control lost");
  if (state === "error") return t("terminalStateError", "Error");
  return t("terminalStateClosed", "Disconnected");
}

function terminalStateColor(state: HerdrTerminalState): string {
  if (state === "observing") return "#60a5fa";
  if (state === "controlling") return "#fbbf24";
  if (state === "controlled-elsewhere") return "#fb923c";
  if (state === "controller-lost") return "#f87171";
  if (state === "error") return "#f87171";
  if (state === "opening") return "#a78bfa";
  return "#64748b";
}

function statusBadgeStyle(state: HerdrTerminalState): React.CSSProperties {
  const color = terminalStateColor(state);
  return {
    height: 22,
    padding: "0 6px",
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
    border: `1px solid color-mix(in srgb, ${color} 38%, #334155)`,
    borderRadius: 999,
    background: `color-mix(in srgb, ${color} 10%, #111a2a)`,
    color: "#cbd9e8",
    fontSize: 11,
    fontWeight: 650,
  };
}

function toolbarButtonStyle(tone: "neutral" | "control", disabled: boolean): React.CSSProperties {
  const control = tone === "control";
  return {
    minHeight: 29,
    padding: "0 9px",
    border: `1px solid ${control ? "#a16207" : "#334155"}`,
    borderRadius: 6,
    background: control ? "#422006" : "#172235",
    color: control ? "#fde68a" : "#dbe7f3",
    cursor: disabled ? "default" : "pointer",
    fontSize: 12,
    fontWeight: control ? 650 : 500,
    opacity: disabled ? 0.58 : 1,
    whiteSpace: "nowrap",
  };
}

const footerButtonStyle: React.CSSProperties = {
  height: 26,
  padding: "0 6px",
  flexShrink: 0,
  border: "none",
  borderRadius: 4,
  background: "transparent",
  color: "#a9bad0",
  cursor: "pointer",
  fontFamily: "var(--font-sans)",
  fontSize: 11,
};
const statusDotStyle: React.CSSProperties = { width: 6, height: 6, borderRadius: "50%", flexShrink: 0 };
