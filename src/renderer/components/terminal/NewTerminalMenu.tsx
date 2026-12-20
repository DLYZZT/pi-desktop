import { useImperativeHandle, type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { HerdrStartableAgentKind } from "@contract/herdr";
import { useI18n } from "@/i18n";
import { call } from "@/lib/api-client";
import { getFileName } from "@/lib/file-paths";

/** What the "+" menu needs to start an Agent. */
export interface AgentLaunchModel {
  unavailable: string | null;
  onHerdrSettings: () => void;
  kinds: readonly HerdrStartableAgentKind[];
  /** The Herdr server is the user's own, so new tabs also appear there. */
  attached: boolean;
  /** Agents already in this directory. */
  neighbours: number;
  preparing: boolean;
  error: string | null;
  onLaunch: (kind: HerdrStartableAgentKind) => void;
  onDismissError: () => void;
  onNewWorktree: () => void;
}

export function NewTerminalMenu({
  cwd,
  creating,
  launch,
  onNewShell,
  agentMenuRef,
}: {
  cwd: string | null;
  creating: boolean;
  launch: AgentLaunchModel | null;
  onNewShell: () => void;
  agentMenuRef: Ref<() => void>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState<"all" | "agents" | null>(null);
  useImperativeHandle(agentMenuRef, () => () => setOpen("agents"), []);
  const [canAddWorktree, setCanAddWorktree] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Once enabled, Herdr keeps this a menu even when it is reconnecting or scanning CLIs.
  const offersAgents = launch !== null;
  const shown = !!open && offersAgents && !!cwd;
  const crowded = !!launch?.neighbours;
  const newShell = t("terminalNew", "New local terminal");
  const label = offersAgents ? t("terminalNewMenu", "New terminal or Agent") : newShell;

  useLayoutEffect(() => {
    if (!shown) return;
    const first =
      open === "agents" ? rootRef.current?.querySelector<HTMLElement>("[data-launch-agent]:not(:disabled)") : null;
    (first ?? rootRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)'))?.focus();
  }, [shown, open]);

  useEffect(() => {
    if (!shown) return;
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener("pointerdown", close, true);
    return () => document.removeEventListener("pointerdown", close, true);
  }, [shown]);

  useEffect(() => {
    setCanAddWorktree(false);
    if (!shown || !crowded || !cwd) return;
    let cancelled = false;
    call("worktrees.list", { projectRoot: cwd }).then(
      ({ isGit, isTopLevel }) => {
        if (!cancelled) setCanAddWorktree(isGit && isTopLevel);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [crowded, cwd, shown]);

  const choose = (action: () => void) => {
    setOpen(null);
    triggerRef.current?.focus();
    action();
  };

  return (
    <div
      ref={rootRef}
      className="terminal-new"
      onKeyDown={(event) => {
        if (!shown) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          choose(() => undefined);
        } else if (event.key === "Tab") {
          setOpen(null);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
          const index = items.indexOf(document.activeElement as HTMLElement);
          const step = event.key === "ArrowDown" ? 1 : -1;
          items[index < 0 ? 0 : (index + step + items.length) % items.length]?.focus();
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        disabled={!cwd || (creating && !offersAgents)}
        className="terminal-tool terminal-add"
        title={label}
        aria-label={label}
        {...(offersAgents ? { "aria-haspopup": "menu" as const, "aria-expanded": shown } : {})}
        onClick={() => (offersAgents ? setOpen(open ? null : "all") : onNewShell())}
      >
        +
      </button>
      {shown && (
        <div role="menu" aria-label={label} className="terminal-new-menu">
          <button type="button" role="menuitem" disabled={creating} onClick={() => choose(onNewShell)}>
            {newShell}
          </button>
          <div className="terminal-new-group" role="group" aria-labelledby="terminal-new-agents">
            <div id="terminal-new-agents" className="terminal-new-heading" title={cwd}>
              {t("agentLaunchHeading", "Start an Agent in {directory}").replace("{directory}", getFileName(cwd))}
            </div>
            {crowded && (
              <p role="note">
                {t(
                  "agentLaunchCrowded",
                  "Agents already open in this directory: {count}. Agents that edit the same files can overwrite each other's work.",
                ).replace("{count}", String(launch.neighbours))}
              </p>
            )}
            {canAddWorktree && crowded && (
              <button type="button" role="menuitem" data-new-worktree="" onClick={() => choose(launch.onNewWorktree)}>
                {t("terminalNewWorktree", "New isolated worktree…")}
              </button>
            )}
            {!launch.kinds.length && (
              <>
                <p role="status">
                  {launch.unavailable
                    ? t("terminalAgentUnavailable", "Herdr · {status}. Agent launch is unavailable.").replace(
                        "{status}",
                        launch.unavailable,
                      )
                    : t("terminalNoAgentClis", "No available Agent CLI was found.")}
                </p>
                <button type="button" role="menuitem" onClick={() => choose(launch.onHerdrSettings)}>
                  {t("terminalConnectionSettings", "Connection settings")}
                </button>
              </>
            )}
            {launch.kinds.map((kind) => (
              <button
                key={kind}
                type="button"
                role="menuitem"
                data-launch-agent={kind}
                disabled={launch.preparing}
                onClick={() => choose(() => launch.onLaunch(kind))}
              >
                {kind}
              </button>
            ))}
            {launch.attached && launch.kinds.length > 0 && (
              <p role="note">{t("agentLaunchAttached", "Opens a new tab in your own Herdr Session.")}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
