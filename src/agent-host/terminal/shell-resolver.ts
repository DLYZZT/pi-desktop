import { constants, accessSync, existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface TerminalShell {
  file: string;
  args: string[];
  name: string;
}

const LOGIN_SHELLS = new Set(["zsh", "bash", "fish", "sh", "ksh", "tcsh", "csh"]);
const NON_INTERACTIVE = new Set(["nologin", "false", "true"]);
// Values inherited from another terminal would misdescribe this one.
const STALE_TERMINAL_KEYS = new Set([
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "WINDOWID",
  "TERMCAP",
  "COLUMNS",
  "LINES",
  "TERM_SESSION_ID",
]);

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function accountShell(): string | null {
  try {
    return os.userInfo().shell;
  } catch {
    return null;
  }
}

export function resolvePosixShell(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  options: { accountShell?: () => string | null; isExecutable?: (file: string) => boolean } = {},
): TerminalShell | null {
  const usable = options.isExecutable ?? isExecutableFile;
  const fallbacks = platform === "darwin" ? ["/bin/zsh", "/bin/bash", "/bin/sh"] : ["/bin/bash", "/bin/sh"];
  for (const candidate of [environment.SHELL, (options.accountShell ?? accountShell)(), ...fallbacks]) {
    if (!candidate || !path.posix.isAbsolute(candidate)) continue;
    const name = path.posix.basename(candidate);
    if (NON_INTERACTIVE.has(name) || !usable(candidate)) continue;
    // Apps started from Finder do not inherit the login environment; Linux desktop sessions already do.
    return { file: candidate, args: platform === "darwin" && LOGIN_SHELLS.has(name) ? ["-l"] : [], name };
  }
  return null;
}

export function windowsTerminalShell(executable: string): TerminalShell {
  return { file: executable, args: ["-NoLogo"], name: path.win32.basename(executable).replace(/\.exe$/iu, "") };
}

/** A UTF-8 locale for shells started without one; otherwise zsh renders CJK input as raw bytes. */
export function fallbackLocale(
  platform: NodeJS.Platform,
  systemLocale = Intl.DateTimeFormat().resolvedOptions().locale,
  exists: (file: string) => boolean = existsSync,
): string {
  if (platform !== "darwin") return "C.UTF-8";
  const parts = systemLocale.split("-");
  const region = parts.find((part, index) => index > 0 && /^[A-Z]{2}$/u.test(part));
  const candidate = region ? `${parts[0]}_${region}.UTF-8` : "";
  return candidate && exists(`/usr/share/locale/${candidate}`) ? candidate : "en_US.UTF-8";
}

export function terminalEnvironment(
  platform: NodeJS.Platform,
  inherited: NodeJS.ProcessEnv,
  version = "",
  locale: () => string = () => fallbackLocale(platform),
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    const normalized = key.toUpperCase();
    if (
      typeof value !== "string" ||
      normalized === "ELECTRON_RUN_AS_NODE" ||
      normalized === "PI_AGENT_HOST" ||
      normalized.startsWith("PI_DESKTOP_") ||
      STALE_TERMINAL_KEYS.has(normalized)
    )
      continue;
    environment[key] = value;
  }
  environment.TERM = "xterm-256color";
  environment.COLORTERM = "truecolor";
  environment.TERM_PROGRAM = "PiAgentDesktop";
  if (version) environment.TERM_PROGRAM_VERSION = version;
  else delete environment.TERM_PROGRAM_VERSION;
  if (platform !== "win32" && !environment.LC_ALL && !environment.LC_CTYPE && !environment.LANG)
    environment.LANG = locale();
  return environment;
}
