import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { RelayResponse } from "../src/relay-client.js";
import {
  createRelayHealthProbe,
  registerRpcMethods,
} from "../src/rpc.js";
import { createStore } from "../src/store.js";
import type { WatcherStatus } from "../src/types.js";
import type { RegisterRequest } from "../src/wire/v1.js";

type RpcContext = {
  params: unknown;
  client: { connect: { device: { id: string } } } | null;
  respond: (
    ok: boolean,
    payload?: unknown,
    error?: { code: string; message: string },
  ) => void;
};

type MethodHandler = (context: RpcContext) => void | Promise<void>;

const DEFAULT_CONFIG = parseConfig({
  push: { relayUrl: "https://relay.example.test", mode: "rich" },
});

const WATCHER_STATUS: WatcherStatus = {
  approvals: "live",
  pairing: "subscribed",
  questions: "live",
  pairingRevocationCheck: true,
  reason: "pairing has not been observed yet",
};

function fakeRelay() {
  return {
    register: vi.fn(async (_request: RegisterRequest): Promise<RelayResponse> => ({
      status: 200,
      body: { ok: true, sendKey: "opaque-send-key" },
    })),
    health: vi.fn(async (): Promise<RelayResponse> => ({
      status: 200,
      body: { ok: true, contract: ["v1"], version: "test" },
    })),
  };
}

