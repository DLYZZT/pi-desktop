#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary, terminateProcessTree } from "./process-utils.mjs";
import { findSensitiveLeaks } from "./herdr-e2e-safety.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binary = process.env.HERDR_E2E_BINARY;
if (!binary || !path.isAbsolute(binary) || !existsSync(binary)) {
  throw new Error("Set HERDR_E2E_BINARY to an absolute Herdr v0.9.5 executable path.");
}
if (process.platform === "win32") throw new Error("Herdr Desktop E2E is currently gated to macOS and Linux.");

function isRosettaTranslated() {
  if (process.platform !== "darwin" || process.arch !== "x64") return false;
  try {
    return execFileSync("sysctl", ["-in", "sysctl.proc_translated"], { encoding: "utf8" }).trim() === "1";
  } catch {
    return false;
  }
}

const skipRosettaAgentDetection = process.env.HERDR_DESKTOP_E2E_SKIP_ROSETTA_AGENT === "1";
if (skipRosettaAgentDetection && !isRosettaTranslated()) {
  throw new Error("HERDR_DESKTOP_E2E_SKIP_ROSETTA_AGENT is valid only in a translated macOS x64 process.");
}

function terminalCycleCount() {
  const configured = process.env.HERDR_DESKTOP_E2E_CYCLES;
  if (configured === undefined) return process.env.HERDR_DESKTOP_E2E_STRESS === "1" ? 500 : 25;
  const cycles = Number(configured);
  if (!Number.isSafeInteger(cycles) || cycles < 1 || cycles > 5_000) {
    throw new Error("HERDR_DESKTOP_E2E_CYCLES must be an integer between 1 and 5000.");
  }
  return cycles;
}

const tempRoot = mkdtempSync(path.join("/tmp", "pi-herdr-desktop-e2e-"));
const home = path.join(tempRoot, "home");
const configHome = path.join(tempRoot, "xdg-config");
const stateHome = path.join(tempRoot, "xdg-state");
// Git reports real paths, and /tmp is a link on macOS. The sockets above need the short form.
const project = path.join(realpathSync(tempRoot), "project");
const userData = path.join(tempRoot, "user-data");
const agentDir = path.join(tempRoot, "agent");
const sessionDir = path.join(tempRoot, "pi-sessions");
const fixtureBin = path.join(tempRoot, "bin");
const sessionName = `desktop-e2e-${process.pid}`;
const endpoint = path.join(configHome, "herdr", "sessions", sessionName, "herdr.sock");
for (const directory of [home, configHome, stateHome, project, userData, agentDir, sessionDir, fixtureBin]) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}
const fakePiExecutable = path.join(fixtureBin, "pi");
writeFileSync(
  fakePiExecutable,
  `#!${process.execPath}\nprocess.title = "pi";\nprocess.stdin.pipe(process.stdout);\nprocess.stdin.resume();\n`,
  { mode: 0o700 },
);
chmodSync(fakePiExecutable, 0o700);
// Gives the Renderer a project to open shells in; the empty file skips zsh's first-run questions.
writeFileSync(path.join(home, ".zshrc"), "");
const projectSession = "Herdr E2E project";
writeFileSync(
  path.join(sessionDir, "herdr-e2e-project.jsonl"),
  [
    { type: "session", version: 3, id: "herdr-e2e-project", timestamp: new Date().toISOString(), cwd: project },
    {
      type: "message",
      id: "project-user",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: projectSession, timestamp: Date.now() },
    },
  ]
    .map((entry) => `${JSON.stringify(entry)}\n`)
    .join(""),
);
for (const args of [
  ["init", "-q", "-b", "main"],
  ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "commit", "-q", "--allow-empty", "-m", "initial"],
])
  execFileSync("git", args, { cwd: project, env: { PATH: process.env.PATH, HOME: home } });
copyFileSync(binary, path.join(fixtureBin, "herdr"));
chmodSync(path.join(fixtureBin, "herdr"), 0o700);

const linuxDisplayEnv =
  process.platform === "linux"
    ? Object.fromEntries(
        ["DISPLAY", "XAUTHORITY"].flatMap((name) =>
          typeof process.env[name] === "string" && process.env[name] ? [[name, process.env[name]]] : [],
        ),
      )
    : {};
const linuxElectronArguments = process.platform === "linux" ? ["--disable-gpu"] : [];
const isolatedEnv = {
  PATH: `${fixtureBin}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
  HOME: home,
  ...(process.platform === "linux" ? { SHELL: "/bin/bash" } : {}),
  XDG_CONFIG_HOME: configHome,
  XDG_STATE_HOME: stateHome,
  PI_CODING_AGENT_DIR: agentDir,
  PI_CODING_AGENT_SESSION_DIR: sessionDir,
  PI_OFFLINE: "1",
  LANG: process.env.LANG ?? "C.UTF-8",
  ...linuxDisplayEnv,
};
assert.equal(endpoint.startsWith(path.join(os.homedir(), ".config", "herdr")), false);

let herdrServer;
let electron;
let cdp;
let mainCdp;
let serverOutput = "";

function log(message) {
  console.log(`[herdr-desktop-e2e] ${message}`);
}

async function waitFor(label, read, accept, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  let latestError;
  while (Date.now() < deadline) {
    try {
      latest = await read();
      if (accept(latest)) return latest;
      latestError = undefined;
    } catch (error) {
      latestError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `Timed out waiting for ${label}: ${latestError instanceof Error ? latestError.message : JSON.stringify(latest)}`,
  );
}

function runHerdr(args, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env: isolatedEnv, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Herdr command timed out: ${args[0] ?? "unknown"}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4_096)));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Herdr command failed (${code ?? signal ?? "unknown"})`));
    });
  });
}

function requestHerdr(method, params, timeoutMs = 10_000) {
  const id = `desktop-e2e:${Date.now()}:${Math.random()}`;
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: endpoint });
    let buffer = Buffer.alloc(0);
    const finish = (error, result) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error(`${method} timed out`)), timeoutMs);
    socket.once("connect", () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 4 * 1024 * 1024) return finish(new Error(`${method} exceeded 4 MiB`));
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) return;
      const response = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
      if (response.id !== id) return finish(new Error(`${method} response id mismatch`));
      if (response.error) return finish(new Error(`${response.error.code}: ${response.error.message}`));
      finish(undefined, response.result);
    });
    socket.once("error", (error) => finish(error));
  });
}

