import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { createDispatcher } from "../src/dispatch.js";
import { createBarbCompanionPlugin } from "../src/index.js";
import { createLedger, type PushLedger } from "../src/ledger.js";
import { createRelayClient, type RelayClient } from "../src/relay-client.js";
import {
  MAX_EXCLUDE_SESSION_PATTERNS,
  matchesSessionPattern,
  validateExcludeSessionPatterns,
} from "../src/session-patterns.js";
import { createStore } from "../src/store.js";
import type { PushEvent } from "../src/types.js";

// Independent verifier probes. S2: plugin settings alone filter replies for
// every device. S4: persistence and matching parity. Stored per-device filter
// values are seeded opposite to the plugin settings, so any leak shows up as a
// wrong recipient set.

const RELAY = "https://relay.example.test";
const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const CHAT = "agent:main:main";
const POLLER = "agent:homelab:explicit:poller-1797700000123456789";
const REVIEW = "agent:homelab:explicit:review-12";
const CRON = "agent:main:cron:nightly-digest";
const SUBAGENT = "agent:main:subagent:7f3a";
const MUTED = "agent:main:muted-1";
const MODEL_RUN =
  "agent:main:explicit:model-run-43a949b7-0485-4362-ad96-f00419520c71";
const TOKENS: Record<string, string> = {
  ["a".repeat(64)]: "phone-1",
  ["b".repeat(64)]: "ipad-1",
};
const BOTH = ["ipad-1", "phone-1"];
const IPAD = ["ipad-1"];
const NONE: string[] = [];
const EVENTS = {
  replies: true,
  approvals: true,
  pairing: true,
  questions: true,
  liveActivity: true,
};
const legacy = (overrides: Record<string, unknown>) => ({
  paused: false,
  pausedUntil: null,
  events: { ...EVENTS },
  includeBackground: false,
  excludeSessionPatterns: [],
  sessions: {},
  ...overrides,
});
// What a pre-change plugin could have written. If any of it still filtered, the
// chat would vanish on the phone and every reply would vanish on the iPad.
const SEED = {
  "phone-1": legacy({
    excludeSessionPatterns: [CHAT],
    sessions: { [MUTED]: { muted: true } },
  }),
  "ipad-1": legacy({ includeBackground: true, excludeSessionPatterns: ["agent:*"] }),
};

type RpcCall = {
  params: unknown;
  client: { connect: { device: { id: string } } } | null;
  respond: (
    ok: boolean,
    payload?: unknown,
    error?: { code: string; message: string },
  ) => void;
};
type RpcResult = {
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string };
};

class IdleGatewayClient {
  start(): void {
    // The watcher stays idle: these probes only use agent_end and RPC.
  }
  async stopAndWait(): Promise<void> {
    // Nothing to stop.
  }
  async request(method: string): Promise<unknown> {
    if (method === "exec.approval.list") return [];
    if (method === "device.pair.list") return { pending: [], paired: [] };
    throw new Error(`unexpected gateway request: ${method}`);
  }
}

const directories: string[] = [];
const ledgers: PushLedger[] = [];
const stops: Array<() => Promise<void>> = [];
let counter = 0;

afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
  await Promise.all(ledgers.splice(0).map((ledger) => ledger.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function scratchDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "barb-verify-filters-"));
  directories.push(directory);
  return directory;
}

