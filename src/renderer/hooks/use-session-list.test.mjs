import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { RpcError } from "../../contract/types.ts";
import { createDeferred } from "#test-timing";

const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
after(() => {
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const { useSessionList, SessionSidebar, testApi } = await importTestBundle("session-list-hook", {
  stdin: {
    contents:
      'export {useSessionList} from "./useSessionList.ts"; export {SessionSidebar} from "../components/SessionSidebar.tsx"; export * as testApi from "@/lib/api-client";',
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*"],
  plugins: [
    {
      name: "session-list-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/(i18n|lib\/api-client)$/ }, ({ path }) => ({ path, namespace: "list-test" }));
        build.onLoad({ filter: /.*/, namespace: "list-test" }, ({ path }) => ({
          loader: "js",
          contents:
            path === "@/i18n"
              ? `
        const t = (_key, fallback) => fallback;
        export function useI18n() { return {t, language: 'en'}; }
      `
              : `
        export const subscriptions = [], running = [], lists = [], requests = [];
        let installation, runningInstallation, worktrees;
        export function reset(next, runningNext, worktreeResponse) { worktrees = worktreeResponse;subscriptions.length = running.length = lists.length = requests.length = 0; installation = next; runningInstallation = runningNext;}
        function pending(list, method, params) {let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});list.push({method,params,resolve,reject});return promise;}
        export function listSessions() {return pending(lists, 'sessions.list');}
        export async function subscribeRunning(on) {const entry={on,closed:0};running.push(entry);if(runningInstallation) await runningInstallation;return()=>entry.closed++;}
        export async function subscribeSessionsChanged(on) {
          const entry = {on, closed: 0}; subscriptions.push(entry);
          if(installation) await installation;
          return () => entry.closed++;
        }
        export async function call(method, params) {
          if(method === 'system.home') return {home:'/fixture'};
          if(method === 'worktrees.list' && worktrees) return worktrees(params.projectRoot);
          if(method === 'worktrees.list') return {projectRoot: params.projectRoot, isGit: false, isTopLevel: true, worktrees: []};
          return pending(requests,method,params);
        }
      `,
        }));
      },
    },
  ],
});

const session = (id, name = id) => ({
  id,
  name,
  cwd: "/project",
  projectRoot: "/project",
  path: `/${id}`,
  created: "2026-09-26T00:00:00Z",
  modified: "2026-09-26T00:00:00Z",
  messageCount: 1,
  firstMessage: name,
});
const response = (sessions, runningSessionIds = []) => ({ sessions, runningSessionIds });

async function mount(
  t,
  { sidebar = false, selectedCwd = "/project", installation, runningInstallation, storedUnread = [], worktrees } = {},
) {
  testApi.reset(installation, runningInstallation, worktrees);
  const previous = new Map(
    ["window", "document", "EventSource"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const storage = new Map(storedUnread.length ? [["pi-desktop:unread-session-ids", JSON.stringify(storedUnread)]] : []);
  const sources = testApi.running,
    requests = testApi.lists,
    mutations = testApi.requests;
  const alerts = [],
    selectedDirectories = [],
    selectedProjects = [],
    directoryChoices = [];
  globalThis.window = {
    alert: (message) => alerts.push(message),
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: (timer) => clearTimeout(timer),
    piBridge: {
      async selectDirectory() {
        return directoryChoices.shift() ?? null;
      },
      async getUiState() {
        return {};
      },
    },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  };
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  globalThis.EventSource = class {
    constructor() {
      throw new Error("Sidebar must use typed streams");
    }
  };
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("Sidebar must use typed RPC");
  });
  let current, renderer;
  const deleted = [],
    newSessions = [];
  const onSessionDeleted = (id) => deleted.push(id);
  const onNewSession = (_id, cwd) => newSessions.push(cwd);
  const onSelectSession = () => {};
  const onCwdChange = (cwd, projectRoot) => {
    selectedDirectories.push(cwd);
    selectedProjects.push(projectRoot);
  };
  function Probe() {
    current = useSessionList();
    return sidebar
      ? createElement(SessionSidebar, {
          sessionList: current,
          selectedSessionId: null,
          selectedCwd,
          onSelectSession,
          onSessionDeleted,
          onNewSession,
          onCwdChange,
        })
      : null;
  }
  const unmount = async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
  };
  t.after(async () => {
    await unmount();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  await act(async () => {
    renderer = create(createElement(Probe));
  });
  return {
    get current() {
      return current;
    },
    get renderer() {
      return renderer;
    },
    requests,
    sources,
    deleted,
    newSessions,
    storage,
    alerts,
    selectedDirectories,
    selectedProjects,
    directoryChoices,
    mutations,
    unmount,
    async reply(index, value) {
      await act(async () => requests[index].resolve(value));
    },
    async fail(index, code, message) {
      await act(async () => requests[index].reject(new RpcError({ code, message })));
    },
    next(method) {
      const req = mutations.find((req) => req.method === method && !req.settled);
      assert.ok(req, "Missing " + method);
      return req;
    },
    async replyRpc(method, data) {
      const req = this.next(method);
      req.settled = true;
      await act(async () => req.resolve(data));
    },
    async failRpc(method, code, message, detail) {
      const req = this.next(method);
      req.settled = true;
      await act(async () => req.reject(new RpcError({ code, message, detail })));
    },
    async click(label) {
      const text = (node) => (typeof node === "string" ? node : (node.children?.map(text).join("") ?? ""));
      const node = renderer.root.find(
        (node) =>
          typeof node.type === "string" &&
          typeof node.props.onClick === "function" &&
          (node.props["aria-label"] === label || node.props.title === label || text(node) === label),
      );
      await act(async () => {
        void node.props.onClick({ stopPropagation() {}, preventDefault() {} });
      });
    },
    async change(event) {
      await act(async () => testApi.subscriptions[0].on(event));
    },
  };
}

test("the Windows picker selects the Git checkout for a restored session's alternate path spelling", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  const projectRoot = "C:/Dev/Repo",
    linked = "C:/Dev/Repo-worktrees/Feature";
  const selectedCwd = "c:\\dev\\repo-worktrees\\feature\\";
  const fixture = await mount(t, {
    sidebar: true,
    selectedCwd,
    worktrees: () => ({
      projectRoot,
      isGit: true,
      isTopLevel: true,
      worktrees: [
        { path: projectRoot, branch: "main", isMain: true },
        { path: linked, branch: "feature" },
      ],
    }),
  });
  await fixture.reply(0, response([{ ...session("one"), cwd: selectedCwd, projectRoot }]));
  assert.equal(fixture.renderer.root.findAllByProps({ title: "Switch worktree: " + linked }).length, 1);
  await fixture.click("Switch worktree: " + linked);
  await fixture.click("Remove worktree checkout " + linked + "; the branch is kept");
  await fixture.replyRpc("worktrees.remove", { ok: true });
  assert.equal(fixture.selectedDirectories.at(-1), projectRoot);
});

test("one mounted catalog serves sidebar updates and metadata without duplicating list requests", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  assert.equal(fixture.requests.length, 1);
  assert.equal(testApi.subscriptions.length, 1);
  await fixture.reply(0, response([session("one")]));
  await fixture.change({ cwd: "/project", session: session("one", "Renamed") });
  assert.deepEqual(await fixture.current.findSession("one"), session("one", "Renamed"));
  assert.equal(
    fixture.renderer.root.findAll((node) => node.props["aria-label"] === "Session actions for Renamed").length,
    1,
  );
  assert.equal(fixture.requests.length, 1);
  await fixture.change({ cwd: "/project", sessionId: "one", deleted: true });
  await fixture.change({ cwd: "/project", sessionId: "one", deleted: true });
  assert.deepEqual(fixture.deleted, ["one"]);
  assert.equal(
    fixture.renderer.root.findAll((node) => node.props["aria-label"] === "Session actions for Renamed").length,
    0,
  );
  await fixture.unmount();
  assert.equal(testApi.subscriptions[0].closed, 1);
  assert.equal(fixture.sources[0].closed, 1);
});

test("live running status keeps precedence over a late list fallback", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: ["one"] }));
  await fixture.reply(0, response([session("one")], []));
  assert.equal(fixture.renderer.root.findAll((node) => node.props["aria-label"] === "Agent running").length, 1);
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: [] }));
  assert.equal(fixture.renderer.root.findAll((node) => node.props["aria-label"] === "Agent running").length, 0);
  assert.equal(fixture.requests.length, 1);
});

