import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { MAX_TERMINALS } from "@contract/terminal";
import { worktreePathsEqual } from "@shared/worktree-path";
import { useI18n } from "@/i18n";
import type { AgentTabsModel } from "./AgentTabs";
import { EndTerminalDialog, isRunning, TerminalTabs } from "./TerminalTabs";
import { preferredTerminal } from "@/lib/terminal-tab-state";
import { terminalRegistry, type TerminalEntry } from "@/lib/terminal-registry";

const INTRODUCED_KEY = "pi-desktop:terminalIntroduced";

type Translate = (key: string, fallback: string) => string;

function wasIntroduced(): boolean {
  try {
    return window.localStorage.getItem(INTRODUCED_KEY) === "1";
  } catch {
    return false;
  }
}

function terminalErrorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "TERMINAL_START_FAILED";
}

function errorLabel(code: string, t: Translate): string {
  switch (code) {
    case "TERMINAL_DISABLED":
      return t("terminalDisabled", "The terminal is turned off in Settings › General.");
    case "TERMINAL_LIMIT":
      return t("terminalLimit", "At most {count} terminals can be open. Close one first.").replace(
        "{count}",
        String(MAX_TERMINALS),
      );
    case "TERMINAL_CWD_UNAVAILABLE":
      return t("terminalCwdUnavailable", "The project directory is unavailable.");
    case "FORBIDDEN":
      return t("terminalForbidden", "This directory is outside the projects opened in the app.");
    case "TERMINAL_SHELL_UNAVAILABLE":
      return t("terminalShellUnavailable", "No usable shell was found on this computer.");
    case "TERMINAL_CONTAINMENT_UNAVAILABLE":
      return t("terminalContainmentUnavailable", "Process cleanup protection is unavailable, so no shell was started.");
    default:
      return t("terminalStartFailed", "The terminal could not be started.");
  }
}

function endedLabel({ info, disconnected }: TerminalEntry, t: Translate): string | null {
  if (disconnected) return t("terminalDisconnected", "Disconnected: the Agent Host restarted and ended this shell.");
  if (info.state === "failed") return t("terminalFailed", "The terminal process stopped unexpectedly.");
  if (info.state !== "exited") return null;
  return info.exitCode === undefined
    ? t("terminalExited", "The shell has exited.")
    : t("terminalExitedWithCode", "The shell has exited (code {code}).").replace("{code}", String(info.exitCode));
}

/** Choosing a session can bring this panel back; what the user types next must not end up in a shell. */
function focusIsElsewhere(): boolean {
  const focused = document.activeElement;
  return (
    !!focused &&
    focused !== document.body &&
    !focused.closest('#workspace-right-panel, [aria-controls="workspace-right-panel"]')
  );
}