async function startHerdrServer() {
  herdrServer = spawn(binary, ["--session", sessionName, "server"], {
    env: isolatedEnv,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [herdrServer.stdout, herdrServer.stderr]) {
    stream.on("data", (chunk) => (serverOutput = `${serverOutput}${chunk.toString("utf8")}`.slice(-16_384)));
  }
  await waitFor(
    "isolated Herdr socket",
    () => {
      if (herdrServer.exitCode !== null) throw new Error(`Herdr server exited: ${serverOutput.slice(-300)}`);
      return existsSync(endpoint);
    },
    Boolean,
  );
  const info = statSync(endpoint);
  assert.equal(info.isSocket(), true);
  assert.equal(info.mode & 0o077, 0);
}

async function stopHerdrServer() {
  if (!herdrServer || herdrServer.exitCode !== null) return;
  try {
    await runHerdr(["--session", sessionName, "server", "stop"], 5_000);
  } catch {
    herdrServer.kill("SIGTERM");
  }
  await Promise.race([once(herdrServer, "exit"), new Promise((resolve) => setTimeout(resolve, 2_000))]);
  herdrServer = undefined;
}

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to reserve a CDP port");
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      for (const pending of this.pending.values()) pending.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static async connect(url) {
    const socket = new globalThis.WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("CDP WebSocket failed")), { once: true });
    });
    return new CdpClient(socket);
  }

  command(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const response = await this.command("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    }
    return response.result?.value;
  }

  close() {
    this.socket.close();
  }
}

async function discoverRenderer(port, startedAt, startupBudgetMs = 15_000) {
  const target = await waitFor(
    "Pi Desktop renderer target",
    async () => {
      const response = await globalThis.fetch(`http://127.0.0.1:${port}/json/list`);
      if (!response.ok) return undefined;
      const targets = await response.json();
      return targets.find((entry) => entry.type === "page" && /^app:\/\//.test(entry.url));
    },
    Boolean,
    startupBudgetMs,
  );
  assert.equal(Date.now() - startedAt < startupBudgetMs, true, "Renderer missed the startup budget");
  return CdpClient.connect(target.webSocketDebuggerUrl);
}

async function startElectron(
  settings,
  startupBudgetMs = 15_000,
  executablePath = isolatedEnv.PATH,
  { inspectMain = false } = {},
) {
  writeFileSync(
    path.join(userData, "ui-state.json"),
    JSON.stringify({ backgroundMode: false, herdrSettings: settings }),
  );
  const port = await reservePort();
  const mainPort = inspectMain ? await reservePort() : 0;
  const startedAt = Date.now();
  electron = spawn(
    resolveElectronBinary(root),
    [
      ...linuxElectronArguments,
      ...(inspectMain ? [`--inspect=127.0.0.1:${mainPort}`] : []),
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userData}`,
      root,
    ],
    {
      cwd: root,
      env: { ...isolatedEnv, PATH: executablePath, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let output = "";
  for (const stream of [electron.stdout, electron.stderr]) {
    stream.on("data", (chunk) => (output = `${output}${chunk.toString("utf8")}`.slice(-16_384)));
  }
  electron.once("exit", (code, signal) => {
    if (!cdp && code !== 0) log(`Electron exited before CDP (${code ?? signal}): ${output.slice(-500)}`);
  });
  cdp = await discoverRenderer(port, startedAt, startupBudgetMs);
  await cdp.command("Runtime.enable");
  const startupMs = Date.now() - startedAt;
  if (inspectMain) {
    const [target] = await (await globalThis.fetch(`http://127.0.0.1:${mainPort}/json/list`)).json();
    mainCdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  }
  return startupMs;
}

async function stopElectron() {
  mainCdp?.close();
  mainCdp = undefined;
  const runningElectron = electron;
  if (!runningElectron || runningElectron.exitCode !== null || runningElectron.signalCode !== null) {
    cdp?.close();
    cdp = undefined;
    electron = undefined;
    return;
  }

  if (cdp) {
    await cdp.evaluate("window.close(); true").catch(() => undefined);
    cdp.close();
    cdp = undefined;
  }
  const waitForExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (runningElectron.exitCode !== null || runningElectron.signalCode !== null) return resolve(true);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        runningElectron.off("exit", onExit);
        resolve(runningElectron.exitCode !== null || runningElectron.signalCode !== null);
      }, timeoutMs);
      runningElectron.once("exit", onExit);
    });
  if (!(await waitForExit(20_000))) {
    terminateProcessTree(runningElectron);
    if (!(await waitForExit(5_000))) terminateProcessTree(runningElectron, { signal: "SIGKILL" });
  }
  electron = undefined;
}

async function installRendererRpc() {
  await waitFor("preload bridge", () => cdp.evaluate("typeof window.piBridge === 'object'"), Boolean);
  return cdp.evaluate(`new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("host port timeout")), 15000);
    const onPort = (event) => {
      const data = event.data;
      if (event.source !== window || (data !== "pi-desktop-host-port" && data?.channel !== "pi-desktop-host-port")) return;
      const port = event.ports[0];
      if (!port) return;
      clearTimeout(timeout);
      window.removeEventListener("message", onPort);
      const pending = new Map();
      const events = [];
      const fleet = { latest: null, count: 0 };
      let nextId = 0;
      port.onmessage = (messageEvent) => {
        const message = messageEvent.data;
        if (message?.kind === "response") {
          const request = pending.get(message.id);
          if (!request) return;
          pending.delete(message.id);
          if (message.ok) request.resolve(message.result);
          else request.reject(new Error((message.error?.code ? message.error.code + ": " : "") + (message.error?.message || "RPC failed")));
        } else if (message?.kind === "event") {
          const data = message.data;
          if (message.topic === "herdr.fleet") {
            fleet.latest = data;
            fleet.count += 1;
          }
          events.push({
            topic: message.topic,
            key: message.key,
            seq: data?.seq,
            full: data?.full,
            bytes: data?.bytes?.byteLength,
            state: data?.state,
            paneId: data?.paneId,
          });
          if (events.length > 2000) events.splice(0, events.length - 2000);
        }
      };
      port.start();
      globalThis.__piDesktopE2E = {
        call(method, params) {
          const id = "e2e-" + (++nextId);
          return new Promise((resolveCall, rejectCall) => {
            pending.set(id, { resolve: resolveCall, reject: rejectCall });
            port.postMessage({ kind: "request", id, method, params });
          });
        },
        subscribe(topic, key = "*") {
          const id = "sub-" + (++nextId);
          port.postMessage({ kind: "subscribe", id, topic, key });
          return id;
        },
        events,
        fleet,
      };
      resolve("ready");
    };
    window.addEventListener("message", onPort);
    window.piBridge.requestHostPort();
  })`);
}