async function makeRpcHarness(options: {
  config?: ReturnType<typeof parseConfig>;
  relay?: ReturnType<typeof fakeRelay>;
  now?: () => number;
  conversationAccess?: () => boolean;
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "barb-rpc-test-"));
  const relay = options.relay ?? fakeRelay();
  let registrationNumber = 0;
  const store = await createStore({
    stateDir: join(directory, "state"),
    resolveSdkStateDir: () => undefined,
    registerWithRelay: async (request) => relay.register(request),
    createRegistrationId: () => `registration-${++registrationNumber}`,
  });
  const runtime = {
    store,
    dispatcher: {
      testAlert: vi.fn(async () => ({ ok: true, apnsStatus: 200 })),
    },
    watcher: { status: () => WATCHER_STATUS },
  };
  const handlers = new Map<string, MethodHandler>();
  const registrations: Array<{ name: string; options: { scope?: string } }> = [];
  const api = {
    registerGatewayMethod: vi.fn((
      name: string,
      handler: MethodHandler,
      registrationOptions: { scope?: string },
    ) => {
      handlers.set(name, handler);
      registrations.push({ name, options: registrationOptions });
    }),
  };
  const logger = { error: vi.fn(), warn: vi.fn() };
  const healthProbe = createRelayHealthProbe({
    getRelay: () => relay,
    now: options.now,
    logger,
  });
  registerRpcMethods(api as never, {
    getRuntime: () => runtime,
    getConfig: () => options.config ?? DEFAULT_CONFIG,
    getConversationAccess: options.conversationAccess ?? (() => true),
    getHealthStatus: healthProbe,
    getRelayLastError: () => undefined,
    logger,
  });

  return {
    directory,
    store,
    relay,
    runtime,
    handlers,
    registrations,
    logger,
    async invoke(
      name: string,
      params: unknown = {},
      deviceId: string | null = "authenticated-device",
    ) {
      const handler = handlers.get(name);
      if (handler === undefined) throw new Error(`missing method ${name}`);
      let response:
        | {
            ok: boolean;
            payload?: unknown;
            error?: { code: string; message: string };
          }
        | undefined;
      await handler({
        params,
        client: deviceId === null
          ? null
          : { connect: { device: { id: deviceId } } },
        respond: (ok, payload, error) => {
          response = { ok, payload, error };
        },
      });
      return response!;
    },
    async close() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const sampleToken = "a".repeat(64);

function registerParams(overrides: Record<string, unknown> = {}) {
  return {
    pushToken: sampleToken,
    environment: "sandbox",
    clientRegistrationId: "client-registration-01",
    ...overrides,
  };
}

describe("Barb RPC surface", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    ));
    vi.useRealTimers();
  });

  async function harness(
    options: Parameters<typeof makeRpcHarness>[0] = {},
  ) {
    const result = await makeRpcHarness(options);
    directories.push(result.directory);
    return result;
  }

  it("registers only the Phase 1 methods with read/write scopes", async () => {
    const testHarness = await harness();

    expect(Object.keys(Object.fromEntries(testHarness.handlers))).toEqual([
      "barb.status",
      "barb.push.register",
      "barb.push.unregister",
      "barb.push.test",
      "barb.prefs.get",
      "barb.prefs.patch",
    ]);
    expect(testHarness.registrations).toEqual([
      { name: "barb.status", options: { scope: "operator.read" } },
      { name: "barb.push.register", options: { scope: "operator.write" } },
      { name: "barb.push.unregister", options: { scope: "operator.write" } },
      { name: "barb.push.test", options: { scope: "operator.write" } },
      { name: "barb.prefs.get", options: { scope: "operator.read" } },
      { name: "barb.prefs.patch", options: { scope: "operator.write" } },
    ]);
  });

  it("rejects missing authenticated identity and caller-supplied device IDs", async () => {
    const testHarness = await harness();

    const missingIdentity = await testHarness.invoke("barb.status", {}, null);
    expect(missingIdentity).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });

    const suppliedIdentity = await testHarness.invoke("barb.status", {
      deviceId: "somebody-elses-device",
    });
    expect(suppliedIdentity).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
  });

  it("uses the default allowed bundle and accepts only a fully anchored rid", async () => {
    const testHarness = await harness();

    const result = await testHarness.invoke(
      "barb.push.register",
      registerParams(),
    );
    expect(result?.ok).toBe(true);
    expect(testHarness.relay.register).toHaveBeenCalledWith({
      token: sampleToken,
      kind: "alert",
      environment: "sandbox",
      topic: "com.emeraldpi.barb",
    });

    for (const clientRegistrationId of [
      "short",
      "x".repeat(65),
      `${"x".repeat(16)}\n`,
      `!${"x".repeat(16)}`,
    ]) {
      const invalid = await testHarness.invoke(
        "barb.push.register",
        registerParams({ clientRegistrationId }),
      );
      expect(invalid, JSON.stringify(clientRegistrationId)).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST" },
      });
    }
  });

  it("refuses an unapproved bundle ID", async () => {
    const testHarness = await harness();

    const response = await testHarness.invoke(
      "barb.push.register",
      registerParams({ bundleId: "com.attacker.app" }),
    );

    expect(response).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(testHarness.relay.register).not.toHaveBeenCalled();
  });

  it("leaves an existing registration untouched when relay registration fails", async () => {
    const testHarness = await harness();
    const first = await testHarness.invoke(
      "barb.push.register",
      registerParams(),
    );
    expect(first?.ok).toBe(true);
    const before = await testHarness.store.getDevice("authenticated-device");
    expect(before).toBeDefined();

    testHarness.relay.register.mockResolvedValueOnce({
      status: 503,
      body: { ok: false, error: "apns_unavailable" },
    });
    const failed = await testHarness.invoke(
      "barb.push.register",
      registerParams({ pushToken: "b".repeat(64) }),
    );

    expect(failed).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    expect(await testHarness.store.getDevice("authenticated-device")).toEqual(
      before,
    );
  });

  it("rejects unsupported Live Activity registration and test requests exactly", async () => {
    const testHarness = await harness();

    const register = await testHarness.invoke(
      "barb.push.register",
      registerParams({ liveActivityStartToken: "b".repeat(64) }),
    );
    expect(register).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "live activities unsupported by this plugin version",
      },
    });

    const test = await testHarness.invoke("barb.push.test", { kind: "activity" });
    expect(test).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "live activities unsupported by this plugin version",
      },
    });
  });

  it("reports invalid mode as unavailable without attempting a test send", async () => {
    const testHarness = await harness({
      config: parseConfig({
        push: {
          relayUrl: "https://relay.example.test",
          mode: "sealed",
        },
      }),
    });

    const response = await testHarness.invoke("barb.push.test", {});

    expect(response).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE", message: "unsupported content mode" },
    });
    expect(testHarness.runtime.dispatcher.testAlert).not.toHaveBeenCalled();
  });

  it("returns complete status without exposing a token", async () => {
    const testHarness = await harness({ conversationAccess: () => true });
    await testHarness.invoke("barb.push.register", registerParams());

    const response = await testHarness.invoke("barb.status");
    expect(response?.ok).toBe(true);
    expect(response?.payload).toMatchObject({
      version: "0.1.0",
      protocol: 1,
      features: { liveActivity: false },
      mode: "rich",
      relay: {
        url: "https://relay.example.test",
        reachable: true,
        contractOk: true,
      },
      events: {
        replies: true,
        approvals: true,
        pairing: true,
        questions: true,
        liveActivity: true,
      },
      conversationAccess: true,
      watcher: WATCHER_STATUS,
      device: {
        state: "active",
        clientRegistrationId: "client-registration-01",
        environment: "sandbox",
        topic: "com.emeraldpi.barb",
        tokenSha256: createHash("sha256").update(sampleToken).digest("hex"),
        registeredAt: expect.any(String),
      },
      deviceCount: 1,
    });
    expect(JSON.stringify(response?.payload)).not.toContain(sampleToken);
    expect(JSON.stringify(response?.payload)).not.toContain("opaque-send-key");
  });

  it("reports questions unavailable when the watcher status is malformed", async () => {
    const testHarness = await harness();
    testHarness.runtime.watcher.status = vi.fn(
      () => undefined as unknown as WatcherStatus,
    );

    const response = await testHarness.invoke("barb.status");

    expect(response?.payload).toMatchObject({
      watcher: {
        approvals: "unavailable",
        pairing: "unavailable",
        questions: "unavailable",
        pairingRevocationCheck: false,
      },
    });
  });

  it("returns preference defaults and merges event/session keys, deleting null sessions", async () => {
    const testHarness = await harness();
    const defaults = await testHarness.invoke("barb.prefs.get");
    expect(defaults?.payload).toEqual({
      paused: false,
      pausedUntil: null,
      events: {
        replies: true,
        approvals: true,
        pairing: true,
        questions: true,
        liveActivity: true,
      },
      includeBackground: false,
      excludeSessionPatterns: [],
      sessions: {},
    });

    await testHarness.invoke("barb.prefs.patch", {
      events: { replies: false, questions: false },
      sessions: {
        "agent:main:first": { muted: true },
        "agent:main:second": { muted: true, until: "2026-12-08T00:00:00.000Z" },
      },
    });
    const merged = await testHarness.invoke("barb.prefs.patch", {
      events: { approvals: false },
      sessions: { "agent:main:first": null },
    });

    expect(merged?.payload).toEqual({
      paused: false,
      pausedUntil: null,
      events: {
        replies: false,
        approvals: false,
        pairing: true,
        questions: false,
        liveActivity: true,
      },
      includeBackground: false,
      excludeSessionPatterns: [],
      sessions: {
        "agent:main:second": {
          muted: true,
          until: "2026-12-08T00:00:00.000Z",
        },
      },
    });
  });

  it("rejects legacy per-device filter patches explicitly without partial writes", async () => {
    const testHarness = await harness();

    const rejectedPatches: unknown[] = [
      { includeBackground: true },
      { excludeSessionPatterns: ["agent:*:explicit:poller-*"] },
      { excludeSessionPatterns: [] },
      { includeBackground: true, excludeSessionPatterns: ["agent:*"] },
      // Mixed with an otherwise valid change, the whole patch is rejected:
      // the valid field must not be written either.
      { paused: true, includeBackground: false },
      { paused: true, excludeSessionPatterns: [] },
    ];
    for (const params of rejectedPatches) {
      const rejected = await testHarness.invoke("barb.prefs.patch", params);
      expect(rejected?.ok).toBe(false);
      expect(rejected?.error).toEqual({
        code: "INVALID_REQUEST",
        message: "session filters are configured in plugin settings",
      });
    }

    const prefs = await testHarness.invoke("barb.prefs.get");
    expect(prefs?.payload).toMatchObject({
      paused: false,
      includeBackground: false,
      excludeSessionPatterns: [],
    });
  });

  it("rejects every legacy excludeSessionPatterns value and leaves preferences unchanged", async () => {
    const testHarness = await harness();
    await testHarness.invoke("barb.prefs.patch", { paused: true });

    const invalid: unknown[] = [
      "agent:main:*",
      [42],
      [""],
      ["   "],
      ["a\tb"],
      ["a:b", " a:b "],
      ["x".repeat(257)],
      Array.from({ length: 33 }, (_, index) => `agent:main:s${index}`),
      ["agent:main:valid-*"],
      [],
    ];
    for (const patterns of invalid) {
      const rejected = await testHarness.invoke("barb.prefs.patch", {
        excludeSessionPatterns: patterns,
      });
      expect(rejected?.ok).toBe(false);
      expect(rejected?.error?.code).toBe("INVALID_REQUEST");
    }

    const prefs = await testHarness.invoke("barb.prefs.get");
    expect(prefs?.payload).toMatchObject({
      paused: true,
      excludeSessionPatterns: [],
    });
  });

  it("reports the plugin-settings filters as effective for every device", async () => {
    const testHarness = await harness({
      config: parseConfig({
        push: {
          relayUrl: "https://relay.example.test",
          mode: "rich",
          includeBackgroundSessions: true,
          excludeSessionPatterns: ["agent:*:explicit:poller-*"],
        },
      }),
    });

    for (const deviceId of ["device-a", "device-b", "device-c"]) {
      expect(
        (await testHarness.invoke("barb.prefs.get", {}, deviceId))?.payload,
      ).toMatchObject({
        includeBackground: true,
        excludeSessionPatterns: ["agent:*:explicit:poller-*"],
      });
    }

    // Unrelated patches still work, per device, and their responses carry
    // the same effective filter values.
    const patched = await testHarness.invoke(
      "barb.prefs.patch",
      { paused: true },
      "device-a",
    );
    expect(patched?.payload).toMatchObject({
      paused: true,
      includeBackground: true,
      excludeSessionPatterns: ["agent:*:explicit:poller-*"],
    });
    expect(
      (await testHarness.invoke("barb.prefs.get", {}, "device-b"))?.payload,
    ).toMatchObject({ paused: false });
  });

  it("unregister removes the device and its preferences", async () => {
    const testHarness = await harness();
    await testHarness.invoke("barb.push.register", registerParams());
    await testHarness.invoke("barb.prefs.patch", { paused: true });

    const removed = await testHarness.invoke("barb.push.unregister");
    expect(removed?.payload).toEqual({ ok: true, removed: true });

    const prefs = await testHarness.invoke("barb.prefs.get");
    expect(prefs?.payload).toMatchObject({ paused: false, events: { replies: true } });
    const status = await testHarness.invoke("barb.status");
    expect(status?.payload).toMatchObject({
      device: { state: "none" },
      deviceCount: 0,
    });
  });
});