test("failed initial loading preserves unread markers and manual retry restores the list", async (t) => {
  const fixture = await mount(t, { sidebar: true, storedUnread: ["one"] });
  await fixture.fail(0, "FORBIDDEN", "Fixture access denied");
  assert.deepEqual(JSON.parse(fixture.storage.get("pi-desktop:unread-session-ids")), ["one"]);
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Fixture access denied/);
  const refresh = fixture.renderer.root.find((node) => node.type === "button" && node.props.title === "Refresh");
  await act(async () => {
    void refresh.props.onClick();
  });
  assert.equal(fixture.requests.length, 2);
  await fixture.reply(1, response([session("one")]));
  assert.equal(fixture.current.getSnapshot().error, null);
  assert.equal(fixture.current.getSnapshot().loading, false);
});

test("subscription failure still loads sessions and keeps committed-operation fallback available", async (t) => {
  const installation = createDeferred();
  const fixture = await mount(t, { installation: installation.promise });
  assert.equal(fixture.requests.length, 0);
  await act(async () => installation.reject(new Error("Unavailable stream")));
  assert.equal(fixture.requests.length, 1);
  await fixture.reply(0, response([session("one")]));
  assert.equal(fixture.current.getSnapshot().live, false);
  await act(async () => fixture.current.refreshIfDisconnected());
  assert.equal(fixture.requests.length, 2);
  await fixture.reply(1, response([session("one", "Updated")]));
});

