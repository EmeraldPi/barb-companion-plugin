import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { createDispatcher } from "../src/dispatch.js";
import { createLedger, type PushLedger } from "../src/ledger.js";
import type { RelayClient } from "../src/relay-client.js";
import { registerRpcMethods, type GatewayRpcContext } from "../src/rpc.js";
import {
  matchesSessionPattern,
  validateExcludeSessionPatterns,
} from "../src/session-patterns.js";
import { createStore } from "../src/store.js";
import {
  onAgentEnd,
  type AgentEndContext,
  type AgentEndEvent,
} from "../src/triggers/agent-end.js";
import type { PushEvent, WatcherStatus } from "../src/types.js";
import type { RegisterRequest } from "../src/wire/v1.js";

// Independent verification probes for the plugin half of the notification
// filters. S1: reply eligibility (producer table at the end, raw model runs at
// dispatch). S2: plugin-settings session filters (wildcard contract, rule
// validation, legacy stored-preference handling and RPC invariants, dispatch).
// Not covered here: the Barb app (S3) and cross-version or live checks (S4).

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const POLLER = "agent:homelab:explicit:poller-1797700000123456789";
const MODEL_RUN =
  "agent:main:explicit:model-run-43a949b7-0485-4362-ad96-f00419520c71";
const INTERNAL_EFFECTS =
  "agent:main:internal-session-effects:40de9636-8d18-41c9-824a-d6c50bc2e7f9-061af19b45feb887";
const WATCHER: WatcherStatus = {
  approvals: "live",
  pairing: "subscribed",
  questions: "live",
  pairingRevocationCheck: true,
};

const roots: string[] = [];
const ledgers: PushLedger[] = [];

