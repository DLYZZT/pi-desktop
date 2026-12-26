import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const { ChannelStateStore, WeixinAdapter, delay } = await importTestBundle(
  "src/agent-host/channels/adapters/weixin/adapter-runtime",
  {
    packages: "external",
    stdin: {
      contents: [
        'export { WeixinAdapter, delay } from "./adapter.ts";',
        'export { ChannelStateStore } from "../../state-store.ts";',
      ].join("\n"),
      resolveDir: import.meta.dirname,
      sourcefile: "weixin-adapter-runtime-test-entry.ts",
      loader: "ts",
    },
  },
);

class TrackedAbortSignal {
  aborted = false;
  listeners = new Set();
  removeCount = 0;

  addEventListener(type, listener) {
    assert.equal(type, "abort");
    this.listeners.add(listener);
  }

  removeEventListener(type, listener) {
    assert.equal(type, "abort");
    this.removeCount += 1;
    this.listeners.delete(listener);
  }

  abort() {
    this.aborted = true;
    for (const listener of [...this.listeners]) listener();
  }
}

test("delay removes its abort listener after timeout and abort completion", async () => {
  const timedSignal = new TrackedAbortSignal();
  await delay(0, timedSignal);
  assert.equal(timedSignal.listeners.size, 0);
  assert.equal(timedSignal.removeCount, 1);

  const abortedSignal = new TrackedAbortSignal();
  const pending = delay(60_000, abortedSignal);
  abortedSignal.abort();
  await pending;
  assert.equal(abortedSignal.listeners.size, 0);
  assert.equal(abortedSignal.removeCount, 1);
});

function jsonResponse(value = {}) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(value),
  };
}

function account() {
  const now = new Date().toISOString();
  return {
    id: "wx-runtime",
    channel: "weixin",
    name: "Runtime test",
    enabled: true,
    dmPolicy: "open",
    allowFrom: [],
    groupPolicy: "disabled",
    groupIds: [],
    groupAllowFrom: [],
    requireMention: true,
    toolNames: [],
    createdAt: now,
    updatedAt: now,
  };
}

function stateStore() {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-weixin-runtime-"));
  return new ChannelStateStore(path.join(dir, "state.json"));
}

test("runtime checkpoints cursor and suppresses duplicate inbound events", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    const endpoint = String(url);
    if (endpoint.includes("getupdates")) {
      const message = {
        message_id: 101,
        message_type: 1,
        from_user_id: "user-one",
        context_token: "context-one",
        item_list: [{ type: 1, text_item: { text: "hello" } }],
      };
      return jsonResponse({ ret: 0, msgs: [message, message], get_updates_buf: "cursor-next" });
    }
    return jsonResponse();
  };

  const controller = new globalThis.AbortController();
  const state = stateStore();
  const inbound = [];
  await new WeixinAdapter().start({
    account: account(),
    secret: { token: "secret", providerAccountId: "provider", baseUrl: "https://example.test" },
    signal: controller.signal,
    state,
    onInbound: async (envelope) => {
      inbound.push(envelope);
      controller.abort();
    },
    onStatus: () => undefined,
    log: () => undefined,
  });

  assert.equal(inbound.length, 1);
  assert.equal(inbound[0].text, "hello");
  assert.equal(state.getCursor("wx-runtime"), "cursor-next");
  assert.equal(state.getContextToken("wx-runtime", "user-one"), "context-one");
  assert.equal(state.isProcessed("wx-runtime", "101"), true);
});

test("long turns do not block polls or other peers and the durable cursor waits for outstanding work", async (t) => {
  const state = stateStore();
  const controller = new globalThis.AbortController();
  const slow = Promise.withResolvers();
  const messages = [1, 2].map((id) => ({
    message_id: id,
    from_user_id: "peer-" + id,
    message_type: 1,
    item_list: [{ type: 1, text_item: { text: "hello" } }],
  }));
  const polls = [],
    inbound = [];
  const guard = setTimeout(() => {
    slow.resolve();
    controller.abort();
  }, 3000);
  t.after(() => clearTimeout(guard));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).includes("getupdates")) return jsonResponse();
    polls.push(JSON.parse(init.body).get_updates_buf);
    if (polls.length === 1) return jsonResponse({ msgs: [messages[0]], get_updates_buf: "first" });
    if (polls.length === 2) return jsonResponse({ msgs: messages, get_updates_buf: "second" });
    if (polls.length === 3) slow.resolve();
    else controller.abort();
    return jsonResponse();
  });
  const order = [];
  await new WeixinAdapter().start({
    account: account(),
    secret: { token: "test", baseUrl: "https://example.test" },
    state,
    signal: controller.signal,
    onStatus: () => {},
    log: () => {},
    onInbound: async (envelope) => {
      inbound.push(envelope.id);
      if (envelope.id === "1") await slow.promise;
      order.push([envelope.id, state.getCursor("wx-runtime")]);
    },
  });
  assert.deepEqual(inbound, ["1", "2"]);
  assert.deepEqual(order, [
    ["2", ""],
    ["1", ""],
  ]);
  assert.deepEqual(polls, ["", "first", "second", "second"]);
  assert.equal(state.getCursor("wx-runtime"), "second");
  assert.ok(state.isProcessed("wx-runtime", "1") && state.isProcessed("wx-runtime", "2"));
});