// The real plugin entry: register(), service.start(), the agent_end hook and
// the registered RPC methods, with a fake relay that records every send.
async function boot(stateDir: string, push: Record<string, unknown>) {
  const sent: Array<{ token: string }> = [];
  const methods = new Map<string, (call: RpcCall) => void | Promise<void>>();
  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  let service: { start(): Promise<void>; stop(): Promise<void> } | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/register")) {
      return new Response(JSON.stringify({ ok: true, sendKey: "relay-key" }), { status: 200 });
    }
    if (url.endsWith("/v1/send")) {
      sent.push(JSON.parse(String(init?.body)) as { token: string });
      return new Response(JSON.stringify({ ok: true, apnsStatus: 200 }), { status: 200 });
    }
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({ ok: true, contract: ["v1"], version: "test" }), {
        status: 200,
      });
    }
    throw new Error(`unexpected relay route: ${url}`);
  };
  const plugin = createBarbCompanionPlugin({
    createStore: (options) => createStore({ ...options, stateDir }),
    createRelayClient: (options) => createRelayClient({ ...options, fetch: fetcher }),
    cliIo: { write: () => undefined },
  });
  const agents = { list: [{ id: "main", identity: { name: "Main agent" } }] };
  const idle = () => new IdleGatewayClient();
  plugin.register({
    id: "barb-companion",
    config: { gateway: { port: 18_789 }, agents },
    pluginConfig: { push: { relayUrl: RELAY, mode: "rich", ...push } },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    runtime: {
      config: {
        current: () => ({
          agents,
          plugins: {
            entries: { "barb-companion": { hooks: { allowConversationAccess: true } } },
          },
        }),
      },
    },
    registerGatewayMethod: (name: string, handler: (call: RpcCall) => void | Promise<void>) => {
      methods.set(name, handler);
    },
    registerService: (value: { start(): Promise<void>; stop(): Promise<void> }) => {
      service = value;
    },
    registerCli: () => undefined,
    registerCommand: () => undefined,
    on: (name: string, handler: (event: unknown, context: unknown) => Promise<void>) => {
      hooks.set(name, handler);
    },
    createPairingClient: idle,
    createApprovalsClient: idle,
    createQuestionsClient: idle,
  } as never);
  await service!.start();
  stops.push(() => service!.stop());

  const call = (name: string, params: unknown, deviceId = "phone-1") =>
    new Promise<RpcResult>((resolve, reject) => {
      Promise.resolve(
        methods.get(name)!({
          params,
          client: { connect: { device: { id: deviceId } } },
          respond: (ok, payload, error) => resolve({ ok, payload, error }),
        }),
      ).catch(reject);
    });
  // One agent_end for a final assistant reply; returns the devices pushed to.
  const replyTo = async (
    sessionKey: string,
    options: { runId?: string; trigger?: string } = {},
  ): Promise<string[]> => {
    const runId = options.runId ?? `run-${(counter += 1)}`;
    const before = sent.length;
    await hooks.get("agent_end")!(
      {
        runId,
        success: true,
        messages: [
          { role: "assistant", stopReason: "stop", content: "The reply is ready.", id: `m-${runId}` },
        ],
      },
      {
        runId,
        sessionKey,
        sessionId: runId,
        ...(options.trigger === undefined ? {} : { trigger: options.trigger }),
      },
    );
    return sent
      .slice(before)
      .map((request) => TOKENS[request.token] ?? "?")
      .sort();
  };
  return { call, replyTo, stop: () => service!.stop() };
}

