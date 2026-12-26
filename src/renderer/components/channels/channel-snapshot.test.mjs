import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";

const { ChannelsConfig, useChannelSnapshot, mock } = await importTestBundle("channel-snapshot", {
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: `
    export { ChannelsConfig } from "./ChannelsConfig.tsx";
    export { useChannelSnapshot } from "./useChannelSnapshot.ts";
    export { mock } from "@/lib/api-client";
  `,
  },
  tsconfig: "tsconfig.renderer.json",
  external: ["react", "react-dom", "react-dom/*", "@rc-component/qrcode"],
  plugins: [
    {
      name: "offline-channels",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({ path: "api", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
      export const mock={};
      export async function call(method,params) {
        mock.calls.push(method);
        if(method==="channels.probe")return {ok:true,providerAccountId:"updated-id"};
        if(method==="channels.accountUpsert")mock.account={...params.account,credentialFingerprint:"updated-fingerprint"};
        return mock.snapshot();
      }
      export async function listSessions(){mock.calls.push("sessions.list");return mock.sessions.promise;}
      export async function subscribe(topic,key,fn){mock.listeners[topic]=fn;return ()=>delete mock.listeners[topic];}
    `,
        }));
      },
    },
  ],
});

async function mount(t, component) {
  const previousWindow = globalThis.window,
    previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = {
    piBridge: {
      setChannelCredential: async () => {},
      getToolchainState: async () => ({ platform: "darwin", capabilities: {} }),
      onToolchainState: () => () => {},
    },
  };
  Object.assign(mock, {
    calls: [],
    listeners: {},
    sessions: Promise.withResolvers(),
    account: {
      id: "telegram-test",
      name: "original",
      channel: "telegram",
      enabled: false,
      configured: true,
      providerAccountId: "original-id",
      credentialFingerprint: "previous",
      dmPolicy: "pairing",
      groupPolicy: "disabled",
      allowFrom: [],
      groupIds: [],
      groupAllowFrom: [],
      toolNames: [],
      requireMention: true,
    },
    snapshot: () => ({
      accounts: [structuredClone(mock.account)],
      statuses: [],
      bindings: [],
      pairings: [],
      activities: [],
    }),
  });
  let view;
  t.after(async () => {
    await act(async () => view?.unmount());
    globalThis.window = previousWindow;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  });
  await act(async () => {
    view = create(createElement(component));
  });
  return view;
}

test("connecting an account while sessions are loading keeps the original list and handles channel deltas locally", async (t) => {
  let state;
  await mount(t, function Hook() {
    state = useChannelSnapshot();
    return null;
  });
  const next = { ...mock.snapshot(), accounts: [] };
  await act(async () => state.applySnapshot(next));
  await act(async () => mock.listeners["sessions.changed"]({ sessionId: "removed", deleted: true }));
  await act(async () => mock.sessions.resolve({ sessions: [{ id: "original" }, { id: "removed" }] }));
  assert.deepEqual(state.sessions, [{ id: "original" }]);
  assert.equal(state.snapshot.accounts.length, 0);
  mock.calls = [];
  await act(async () => {
    mock.listeners["channels.binding"]({ action: "upsert", bindingId: "one", binding: { id: "one" } });
    mock.listeners["channels.pairing"]({ id: "request", accountId: "T", peerId: "P" });
    mock.listeners["sessions.changed"]({ sessionId: "new", session: { id: "new" } });
  });
  assert.deepEqual(state.snapshot.bindings, [{ id: "one" }]);
  assert.equal(state.snapshot.pairings.length, 1);
  assert.equal(state.sessions[0].id, "new");
  await act(async () => {
    mock.listeners["channels.binding"]({ action: "delete", bindingId: "one" });
    mock.listeners["sessions.changed"]({ sessionId: "new", deleted: true });
  });
  assert.deepEqual(state.snapshot.bindings, []);
  assert.deepEqual(state.sessions, [{ id: "original" }]);
  assert.deepEqual(mock.calls, []);
});

test("rotating a Telegram token keeps unsaved permissions and a later save uses the new identity without reloading", async (t) => {
  const view = await mount(t, ChannelsConfig);
  const inputs = () => view.root.findAllByType("input");
  const field = (name) => inputs().find((node) => node.props["aria-label"] === name);
  const button = (label) => view.root.findAllByType("button").find((node) => node.children[0] === label);
  const type = async (node, value) => act(async () => node.props.onChange({ target: { value } }));
  await type(field("Name"), "unsaved");
  for (const label of ["Allowed user IDs", "Allowed group IDs", "Allowed group sender IDs"]) {
    await type(field(label), "123, ");
    assert.equal(field(label).props.value, "123, ");
    await type(field(label), "123, 456 789，123");
    await act(async () => field(label).props.onBlur());
    assert.equal(field(label).props.value, "123, 456, 789");
  }
  await type(
    inputs().find((node) => node.props.type === "password"),
    "fixture",
  );
  mock.calls = [];
  await act(async () => button("Update token").props.onClick());
  assert.equal(mock.account.name, "original");
  assert.deepEqual(mock.account.allowFrom, []);
  assert.equal(field("Name").props.value, "unsaved");
  assert.match(JSON.stringify(view.toJSON()), /updated-fingerprint/);
  await act(async () => button("Save").props.onClick());
  assert.equal(mock.account.name, "unsaved");
  assert.equal(mock.account.providerAccountId, "updated-id");
  assert.equal(mock.account.enabled, true);
  for (const key of ["allowFrom", "groupIds", "groupAllowFrom"])
    assert.deepEqual(mock.account[key], ["123", "456", "789"]);
  assert.deepEqual(mock.calls, ["channels.probe", "channels.accountUpsert", "channels.accountUpsert"]);
});