function rpc(method, params) {
  const serialized = params === undefined ? "undefined" : JSON.stringify(params);
  return cdp.evaluate(`globalThis.__piDesktopE2E.call(${JSON.stringify(method)}, ${serialized})`);
}

function subscribe(topic, key = "*") {
  return cdp.evaluate(`globalThis.__piDesktopE2E.subscribe(${JSON.stringify(topic)}, ${JSON.stringify(key)})`);
}

function terminalInput(terminalId, text) {
  const bytes = [...Buffer.from(text, "utf8")];
  return cdp.evaluate(
    `globalThis.__piDesktopE2E.call("herdr.terminal.input", { terminalId: ${JSON.stringify(terminalId)}, bytes: new Uint8Array(${JSON.stringify(bytes)}) })`,
  );
}

/** Reads only what the app pushed. A herdr.snapshot call would hide a Fleet that never refreshes by itself. */
function pushedFleet() {
  return cdp.evaluate("globalThis.__piDesktopE2E.fleet");
}

async function assertPushed(label, act, accept) {
  // Let refreshes caused by earlier steps finish, so this one has to come from the change itself.
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const before = await pushedFleet();
  assert.equal(Boolean(before.latest && accept(before.latest)), false, `${label} was already visible`);
  const started = Date.now();
  const result = await act();
  await waitFor(label, pushedFleet, ({ latest }) => Boolean(latest && accept(latest, result)), 2_000);
  log(`${label}: pushed after ${Date.now() - started}ms`);
  return result;
}

/** CPU seconds used so far; `ps` prints [[dd-]hh:]mm:ss[.cc]. */
function cpuSeconds(pid) {
  const time = execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim();
  const [clock, days = "0"] = time.split("-").reverse();
  return clock.split(":").reduce((total, part) => total * 60 + Number(part), 0) + Number(days) * 86_400;
}

async function measureFleetLoad(seconds) {
  const hostPid = findAgentHostPid();
  const [cpu, { count }] = [cpuSeconds(hostPid), await pushedFleet()];
  await new Promise((resolve) => setTimeout(resolve, seconds * 1_000));
  return {
    refreshes: (await pushedFleet()).count - count,
    hostCpuPercent: Math.round(((cpuSeconds(hostPid) - cpu) / seconds) * 100),
  };
}

async function verifyExternalChanges(ownPaneId) {
  await subscribe("herdr.fleet");
  const tab = await assertPushed(
    "external tab",
    () => requestHerdr("tab.create", { cwd: project, label: "external-tab", focus: false, env: {} }),
    (fleet) => fleet.workspaces.some(({ tabs }) => tabs.some(({ name }) => name === "external-tab")),
  );
  const paneId = tab.root_pane.pane_id;
  const reportAgent = (state) =>
    requestHerdr("pane.report_agent", { pane_id: paneId, source: "desktop-e2e", agent: "claude", state });
  const hasState = (state) => (fleet) => fleet.panes.find((pane) => pane.id === paneId)?.agent?.state === state;
  await assertPushed("external Agent", () => reportAgent("working"), hasState("working"));
  await assertPushed("blocked Agent", () => reportAgent("blocked"), hasState("blocked"));
  await assertPushed("Agent working again", () => reportAgent("working"), hasState("working"));
  await assertPushed(
    "external pane close",
    () => requestHerdr("pane.close", { pane_id: paneId }),
    (fleet) => !fleet.panes.some((pane) => pane.id === paneId),
  );
  assert.equal((await rpc("herdr.runtime.get")).status, "ready", "a closed Agent pane disturbed the connection");

  const load = await requestHerdr("workspace.create", { cwd: project, label: "load", focus: false, env: {} });
  const loadPanes = [load.root_pane.pane_id];
  while (loadPanes.length < 10) {
    const { root_pane } = await requestHerdr("tab.create", {
      workspace_id: load.workspace.workspace_id,
      cwd: project,
      focus: false,
      env: {},
    });
    loadPanes.push(root_pane.pane_id);
  }
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const seconds = 6;
  const idle = await measureFleetLoad(seconds);
  for (const pane_id of loadPanes) {
    const text = "i=0; while :; do i=$((i+1)); printf '\\033]2;load %s\\007' $i; sleep 0.1; done\n";
    await requestHerdr("pane.send_text", { pane_id, text });
  }
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const busy = await measureFleetLoad(seconds);
  log(`Fleet load with 10 panes retitling 10x/s, ${seconds}s: ${JSON.stringify({ idle, busy })}`);
  assert.equal(busy.refreshes >= 3, true, "title changes did not refresh the Fleet");
  assert.equal(busy.refreshes <= seconds * 2 + 2, true, `${busy.refreshes} refreshes in ${seconds}s`);
  for (const pane_id of loadPanes) await requestHerdr("pane.close", { pane_id });
  await waitFor(
    "load panes closed",
    pushedFleet,
    ({ latest }) => !latest.panes.some((pane) => loadPanes.includes(pane.id)),
    2_000,
  );
  assert.equal(
    (await pushedFleet()).latest.panes.some((pane) => pane.id === ownPaneId),
    true,
  );
}

/** Records notifications instead of showing them on the desktop of whoever runs this test. */
async function captureNotifications() {
  await mainCdp.evaluate(`(() => {
    const { BrowserWindow, Notification } = process.mainModule.require("electron");
    globalThis.__notifications = [];
    Object.defineProperty(Notification, "isSupported", { value: () => true, configurable: true });
    Notification.prototype.show = function () { globalThis.__notifications.push(this); };
    globalThis.__window = () => BrowserWindow.getAllWindows()[0];
  })()`);
}

const notifications = () => mainCdp.evaluate("globalThis.__notifications.map(({ title, body }) => ({ title, body }))");

async function clickNotification(index) {
  await mainCdp.evaluate(`globalThis.__notifications[${index}].emit("click"); true`);
  await waitFor("window shown by the click", () => mainCdp.evaluate("globalThis.__window().isVisible()"), Boolean);
}

const rendererText = () => cdp.evaluate("document.body.innerText");