test("unmount releases a subscription installed late and prevents it from starting a list read", async (t) => {
  const installation = createDeferred();
  const fixture = await mount(t, { installation: installation.promise });
  const snapshot = fixture.current.getSnapshot();
  await fixture.unmount();
  await act(async () => installation.resolve());
  assert.equal(testApi.subscriptions[0].closed, 1);
  testApi.subscriptions[0].on({ cwd: "/project", session: session("late") });
  assert.equal(fixture.current.getSnapshot(), snapshot);
  assert.equal(fixture.requests.length, 0);
});

test("running subscriptions installed after unmount are released once", async (t) => {
  const pending = createDeferred();
  const fixture = await mount(t, { sidebar: true, runningInstallation: pending.promise });
  await fixture.reply(0, response([session("one")]));
  await fixture.unmount();
  await act(async () => pending.resolve());
  assert.equal(fixture.sources[0].closed, 1);
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: ["late"] }));
  assert.equal(fixture.requests.length, 1);
});

test("reload restores the last opened project when it has no sessions yet", async (t) => {
  const fixture = await mount(t, { sidebar: true, selectedCwd: null });
  globalThis.window.piBridge.getUiState = async () => ({ recentCwds: ["/opened-project"] });
  await fixture.reply(0, response([]));
  await act(async () => {});
  assert.deepEqual(fixture.next("system.validateCwd").params, { path: "/opened-project" });
  await fixture.replyRpc("system.validateCwd", { ok: true, path: "/opened-project" });
  assert.equal(fixture.selectedDirectories.at(-1), "/opened-project");
  await fixture.unmount();
});

test("custom and native directory choices use canonical RPC results and preserve validation failures", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  await fixture.reply(0, response([session("one")]));
  await fixture.click("Open project");
  await fixture.click("Custom path…");
  const input = () =>
    fixture.renderer.root.find((node) => node.type === "input" && node.props.placeholder === "/path/to/project");
  await act(async () => input().props.onChange({ target: { value: "  /typed path  " } }));
  await act(async () => input().props.onKeyDown({ key: "Enter", preventDefault() {} }));
  assert.deepEqual(fixture.next("system.validateCwd").params, { path: "/typed path" });
  const previous = [...fixture.selectedDirectories];
  await fixture.replyRpc("system.validateCwd", { ok: false, reason: "not-directory", error: "Not a directory" });
  assert.deepEqual(fixture.selectedDirectories, previous);
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Not a directory/);
  await act(async () => input().props.onChange({ target: { value: "/typed path " } }));
  await act(async () => input().props.onKeyDown({ key: "Enter", preventDefault() {} }));
  assert.deepEqual(fixture.next("system.validateCwd").params, { path: "/typed path " });
  await fixture.replyRpc("system.validateCwd", { ok: true, path: "/canonical" });
  assert.equal(fixture.selectedDirectories.at(-1), "/canonical");
  await fixture.click("Open project");
  fixture.directoryChoices.push("/chosen with spaces");
  await fixture.click("Browse folder…");
  assert.deepEqual(fixture.next("system.validateCwd").params, { path: "/chosen with spaces" });
  await fixture.replyRpc("system.validateCwd", { ok: true, path: "/chosen-canonical" });
  assert.equal(fixture.selectedDirectories.at(-1), "/chosen-canonical");
  await fixture.click("Open project");
  const count = fixture.mutations.length;
  await fixture.click("Browse folder…");
  assert.equal(fixture.mutations.length, count, "cancelled picker must not validate or change cwd");
  await fixture.click("Use default directory");
  await fixture.replyRpc("system.defaultCwd", { cwd: "/default" });
  assert.equal(fixture.selectedDirectories.at(-1), "/default");
});