describe("relay health status cache", () => {
  it("coalesces probes and refreshes no more than once per five minutes", async () => {
    let now = 10_000;
    const relay = fakeRelay();
    let release!: (value: {
      status: number;
      body: { ok: boolean; contract: string[]; version: string };
    }) => void;
    relay.health.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve;
    }));
    const probe = createRelayHealthProbe({
      getRelay: () => relay,
      now: () => now,
      logger: { error: vi.fn(), warn: vi.fn() },
    });

    const first = probe();
    const coalesced = probe();
    await Promise.resolve();
    expect(relay.health).toHaveBeenCalledTimes(1);
    release({ status: 200, body: { ok: true, contract: ["v1"], version: "test" } });
    await expect(Promise.all([first, coalesced])).resolves.toEqual([
      { reachable: true, contractOk: true },
      { reachable: true, contractOk: true },
    ]);

    now += 5 * 60_000 - 1;
    await probe();
    expect(relay.health).toHaveBeenCalledTimes(1);
    now += 1;
    await probe();
    expect(relay.health).toHaveBeenCalledTimes(2);
  });

  it("reports an incompatible contract and logs a safe diagnostic", async () => {
    const relay = fakeRelay();
    relay.health.mockResolvedValue({
      status: 200,
      body: { ok: true, contract: ["v2"], version: "test" },
    });
    const logger = { error: vi.fn(), warn: vi.fn() };
    const probe = createRelayHealthProbe({
      getRelay: () => relay,
      logger,
    });

    await expect(probe()).resolves.toEqual({
      reachable: true,
      contractOk: false,
      lastError: "relay does not advertise contract v1",
    });
    expect(logger.error).toHaveBeenCalledWith(
      "Barb Companion relay does not advertise contract v1.",
    );
  });

  it("bounds a hung health request to two seconds", async () => {
    vi.useFakeTimers();
    const relay = fakeRelay();
    relay.health.mockImplementation(() => new Promise(() => {}));
    const probe = createRelayHealthProbe({
      getRelay: () => relay,
      logger: { error: vi.fn(), warn: vi.fn() },
    });

    const result = probe();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toMatchObject({
      reachable: false,
      contractOk: false,
    });
  });
});