async function verifyAttention() {
  await captureNotifications();
  const { root_pane } = await requestHerdr("tab.create", { cwd: project, label: "attention", focus: false, env: {} });
  const pane_id = root_pane.pane_id;
  const reportAgent = (state) =>
    requestHerdr("pane.report_agent", { pane_id, source: "desktop-e2e", agent: "claude", state });
  const waitInBackground = async (expected) => {
    await mainCdp.evaluate("globalThis.__window().hide()");
    await reportAgent("working");
    await waitFor(
      "working Agent",
      pushedFleet,
      ({ latest }) => latest.panes.find((pane) => pane.id === pane_id)?.agent?.state === "working",
    );
    const started = Date.now();
    await reportAgent("blocked");
    const shown = await waitFor("attention notification", notifications, (value) => value.length >= expected, 3_000);
    log(`waiting Agent: notified after ${Date.now() - started}ms`);
    return shown;
  };

  const shown = await waitInBackground(1);
  // The app follows the language of the system that runs this test.
  assert.match(shown[0].title, /may need your input|可能在等待/);
  assert.match(shown[0].body, /claude/);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal((await notifications()).length, 1, "one wait was reported more than once");
  await clickNotification(0);
  await waitFor("Agent opened by the click", rendererText, (text) => text.includes(`claude · ${pane_id}`), 10_000);

  await waitInBackground(2);
  await requestHerdr("pane.close", { pane_id });
  await waitFor(
    "closed attention pane",
    pushedFleet,
    ({ latest }) => !latest.panes.some((pane) => pane.id === pane_id),
  );
  await clickNotification(1);
  await waitFor(
    "explanation for a closed Agent",
    () => cdp.evaluate(`Boolean(document.querySelector('[data-agent-notice="missing"]'))`),
    Boolean,
  );
}

const PANEL_HELPERS = `
  const panel = () => document.querySelector('[data-terminal-panel]');
  const tabs = () => [...panel().querySelectorAll('[role="tab"]')];
  const agentTab = (id) => panel().querySelector('[data-agent-tab="' + id + '"] [role="tab"]');
  const shellTabs = () => tabs().filter((tab) => !tab.closest('[data-agent-tab]'));
  const screen = () => [...panel().querySelectorAll('.xterm-rows > div')].map((row) => row.textContent).join('\\n');
  const textarea = () => panel().querySelector('.xterm textarea');
  const newMenu = () => panel().querySelector('.terminal-new-menu');
`;
const inPanel = (body) => cdp.evaluate(`(() => { ${PANEL_HELPERS} return (${body}); })()`);
const panelUntil = (label, body, timeoutMs = 10_000) =>
  waitFor(label, () => inPanel(`Boolean(${body})`), Boolean, timeoutMs);

async function typeLine(text) {
  await cdp.command("Input.insertText", { text });
  for (const type of ["keyDown", "keyUp"])
    await cdp.command("Input.dispatchKeyEvent", {
      type,
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      ...(type === "keyDown" ? { text: "\r" } : {}),
    });
}

async function openNewMenu() {
  // The Agents on offer arrive with the runtime status; before that "+" opens a shell.
  await panelUntil("new terminal menu", "panel().querySelector('.terminal-add[aria-haspopup=\"menu\"]')");
  await inPanel("panel().querySelector('.terminal-add').click()");
  await panelUntil("focus in the menu", "newMenu()?.contains(document.activeElement)");
}

/** Two clicks start an Agent in the project on screen; Herdr's own focus and the shells stay as they are. */
async function verifyAgentLaunch() {
  const snapshot = () => rpc("herdr.snapshot");
  const launch = async () => {
    const before = new Set((await snapshot()).panes.map(({ id }) => id));
    await openNewMenu();
    await inPanel("newMenu().querySelector('[data-launch-agent=\"pi\"]').click()");
    await panelUntil(
      "tab of the started Agent",
      "/^pi/.test(panel().querySelector('[data-agent-tab][data-selected=\"true\"] .terminal-label')?.textContent)",
    );
    const fleet = await waitFor("started Agent", snapshot, ({ panes }) =>
      panes.some((pane) => !before.has(pane.id) && pane.agent?.kind === "pi" && pane.agent.interactiveReady),
    );
    const [pane, ...others] = fleet.panes.filter(({ id }) => !before.has(id));
    assert.equal(others.length, 0, "a start must create exactly one pane");
    await panelUntil(
      "read-only view of the started Agent",
      `panel().querySelector('[data-terminal-state]')?.dataset.terminalState === 'observing' && agentTab('${pane.terminalId}').getAttribute('aria-selected') === 'true'`,
    );
    return pane;
  };
  const focus = ({ focusedPaneId, focusedTabId, focusedWorkspaceId }) => [
    focusedPaneId,
    focusedTabId,
    focusedWorkspaceId,
  ];

  const before = await snapshot();
  const shells = await inPanel("shellTabs().length");
  // Herdr reports the pane of a shell that still runs its startup files as busy.
  const marker = path.join(tempRoot, "slow-startup");
  const startupFiles = [".zshrc", ".bashrc", ".profile"].map((name) => path.join(home, name));
  for (const file of startupFiles) writeFileSync(file, `/bin/sleep 1\necho done >> '${marker}'\n`);
  const first = await launch();
  await waitFor("slow startup file", () => existsSync(marker), Boolean, 5_000);
  for (const file of startupFiles) writeFileSync(file, "");
  const second = await launch();
  assert.equal(first.cwd, project);
  assert.equal(second.cwd, project);
  assert.notEqual(first.agent.name, second.agent.name);
  assert.equal(second.workspaceId, first.workspaceId);
  const after = await snapshot();
  assert.equal(after.workspaces.length, before.workspaces.length, "the project already had a workspace");
  assert.deepEqual(focus(after), focus(before), "starting an Agent moved Herdr's focus");
  assert.equal(await inPanel("shellTabs().length"), shells);

  // With Agents in the directory, the menu points to a separate worktree.
  await openNewMenu();
  await panelUntil("worktree offer", "newMenu().querySelector('[data-new-worktree]')");
  await inPanel("newMenu().querySelector('[data-new-worktree]').click()");
  await waitFor(
    "branch name field",
    () =>
      cdp.evaluate(
        "document.activeElement?.tagName === 'INPUT' && !document.activeElement.closest('#workspace-right-panel')",
      ),
    Boolean,
  );
  await typeLine("e2e-agent");
  await panelUntil("worktree on screen", "shellTabs().every((tab) => tab.querySelector('.terminal-directory'))");
  const isolated = await launch();
  assert.match(isolated.cwd, /e2e-agent/);
  assert.notEqual(isolated.workspaceId, first.workspaceId);
  assert.deepEqual(focus(await snapshot()), focus(before));

  // A directory that is gone must be reported, not replaced by another one.
  assert.equal(isolated.cwd.startsWith(realpathSync(tempRoot)), true);
  renameSync(isolated.cwd, `${isolated.cwd}-moved`);
  const panes = (await snapshot()).panes.length;
  await openNewMenu();
  await inPanel("newMenu().querySelector('[data-launch-agent=\"pi\"]').click()");
  await panelUntil("reported start failure", "panel().querySelector('[role=\"alert\"] button')");
  assert.equal((await snapshot()).panes.length, panes);
  renameSync(`${isolated.cwd}-moved`, isolated.cwd);
  await inPanel("panel().querySelector('[role=\"alert\"] button').click()");
  log("started two Agents in a project and one in a new worktree from the + menu");
}