test("rename commits typed id/name and relies on the index event without another list request", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  await fixture.reply(0, response([session("one")]));
  await fixture.click("Session actions for one");
  await fixture.click("Rename");
  const editor = () => fixture.renderer.root.find((node) => node.type === "input" && node.props.value === "one");
  await act(async () => editor().props.onChange({ target: { value: "  Renamed  " } }));
  const renamedInput = fixture.renderer.root.find(
    (node) => node.type === "input" && node.props.value === "  Renamed  ",
  );
  await act(async () => renamedInput.props.onKeyDown({ key: "Enter" }));
  assert.deepEqual(fixture.next("sessions.rename").params, { id: "one", name: "Renamed" });
  await fixture.change({ cwd: "/project", session: session("one", "Renamed") });
  await fixture.replyRpc("sessions.rename", { ok: true });
  assert.equal(fixture.requests.length, 1);
  assert.ok(fixture.renderer.root.find((node) => node.props["aria-label"] === "Session actions for Renamed"));
});

test("session tree expansion survives index updates and row menus close with Escape", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  const child = { ...session("child", "Child"), parentSessionId: "parent" };
  await fixture.reply(0, response([session("parent", "Parent"), child]));
  const button = (label) =>
    fixture.renderer.root.find((node) => node.type === "button" && node.props["aria-label"] === label);
  assert.ok(button("Session actions for Child"));
  await fixture.click("Collapse forks");
  await fixture.change({ cwd: "/project", session: { ...child, name: "Updated child" } });
  assert.equal(
    fixture.renderer.root.findAll((node) => node.props["aria-label"] === "Session actions for Updated child").length,
    0,
  );
  await fixture.click("Expand forks");
  assert.ok(button("Session actions for Updated child"));
  await fixture.click("Session actions for Updated child");
  assert.equal(button("Session actions for Updated child").props["aria-expanded"], true);
  let prevented = false;
  await act(async () =>
    button("Session actions for Updated child").parent.props.onKeyDown({
      key: "Escape",
      preventDefault() {
        prevented = true;
      },
    }),
  );
  assert.equal(prevented, true);
  assert.equal(button("Session actions for Updated child").props["aria-expanded"], false);
  assert.equal(fixture.renderer.root.findAll((node) => node.props.role === "menu").length, 0);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.mutations.length, 0);
});

test("delete retains running guards and backend conflicts without issuing an implicit force", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  await fixture.reply(0, response([session("one")]));
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: ["one"] }));
  await fixture.click("Session actions for one");
  await fixture.click("Delete");
  assert.equal(fixture.mutations.length, 0);
  assert.match(fixture.alerts.at(-1), /still running/);
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: [] }));
  await fixture.click("Session actions for one");
  await fixture.click("Delete");
  await fixture.click("Delete");
  assert.deepEqual(fixture.next("sessions.delete").params, { id: "one" });
  await fixture.failRpc("sessions.delete", "CONFLICT", "Stop managed processes before deleting.");
  assert.deepEqual(fixture.deleted, []);
  assert.match(fixture.alerts.at(-1), /Stop managed processes/);
  await fixture.click("Session actions for one");
  await fixture.click("Delete");
  await fixture.click("Delete");
  await fixture.replyRpc("sessions.delete", { ok: true });
  await fixture.change({ cwd: "/project", sessionId: "one", deleted: true });
  assert.deepEqual(fixture.deleted, ["one"]);
});