test("only transient Weixin send failures retry, preserving chunk identity and spacing long replies", async (t) => {
  const bodies = [],
    delays = [];
  const adapter = new WeixinAdapter(async (ms) => delays.push(ms));
  const context = {
    account: account(),
    secret: { token: "test", baseUrl: "https://example.test" },
    peerId: "peer",
    text: "x".repeat(3700),
  };
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    bodies.push(JSON.parse(init.body).msg);
    if (bodies.length === 2) return new globalThis.Response("busy", { status: 503 });
    if (bodies.length === 3) throw new TypeError("offline");
    if (bodies.length === 5) return jsonResponse({ ret: 0, errcode: -14 });
    return jsonResponse({ ret: 0 });
  });
  await adapter.send(context);
  assert.deepEqual(delays, [1000, 1000, 2000]);
  assert.equal(bodies.length, 4);
  assert.notEqual(bodies[0].client_id, bodies[1].client_id);
  assert.deepEqual(bodies[1], bodies[2]);
  assert.deepEqual(bodies[2], bodies[3]);
  await assert.rejects(adapter.send({ ...context, text: "expired" }), /凭证已失效/);
  assert.equal(bodies.length, 5);
});

test("runtime isolates a failed inbound turn and checkpoints the following message", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const messages = [
    {
      message_id: 401,
      message_type: 1,
      from_user_id: "user-poison",
      item_list: [{ type: 1, text_item: { text: "poison" } }],
    },
    {
      message_id: 402,
      message_type: 1,
      from_user_id: "user-next",
      item_list: [{ type: 1, text_item: { text: "still delivered" } }],
    },
  ];
  globalThis.fetch = async (url) =>
    String(url).includes("getupdates")
      ? jsonResponse({ ret: 0, msgs: messages, get_updates_buf: "cursor-after-poison" })
      : jsonResponse();

  const controller = new globalThis.AbortController();
  const state = stateStore();
  const inbound = [];
  const logs = [];
  await new WeixinAdapter(async () => controller.abort()).start({
    account: account(),
    secret: { token: "secret", providerAccountId: "provider", baseUrl: "https://example.test" },
    signal: controller.signal,
    state,
    onInbound: async (envelope) => {
      inbound.push(envelope.id);
      if (envelope.id === "401") throw new Error("model rejected?token=sensitive-token");
      controller.abort();
    },
    onStatus: () => undefined,
    log: (message) => logs.push(message),
  });

  assert.deepEqual(inbound, ["401", "402"]);
  assert.equal(state.isProcessed("wx-runtime", "401"), true);
  assert.equal(state.isProcessed("wx-runtime", "402"), true);
  assert.equal(state.getCursor("wx-runtime"), "cursor-after-poison");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /微信入站消息处理失败.*401.*token=\[REDACTED\]/);
  assert.doesNotMatch(logs[0], /sensitive-token/);
});