/** Three shells and three Agents share one panel: every key must reach the terminal on screen, or nothing. */
async function verifyMergedTerminals() {
  const paneText = async (paneId) => (await rpc("herdr.pane.read", { paneId, maxBytes: 16_384 })).text;
  const agents = [];
  for (const [agent, state] of [
    ["claude", "blocked"],
    ["codex", "working"],
    ["gemini", "idle"],
  ]) {
    const { root_pane } = await requestHerdr("tab.create", { cwd: project, label: agent, focus: false, env: {} });
    await requestHerdr("pane.report_agent", { pane_id: root_pane.pane_id, source: "desktop-e2e", agent, state });
    agents.push({ paneId: root_pane.pane_id, terminalId: root_pane.terminal_id, agent });
  }
  await mainCdp.evaluate(`(() => {
    globalThis.__window().show();
    const { ipcMain } = process.mainModule.require("electron");
    ipcMain.on("desktop:set-terminal-focused", (_event, focused) => { globalThis.__terminalFocused = focused; });
  })()`);
  await cdp.command("Emulation.setFocusEmulationEnabled", { enabled: true });
  const reportedFocus = () => mainCdp.evaluate("globalThis.__terminalFocused");

  await waitFor(
    "project session",
    () =>
      cdp.evaluate(`(() => {
        const button = document.querySelector('button[aria-label=${JSON.stringify(projectSession)}]');
        button?.click();
        return Boolean(button);
      })()`),
    Boolean,
  );
  const openTerminalTool = async () => {
    await cdp.evaluate(`(() => {
      if (document.getElementById('workspace-right-panel').inert)
        document.querySelector('button[aria-controls="workspace-right-panel"]').click();
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await cdp.evaluate(`document.querySelector('[data-panel-tab-id="terminal"] button').click()`);
    await panelUntil("terminal panel", "Boolean(panel())");
  };
  await openTerminalTool();
  assert.equal(await cdp.evaluate(`document.querySelector('[data-panel-tab-id="herdr-terminal"]')`), null);

  await panelUntil("first shell offer", "panel().querySelector('[data-terminal-open]')?.click() ?? shellTabs().length");
  await panelUntil("first shell", "shellTabs().length === 1 && document.activeElement === textarea()");
  for (const count of [2, 3]) {
    await openNewMenu();
    await inPanel("newMenu().querySelector('[role=\"menuitem\"]').click()");
    await panelUntil(`shell ${count}`, `shellTabs().length === ${count} && document.activeElement === textarea()`);
  }
  for (const index of [0, 1, 2]) {
    await inPanel(`shellTabs()[${index}].click()`);
    await panelUntil(`shell ${index}`, `document.activeElement === textarea() && screen().trim()`);
    await typeLine(`echo shell-${index}-$((40+2))`);
    await panelUntil(`shell ${index} output`, `screen().includes('shell-${index}-42')`);
  }
  assert.equal(await reportedFocus(), true);

  // Agents never appear by themselves; the list offers the ones that run.
  assert.equal(await inPanel("panel().querySelectorAll('[data-agent-tab]').length"), 0);
  for (const { terminalId } of agents) {
    await panelUntil("Agent in the list", `panel().querySelector('option[value="${terminalId}"]')`);
    await inPanel(`(() => {
      const select = panel().querySelector('.terminal-picker select');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, '${terminalId}');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await panelUntil("opened Agent tab", `agentTab('${terminalId}')?.getAttribute('aria-selected') === 'true'`);
  }

  const observing = ({ paneId }) =>
    panelUntil(
      `observing ${paneId}`,
      `panel().textContent.includes('· ${paneId}') && panel().querySelector('[data-terminal-state]')?.dataset.terminalState === 'observing' && !textarea().matches(':focus')`,
    );
  let switched = 0;
  for (let round = 0; round < 3; round += 1) {
    for (const index of [0, 1, 2]) {
      await inPanel(`shellTabs()[${index}].click()`);
      await panelUntil(
        `shell ${index} again`,
        `screen().includes('shell-${index}-42') && document.activeElement === textarea() && !panel().querySelector('[data-terminal-state]')`,
      );
      const agent = agents[(index + round) % 3];
      await inPanel(`agentTab('${agent.terminalId}').click()`);
      await observing(agent);
      // Even with the cursor in it, a watched Agent must not receive keys.
      await inPanel("textarea().focus()");
      await typeLine(`echo LEAKED-${round}${index}`);
      switched += 2;
    }
  }
  const viewers = execFileSync("ps", ["-axo", "args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(sessionName) && line.includes("terminal session"));
  assert.equal(viewers.length, 1, "only the Agent on screen may stay connected");
  for (const { paneId } of agents) assert.doesNotMatch(await paneText(paneId), /LEAKED/);
  for (const index of [0, 1, 2]) {
    await inPanel(`shellTabs()[${index}].click()`);
    await panelUntil(`shell ${index} screen`, `screen().includes('shell-${index}-42')`);
    assert.equal(await inPanel("screen().includes('LEAKED')"), false);
  }

  const [first, second] = agents;
  const takeControl = async (agent) => {
    await inPanel(`agentTab('${agent.terminalId}').click()`);
    await observing(agent);
    await inPanel(`panel().querySelector('[data-testid="herdr-take-control"]').click()`);
    await panelUntil(
      "targeted control confirmation",
      `panel().querySelector('dialog[open]')?.textContent.includes('${agent.paneId}')`,
    );
    await inPanel(`panel().querySelector('[data-confirm-control]').click()`);
    await panelUntil(
      "terminal control",
      "panel().querySelector('[data-terminal-state]').dataset.terminalState === 'controlling' && document.activeElement === textarea()",
    );
  };
  await takeControl(second);
  await waitFor("focus reported for a controlled Agent", reportedFocus, (value) => value === true, 2_000);
  await typeLine("echo controlled-$((40+2))");
  await waitFor(
    "controlled Agent input",
    () => paneText(second.paneId),
    (text) => text.includes("controlled-42"),
  );
  assert.doesNotMatch(await paneText(first.paneId), /controlled/);
  await inPanel(`agentTab('${first.terminalId}').click()`);
  await observing(first);
  await waitFor("focus released with control", reportedFocus, (value) => value === false, 2_000);
  await inPanel(`agentTab('${second.terminalId}').click()`);
  await observing(second);

  // Closing a tab only stops watching.
  await inPanel(`panel().querySelector('[data-agent-tab="${agents[2].terminalId}"] .terminal-unwatch').click()`);
  await panelUntil("closed Agent tab", "panel().querySelectorAll('[data-agent-tab]').length === 2");
  assert.equal(
    (await rpc("herdr.snapshot")).panes.some(({ id }) => id === agents[2].paneId),
    true,
  );

  // An Agent that ends while it has the keyboard must not pass it on to a shell.
  await takeControl(second);
  await requestHerdr("pane.close", { pane_id: second.paneId });
  await panelUntil("ended Agent", `panel().querySelector('[data-agent-notice="closed"]')`);
  await typeLine("echo MISDIRECTED");
  assert.equal(await inPanel("panel().querySelectorAll('[data-agent-tab]').length"), 1);

  await inPanel(`agentTab('${first.terminalId}').click()`);
  await observing(first);
  await cdp.command("Page.reload", {});
  await waitFor(
    "project after reload",
    () => cdp.evaluate(`Boolean(document.querySelector('button[aria-label=${JSON.stringify(projectSession)}]'))`),
    Boolean,
  );
  await installRendererRpc();
  await openTerminalTool();
  await observing(first);
  await panelUntil("shells after reload", "shellTabs().length === 3");
  for (const index of [0, 1, 2]) {
    await inPanel(`shellTabs()[${index}].click()`);
    await panelUntil(`shell ${index} restored`, `screen().includes('shell-${index}-42')`);
    assert.equal(await inPanel("screen().includes('MISDIRECTED')"), false);
  }

  await stopHerdrServer();
  await waitFor(
    "Herdr gone",
    () => rpc("herdr.runtime.get"),
    (value) => value?.status !== "ready",
  );
  await panelUntil("focused shell without Herdr", "document.activeElement === textarea()");
  await typeLine("echo independent-$((40+2))");
  await panelUntil("shell without Herdr", "screen().includes('independent-42')");
  await startHerdrServer();
  await waitForRuntime("ready", 30_000);
  log(`3 shells and 3 Agents in one panel: ${switched} switches without a wrong target`);
}

async function waitForRuntime(status, timeoutMs = 20_000) {
  return waitFor(
    `Herdr runtime ${status}`,
    () => rpc("herdr.runtime.get"),
    (value) => value?.status === status,
    timeoutMs,
  );
}

function findAgentHostPid() {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      return match ? { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] } : null;
    })
    .filter(Boolean);
  const descendants = new Set([electron.pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!descendants.has(row.ppid) || descendants.has(row.pid)) continue;
      descendants.add(row.pid);
      changed = true;
    }
  }
  return rows.find(
    (row) =>
      descendants.has(row.pid) &&
      (row.command.includes("pi-agent-host") ||
        row.command.includes("agent-host.mjs") ||
        (row.command.includes("--type=utility") && row.command.includes("node.mojom.NodeService"))),
  )?.pid;
}