describe("plugin-settings reply filters (verifier probes)", () => {
  it("S2: plugin settings alone decide replies for every device; stored per-device values never filter; mutes stay per device; legacy patches are rejected atomically", async () => {
    const stateDir = await scratchDir();
    await mkdir(join(stateDir, "barb-companion"), { recursive: true, mode: 0o700 });
    const prefsPath = join(stateDir, "barb-companion", "prefs.json");
    const seedText = `${JSON.stringify(SEED, null, 2)}\n`;
    await writeFile(prefsPath, seedText, { mode: 0o600 });

    const a = await boot(stateDir, {
      includeBackgroundSessions: true,
      excludeSessionPatterns: ["agent:*:explicit:poller-*"],
    });
    for (const [id, character] of [["phone-1", "a"], ["ipad-1", "b"]] as const) {
      const registered = await a.call(
        "barb.push.register",
        {
          pushToken: character.repeat(64),
          environment: "production",
          bundleId: "com.emeraldpi.barb",
          clientRegistrationId: `client-registration-${id}`,
        },
        id,
      );
      expect(registered.ok).toBe(true);
    }
    expect(await readFile(prefsPath, "utf8")).toBe(seedText);

    expect(await a.replyTo(CHAT, { trigger: "user" })).toEqual(BOTH);
    expect(await a.replyTo(POLLER)).toEqual(NONE);
    expect(await a.replyTo(REVIEW)).toEqual(BOTH);
    expect(await a.replyTo(CRON)).toEqual(BOTH);
    expect(await a.replyTo(CHAT, { trigger: "cron" })).toEqual(BOTH);
    expect(await a.replyTo(SUBAGENT)).toEqual(BOTH);
    expect(await a.replyTo(MODEL_RUN)).toEqual(NONE);
    expect(await a.replyTo(MUTED)).toEqual(IPAD);
    expect(await a.replyTo(REVIEW, { runId: "repeat-1" })).toEqual(BOTH);
    expect(await a.replyTo(REVIEW, { runId: "repeat-1" })).toEqual(NONE);

    for (const device of ["phone-1", "ipad-1"]) {
      expect((await a.call("barb.prefs.get", {}, device)).payload).toMatchObject({
        includeBackground: true,
        excludeSessionPatterns: ["agent:*:explicit:poller-*"],
      });
    }
    for (const params of [
      { includeBackground: false },
      { excludeSessionPatterns: [] },
      { paused: true, includeBackground: true },
      { events: { replies: false }, excludeSessionPatterns: ["z"] },
      { paused: true, includeBackground: true, excludeSessionPatterns: [], sessions: {} },
    ]) {
      expect(await a.call("barb.prefs.patch", params)).toMatchObject({
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: "session filters are configured in plugin settings",
        },
      });
    }
    expect(await readFile(prefsPath, "utf8")).toBe(seedText);

    expect((await a.call("barb.prefs.patch", { paused: true })).ok).toBe(true);
    expect(await a.replyTo(CHAT)).toEqual(IPAD);
    expect((await a.call("barb.prefs.patch", { paused: false })).ok).toBe(true);
    expect(await a.replyTo(CHAT)).toEqual(BOTH);
    const stored = JSON.parse(await readFile(prefsPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    expect(stored["phone-1"]).toMatchObject({
      includeBackground: false,
      excludeSessionPatterns: [CHAT],
      sessions: { [MUTED]: { muted: true } },
    });
    expect(stored["ipad-1"]).toEqual(SEED["ipad-1"]);
    await a.stop();

    // Same state, plugin defaults: no poller-specific default, background hidden.
    const b = await boot(stateDir, { includeBackgroundSessions: false, excludeSessionPatterns: [] });
    expect(await b.replyTo(POLLER)).toEqual(BOTH);
    expect(await b.replyTo(CHAT, { trigger: "cron" })).toEqual(NONE);
    expect(await b.replyTo(SUBAGENT)).toEqual(NONE);
    expect(await b.replyTo(CHAT)).toEqual(BOTH);
    expect(await b.replyTo(MODEL_RUN)).toEqual(NONE);
    expect(await b.replyTo(MUTED)).toEqual(IPAD);
    expect((await b.call("barb.prefs.get", {}, "ipad-1")).payload).toMatchObject({
      includeBackground: false,
      excludeSessionPatterns: [],
    });
  }, 60_000);

  it("S4: the matcher and the validator agree with independent references on seeded random input", () => {
    let state = 20261220;
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const alphabet = ["a", "b", ":", "*", "é", "-", ".", " ", "A", "日", "agent", "poller-"];
    const text = (min: number, max: number): string =>
      Array.from({ length: min + Math.floor(random() * (max - min + 1)) }, () => pick(alphabet)).join("");
    const reference = (pattern: string): RegExp =>
      new RegExp(
        "^" +
          [...pattern]
            .map((c) => (c === "*" ? "[\\s\\S]*" : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
            .join("") +
          "$",
        "u",
      );
    const mismatches: string[] = [];
    for (let index = 0; index < 20_000; index += 1) {
      const pattern = text(1, 6);
      const key = random() < 0.5 ? text(0, 9) : pattern.replace(/\*/g, () => text(0, 3));
      if (matchesSessionPattern(pattern, key) !== reference(pattern).test(key)) {
        mismatches.push(JSON.stringify([pattern, key]));
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);

    const hasControl = (value: string): boolean =>
      Array.from(value).some((c) => c.charCodeAt(0) <= 0x1f || c.charCodeAt(0) === 0x7f);
    const referenceValidate = (value: unknown): string[] | undefined => {
      if (!Array.isArray(value) || value.length > MAX_EXCLUDE_SESSION_PATTERNS) return undefined;
      const rules: string[] = [];
      for (const entry of value) {
        if (typeof entry !== "string") return undefined;
        const trimmed = entry.replace(/^ +| +$/g, "");
        if (
          trimmed.length === 0 ||
          hasControl(trimmed) ||
          Buffer.byteLength(trimmed, "utf8") > 256 ||
          rules.includes(trimmed)
        ) {
          return undefined;
        }
        rules.push(trimmed);
      }
      return rules;
    };
    const pool = [
      "agent:*", "a", "a ", " a", "  ", "", "\t", "a\tb", "a\u007fb", "é".repeat(128),
      "é".repeat(129), "x".repeat(256), "x".repeat(257), "日".repeat(85), "日".repeat(86),
      "a*b", "*", "**", "Agent:*", "\u0000", "x\ny",
    ];
    const invalid: string[] = [];
    for (let index = 0; index < 5_000; index += 1) {
      const mode = random();
      const list: unknown =
        mode < 0.03
          ? "agent:*"
          : mode < 0.3
            ? Array.from({ length: 28 + Math.floor(random() * 8) }, (_, position) =>
                random() < 0.03 ? pick(pool) : `r${position}`,
              )
            : Array.from({ length: Math.floor(random() * 5) }, () =>
                random() < 0.1 ? pick([5, null, {}]) : pick(pool),
              );
      if (JSON.stringify(validateExcludeSessionPatterns(list)) !== JSON.stringify(referenceValidate(list))) {
        invalid.push(JSON.stringify(list).slice(0, 80));
      }
    }
    expect(invalid.slice(0, 5)).toEqual([]);
  });

  it("S2: the manifest declares, defaults and documents the settings the parser reads", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
    ) as {
      configSchema: { properties: { push: { properties: Record<string, Record<string, unknown>> } } };
      uiHints: Record<string, { label?: string; help?: string }>;
    };
    const push = manifest.configSchema.properties.push.properties;
    expect(push.includeBackgroundSessions).toMatchObject({ type: "boolean", default: false });
    expect(push.excludeSessionPatterns).toMatchObject({
      type: "array",
      items: { type: "string" },
      default: [],
      maxItems: MAX_EXCLUDE_SESSION_PATTERNS,
    });
    for (const key of ["push.includeBackgroundSessions", "push.excludeSessionPatterns"]) {
      expect(manifest.uiHints[key]?.label?.trim().length).toBeGreaterThan(0);
      expect(manifest.uiHints[key]?.help?.trim().length).toBeGreaterThan(0);
    }
    // The defaults a host would inject must parse as an enabled configuration.
    expect(
      parseConfig({
        push: {
          relayUrl: RELAY,
          includeBackgroundSessions: push.includeBackgroundSessions?.default,
          excludeSessionPatterns: push.excludeSessionPatterns?.default,
        },
      }).enabled,
    ).toBe(true);
  });
});

// S2 "keep non-reply events intact": a bad reply filter must not silence
// approvals, questions or pairing alerts. The parser rejects every list below;
// the manifest schema accepts all of them except the 33-rule list.
describe("a malformed reply filter does not silence non-reply alerts (S2)", () => {
  const MALFORMED: Array<[string, unknown[]]> = [
    ["empty rule", [""]],
    ["blank rule", ["   "]],
    ["duplicate rule", ["agent:*", "agent:*"]],
    ["duplicate after trimming", ["agent:*", " agent:* "]],
    ["control character", ["a\tb"]],
    ["257-byte rule", ["x".repeat(257)]],
    ["33 rules", Array.from({ length: 33 }, (_, index) => `rule-${index}`)],
  ];
  it.each(MALFORMED)("%s", async (_name, rules) => {
    const store = await createStore({
      stateDir: await scratchDir(),
      now: () => new Date("2026-12-04T11:00:00.000Z"),
      registerWithRelay: async () => ({ status: 200, body: { ok: true, sendKey: "send-key" } }),
    });
    for (const [id, character] of [["phone-1", "a"], ["ipad-1", "b"]] as const) {
      await store.registerTarget(id, {
        clientRegistrationId: `client-registration-${id}`,
        alert: { token: character.repeat(64), environment: "production", topic: "com.emeraldpi.barb" },
      });
    }
    const sent: string[] = [];
    const relay: Pick<RelayClient, "register" | "send"> = {
      register: async () => ({ status: 200, body: { ok: true, sendKey: "send-key" } }),
      send: async (request) => {
        sent.push(TOKENS[request.token] ?? "?");
        return { status: 200, body: { ok: true, apnsStatus: 200 } };
      },
    };
    const ledger = await createLedger(store, { now: () => NOW });
    ledgers.push(ledger);
    const dispatcher = createDispatcher({
      store,
      ledger,
      relay,
      config: () => parseConfig({ push: { relayUrl: RELAY, excludeSessionPatterns: rules } }),
      getPrefs: (id: string) => store.getPrefs(id),
      watcher: { isPending: async () => true },
      now: () => NOW,
    } as Parameters<typeof createDispatcher>[0]);
    const id = () => `e${(counter += 1)}`;
    const events: PushEvent[] = [
      // The reply proves malformed filters still fail closed for replies:
      // it must reach nobody while the non-reply events below reach everyone.
      { type: "reply", eventId: id(), createdAtMs: NOW, sessionKey: CHAT, agentId: "main", agentName: "Main", preview: "Ready" },
      { type: "approval", eventId: id(), approvalId: id(), createdAtMs: NOW, expiresAtMs: NOW + 60_000 },
      { type: "question", eventId: id(), questionId: id(), sessionKey: CHAT, createdAtMs: NOW, expiresAtMs: NOW + 60_000 },
      { type: "pairing", eventId: id(), requestId: id(), deviceId: "new-phone", silent: false, createdAtMs: NOW },
    ];
    for (const event of events) await dispatcher.notify(event);
    expect(sent.sort()).toEqual([...BOTH, ...BOTH, ...BOTH].sort());
  });
});