test("worktree creation keeps project identity and dirty removal requires the explicit force action", async (t) => {
  let entries = [{ path: "/project", branch: "main", isMain: true }];
  const fixture = await mount(t, {
    sidebar: true,
    worktrees: () => ({ projectRoot: "/project", isGit: true, isTopLevel: true, worktrees: entries }),
  });
  await fixture.reply(0, response([session("one")]));
  await fixture.click("Switch worktree: /project");
  await fixture.click("New worktree…");
  const input = fixture.renderer.root.find((node) => node.type === "input" && node.props.placeholder === "branch name");
  await act(async () => input.props.onChange({ target: { value: "feature" } }));
  await fixture.click("Create");
  assert.deepEqual(fixture.next("worktrees.create").params, {
    projectRoot: "/project",
    cwd: "/project",
    branch: "feature",
  });
  entries = [...entries, { path: "/project-feature", branch: "feature", isMain: false }];
  await fixture.replyRpc("worktrees.create", { worktree: entries[1] });
  assert.equal(fixture.selectedDirectories.at(-1), "/project-feature");
  assert.equal(fixture.selectedProjects.at(-1), "/project");
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Session actions for one/);
  await fixture.click("Switch worktree: /project-feature");
  await fixture.click("Remove worktree checkout /project-feature; the branch is kept");
  assert.deepEqual(fixture.next("worktrees.remove").params, {
    cwd: "/project",
    path: "/project-feature",
    force: false,
  });
  await fixture.failRpc("worktrees.remove", "CONFLICT", "Host message", { terminalCount: 1 });
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /still has open terminals. Close them/);
  await fixture.click("Remove worktree checkout /project-feature; the branch is kept");
  await fixture.failRpc("worktrees.remove", "CONFLICT", "Dirty checkout", { dirty: true });
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Uncommitted changes. Force remove checkout/);
  assert.equal(fixture.mutations.filter((request) => request.method === "worktrees.remove").length, 2);
  await fixture.click("Force");
  assert.equal(fixture.next("worktrees.remove").params.force, true);
  entries = entries.slice(0, 1);
  await fixture.replyRpc("worktrees.remove", { ok: true });
  assert.equal(fixture.selectedDirectories.at(-1), "/project");
  assert.equal(fixture.selectedProjects.at(-1), "/project");
});

test("toolchain project invalidation refreshes worktrees and session grouping without another directory selection", async (t) => {
  let ready = false;
  const reads = [];
  const fixture = await mount(t, {
    sidebar: true,
    worktrees: (cwd) => {
      reads.push(cwd);
      return {
        projectRoot: ready ? "/canonical/project" : "/project",
        isGit: ready,
        isTopLevel: ready,
        worktrees: ready ? [{ path: "/project", branch: "main", isMain: true }] : [],
      };
    },
  });
  await fixture.reply(0, response([session("one")]));
  assert.equal(reads.length, 1);
  const selections = [...fixture.selectedDirectories];
  ready = true;
  await fixture.change({ cwd: null, projectInfoChanged: true });
  await fixture.reply(1, response([{ ...session("one"), projectRoot: "/canonical/project" }]));
  assert.equal(reads.length, 2);
  assert.equal(fixture.selectedDirectories.at(-1), "/project");
  assert.deepEqual(fixture.selectedDirectories, selections, "metadata refresh must not navigate or remount chat");
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Switch worktree: \/project/);
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Session actions for one/);
  await fixture.change({
    cwd: "/project",
    session: { ...session("one", "renamed"), projectRoot: "/canonical/project" },
  });
  assert.equal(reads.length, 2, "ordinary message and title changes do not refetch worktrees");
});

async function revealProjectActions(fixture, projectTitle, how = "onMouseEnter") {
  const toggle = fixture.renderer.root.find(
    (node) => node.type === "button" && node.props.id && node.props.title === projectTitle,
  );
  await act(async () => toggle.parent.props[how]({ currentTarget: { contains: () => false }, relatedTarget: null }));
}