function processTreeMetrics(rootPid) {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,%cpu="], { encoding: "utf8" })
    .split("\n")
    .map((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([0-9.]+)$/);
      return match
        ? { pid: Number(match[1]), ppid: Number(match[2]), rssKiB: Number(match[3]), cpuPercent: Number(match[4]) }
        : null;
    })
    .filter(Boolean);
  const descendants = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!descendants.has(row.ppid) || descendants.has(row.pid)) continue;
      descendants.add(row.pid);
      changed = true;
    }
  }
  return rows
    .filter((row) => descendants.has(row.pid))
    .reduce(
      (total, row) => ({
        processes: total.processes + 1,
        rssKiB: total.rssKiB + row.rssKiB,
        cpuPercent: total.cpuPercent + row.cpuPercent,
      }),
      { processes: 0, rssKiB: 0, cpuPercent: 0 },
    );
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function run() {
  assert.match((await runHerdr(["--version"])).stdout, /herdr 0\.9\.5\b/);
  const catalog = JSON.parse(readFileSync(path.join(root, "build", "herdr", "runtime-catalog.json"), "utf8"));
  const schemaFile = path.join(tempRoot, "schema.json");
  writeFileSync(schemaFile, (await runHerdr(["api", "schema", "--json"])).stdout);
  assert.equal(await sha256(schemaFile), catalog.apiSchemaSha256);

  const blockedBinary = path.join(tempRoot, "blocked-herdr");
  writeFileSync(blockedBinary, "#!/bin/sh\nsleep 30\n", { mode: 0o700 });
  chmodSync(blockedBinary, 0o700);
  const blockedBin = path.join(tempRoot, "blocked-bin");
  mkdirSync(blockedBin, { recursive: true, mode: 0o700 });
  copyFileSync(blockedBinary, path.join(blockedBin, "herdr"));
  chmodSync(path.join(blockedBin, "herdr"), 0o700);
  const blockedPath = `${blockedBin}:${isolatedEnv.PATH}`;
  const blockedProbeSettings = {
    enabled: false,
    mode: "attach",
    sessionName,
    autoConnect: true,
    releaseControlOnViewClose: true,
  };
  const baselineStartupMs = await startElectron(blockedProbeSettings, 15_000, blockedPath);
  log(`disabled renderer startup baseline ${baselineStartupMs}ms`);
  await stopElectron();
  const blockedStartupMs = await startElectron({ ...blockedProbeSettings, enabled: true }, 15_000, blockedPath);
  log(`blocked-probe renderer startup ${blockedStartupMs}ms`);
  await stopElectron();
  const comparisonStartupMs = await startElectron(blockedProbeSettings, 15_000, blockedPath);
  log(`disabled renderer comparison baseline ${comparisonStartupMs}ms`);
  await stopElectron();
  const startupBaselineMs = Math.max(baselineStartupMs, comparisonStartupMs);
  assert.equal(
    blockedStartupMs <= startupBaselineMs + 500,
    true,
    `blocked Herdr probe added more than 500ms (${blockedStartupMs}ms vs ${startupBaselineMs}ms baseline envelope)`,
  );

  await startHerdrServer();
  const initial = await requestHerdr("workspace.create", {
    cwd: project,
    label: "desktop-e2e-initial",
    focus: true,
    env: {},
  });
  const initialPaneId = initial.root_pane.pane_id;

  const settings = {
    enabled: true,
    mode: "attach",
    sessionName,
    autoConnect: true,
    releaseControlOnViewClose: true,
  };
  const startupMs = await startElectron(settings, undefined, undefined, { inspectMain: true });
  log(`production renderer startup ${startupMs}ms`);
  await installRendererRpc();
  const runtime = await waitForRuntime("ready");
  assert.equal(runtime.version, "0.9.5");
  assert.equal(runtime.protocol, 22);
  assert.equal(runtime.schemaVersion, 1);
  assert.equal(runtime.capabilities.terminalObserve, true);

  await rpc("system.allowRoot", { path: project });
  let fleet = await rpc("herdr.snapshot");
  assert.equal(
    fleet.panes.some((pane) => pane.id === initialPaneId),
    true,
  );
  assert.equal(fleet.panes.filter((pane) => pane.agent).length, 0);

  const created = await rpc("herdr.workspace.create", { cwd: project, name: "desktop-e2e-product" });
  if (skipRosettaAgentDetection) {
    log("Rosetta limitation: skipped fake Pi process detection; native x64 CI must run Agent start/prompt/wait");
  } else {
    const startedAgent = await rpc("herdr.agent.start", { paneId: created.rootPaneId, kind: "pi" });
    assert.equal(startedAgent.paneId, created.rootPaneId);
    await waitFor(
      "Herdr agent interactive readiness",
      () => rpc("herdr.snapshot"),
      (value) => value?.panes?.find((pane) => pane.id === created.rootPaneId)?.agent?.interactiveReady === true,
    );
    await rpc("herdr.agent.prompt", { paneId: created.rootPaneId, prompt: "PI_HERDR_AGENT_PROMPT_OK" });
    const waitedAgent = await rpc("herdr.agent.wait", {
      paneId: created.rootPaneId,
      states: ["idle", "working", "blocked", "done", "unknown"],
      timeoutMs: 5_000,
      requestId: `desktop-e2e-wait-${Date.now()}`,
    });
    assert.equal(typeof waitedAgent.state, "string");
    await waitFor(
      "Herdr agent prompt echo",
      () => rpc("herdr.pane.read", { paneId: created.rootPaneId, maxBytes: 16_384 }),
      (value) => value?.text?.includes("PI_HERDR_AGENT_PROMPT_OK"),
    );
  }
  const paneIds = [created.rootPaneId];
  for (let index = 1; index < 8; index += 1) {
    const split = await rpc("herdr.pane.split", {
      paneId: created.rootPaneId,
      direction: index % 2 === 0 ? "horizontal" : "vertical",
    });
    paneIds.push(split.paneId);
  }
  fleet = await rpc("herdr.snapshot");
  assert.equal(
    paneIds.every((paneId) => fleet.panes.some((pane) => pane.id === paneId)),
    true,
  );

  if (!skipRosettaAgentDetection) {
    await rpc("herdr.agent.start", { paneId: paneIds[1], kind: "pi" });
    const names = (await rpc("herdr.snapshot")).panes.flatMap((pane) => pane.agent?.name ?? []);
    assert.deepEqual(names.sort(), ["pi", "pi-2"], "a second Agent of the same kind needs its own name");
  }
  await verifyExternalChanges(created.rootPaneId);
  await verifyAttention();
  // Still waiting when the Host restarts below, which must not notify again.
  const waiting = await requestHerdr("tab.create", { cwd: project, label: "waiting", focus: false, env: {} });
  await requestHerdr("pane.report_agent", {
    pane_id: waiting.root_pane.pane_id,
    source: "desktop-e2e",
    agent: "claude",
    state: "blocked",
  });

  await subscribe("herdr.terminal.frame");
  await subscribe("herdr.terminal.status");
  for (const observerCount of [1, 4, 8]) {
    await cdp.evaluate("globalThis.__piDesktopE2E.events.splice(0)");
    const observers = await cdp.evaluate(
      `Promise.all(${JSON.stringify(paneIds.slice(0, observerCount))}.map((paneId) => globalThis.__piDesktopE2E.call("herdr.terminal.open", { paneId, mode: "observe", cols: 80, rows: 24 })))`,
    );
    assert.equal(observers.length, observerCount);
    const terminalIds = observers.map((terminal) => terminal.terminalId);
    await waitFor(
      `${observerCount} terminal frames`,
      () => cdp.evaluate("globalThis.__piDesktopE2E.events.filter((event) => event.topic === 'herdr.terminal.frame')"),
      (events) => terminalIds.every((terminalId) => events.some((event) => event.key === terminalId)),
    );
    await cdp.evaluate(
      `Promise.all(${JSON.stringify(observers)}.map((terminal) => globalThis.__piDesktopE2E.call("herdr.terminal.close", { terminalId: terminal.terminalId, release: true })))`,
    );
  }

  const control = await rpc("herdr.terminal.open", {
    paneId: created.rootPaneId,
    mode: "control",
    cols: 80,
    rows: 24,
    takeover: true,
  });
  await terminalInput(control.terminalId, "printf 'PI_DESKTOP_HERDR_PRODUCT_OK\\n'\n");
  await rpc("herdr.terminal.resize", { terminalId: control.terminalId, cols: 104, rows: 36 });
  await waitFor(
    "terminal control input",
    () => rpc("herdr.pane.read", { paneId: created.rootPaneId, maxBytes: 16_384 }),
    (value) => value?.text?.includes("PI_DESKTOP_HERDR_PRODUCT_OK"),
  );
  await rpc("herdr.terminal.close", { terminalId: control.terminalId, release: true });

  const metricsBeforeCycles = processTreeMetrics(electron.pid);
  const cycles = terminalCycleCount();
  for (let index = 0; index < cycles; index += 1) {
    const terminal = await rpc("herdr.terminal.open", {
      paneId: initialPaneId,
      mode: "observe",
      cols: 80,
      rows: 24,
    });
    await rpc("herdr.terminal.close", { terminalId: terminal.terminalId, release: true });
  }
  log(`terminal open/close cycles ${cycles}`);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const metricsAfterCycles = processTreeMetrics(electron.pid);
  const rendererTimerDelay = await cdp.evaluate(
    "new Promise((resolve) => { const started = performance.now(); setTimeout(() => resolve(performance.now() - started), 50); })",
  );
  const metrics = {
    before: metricsBeforeCycles,
    after: metricsAfterCycles,
    rssGrowthMiB: Math.round((metricsAfterCycles.rssKiB - metricsBeforeCycles.rssKiB) / 1024),
    rendererTimerDelayMs: Math.round(rendererTimerDelay),
  };
  log(`stress metrics ${JSON.stringify(metrics)}`);
  assert.equal(metricsAfterCycles.rssKiB - metricsBeforeCycles.rssKiB <= 256 * 1024, true, "RSS grew over 256 MiB");
  assert.equal(metricsAfterCycles.rssKiB <= 2 * 1024 * 1024, true, "Electron tree exceeded 2 GiB RSS");
  assert.equal(
    metricsAfterCycles.processes <= metricsBeforeCycles.processes,
    true,
    "Terminal cycles left an extra Pi-owned child process",
  );
  assert.equal(metricsAfterCycles.cpuPercent <= 400, true, "Electron tree remained above 400% CPU after cooldown");
  assert.equal(rendererTimerDelay <= 500, true, "Renderer event loop delay exceeded 500ms after stress");
  assert.equal(await cdp.evaluate("globalThis.__piDesktopE2E.events.length <= 2000"), true);

  await cdp.command("Page.enable");
  await cdp.command("Page.reload", { ignoreCache: true });
  await waitFor(
    "renderer reload",
    () => cdp.evaluate("document.readyState"),
    (value) => value === "complete",
  );
  await installRendererRpc();
  const runtimeBeforeHostCrash = await waitForRuntime("ready");
  await mainCdp.evaluate("globalThis.__window().hide()");
  const notifiedBeforeHostCrash = (await notifications()).length;

  const hostPid = findAgentHostPid();
  assert.equal(Number.isSafeInteger(hostPid), true, "Agent Host process was not found below production Main");
  process.kill(hostPid, "SIGKILL");
  await waitFor(
    "Agent Host crash detection",
    () => cdp.evaluate("window.piBridge.getHostStatus()"),
    (value) => value !== "ready",
    30_000,
  );
  await waitFor(
    "Agent Host crash recovery",
    () => cdp.evaluate("window.piBridge.getHostStatus()"),
    (value) => value === "ready",
    30_000,
  );
  await installRendererRpc();
  const runtimeAfterHostCrash = await waitForRuntime("ready", 30_000);
  assert.equal(
    runtimeAfterHostCrash.sourceGeneration > runtimeBeforeHostCrash.sourceGeneration,
    true,
    "Herdr Renderer snapshots did not advance to the replacement Host generation",
  );
  assert.equal(
    (await rpc("herdr.snapshot")).panes.some((pane) => pane.id === created.rootPaneId),
    true,
  );

  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(
    (await rpc("herdr.snapshot")).panes.find((pane) => pane.id === waiting.root_pane.pane_id)?.agent?.state,
    "blocked",
  );
  assert.equal((await notifications()).length, notifiedBeforeHostCrash, "a Host restart repeated a notification");

  await stopHerdrServer();
  await waitFor(
    "runtime reconnecting after server stop",
    () => rpc("herdr.runtime.get"),
    (value) => value?.status === "reconnecting" || value?.status === "unavailable",
  );
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.equal(["reconnecting", "unavailable"].includes((await rpc("herdr.runtime.get")).status), true);
  await startHerdrServer();
  await waitForRuntime("ready", 30_000);

  for (let cycle = 0; cycle < 3; cycle += 1) {
    await stopHerdrServer();
    await waitFor(
      `one-second socket flap ${cycle + 1}`,
      () => rpc("herdr.runtime.get"),
      (value) => value?.status === "reconnecting" || value?.status === "unavailable",
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await startHerdrServer();
    await waitForRuntime("ready", 30_000);
  }

  await verifyMergedTerminals();
  if (!skipRosettaAgentDetection) await verifyAgentLaunch();

  await rpc("herdr.runtime.disconnect");
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  assert.equal((await rpc("herdr.runtime.get")).status, "unavailable");
  assert.equal((await rpc("herdr.runtime.connect")).status, "ready");

  await stopElectron();
  await startElectron(settings);
  await installRendererRpc();
  await waitForRuntime("ready");
  fleet = await rpc("herdr.snapshot");
  assert.equal(
    fleet.panes.some((pane) => pane.id === created.rootPaneId),
    true,
    "Herdr pane did not survive app restart",
  );

  const crashpadRoot = `${path.join(userData, "Crashpad")}${path.sep}`;
  const leaks = (
    await findSensitiveLeaks(
      [userData, sessionDir],
      [
        { label: "terminal marker", value: "PI_DESKTOP_HERDR_PRODUCT_OK" },
        { label: "agent prompt marker", value: "PI_HERDR_AGENT_PROMPT_OK" },
        { label: "Herdr endpoint", value: endpoint },
        { label: "isolated home", value: home },
      ],
    )
  ).filter(
    // The intentional Host SIGKILL can create a Crashpad dump containing its inherited HOME.
    // Keep scanning dumps for terminal/prompt content and the Herdr endpoint.
    ({ file, label }) => label !== "isolated home" || !file.startsWith(crashpadRoot),
  );
  assert.deepEqual(
    leaks.map(({ file, label }) => ({ file: path.relative(tempRoot, file), label })),
    [],
    "Sensitive Herdr values leaked into Desktop or Pi Session persistence",
  );
  log("production Main → Host → Renderer RPC, Fleet, Terminal, reconnect and restart: OK");
}

try {
  await run();
} finally {
  await stopElectron().catch(() => undefined);
  await stopHerdrServer().catch(() => undefined);
  if (process.env.HERDR_E2E_KEEP_TEMP !== "1") rmSync(tempRoot, { recursive: true, force: true });
  else log(`kept isolated fixture at ${tempRoot}`);
}