test("runtime downloads Weixin media only through the private adapter capability", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const controller = new globalThis.AbortController();
  const configuredAccount = account();
  const secret = { token: "secret", providerAccountId: "provider", baseUrl: "https://example.test" };
  const adapter = new WeixinAdapter();
  let downloaded;
  globalThis.fetch = async (url) => {
    const endpoint = String(url);
    if (endpoint.includes("getupdates")) {
      return jsonResponse({
        ret: 0,
        msgs: [
          {
            message_id: 303,
            message_type: 1,
            from_user_id: "user-media",
            item_list: [
              {
                type: 2,
                image_item: { media: { full_url: "https://novac2c.cdn.weixin.qq.com/c2c/image" } },
              },
            ],
          },
        ],
        get_updates_buf: "cursor-media",
      });
    }
    if (endpoint.includes("novac2c.cdn.weixin.qq.com")) {
      return new globalThis.Response(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]), { status: 200 });
    }
    return jsonResponse();
  };
  await adapter.start({
    account: configuredAccount,
    secret,
    signal: controller.signal,
    state: stateStore(),
    onInbound: async (envelope) => {
      assert.deepEqual(envelope.attachments, [{ kind: "image" }]);
      assert.equal(JSON.stringify(envelope).includes("full_url"), false);
      downloaded = await adapter.downloadInbound({ account: configuredAccount, secret, envelope });
      controller.abort();
    },
    onStatus: () => undefined,
    log: () => undefined,
  });
  assert.equal(downloaded[0].kind, "image");
  assert.deepEqual(downloaded[0].data, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]));
});

test("runtime fails closed when Tencent reports a stale login token", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => (String(url).includes("getupdates") ? jsonResponse({ ret: -14 }) : jsonResponse());

  await assert.rejects(
    new WeixinAdapter().start({
      account: account(),
      secret: { token: "expired", providerAccountId: "provider", baseUrl: "https://example.test" },
      signal: new globalThis.AbortController().signal,
      state: stateStore(),
      onInbound: async () => undefined,
      onStatus: () => undefined,
      log: () => undefined,
    }),
    /凭证已失效/,
  );
});

for (const [label, body] of [
  ["Chinese message", { errcode: -14, errmsg: "微信登录凭证已失效，请重新扫码登录" }],
  ["English message", { errcode: -14, errmsg: "session expired" }],
  ["errcode alone", { errcode: -14 }],
  ["ret alone", { ret: -14 }],
]) {
  test("runtime stops after the first expired HTTP response: " + label, async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });
    const controller = new globalThis.AbortController();
    let polls = 0;
    globalThis.fetch = async (url) => {
      if (!String(url).includes("getupdates")) return jsonResponse();
      polls += 1;
      // A regression would retry forever; stop it so the assertion below fails instead of hanging.
      if (polls > 3) controller.abort();
      return new globalThis.Response(JSON.stringify(body), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    };

    await assert.rejects(
      new WeixinAdapter(async () => undefined).start({
        account: account(),
        secret: { token: "expired", providerAccountId: "provider", baseUrl: "https://example.test" },
        signal: controller.signal,
        state: stateStore(),
        onInbound: async () => undefined,
        onStatus: () => undefined,
        log: () => undefined,
      }),
      /凭证已失效/,
    );
    assert.equal(polls, 1);
  });
}

test("runtime reconnects after a transient long-poll disconnect", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let updateCalls = 0;
  globalThis.fetch = async (url) => {
    if (!String(url).includes("getupdates")) return jsonResponse();
    updateCalls += 1;
    if (updateCalls === 1) throw new Error("network offline");
    return jsonResponse({
      ret: 0,
      msgs: [
        {
          message_id: 202,
          message_type: 1,
          from_user_id: "user-two",
          item_list: [{ type: 1, text_item: { text: "back online" } }],
        },
      ],
      get_updates_buf: "cursor-reconnected",
    });
  };

  const controller = new globalThis.AbortController();
  const statuses = [];
  const adapter = new WeixinAdapter(async () => undefined);
  await adapter.start({
    account: account(),
    secret: { token: "secret", providerAccountId: "provider", baseUrl: "https://example.test" },
    signal: controller.signal,
    state: stateStore(),
    onInbound: async () => controller.abort(),
    onStatus: (status) => statuses.push(status),
    log: () => undefined,
  });

  assert.equal(updateCalls, 2);
  assert.equal(
    statuses.some((status) => status.state === "reconnecting" && status.retryCount === 1),
    true,
  );
});

test("QR confirmation returns a fresh credential for re-login", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    const endpoint = String(url);
    if (endpoint.includes("get_bot_qrcode")) {
      return jsonResponse({ qrcode: "opaque-login", qrcode_img_content: "https://weixin.qq.com/x/relogin" });
    }
    if (endpoint.includes("get_qrcode_status")) {
      return jsonResponse({
        status: "confirmed",
        bot_token: "fresh-token",
        ilink_bot_id: "Bot Account 42",
        ilink_user_id: "owner-42",
        baseurl: "https://redirect.example.test",
      });
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  const adapter = new WeixinAdapter();
  const started = await adapter.startLogin({ channel: "weixin", force: true, localTokens: ["stale-token"] });
  const confirmed = await adapter.pollLogin(started.sessionKey);

  assert.equal(started.phase, "qr");
  assert.equal(confirmed.event.phase, "confirmed");
  assert.equal(confirmed.event.accountId, "bot-account-42");
  assert.deepEqual(confirmed.credential, {
    token: "fresh-token",
    providerAccountId: "Bot Account 42",
    baseUrl: "https://redirect.example.test",
  });
  assert.deepEqual(confirmed.account, { ownerUserId: "owner-42" });
});