afterEach(async () => {
  await Promise.all(ledgers.splice(0).map((ledger) => ledger.close()));
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

// S2 contract: full key, case-sensitive UTF-8, `*` matches zero or more bytes
// (colons included), every other character is literal. The Barb app previews
// with its own copy of this matcher, so keep these vectors in step with the
// app's filter tests.
const MATCH_VECTORS: Array<[string, string, boolean]> = [
  ["agent:*", "agent:main:session-1", true],
  ["agent:*", "agent:", true],
  ["agent:*", "agent", false],
  ["agent:*", "xagent:main", false],
  ["agent:*", "agent:*abc", true],
  ["agent:*abc", "agent:abc", true],
  ["agent:*abc", "agent:xabc", true],
  ["agent:*abc", "agent:main:abc", true],
  ["agent:*abc", "agent:abcabc", true],
  ["agent:*abc", "agent:abcd", false],
  ["agent:*abc", "agent:ab", false],
  ["agent:*abc", "agent:", false],
  ["agent:*abc", "agent:abc:", false],
  ["agent:*abc", "agentabc", false],
  ["agent:*abc", "agent:main:session-1", false],
  ["*", "", true],
  ["*", "agent:main:session-1", true],
  ["**", "x", true],
  ["a**b", "ab", true],
  ["a*b*c", "aXbYc", true],
  ["a*b*c", "acb", false],
  ["*a*a*b", "aaab", true],
  ["a*aab", "aaaab", true],
  ["Agent:*", "agent:x", false],
  ["agent:main:*", "agent:main:", true],
  ["agent:main:*", "agent:main", false],
  ["a.c", "abc", false],
  ["a+", "a", false],
  ["[ab]", "a", false],
  ["a?c", "abc", false],
  ["^a$", "a", false],
  ["a|b", "a", false],
  ["\\*", "\\anything", true],
  ["\\*", "*", false],
  ["a*b", "a*b", true],
  ["agent:*\u{e9}", "agent:caf\u{e9}", true],
  ["\u{e9}", "e\u{301}", false],
  ["\u{1F600}*", "\u{1F600}x", true],
  ["*\u{1F600}", "x\u{1F600}", true],
  ["agent:*:explicit:poller-*", POLLER, true],
  ["agent:*:explicit:poller-*", "agent:a:b:explicit:poller-1", true],
  ["agent:*:explicit:poller-*", "agent:explicit:poller-1", false],
  ["agent:*:explicit:poller-*", MODEL_RUN, false],
];

describe("session exclusion wildcard contract", () => {
  it.each(MATCH_VECTORS)(
    "pattern %j against %j is %s",
    (pattern, sessionKey, expected) => {
      expect(matchesSessionPattern(pattern, sessionKey)).toBe(expected);
    },
  );
});

describe("session exclusion rule validation limits", () => {
  it.each([
    ["ASCII", "a".repeat(256), "a".repeat(257)],
    ["2-byte", "\u{e9}".repeat(128), `${"\u{e9}".repeat(128)}a`],
    ["3-byte", `${"\u{20ac}".repeat(85)}a`, `${"\u{20ac}".repeat(85)}ab`],
    ["4-byte", "\u{1F600}".repeat(64), `${"\u{1F600}".repeat(64)}a`],
  ])(
    "counts the 256-byte limit in UTF-8 bytes after trimming (%s)",
    (_name, atLimit, overLimit) => {
      expect(validateExcludeSessionPatterns([atLimit])).toEqual([atLimit]);
      expect(validateExcludeSessionPatterns([`  ${atLimit}  `]))
        .toEqual([atLimit]);
      expect(validateExcludeSessionPatterns([overLimit])).toBeUndefined();
    },
  );

  it.each([
    ["NUL", 0x00],
    ["tab", 0x09],
    ["newline", 0x0a],
    ["unit separator", 0x1f],
    ["DEL", 0x7f],
  ])("rejects %s at either edge or inside a rule", (_name, code) => {
    const control = String.fromCharCode(code);
    for (const rule of [control, `${control}a`, `a${control}`, `a${control}b`]) {
      expect(validateExcludeSessionPatterns([rule])).toBeUndefined();
    }
  });

  it("trims only ASCII spaces and keeps distinct byte spellings", () => {
    expect(validateExcludeSessionPatterns(["\u{a0}", "\u0085", "  a b  "]))
      .toEqual(["\u{a0}", "\u0085", "a b"]);
    expect(validateExcludeSessionPatterns(["e\u{301}", "\u{e9}"]))
      .toEqual(["e\u{301}", "\u{e9}"]);
  });

  it("accepts 32 rules and rejects 33, duplicates after trimming and non-lists", () => {
    const rules = Array.from({ length: 33 }, (_, index) => `r${index}`);
    expect(validateExcludeSessionPatterns(rules.slice(0, 32)))
      .toEqual(rules.slice(0, 32));
    expect(validateExcludeSessionPatterns(rules)).toBeUndefined();
    expect(validateExcludeSessionPatterns([])).toEqual([]);
    expect(validateExcludeSessionPatterns(["z*", "a*"])).toEqual(["z*", "a*"]);
    expect(validateExcludeSessionPatterns(["a", "A"])).toEqual(["a", "A"]);
    expect(validateExcludeSessionPatterns(["a", " a "])).toBeUndefined();
    for (const value of ["a", null, undefined, {}, 1, [1], [null], [["a"]], ["a", 1]]) {
      expect(validateExcludeSessionPatterns(value)).toBeUndefined();
    }
  });
});

function registerOnRelay(request: RegisterRequest) {
  return Promise.resolve({
    status: 200,
    body: {
      ok: true,
      sendKey: request.token.toLowerCase().padEnd(64, "s").slice(0, 64),
    },
  });
}

function registration(token: string, suffix: string) {
  return {
    clientRegistrationId: `registration-${suffix}-0123456789`,
    alert: {
      token,
      environment: "production" as const,
      topic: "com.emeraldpi.barb",
    },
  };
}

async function rpcHarness(
  seed?: unknown,
  filters: {
    includeBackgroundSessions?: boolean;
    excludeSessionPatterns?: string[];
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "barb-exclusions-rpc-"));
  roots.push(root);
  const stateDir = join(root, "state");
  const prefsPath = join(stateDir, "barb-companion", "prefs.json");
  if (seed !== undefined) {
    await mkdir(join(stateDir, "barb-companion"), { recursive: true, mode: 0o700 });
    await writeFile(prefsPath, `${JSON.stringify(seed, null, 2)}\n`, { mode: 0o600 });
  }
  const openStore = () =>
    createStore({
      stateDir,
      resolveSdkStateDir: () => undefined,
      registerWithRelay: registerOnRelay,
    });
  const store = await openStore();
  const handlers = new Map<
    string,
    (context: GatewayRpcContext) => void | Promise<void>
  >();
  registerRpcMethods(
    {
      registerGatewayMethod: (name, handler) => {
        handlers.set(name, handler);
      },
    },
    {
      getRuntime: () => ({
        store,
        dispatcher: { testAlert: async () => ({ ok: true, apnsStatus: 200 }) },
        watcher: { status: () => WATCHER },
      }),
      getConfig: () =>
        parseConfig({
          push: {
            relayUrl: "https://relay.example.test",
            ...(filters.includeBackgroundSessions === undefined
              ? {}
              : { includeBackgroundSessions: filters.includeBackgroundSessions }),
            ...(filters.excludeSessionPatterns === undefined
              ? {}
              : { excludeSessionPatterns: filters.excludeSessionPatterns }),
          },
        }),
      getConversationAccess: () => true,
      getHealthStatus: async () => ({ reachable: true, contractOk: true }),
      getRelayLastError: () => undefined,
      logger: { error: () => undefined, warn: () => undefined },
    },
  );
  async function call(method: string, params: unknown = {}, deviceId = "dev") {
    const handler = handlers.get(method);
    if (handler === undefined) throw new Error(`missing method ${method}`);
    let response:
      | { ok: boolean; payload?: unknown; error?: { code: string; message: string } }
      | undefined;
    await handler({
      params,
      client: { connect: { device: { id: deviceId } } },
      respond: (ok, payload, error) => {
        response = { ok, payload, error };
      },
    });
    return response!;
  }
  return { store, openStore, call, prefsPath };
}

describe("excludeSessionPatterns persistence and RPC invariants", () => {
  it("reports effective settings for a legacy prefs.json without rewriting it and leaves other records alone", async () => {
    const legacy = {
      dev: {
        paused: true,
        pausedUntil: "2099-01-01T00:00:00.000Z",
        events: { replies: false, approvals: true, pairing: true, liveActivity: false },
        includeBackground: true,
        excludeSessionPatterns: ["agent:legacy:stored-*"],
        sessions: {
          "agent:main:s1": { muted: true, until: "2099-01-01T00:00:00.000Z" },
          "agent:main:s2": { muted: true },
        },
      },
      other: {
        paused: false,
        pausedUntil: null,
        events: { replies: true, approvals: false, pairing: true, questions: true, liveActivity: true },
        includeBackground: false,
        sessions: {},
      },
    };
    const h = await rpcHarness(legacy, {
      includeBackgroundSessions: false,
      excludeSessionPatterns: ["agent:config:effective-*"],
    });
    const before = await readFile(h.prefsPath, "utf8");
    // Stored legacy filter values are preserved on disk but no longer a
    // policy: get reports the effective plugin settings instead.
    const expected = {
      paused: true,
      pausedUntil: "2099-01-01T00:00:00.000Z",
      events: { replies: false, approvals: true, pairing: true, questions: true, liveActivity: false },
      includeBackground: false,
      excludeSessionPatterns: ["agent:config:effective-*"],
      sessions: legacy.dev.sessions,
    };
    expect((await h.call("barb.prefs.get")).payload).toEqual(expected);
    expect(await readFile(h.prefsPath, "utf8")).toBe(before);

    const rejected = await h.call("barb.prefs.patch", {
      excludeSessionPatterns: ["agent:*:explicit:poller-*"],
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toEqual({
      code: "INVALID_REQUEST",
      message: "session filters are configured in plugin settings",
    });
    expect(await readFile(h.prefsPath, "utf8")).toBe(before);
    const stored = JSON.parse(await readFile(h.prefsPath, "utf8")) as Record<string, unknown>;
    expect(stored.other).toEqual(legacy.other);
    // The stored record itself is untouched, legacy fields included.
    expect(stored.dev).toEqual(legacy.dev);
  });

  it.each([
    ["events", { events: { replies: false } }],
    ["sessions", { sessions: { "agent:x:y": { muted: true } } }],
    ["paused", { paused: true }],
    ["pausedUntil", { pausedUntil: "2099-01-01T00:00:00.000Z" }],
    ["nothing", {}],
  ])("keeps the effective filters when %s is patched alone", async (_name, patch) => {
    const rules = ["agent:*:explicit:poller-*", "agent:main:s1"];
    const h = await rpcHarness(undefined, {
      includeBackgroundSessions: true,
      excludeSessionPatterns: rules,
    });
    expect((await h.call("barb.prefs.patch", patch)).payload)
      .toMatchObject({
        includeBackground: true,
        excludeSessionPatterns: rules,
      });
    expect((await h.call("barb.prefs.get")).payload)
      .toMatchObject({
        includeBackground: true,
        excludeSessionPatterns: rules,
      });
  });

  it("rejects list patches and keeps effective filters in patch responses", async () => {
    const rules = ["agent:config:keep-*"];
    const h = await rpcHarness(undefined, {
      includeBackgroundSessions: true,
      excludeSessionPatterns: rules,
    });
    const others = (
      await h.call("barb.prefs.patch", {
        paused: true,
        events: { replies: false },
        sessions: { "agent:x:y": { muted: true } },
      })
    ).payload as Record<string, unknown>;
    expect(others).toMatchObject({
      includeBackground: true,
      excludeSessionPatterns: rules,
    });
    for (const list of [["z*", "a*"], []] as string[][]) {
      const rejected = await h.call("barb.prefs.patch", {
        excludeSessionPatterns: list,
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.error).toEqual({
        code: "INVALID_REQUEST",
        message: "session filters are configured in plugin settings",
      });
    }
    expect((await h.call("barb.prefs.get")).payload).toMatchObject({
      paused: true,
      events: { replies: false },
      sessions: { "agent:x:y": { muted: true } },
      includeBackground: true,
      excludeSessionPatterns: rules,
    });
  });

  it("leaves prefs.json byte-identical after every rejected patch, mixed valid and invalid fields included", async () => {
    const h = await rpcHarness(
      {
        dev: {
          paused: false,
          pausedUntil: null,
          events: { replies: true, approvals: true, pairing: true, questions: true, liveActivity: true },
          includeBackground: true,
          excludeSessionPatterns: ["keep-*"],
          sessions: {},
        },
      },
      {
        includeBackgroundSessions: true,
        excludeSessionPatterns: ["agent:config:effective-*"],
      },
    );
    const before = await readFile(h.prefsPath, "utf8");
    const invalid: unknown[] = [
      { excludeSessionPatterns: Array.from({ length: 33 }, (_, index) => `r${index}`) },
      { excludeSessionPatterns: [""] },
      { excludeSessionPatterns: ["a", " a "] },
      { excludeSessionPatterns: ["a\u001fb"] },
      { excludeSessionPatterns: ["\u{e9}".repeat(129)] },
      { excludeSessionPatterns: "agent:*" },
      { excludeSessionPatterns: null },
      { includeBackground: false, excludeSessionPatterns: [""] },
      { includeBackground: "no", excludeSessionPatterns: ["a*"] },
      { excludeSessionPatterns: ["a*"], deviceId: "other-device" },
    ];
    for (const params of invalid) {
      const rejected = await h.call("barb.prefs.patch", params);
      expect(rejected.ok).toBe(false);
      expect(rejected.error).toEqual({
        code: "INVALID_REQUEST",
        message: "session filters are configured in plugin settings",
      });
      expect(await readFile(h.prefsPath, "utf8")).toBe(before);
    }
    // Stored legacy values stay on disk untouched; get reports the
    // effective plugin-settings values instead.
    expect((await h.call("barb.prefs.get")).payload).toMatchObject({
      includeBackground: true,
      excludeSessionPatterns: ["agent:config:effective-*"],
    });

    const fresh = await rpcHarness();
    const freshBefore = await readFile(fresh.prefsPath, "utf8");
    expect((await fresh.call("barb.prefs.patch", { excludeSessionPatterns: [""] })).ok)
      .toBe(false);
    expect(await readFile(fresh.prefsPath, "utf8")).toBe(freshBefore);
  });

  it("applies the same plugin-settings filters to every device through registration changes", async () => {
    const rules = ["agent:config:every-device-*"];
    const h = await rpcHarness(undefined, {
      includeBackgroundSessions: true,
      excludeSessionPatterns: rules,
    });
    const [tokenA, tokenB, tokenC] = ["a", "b", "c"].map((c) => c.repeat(64));
    await h.store.registerTarget("dev-a", registration(tokenA, "a1"));
    await h.store.registerTarget("dev-b", registration(tokenB, "b1"));
    const effectiveOf = async (id: string) =>
      (await h.call("barb.prefs.get", {}, id)).payload as {
        includeBackground: boolean;
        excludeSessionPatterns: string[];
      };
    for (const id of ["dev-a", "dev-b", "dev-c"]) {
      expect(await effectiveOf(id)).toMatchObject({
        includeBackground: true,
        excludeSessionPatterns: rules,
      });
    }

    await h.store.registerTarget("dev-a", registration(tokenC, "a2"));
    expect(await effectiveOf("dev-a")).toMatchObject({
      excludeSessionPatterns: rules,
    });

    await h.store.registerTarget("dev-b", registration(tokenC, "b2"));
    expect(await effectiveOf("dev-a")).toMatchObject({
      excludeSessionPatterns: rules,
    });
    expect(await effectiveOf("dev-b")).toMatchObject({
      excludeSessionPatterns: rules,
    });

    expect((await h.call("barb.push.unregister", {}, "dev-b")).payload)
      .toEqual({ ok: true, removed: true });
    // Unregistering removes the stored record, never the gateway-wide
    // effective filters: a later get still reports plugin settings.
    expect(await effectiveOf("dev-b")).toMatchObject({
      includeBackground: true,
      excludeSessionPatterns: rules,
    });
  });

  it("loses no preference when two store instances patch one device concurrently", async () => {
    const h = await rpcHarness();
    const second = await h.openStore();
    await Promise.all(
      Array.from({ length: 10 }, (_, index) => [
        h.call("barb.prefs.patch", { sessions: { [`k${index}`]: { muted: true } } }),
        second.patchPrefs("dev", { sessions: { [`m${index}`]: { muted: true } } }),
      ]).flat(),
    );
    const final = await h.store.getPrefs("dev");
    expect(Object.keys(final.sessions)).toHaveLength(20);
    expect(await second.getPrefs("dev")).toEqual(final);
    expect((await h.call("barb.prefs.get")).payload).toMatchObject({
      excludeSessionPatterns: [],
      includeBackground: false,
      sessions: final.sessions,
    });
  });
});

describe("excludeSessionPatterns at dispatch", () => {
  it("silences a matching reply on every device, never other events, and always silences internal-only sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "barb-exclusions-dispatch-"));
    roots.push(root);
    const sends: Array<Parameters<RelayClient["send"]>[0]> = [];
    const store = await createStore({
      stateDir: root,
      resolveSdkStateDir: () => undefined,
      registerWithRelay: registerOnRelay,
      now: () => new Date("2026-12-04T11:00:00.000Z"),
    });
    const ledger = await createLedger(store, { now: () => NOW });
    ledgers.push(ledger);
    let currentConfig = parseConfig({
      push: { relayUrl: "https://relay.example.com" },
    });
    const setFilters = (includeBackgroundSessions: boolean, patterns: string[]) => {
      currentConfig = parseConfig({
        push: {
          relayUrl: "https://relay.example.com",
          includeBackgroundSessions,
          excludeSessionPatterns: patterns,
        },
      });
    };
    const dispatcher = createDispatcher({
      store,
      ledger,
      relay: {
        register: registerOnRelay,
        send: async (request) => {
          sends.push(request);
          return { status: 200, body: { ok: true, apnsStatus: 200 } };
        },
      },
      config: () => currentConfig,
      getPrefs: (deviceId) => store.getPrefs(deviceId),
      watcher: { isPending: async () => true },
      now: () => NOW,
    });
    const tokenA = "a".repeat(64);
    await store.registerTarget("device-a", registration(tokenA, "a1"));
    await store.registerTarget("device-b", registration("b".repeat(64), "b1"));

    let sequence = 0;
    async function reachedBy(make: (eventId: string) => PushEvent): Promise<string[]> {
      sequence += 1;
      await dispatcher.notify(make(`event-${sequence}`));
      await dispatcher.waitForRetries();
      return sends.splice(0).map((send) => (send.token === tokenA ? "A" : "B")).sort();
    }
    const reply = (sessionKey: string) => (eventId: string): PushEvent => ({
      type: "reply",
      eventId,
      createdAtMs: NOW,
      sessionKey,
      agentId: "homelab",
      agentName: "Homelab",
      preview: "Verdict: APPROVE WITH CHANGES",
    });
    const approval = (sessionKey: string) => (eventId: string): PushEvent => ({
      type: "approval",
      eventId,
      approvalId: eventId,
      createdAtMs: NOW,
      expiresAtMs: NOW + 60_000,
      sessionKey,
    });
    const question = (sessionKey: string) => (eventId: string): PushEvent => ({
      type: "question",
      eventId,
      questionId: eventId,
      createdAtMs: NOW,
      expiresAtMs: NOW + 60_000,
      sessionKey,
    });
    const pairing = (eventId: string): PushEvent => ({
      type: "pairing",
      eventId,
      requestId: eventId,
      deviceId: "new-device",
      createdAtMs: NOW,
      silent: false,
    });

    // No built-in poller rule: the same key notifies everyone until the
    // plugin settings exclude it.
    expect(await reachedBy(reply(POLLER))).toEqual(["A", "B"]);

    // Gateway-wide: the exclusion silences the reply on every device.
    setFilters(true, ["agent:*:explicit:poller-*"]);
    expect(await reachedBy(reply(POLLER))).toEqual([]);
    // Raw model runs and hidden internal-effects sessions stay suppressed
    // even with background sessions on: there is no switch for them.
    expect(await reachedBy(reply(MODEL_RUN))).toEqual([]);
    expect(await reachedBy(reply(INTERNAL_EFFECTS))).toEqual([]);
    expect(await reachedBy(approval(POLLER))).toEqual(["A", "B"]);
    expect(await reachedBy(question(POLLER))).toEqual(["A", "B"]);
    expect(await reachedBy(pairing)).toEqual(["A", "B"]);

    setFilters(true, ["agent:*abc"]);
    expect(await reachedBy(reply("agent:main:session-1"))).toEqual(["A", "B"]);
    expect(await reachedBy(reply("agent:xabc"))).toEqual([]);
    expect(await reachedBy(reply("agent:abc"))).toEqual([]);

    // Background sessions follow the same plugin setting on every device.
    setFilters(false, []);
    expect(await reachedBy(reply("agent:main:cron:daily"))).toEqual([]);
    setFilters(true, []);
    expect(await reachedBy(reply("agent:main:cron:daily"))).toEqual(["A", "B"]);

    setFilters(true, []);
    expect(await reachedBy(reply(POLLER))).toEqual(["A", "B"]);
  });
});

// S1: what the reply producer emits. It applies no per-device exclusions; it
// only drops output that can never be a chat delivery or is not a final answer.
const RUN_UUID = "43a949b7-0485-4362-ad96-f00419520c71";

function assistant(content: unknown, extra: Record<string, unknown> = {}) {
  return { role: "assistant", stopReason: "stop", content, ...extra };
}

// [name, context overrides, event, expected preview (undefined: no reply event)]
const PRODUCER_CASES: Array<
  [string, Partial<AgentEndContext>, AgentEndEvent, string | undefined]
> = [
  ["ordinary final reply", {}, { success: true, messages: [assistant("Ready")] }, "Ready"],
  ["raw model run", { sessionKey: MODEL_RUN }, { messages: [assistant("x")] }, undefined],
  [
    "raw model run in an internal session-effects session",
    { sessionKey: INTERNAL_EFFECTS },
    { messages: [assistant("x")] },
    undefined,
  ],
  [
    "incognito internal session-effects key",
    {
      sessionKey:
        "agent:homelab:internal-session-effects:incognito-run-061af19b45feb887",
    },
    { messages: [assistant("x")] },
    undefined,
  ],
  [
    "raw model run with an upper-case UUID",
    { sessionKey: `agent:main:explicit:model-run-${RUN_UUID.toUpperCase()}` },
    { messages: [assistant("x")] },
    undefined,
  ],
  [
    "model-run key with a version-5 UUID",
    { sessionKey: `agent:main:explicit:model-run-${RUN_UUID.replace("-4362-", "-5362-")}` },
    { messages: [assistant("x")] },
    "x",
  ],
  [
    "model-run key with a suffix",
    { sessionKey: `${MODEL_RUN}:x` },
    { messages: [assistant("x")] },
    "x",
  ],
  [
    "model-run key outside the explicit namespace",
    { sessionKey: `agent:main:model-run-${RUN_UUID}` },
    { messages: [assistant("x")] },
    "x",
  ],
  [
    "model-run key with a prefix before agent",
    { sessionKey: `x${MODEL_RUN}` },
    { messages: [assistant("x")] },
    "x",
  ],
  [
    "model-run key with a non-RFC-4122 UUID variant",
    { sessionKey: `agent:main:explicit:model-run-${RUN_UUID.replace("-ad96-", "-cd96-")}` },
    { messages: [assistant("x")] },
    "x",
  ],
  [
    "poller session has no built-in rule",
    { sessionKey: POLLER },
    { messages: [assistant("Verdict: APPROVE WITH CHANGES")] },
    "Verdict: APPROVE WITH CHANGES",
  ],
  [
    "inter_session input provenance does not prove internal-only output",
    {},
    {
      messages: [
        { role: "user", content: "r", provenance: { kind: "inter_session" } },
        assistant("Done"),
      ],
    },
    "Done",
  ],
  [
    "internal_system input provenance does not prove internal-only output",
    {},
    {
      messages: [
        { role: "user", content: "r", provenance: { kind: "internal_system" } },
        assistant("Done"),
      ],
    },
    "Done",
  ],
  [
    "stale answer before a new user turn",
    {},
    { messages: [assistant("Old"), { role: "user", content: "Continue" }] },
    undefined,
  ],
  ["reasoning only", {}, { messages: [assistant([{ type: "thinking", thinking: "p" }])] }, undefined],
  ["commentary phase", {}, { messages: [assistant("Checking", { phase: "commentary" })] }, undefined],
  [
    "tool-use stop reason on the message",
    {},
    { messages: [assistant("Checking", { stopReason: "toolUse" })] },
    undefined,
  ],
  [
    "tool-use stop reason on the event",
    {},
    { stopReason: "toolUse", messages: [assistant("Done")] },
    undefined,
  ],
  [
    "tool-use stop reason on the message is not rescued by a final phase",
    {},
    { messages: [assistant("Checking", { stopReason: "toolUse", phase: "final_answer" })] },
    undefined,
  ],
  [
    "text mixed with a tool call",
    {},
    { messages: [assistant([{ type: "text", text: "Checking" }, { type: "toolCall" }])] },
    undefined,
  ],
  [
    "answer from another run",
    { runId: "r1" },
    { messages: [assistant("Done", { __openclaw: { runId: "r0" } })] },
    undefined,
  ],
  [
    "answer from the same run",
    { runId: "r1" },
    { messages: [assistant("Done", { __openclaw: { runId: "r1" } })] },
    "Done",
  ],
  ["silent control reply", {}, { messages: [assistant("NO_REPLY")] }, undefined],
  ["missing session key", { sessionKey: undefined }, { messages: [assistant("Done")] }, undefined],
  ["blank session key", { sessionKey: "   " }, { messages: [assistant("Done")] }, undefined],
  ["unsuccessful run", {}, { success: false, messages: [assistant("Done")] }, undefined],
  ["reported error", {}, { error: "boom", messages: [assistant("Done")] }, undefined],
  ["aborted run", {}, { stopReason: "aborted", messages: [assistant("Done")] }, undefined],
  [
    "commentary blocks are skipped and the final block is kept",
    {},
    {
      messages: [
        assistant([
          { type: "text", phase: "commentary", text: "interim" },
          { type: "text", text: "Final **text**" },
        ]),
      ],
    },
    "Final text",
  ],
  [
    "final_answer phase without a stop reason",
    {},
    { messages: [assistant("Ready", { phase: "final_answer", stopReason: undefined })] },
    "Ready",
  ],
  [
    "unmarked text without a stop reason or phase",
    {},
    { messages: [assistant("Ready", { stopReason: undefined })] },
    undefined,
  ],
  [
    "cron trigger is left to the dispatch gate",
    { sessionKey: "agent:main:cron:daily", trigger: "cron" },
    { messages: [assistant("Report")] },
    "Report",
  ],
  ["absent trigger keeps the reply eligible", { trigger: undefined }, { messages: [assistant("Ready")] }, "Ready"],
];

describe("S1 reply producer eligibility", () => {
  it.each(PRODUCER_CASES)("%s", async (_name, overrides, event, preview) => {
    const notified: PushEvent[] = [];
    await onAgentEnd(
      {
        runId: "ctx-run",
        sessionKey: "agent:main:session-1",
        trigger: "user",
        agents: [],
        ...overrides,
      },
      event,
      async (pushEvent) => {
        notified.push(pushEvent);
      },
    );
    if (preview === undefined) {
      expect(notified).toEqual([]);
    } else {
      expect(notified).toMatchObject([{ type: "reply", preview }]);
    }
  });
});