test("sessions are grouped per project with collapsible headings and per-project new sessions", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  const other = (id) => ({
    ...session(id),
    cwd: "/work/other",
    projectRoot: "/work/other",
    modified: "2026-09-27T00:00:00Z",
  });
  await fixture.reply(0, response([session("one"), other("two"), other("three")]));
  const headings = () =>
    fixture.renderer.root
      .findAll((node) => node.type === "button" && node.props["aria-expanded"] !== undefined && node.props.id)
      .map((node) => node.props.title);
  assert.deepEqual(headings(), ["/work/other", "/project"], "most recently active project first");
  const sessionRows = () =>
    fixture.renderer.root
      .findAll((node) => node.type === "button" && Object.hasOwn(node.props, "aria-current"))
      .map((node) => node.props["aria-label"]);
  assert.deepEqual(sessionRows().sort(), ["one", "three", "two"]);

  await fixture.click("/project");
  assert.deepEqual(sessionRows().sort(), ["three", "two"], "collapsed project hides its sessions");
  assert.deepEqual(JSON.parse(fixture.storage.get("pi-desktop:collapsedProjects")), ["/project"]);

  assert.equal(
    fixture.renderer.root.findAll((node) => node.props["aria-label"] === "New session in other").length,
    0,
    "hidden header actions are not rendered",
  );
  await revealProjectActions(fixture, "/work/other", "onFocus");
  await fixture.click("New session in other");
  assert.equal(fixture.newSessions.at(-1), "/work/other");
  assert.equal(fixture.selectedDirectories.at(-1), "/work/other");

  await revealProjectActions(fixture, "/project");
  await fixture.click("New session in project");
  assert.equal(fixture.newSessions.at(-1), "/project");
  assert.deepEqual(sessionRows().sort(), ["one", "three", "two"], "starting a session expands its project");
});

test("pinned projects sort first and pinned sessions move to their own section", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  const other = (id) => ({
    ...session(id),
    cwd: "/work/other",
    projectRoot: "/work/other",
    modified: "2026-09-27T00:00:00Z",
  });
  await fixture.reply(0, response([session("one"), other("two"), other("three")]));
  const headings = () =>
    fixture.renderer.root
      .findAll((node) => node.type === "button" && node.props["aria-expanded"] !== undefined && node.props.id)
      .map((node) => node.props.title);
  assert.equal(
    fixture.renderer.root.findAll((node) => node.props.title === "2 projects" && node.type === "span").length,
    1,
  );

  await revealProjectActions(fixture, "/project");
  await fixture.click("Pin project");
  assert.deepEqual(headings(), ["/project", "/work/other"]);
  assert.deepEqual(JSON.parse(fixture.storage.get("pi-desktop:pinnedProjects")), ["/project"]);

  await fixture.click("Session actions for two");
  await fixture.click("Pin");
  assert.deepEqual(JSON.parse(fixture.storage.get("pi-desktop:pinnedSessions")), ["two"]);
  const pinned = fixture.renderer.root.find(
    (node) => node.type === "section" && node.props["aria-labelledby"] === "pinned-sessions-heading",
  );
  const rows = (root) =>
    root
      .findAll((node) => node.type === "button" && Object.hasOwn(node.props, "aria-current"))
      .map((node) => node.props["aria-label"]);
  assert.deepEqual(rows(pinned), ["two"]);
  assert.equal(rows(fixture.renderer.root).filter((label) => label === "two").length, 1, "not listed twice");

  await fixture.click("Session actions for three");
  await fixture.click("Pin");
  assert.ok(headings().includes("/work/other"), "a project with only pinned sessions keeps its own header");
  assert.ok(fixture.renderer.root.find((node) => node.type === "span" && node.props.title === "2 projects"));
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Sessions are shown under Pinned/);
  await revealProjectActions(fixture, "/work/other");
  await fixture.click("New session in other");
  assert.equal(fixture.newSessions.at(-1), "/work/other");
  await fixture.click("Session actions for three");
  await fixture.click("Unpin");
  await fixture.click("Session actions for two");
  await fixture.click("Unpin");
  assert.deepEqual(JSON.parse(fixture.storage.get("pi-desktop:pinnedSessions")), []);

  await fixture.click("Include message text");
  assert.equal(
    fixture.renderer.root.find((node) => node.props["aria-label"] === "Include message text").props["aria-pressed"],
    true,
  );
});