for (const burst of [false, true]) {
  test("Weixin admits fresh work past 16 turns while a slow peer pins the cursor, burst=" + burst, async (t) => {
    const state = stateStore(),
      controller = new globalThis.AbortController();
    const long = Promise.withResolvers();
    let polls = 0,
      active = 0,
      maximum = 0,
      blocked = false;
    const received = [];
    const message = (id) => ({
      message_id: id,
      from_user_id: "user-" + id,
      message_type: 1,
      item_list: [{ type: 1, text_item: { text: "ping" } }],
    });
    const guard = setTimeout(() => {
      blocked = true;
      long.resolve();
      controller.abort();
    }, 3000);
    t.after(() => clearTimeout(guard));
    t.mock.method(globalThis, "fetch", async (url) => {
      if (!String(url).includes("getupdates")) return jsonResponse();
      polls++;
      if (polls <= (burst ? 1 : 22)) {
        const msgs = burst ? Array.from({ length: 22 }, (_, i) => message(i + 1)) : [message(polls)];
        return jsonResponse({ msgs, get_updates_buf: "c" + polls });
      }
      long.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
      return jsonResponse();
    });
    const order = [];
    await new WeixinAdapter().start({
      state,
      account: account(),
      secret: { token: "mock", baseUrl: "https://example.test" },
      signal: controller.signal,
      onStatus: () => {},
      log: () => {},
      onInbound: async (envelope) => {
        maximum = Math.max(maximum, ++active);
        received.push(envelope.id);
        if (envelope.id === "1") await long.promise;
        else if (burst) await new Promise((resolve) => setImmediate(resolve));
        order.push([envelope.id, state.getCursor("wx-runtime")]);
        active--;
      },
    });
    assert.equal(blocked, false);
    assert.equal(received.length, 22);
    assert.ok(maximum <= 16);
    if (burst) assert.equal(maximum, 16);
    assert.ok(order.findIndex(([id]) => id === "17") < order.findIndex(([id]) => id === "1"));
    assert.ok(order.every(([, cursor]) => cursor === ""));
    assert.equal(state.getCursor("wx-runtime"), burst ? "c1" : "c22");
  });
}

test("Weixin media retries only the failed step, preserving the client ID, original context and spacing", async (t) => {
  const delays = [],
    tickets = [],
    uploads = [],
    messages = [];
  const adapter = new WeixinAdapter(async (ms) => delays.push(ms));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(init.signal);
    if (String(url).includes("getuploadurl")) {
      tickets.push(JSON.parse(init.body).filekey);
      if (tickets.length === 1) return new globalThis.Response("busy", { status: 503 });
      return jsonResponse({ upload_param: "signed" });
    }
    if (String(url).includes("/upload?")) {
      uploads.push(init.body);
      if (uploads.length === 1) throw new TypeError("connection reset");
      return new globalThis.Response("", { headers: { "x-encrypted-param": "download" } });
    }
    messages.push(JSON.parse(init.body).msg);
    if (messages.length === 2) return new globalThis.Response("busy", { status: 429 });
    return jsonResponse({ ret: 0 });
  });
  const file = { path: import.meta.filename, kind: "file", name: "fixture.txt" };
  const result = await adapter.send({
    account: account(),
    secret: { baseUrl: "https://example.test", token: "mock" },
    peerId: "peer",
    text: "reply",
    attachments: [file, file],
    contextToken: "original",
  });
  assert.equal(result.messageId, messages[3].client_id);
  assert.equal(tickets.length, 3);
  assert.equal(tickets[0], tickets[1]);
  assert.equal(uploads.length, 3);
  assert.deepEqual(uploads[0], uploads[1]);
  assert.equal(messages.length, 4);
  assert.deepEqual(messages[1], messages[2]);
  assert.notEqual(messages[1].client_id, messages[3].client_id);
  assert.ok(messages.every((m) => m.context_token === "original"));
  assert.deepEqual(delays, [1000, 1000, 1000, 1000, 1000]);
});