export function TerminalPanel({
  cwd,
  projectRoot,
  visible,
  agents,
  onShowShell,
  children,
}: {
  cwd: string | null;
  projectRoot: string | null;
  visible: boolean;
  agents: AgentTabsModel | null;
  onShowShell: () => void;
  /** Takes the place of the shell while an Agent tab is selected. */
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const entries = useSyncExternalStore(terminalRegistry.subscribe, terminalRegistry.getSnapshot);
  const [connected, setConnected] = useState(false);
  const [introduced, setIntroduced] = useState(wasIntroduced);
  const [creating, setCreating] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  // An exited shell remains in the tab list but no longer occupies a running slot.
  const error =
    errorCode && (errorCode !== "TERMINAL_LIMIT" || entries.filter(isRunning).length >= MAX_TERMINALS)
      ? errorLabel(errorCode, t)
      : null;
  const [stoppedWatching, setStoppedWatching] = useState<string | null>(null);
  useEffect(() => {
    if (!stoppedWatching) return;
    const timer = setTimeout(() => setStoppedWatching(null), 3500);
    return () => clearTimeout(timer);
  }, [stoppedWatching]);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const closeFocus = useRef<string | null>(null);
  const agentMenuRef = useRef<(() => void) | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  // Opening the tab may start one shell. Changing projects while it is open must not start more.
  const autoCreateRef = useRef(cwd);
  // Only a user action in this panel moves focus here; switching projects must leave it in the composer.
  const takeFocusRef = useRef<boolean | null>(null);
  const agentShownRef = useRef(false);
  // On reload the panel may already be visible while the registry is still empty.
  // Mount the restored screen without claiming the keyboard or starting a shell.
  takeFocusRef.current ??= !focusIsElsewhere() && (entries.length > 0 || document.activeElement !== document.body);
  const root = projectRoot ?? cwd;
  const agentShown = Boolean(children);
  const shellVisible = visible && !agentShown;

  const own = entries.filter((entry) => root !== null && worktreePathsEqual(entry.info.projectRoot, root));
  const hiddenCount = entries.length - own.length;
  const choice = terminalRegistry.choice(root);
  const showAll = root === null || !!choice?.showAll;
  const listed = showAll ? entries : own;
  const active = connected
    ? (listed.find((item) => item.info.terminalId === choice?.id) ?? preferredTerminal(root ? own : listed))
    : null;
  const confirming = listed.find((entry) => entry.info.terminalId === confirmId);
  const activeId = active?.info.terminalId ?? null;

  useEffect(() => {
    terminalRegistry.setPrompts({
      openLink: (url) => window.confirm(`${t("terminalOpenLink", "Open this link in your browser?")}\n\n${url}`),
      paste: (lines) =>
        window.confirm(
          t("terminalPasteConfirm", "Paste {count} lines? The shell may run each line immediately.").replace(
            "{count}",
            String(lines),
          ),
        ),
    });
  }, [t]);

  const create = useCallback(async () => {
    if (!cwd || !root) return;
    setCreating(true);
    setErrorCode(null);
    takeFocusRef.current = true;
    try {
      await terminalRegistry.create(cwd, root);
      onShowShell();
    } catch (nextError) {
      takeFocusRef.current = false;
      setErrorCode(terminalErrorCode(nextError));
      const focusFree = panelRef.current?.contains(document.activeElement) || document.activeElement === document.body;
      if (!agentShownRef.current && focusFree)
        panelRef.current?.querySelector<HTMLTextAreaElement>(".xterm textarea")?.focus();
    } finally {
      setCreating(false);
    }
  }, [cwd, onShowShell, root]);

  useEffect(() => {
    if (!visible) return;
    setErrorCode(null);
    let cancelled = false;
    terminalRegistry.connect().then(
      () => {
        if (!cancelled) setConnected(true);
      },
      (nextError: unknown) => {
        if (!cancelled) setErrorCode(terminalErrorCode(nextError));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [visible]);

  useEffect(() => {
    if (!visible) {
      // Herdr can be turned off while Settings covers an Agent. Returning must not
      // implicitly open or focus a local shell that the user never selected.
      autoCreateRef.current = agentShownRef.current ? null : cwd;
      takeFocusRef.current = agentShownRef.current ? false : null;
      return;
    }
    // Nor must leaving an Agent tab, so a panel that opened on one starts nothing later.
    if (agentShown || autoCreateRef.current !== cwd) autoCreateRef.current = null;
    if (!connected || !introduced || !autoCreateRef.current) return;
    autoCreateRef.current = null;
    if (own.length === 0 && !showAll && takeFocusRef.current) void create();
  }, [agentShown, connected, create, cwd, introduced, own.length, showAll, visible]);

  // An Agent that ends must not hand its keyboard focus to the shell that takes its place.
  useLayoutEffect(() => {
    if (visible) agentShownRef.current = agentShown;
    if (agentShown) takeFocusRef.current = false;
  }, [agentShown, visible]);

  useLayoutEffect(() => {
    const container = mountRef.current;
    if (!shellVisible || !activeId || !container) return;
    const unmount = terminalRegistry.mount(activeId, container);
    if (takeFocusRef.current) terminalRegistry.focus(activeId);
    takeFocusRef.current = false;
    return unmount;
  }, [activeId, shellVisible]);

  // Status can remove a tab before the close RPC resolves. Restore focus after React
  // has mounted the survivor, including when a background tab was removed.
  useLayoutEffect(() => {
    const id = closeFocus.current;
    if (!id || entries.some((entry) => entry.info.terminalId === id)) return;
    closeFocus.current = null;
    if (
      !shellVisible ||
      (!panelRef.current?.contains(document.activeElement) && document.activeElement !== document.body)
    )
      return;
    if (activeId) terminalRegistry.focus(activeId);
    else panelRef.current?.querySelector<HTMLButtonElement>("[data-terminal-open]")?.focus();
  }, [activeId, entries, shellVisible]);

  const select = (terminalId: string, focusShell = true) => {
    setErrorCode(null);
    const mounted = terminalId === activeId && !agentShown;
    takeFocusRef.current = focusShell && !mounted;
    terminalRegistry.select(terminalId, root, showAll);
    onShowShell();
    if (focusShell && mounted) terminalRegistry.focus(terminalId);
  };

  const close = (terminalId: string) => {
    setConfirmId(null);
    setErrorCode(null);
    closeFocus.current = terminalId;
    void terminalRegistry.close(terminalId).catch((nextError: unknown) => {
      closeFocus.current = null;
      setErrorCode(terminalErrorCode(nextError));
    });
  };
  const start = () => {
    try {
      window.localStorage.setItem(INTRODUCED_KEY, "1");
    } catch {
      // Without storage the introduction is shown again next time.
    }
    autoCreateRef.current = null;
    setIntroduced(true);
    void create();
  };
  const ended = active && !agentShown ? endedLabel(active, t) : null;
  const canLaunch = !!agents?.launch.kinds.length;

  return (
    <div
      data-terminal-panel=""
      ref={panelRef}
      style={{
        position: "relative",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        background: "#09101d",
        color: "#dbe7f3",
      }}
    >
      {(entries.length > 0 || agents !== null) && (
        <TerminalTabs
          entries={listed}
          agentMenuRef={agentMenuRef}
          activeId={agentShown ? null : activeId}
          cwd={cwd}
          agents={
            agents && {
              ...agents,
              onClose: (id) => {
                setStoppedWatching(agents.tabs.find(({ tab }) => tab.terminalId === id)?.tab.label ?? null);
                agents.onClose(id);
              },
            }
          }
          otherCount={hiddenCount}
          showAll={showAll}
          creating={creating}
          onSelect={select}
          onNew={start}
          onClose={(entry) => (isRunning(entry) ? setConfirmId(entry.info.terminalId) : close(entry.info.terminalId))}
          onToggleProjects={() => {
            takeFocusRef.current = false;
            if (root) terminalRegistry.setProjectScope(root, !showAll, activeId);
          }}
        />
      )}
      {stoppedWatching && visible && agents && (
        <div role="status" className="terminal-unwatch-toast">
          {t("terminalStoppedWatching", "Stopped watching {name}. Reopen it from the terminal list.").replace(
            "{name}",
            () => stoppedWatching,
          )}
        </div>
      )}
      {visible && confirming && (
        <EndTerminalDialog
          entry={confirming}
          onCancel={() => {
            setConfirmId(null);
            if (activeId && shellVisible) terminalRegistry.focus(activeId);
          }}
          onEnd={() => close(confirming.info.terminalId)}
        />
      )}
      {!agentShown && active?.stalled && (
        <div role="alert" style={{ ...noticeStyle, color: "#fecaca", background: "#450a0a" }}>
          {t("terminalStalled", "Terminal output stopped updating. Input is paused to prevent unintended commands.")}
        </div>
      )}

      {!agentShown && active?.truncated && (
        <div role="note" style={noticeStyle}>
          {t("terminalTruncated", "Earlier output is no longer available.")}
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
        {agentShown ? (
          children
        ) : active ? (
          <div
            ref={mountRef}
            aria-label={t("terminalViewport", "Terminal")}
            style={{ position: "absolute", inset: "8px 4px 6px 10px", overflow: "hidden" }}
          />
        ) : (
          <div style={{ height: "100%", display: "grid", placeItems: "center", padding: 24, textAlign: "center" }}>
            <div style={{ maxWidth: 340, fontSize: 12, lineHeight: 1.65, color: "#a9bad0" }}>
              {!cwd ? (
                t("terminalSelectProject", "Select a project to open a terminal.")
              ) : creating || (visible && !connected && !error) ? (
                <span role="status">{t("terminalStarting", "Starting terminal…")}</span>
              ) : (
                <>
                  {!introduced && (
                    <p style={{ margin: "0 0 14px" }}>
                      {t(
                        "terminalIntroduction",
                        "Runs your own shell with your account's permissions, as a system terminal does. Shell startup files may run scripts from the project. Agents cannot read or control this terminal.",
                      )}
                    </p>
                  )}
                  {canLaunch && (
                    <p style={{ margin: "0 0 14px" }}>
                      {t("terminalAgentIntro", "Herdr Agents open read-only. Take control to type.")}
                    </p>
                  )}
                  <div className="terminal-empty-actions">
                    <button
                      type="button"
                      data-terminal-open=""
                      onClick={start}
                      style={{ ...toolButtonStyle, height: 32, padding: "0 14px" }}
                    >
                      {t("terminalOpen", "Open local terminal")}
                    </button>
                    {canLaunch && (
                      <button
                        type="button"
                        aria-haspopup="menu"
                        onClick={() => agentMenuRef.current?.()}
                        style={{ ...toolButtonStyle, height: 32, padding: "0 14px" }}
                      >
                        {t("terminalStartAgent", "Start an Agent")}
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {error && (
        <div role="alert" style={{ ...noticeStyle, color: "#fecaca", background: "#450a0a" }}>
          {error}
        </div>
      )}
      {agents?.launch.error && (
        <div
          role="alert"
          style={{
            ...noticeStyle,
            display: "flex",
            alignItems: "center",
            gap: 8,
            color: "#fecaca",
            background: "#450a0a",
          }}
        >
          <span style={{ flex: 1, minWidth: 0 }}>
            {t("agentLaunchFailed", "The Agent did not start.")} {agents.launch.error}
          </span>
          <button type="button" onClick={agents.launch.onDismissError} style={toolButtonStyle}>
            {t("close", "Close")}
          </button>
        </div>
      )}
      {ended && active && (
        <div role="status" style={{ ...noticeStyle, display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ flex: 1, minWidth: 0 }}>{ended}</span>
          <button type="button" onClick={() => close(active.info.terminalId)} style={toolButtonStyle}>
            {t("close", "Close")}
          </button>
        </div>
      )}
    </div>
  );
}

export const toolButtonStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  height: 26,
  borderRadius: 6,
  color: "inherit",
  cursor: "pointer",
  fontSize: 11,
  flexShrink: 0,
  padding: "0 9px",
  border: "1px solid #334155",
  background: "#172235",
  whiteSpace: "nowrap",
};
const noticeStyle: CSSProperties = {
  padding: "6px 12px",
  background: "#0f1827",
  borderTop: "1px solid #243247",
  color: "#a9bad0",
  fontSize: 11,
  lineHeight: 1.5,
};
