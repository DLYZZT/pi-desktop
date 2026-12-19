import assert from "node:assert/strict";
import test from "node:test";
import { fallbackLocale, resolvePosixShell, terminalEnvironment, windowsTerminalShell } from "./shell-resolver.ts";

const usable =
  (...files) =>
  (file) =>
    files.includes(file);

test("POSIX shell prefers $SHELL, then the account shell, then the platform default", () => {
  const resolve = (platform, SHELL, account, ...files) =>
    resolvePosixShell(platform, { SHELL }, { accountShell: () => account, isExecutable: usable(...files) });
  assert.deepEqual(resolve("darwin", "/opt/fish", "/bin/zsh", "/opt/fish", "/bin/zsh"), {
    file: "/opt/fish",
    args: ["-l"],
    name: "fish",
  });
  assert.equal(resolve("darwin", "/missing/zsh", "/bin/bash", "/bin/bash").file, "/bin/bash");
  assert.equal(resolve("darwin", "zsh", null, "zsh", "/bin/zsh").file, "/bin/zsh", "relative paths are ignored");
  assert.deepEqual(resolve("linux", undefined, "/usr/sbin/nologin", "/usr/sbin/nologin", "/bin/bash"), {
    file: "/bin/bash",
    args: [],
    name: "bash",
  });
  assert.deepEqual(resolve("darwin", "/opt/nu", null, "/opt/nu").args, [], "unknown shells get no login flag");
  assert.equal(resolve("linux", undefined, null), null);
});

test("Windows shell name omits the private path", () => {
  assert.deepEqual(windowsTerminalShell("C:\\Program Files\\PowerShell\\7\\pwsh.exe"), {
    file: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    args: ["-NoLogo"],
    name: "pwsh",
  });
});

test("terminal environment drops Desktop internals and stale terminal identity", () => {
  const environment = terminalEnvironment(
    "darwin",
    {
      PATH: "/usr/bin",
      NODE_OPTIONS: "--max-old-space-size=4096",
      ELECTRON_RUN_AS_NODE: "1",
      PI_AGENT_HOST: "1",
      PI_DESKTOP_USER_DATA: "/private",
      TMUX: "/tmp/tmux",
      TERM: "dumb",
      TERM_PROGRAM_VERSION: "3",
    },
    "0.8.0",
    () => "zh_CN.UTF-8",
  );
  assert.deepEqual(environment, {
    PATH: "/usr/bin",
    NODE_OPTIONS: "--max-old-space-size=4096",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    TERM_PROGRAM: "PiAgentDesktop",
    TERM_PROGRAM_VERSION: "0.8.0",
    LANG: "zh_CN.UTF-8",
  });
  assert.equal(terminalEnvironment("linux", { LC_ALL: "C" }).LANG, undefined);
  assert.equal(terminalEnvironment("linux", {}).LANG, "C.UTF-8");
  assert.equal(terminalEnvironment("win32", {}).LANG, undefined);
});

test("fallback locale is only used when the system provides it", () => {
  const exists = (file) => file.endsWith("/zh_CN.UTF-8");
  assert.equal(fallbackLocale("darwin", "zh-Hans-CN", exists), "zh_CN.UTF-8");
  assert.equal(fallbackLocale("darwin", "zh-Hans-US", exists), "en_US.UTF-8");
  assert.equal(fallbackLocale("darwin", "en", exists), "en_US.UTF-8");
});
