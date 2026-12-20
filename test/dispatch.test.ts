import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDispatcher } from "../src/dispatch.js";
import { parseConfig } from "../src/config.js";
import { createLedger, type PushLedger } from "../src/ledger.js";
import { createStore, type DeviceStore } from "../src/store.js";
import type { NotifPrefs, PushEvent } from "../src/types.js";
import type { RelayClient } from "../src/relay-client.js";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");

const roots: string[] = [];
const ledgers: PushLedger[] = [];

afterEach(async () => {
  await Promise.all(ledgers.splice(0).map((ledger) => ledger.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function prefs(overrides: Partial<NotifPrefs> = {}): NotifPrefs {
  return {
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
    ...overrides,
  };
}

function reply(eventId: string, createdAtMs = NOW): PushEvent {
  return {
    type: "reply",
    eventId,
    createdAtMs,
    sessionKey: "agent:main:session-1",
    agentId: "main",
    agentName: "Main",
    preview: "The work is ready",
  };
}

function approval(eventId: string, createdAtMs = NOW): PushEvent {
  return {
    type: "approval",
    eventId,
    approvalId: eventId,
    createdAtMs,
    expiresAtMs: NOW + 60_000,
  };
}

async function harness(options: {
  preferences?: Record<string, NotifPrefs>;
  send?: RelayClient["send"];
  register?: RelayClient["register"];
  beforeSend?: () => Promise<void>;
  onRelayFault?: (message: string) => void;
  config?: () => ReturnType<typeof parseConfig>;
  getPrefs?: (deviceId: string) => Promise<NotifPrefs | undefined>;
  isPending?: (event: PushEvent) => Promise<boolean>;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "barb-dispatch-test-"));
  roots.push(root);
  const registrationCalls: Array<{
    token: string;
    kind: "alert" | "liveactivity";
    environment: "sandbox" | "production";
    topic: string;
  }> = [];
  const sends: Array<Parameters<RelayClient["send"]>[0]> = [];
  const relay: Pick<RelayClient, "register" | "send"> = {
    register: vi.fn(async (request) => {
      registrationCalls.push(request);
      if (options.register !== undefined) return options.register(request);
      return {
        status: 200,
        body: { ok: true, sendKey: `key-${registrationCalls.length}` },
      };
    }),
    send: vi.fn(async (request) => {
      sends.push(request);
      await options.beforeSend?.();
      return options.send === undefined
        ? { status: 200, body: { ok: true, apnsStatus: 200 } }
        : options.send(request);
    }),
  };
  const store = await createStore({
    stateDir: root,
    now: () => new Date("2026-12-04T11:00:00.000Z"),
    registerWithRelay: async (request) => relay.register(request),
    createRegistrationId: () => `registration-${registrationCalls.length}`,
  });
  const ledger = await createLedger(store, { now: () => NOW });
  ledgers.push(ledger);
  const storedPrefs = options.preferences ?? {};
  const watcher = {
    isPending: vi.fn(options.isPending ?? (async () => true)),
  };
  const dispatcher = createDispatcher({
    store,
    ledger,
    relay,
    config: options.config ?? (() => parseConfig({
      push: { relayUrl: "https://relay.example.com" },
    })),
    getPrefs: options.getPrefs ??
      (async (deviceId: string) => storedPrefs[deviceId]),
    watcher,
    ...(options.onRelayFault === undefined
      ? {}
      : { onRelayFault: options.onRelayFault }),
    now: options.now ?? (() => NOW),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  } as Parameters<typeof createDispatcher>[0]);
  return {
    dispatcher,
    ledger,
    registrationCalls,
    relay,
    root,
    sends,
    store,
    storedPrefs,
    watcher,
  };
}

async function registerDevice(
  store: DeviceStore,
  deviceId: string,
  token: string,
) {
  return store.registerTarget(deviceId, {
    clientRegistrationId: `rid-${deviceId}`,
    alert: {
      token,
      environment: "production",
      topic: "com.emeraldpi.barb",
    },
  });
}

describe("push dispatcher", () => {
  it("sends to eligible devices only and reserves each ledger entry before the relay call", async () => {
    const one = "a".repeat(64);
    const two = "b".repeat(64);
    const setup = await harness({
      preferences: {
        muted: prefs({
          sessions: { "agent:main:session-1": { muted: true } },
        }),
      },
      beforeSend: async () => {
        const entries = JSON.parse(
          await readFile(join(setup.store.directory, "ledger.json"), "utf8"),
        ) as Record<string, { state: string }>;
        expect(Object.values(entries).some((entry) => entry.state === "sending"))
          .toBe(true);
      },
    });
    await registerDevice(setup.store, "eligible", one);
    await registerDevice(setup.store, "muted", two);

    await setup.dispatcher.notify(reply("run-1"));

    expect(setup.sends).toHaveLength(1);
    expect(setup.sends[0]).toMatchObject({
      token: one,
      alert: {
        title: "Main",
        body: "The work is ready",
      },
      data: {
        v: 1,
        type: "reply",
        rid: "rid-eligible",
        sessionKey: "agent:main:session-1",
        agentId: "main",
      },
    });
  });

  it("suppresses replies matching plugin-settings excludeSessionPatterns on every device but still sends approvals", async () => {
    const pollerKey = "agent:homelab:explicit:poller-1797700000123456789";
    const setup = await harness({
      preferences: {
        // A legacy per-device pattern that matches nothing must not matter:
        // it neither adds exclusions nor exempts this device.
        "device-1": prefs({
          includeBackground: true,
          excludeSessionPatterns: ["agent:unrelated:*"],
        }),
      },
      config: () => parseConfig({
        push: {
          relayUrl: "https://relay.example.com",
          includeBackgroundSessions: true,
          excludeSessionPatterns: ["agent:*:explicit:poller-*"],
        },
      }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));
    await registerDevice(setup.store, "device-2", "b".repeat(64));

    await setup.dispatcher.notify({
      type: "reply",
      eventId: "poller-run",
      createdAtMs: NOW,
      sessionKey: pollerKey,
      agentId: "homelab",
      agentName: "Homelab",
      preview: "Verdict: APPROVE WITH CHANGES",
    });
    await setup.dispatcher.notify({
      type: "approval",
      eventId: "poller-approval",
      approvalId: "poller-approval",
      createdAtMs: NOW,
      expiresAtMs: NOW + 60_000,
      sessionKey: pollerKey,
    });
    await setup.dispatcher.waitForRetries();

    // The reply reaches nobody; the approval still reaches every device.
    expect(setup.sends).toHaveLength(2);
    expect(setup.sends.every((send) => send.data?.type === "approval"))
      .toBe(true);
  });

  it("does not replay pending events created at or before registration", async () => {
    const setup = await harness();
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    for (const [eventId, createdAtMs] of [
      ["approval-replay-before", Date.parse("2026-12-04T10:59:59.999Z")],
      ["approval-replay-at", Date.parse("2026-12-04T11:00:00.000Z")],
    ] as const) {
      await setup.dispatcher.notify({
        ...approval(eventId, createdAtMs),
        replay: true,
      });
    }

    expect(setup.sends).toHaveLength(0);
    expect(JSON.parse(
      await readFile(join(setup.store.directory, "ledger.json"), "utf8"),
    )).toEqual({});
  });

  it("drops any event whose expiration has been reached before dispatch", async () => {
    const setup = await harness();
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify({
      type: "pairing",
      eventId: "pairing-expired",
      requestId: "pairing-expired",
      deviceId: "new-device",
      createdAtMs: NOW - 1_000,
      expiresAtMs: NOW,
      silent: false,
    });

    expect(setup.sends).toHaveLength(0);
  });

  it("fails closed when the relay configuration is disabled", async () => {
    const setup = await harness({
      config: () => parseConfig({
        push: { relayUrl: "http://relay.example.com" },
      }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(reply("run-invalid-relay"));

    expect(setup.sends).toHaveLength(0);
  });

  it("invalidates only the alert target after an APNs dead-token result", async () => {
    const setup = await harness({
      send: async () => ({
        status: 200,
        body: { ok: false, apnsStatus: 410, reason: "Unregistered" },
      }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(reply("run-dead"));

    expect((await setup.store.getDevice("device-1"))?.targets.alert).toMatchObject({
      state: "invalid",
      invalidReason: "Unregistered",
      invalidAt: new Date(NOW).toISOString(),
    });
  });

  it("records bug-class send failures without invalidating the alert target", async () => {
    const setup = await harness({
      send: async () => ({
        status: 200,
        body: { ok: false, apnsStatus: 400, reason: "PayloadTooLarge" },
      }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(reply("run-bug"));

    expect(await setup.store.getDevice("device-1")).toMatchObject({
      lastError: "PayloadTooLarge",
      targets: { alert: { state: "active" } },
    });
  });

  it("reports relay faults without invalidating the alert target", async () => {
    const relayErrors: string[] = [];
    const setup = await harness({
      send: async () => ({
        status: 401,
        body: { ok: false, error: "unauthorized" },
      }),
      onRelayFault: (message) => relayErrors.push(message),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(reply("run-relay-fault"));

    expect(relayErrors).toEqual(["unauthorized"]);
    expect((await setup.store.getDevice("device-1"))?.targets.alert.state)
      .toBe("active");
  });

  it("never exposes an untrusted relay error string as a status message", async () => {
    const secret = "a".repeat(64);
    const relayErrors: string[] = [];
    const setup = await harness({
      send: async () => ({
        status: 401,
        body: { ok: false, error: secret },
      }),
      onRelayFault: (message) => relayErrors.push(message),
    });
    await registerDevice(setup.store, "device-1", "b".repeat(64));

    await setup.dispatcher.notify(reply("run-untrusted-error"));

    expect(relayErrors).toEqual(["unexpected relay response"]);
    expect(JSON.stringify(relayErrors)).not.toContain(secret);
  });

  it("ignores a dead-token result when the registration changes during the send", async () => {
    let releaseSend!: (response: {
      status: number;
      body: unknown;
    }) => void;
    let signalSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      signalSendStarted = resolve;
    });
    const setup = await harness({
      send: async () => {
        signalSendStarted();
        return new Promise((resolve) => {
          releaseSend = resolve;
        });
      },
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    const dispatch = setup.dispatcher.notify(reply("run-in-flight"));
    await sendStarted;
    await registerDevice(setup.store, "device-1", "b".repeat(64));
    releaseSend({
      status: 200,
      body: { ok: false, apnsStatus: 410, reason: "Unregistered" },
    });
    await dispatch;

    expect((await setup.store.getDevice("device-1"))?.targets.alert).toMatchObject({
      token: "b".repeat(64),
      state: "active",
    });
    expect(await setup.store.getDevice("device-1")).not.toHaveProperty("lastOkAt");
    expect((await setup.store.getDevice("device-1"))?.targets.alert)
      .not.toHaveProperty("invalidAt");
  });

  it("deduplicates concurrent live and replay notifications before a second send", async () => {
    let releaseSend!: (response: {
      status: number;
      body: unknown;
    }) => void;
    let signalSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      signalSendStarted = resolve;
    });
    const setup = await harness({
      send: async () => {
        signalSendStarted();
        return new Promise((resolve) => {
          releaseSend = resolve;
        });
      },
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    const event = reply("run-duplicate");
    const liveDispatch = setup.dispatcher.notify(event);
    await sendStarted;
    await setup.dispatcher.notify({ ...event, replay: true });

    expect(setup.sends).toHaveLength(1);
    releaseSend({ status: 200, body: { ok: true, apnsStatus: 200 } });
    await liveDispatch;
  });

  it("retries pending approvals twice and honors retry-after values longer than the default", async () => {
    const delays: number[] = [];
    const responses = [
      {
        status: 200,
        body: {
          ok: false,
          apnsStatus: 429,
          reason: "TooManyRequests",
          retryAfter: "10",
        },
      },
      { status: 502, body: { ok: false, error: "apns_unavailable" } },
      { status: 200, body: { ok: true, apnsStatus: 200 } },
    ];
    const setup = await harness({
      send: async () => responses.shift()!,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(approval("approval-retry"));
    await setup.dispatcher.waitForRetries();

    expect(setup.sends).toHaveLength(3);
    expect(delays).toEqual([10_000, 30_000]);
    expect(setup.watcher.isPending).toHaveBeenCalledTimes(2);
  });

  it("returns after the first failed send instead of waiting through the retry delay", async () => {
    let releaseSleep!: () => void;
    let signalSleepStarted!: () => void;
    let signalSecondSend!: () => void;
    const sleepStarted = new Promise<void>((resolve) => {
      signalSleepStarted = resolve;
    });
    const secondSendStarted = new Promise<void>((resolve) => {
      signalSecondSend = resolve;
    });
    let sendCount = 0;
    const setup = await harness({
      send: async () => {
        sendCount += 1;
        if (sendCount === 2) signalSecondSend();
        return sendCount === 1
          ? { status: 502, body: { ok: false, error: "apns_unavailable" } }
          : { status: 200, body: { ok: true, apnsStatus: 200 } };
      },
      sleep: async () => {
        signalSleepStarted();
        await new Promise<void>((resolve) => {
          releaseSleep = resolve;
        });
      },
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    let notifyResolved = false;
    const notification = setup.dispatcher.notify(approval("approval-nonblocking"))
      .then(() => {
        notifyResolved = true;
      });
    await sleepStarted;

    try {
      const resolvedBeforeRetry = await Promise.race([
        notification.then(() => true),
        new Promise<boolean>((resolve) => {
          setImmediate(() => resolve(false));
        }),
      ]);
      expect(resolvedBeforeRetry).toBe(true);
      expect(notifyResolved).toBe(true);
    } finally {
      releaseSleep();
      await notification;
      await setup.dispatcher.waitForRetries();
    }
    await secondSendStarted;
    await setup.dispatcher.waitForRetries();
    expect(setup.sends).toHaveLength(2);
  });

  it("does not keep the process alive for a background retry timer", async () => {
    let sendCount = 0;
    const setup = await harness({
      send: async () => {
        sendCount += 1;
        return sendCount === 1
          ? { status: 502, body: { ok: false, error: "apns_unavailable" } }
          : { status: 200, body: { ok: true, apnsStatus: 200 } };
      },
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    await setup.dispatcher.notify(approval("approval-unref-retry"));
    const timeoutIndex = timeoutSpy.mock.calls.findIndex(
      ([, milliseconds]) => milliseconds === 5_000,
    );
    expect(timeoutIndex).not.toBe(-1);
    const timeout = timeoutSpy.mock.results[timeoutIndex]?.value as
      ReturnType<typeof setTimeout>;
    expect(timeout.hasRef()).toBe(false);
    clearTimeout(timeout);
    const callback = timeoutSpy.mock.calls[timeoutIndex]?.[0];
    if (typeof callback === "function") callback();

    await setup.dispatcher.waitForRetries();
    expect(setup.sends).toHaveLength(2);
  });

  it("does not retry after a Retry-After exceeds the supported timer range", async () => {
    const delays: number[] = [];
    const setup = await harness({
      send: async () => ({
        status: 200,
        body: {
          ok: false,
          apnsStatus: 429,
          reason: "TooManyRequests",
          retryAfter: "2147484",
        },
      }),
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(approval("approval-long-retry-after"));
    await setup.dispatcher.waitForRetries();

    expect(setup.sends).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("skips retry delays that would outlive an approval", async () => {
    const delays: number[] = [];
    const setup = await harness({
      send: async () => ({
        status: 502,
        body: { ok: false, error: "apns_unavailable" },
      }),
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify({
      ...approval("approval-expiring-before-retry"),
      expiresAtMs: NOW + 1_000,
    });
    await setup.dispatcher.waitForRetries();

    expect(setup.sends).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(setup.watcher.isPending).not.toHaveBeenCalled();
  });

  it("drops transient reply failures without retrying", async () => {
    const delays: number[] = [];
    const setup = await harness({
      send: async () => ({
        status: 502,
        body: { ok: false, error: "apns_unavailable" },
      }),
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(reply("run-no-retry"));

    expect(setup.sends).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(setup.watcher.isPending).not.toHaveBeenCalled();
  });

  it("does not retry a pairing alert when pairing scope cannot confirm it is pending", async () => {
    const setup = await harness({
      isPending: async () => false,
      send: async () => ({
        status: 502,
        body: { ok: false, error: "apns_unavailable" },
      }),
      sleep: async () => {},
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify({
      type: "pairing",
      eventId: "pairing-scope-required",
      requestId: "pairing-scope-required",
      deviceId: "new-device",
      createdAtMs: NOW,
      silent: false,
    });
    await setup.dispatcher.waitForRetries();

    expect(setup.sends).toHaveLength(1);
    expect(setup.watcher.isPending).toHaveBeenCalledTimes(1);
  });

  it("retries a pending pairing alert even when notifications are paused", async () => {
    let secondSendStarted!: () => void;
    const secondSend = new Promise<void>((resolve) => {
      secondSendStarted = resolve;
    });
    let sendCount = 0;
    const setup = await harness({
      preferences: { "device-1": prefs({ paused: true }) },
      send: async () => {
        sendCount += 1;
        if (sendCount === 2) secondSendStarted();
        return sendCount === 1
          ? { status: 502, body: { ok: false, error: "apns_unavailable" } }
          : { status: 200, body: { ok: true, apnsStatus: 200 } };
      },
      sleep: async () => {},
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify({
      type: "pairing",
      eventId: "pairing-retry",
      requestId: "pairing-retry",
      deviceId: "new-device",
      createdAtMs: NOW,
      silent: false,
    });
    await secondSend;
    await setup.dispatcher.waitForRetries();

    expect(setup.sends).toHaveLength(2);
    expect(setup.watcher.isPending).toHaveBeenCalledTimes(1);
  });

  for (const retryBoundary of [1, 2]) {
    it.each([
      "expired",
      "not-pending",
      "paused",
      "registration-changed",
      "ledger-already-sent",
    ] as const)(
      `abandons retry attempt ${retryBoundary} when %s changes`,
      async (change) => {
        let at = NOW;
        let sleepCalls = 0;
        let pendingChecks = 0;
        const event = {
          ...approval("approval-retry-boundary"),
          expiresAtMs: NOW + 60_000,
        };
        const setup = await harness({
          preferences: { "device-1": prefs() },
          send: async () => ({
            status: 502,
            body: { ok: false, error: "apns_unavailable" },
          }),
          isPending: async () => {
            pendingChecks += 1;
            return change !== "not-pending" || pendingChecks !== retryBoundary;
          },
          now: () => at,
          sleep: async () => {
            sleepCalls += 1;
            if (sleepCalls !== retryBoundary) return;
            if (change === "expired") at = NOW + 60_000;
            if (change === "paused") {
              setup.storedPrefs["device-1"] = prefs({ paused: true });
            }
            if (change === "registration-changed") {
              await registerDevice(setup.store, "device-1", "b".repeat(64));
            }
            if (change === "ledger-already-sent") {
              const key =
                "approval:approval-retry-boundary:device-1:registration-1";
              const reservation = await setup.ledger.reserve(key, at, {
                retryFailed: true,
              });
              expect(reservation).toEqual(expect.any(String));
              await setup.ledger.finish(key, "sent", at, reservation!);
            }
          },
        });
        await registerDevice(setup.store, "device-1", "a".repeat(64));

        await setup.dispatcher.notify(event);
        await setup.dispatcher.waitForRetries();

        expect(setup.sends).toHaveLength(retryBoundary);
      },
    );
  }

  it("rechecks expiration after the pending approval lookup", async () => {
    let at = NOW;
    const setup = await harness({
      send: async () => ({
        status: 502,
        body: { ok: false, error: "apns_unavailable" },
      }),
      isPending: async () => {
        at = NOW + 6_000;
        return true;
      },
      now: () => at,
      sleep: async () => {},
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify({
      ...approval("approval-expires-during-lookup"),
      expiresAtMs: NOW + 6_000,
    });
    await setup.dispatcher.waitForRetries();

    expect(setup.sends).toHaveLength(1);
  });

  it("rechecks preferences after the pending approval lookup", async () => {
    const storedPrefs: Record<string, NotifPrefs> = {
      "device-1": prefs(),
    };
    const setup = await harness({
      preferences: storedPrefs,
      send: async () => ({
        status: 502,
        body: { ok: false, error: "apns_unavailable" },
      }),
      isPending: async () => {
        storedPrefs["device-1"] = prefs({ paused: true });
        return true;
      },
      sleep: async () => {},
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(approval("approval-paused-during-lookup"));
    await setup.dispatcher.waitForRetries();

    expect(setup.sends).toHaveLength(1);
  });

  it("rechecks registration after the pending approval lookup", async () => {
    const setup = await harness({
      send: async () => ({
        status: 502,
        body: { ok: false, error: "apns_unavailable" },
      }),
      isPending: async () => {
        await registerDevice(setup.store, "device-1", "b".repeat(64));
        return true;
      },
      sleep: async () => {},
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(approval("approval-reregistered-during-lookup"));
    await setup.dispatcher.waitForRetries();

    expect(setup.sends).toHaveLength(1);
  });

  it("re-registers a rotated send key once and retries the send, including for replies", async () => {
    const responses = [
      { status: 403, body: { ok: false, error: "invalid_send_key" } },
      { status: 200, body: { ok: true, apnsStatus: 200 } },
    ];
    const setup = await harness({
      send: async () => responses.shift()!,
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(reply("run-rekey"));

    expect(setup.registrationCalls).toHaveLength(2);
    expect(setup.registrationCalls[1]).toEqual({
      token: "a".repeat(64),
      kind: "alert",
      environment: "production",
      topic: "com.emeraldpi.barb",
    });
    expect(setup.sends).toHaveLength(2);
    expect(setup.sends[0]?.sendKey).toBe("key-1");
    expect(setup.sends[1]?.sendKey).toBe("key-2");
    expect((await setup.store.getDevice("device-1"))?.targets.alert.sendKey)
      .toBe("key-2");
  });

  it("does not re-register again when the single re-keyed send is rejected", async () => {
    const setup = await harness({
      send: async () => ({
        status: 403,
        body: { ok: false, error: "invalid_send_key" },
      }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await setup.dispatcher.notify(reply("run-rekey-rejected"));

    expect(setup.registrationCalls).toHaveLength(2);
    expect(setup.sends).toHaveLength(2);
    expect((await setup.store.getDevice("device-1"))?.targets.alert.state)
      .toBe("active");
    expect((await setup.store.getDevice("device-1"))?.lastError)
      .toBe("invalid_send_key");
  });

  it("does not re-register a stale target after registration changes during a send", async () => {
    let releaseSend!: (response: {
      status: number;
      body: unknown;
    }) => void;
    let signalSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      signalSendStarted = resolve;
    });
    const setup = await harness({
      send: async () => {
        signalSendStarted();
        return new Promise((resolve) => {
          releaseSend = resolve;
        });
      },
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    const dispatch = setup.dispatcher.notify(reply("run-stale-rekey"));
    await sendStarted;
    await registerDevice(setup.store, "device-1", "b".repeat(64));
    releaseSend({
      status: 403,
      body: { ok: false, error: "invalid_send_key" },
    });
    await dispatch;

    expect(setup.registrationCalls).toHaveLength(2);
    expect(setup.sends).toHaveLength(1);
    expect((await setup.store.getDevice("device-1"))?.targets.alert).toMatchObject({
      token: "b".repeat(64),
      state: "active",
    });
  });

  it("does not resend after a device is removed during send-key recovery", async () => {
    let registrationCount = 0;
    let releaseRegistration!: () => void;
    let signalRegistrationStarted!: () => void;
    const registrationStarted = new Promise<void>((resolve) => {
      signalRegistrationStarted = resolve;
    });
    const setup = await harness({
      register: async (_request) => {
        registrationCount += 1;
        if (registrationCount === 2) {
          signalRegistrationStarted();
          await new Promise<void>((resolve) => {
            releaseRegistration = resolve;
          });
        }
        return {
          status: 200,
          body: { ok: true, sendKey: `recovered-${registrationCount}` },
        };
      },
      send: async () => ({
        status: 403,
        body: { ok: false, error: "invalid_send_key" },
      }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    const dispatch = setup.dispatcher.notify(reply("run-remove-during-rekey"));
    const rekeyStarted = await Promise.race([
      registrationStarted.then(() => true),
      dispatch.then(() => false),
    ]);
    expect(rekeyStarted).toBe(true);
    if (!rekeyStarted) return;
    const removal = setup.store.removeDevice("device-1");
    releaseRegistration();
    await Promise.all([dispatch, removal]);

    expect(setup.sends).toHaveLength(1);
    expect(await setup.store.getDevice("device-1")).toBeUndefined();
  });

  it("sends a test alert despite preferences and returns the relay response", async () => {
    const response = {
      ok: false,
      apnsStatus: 500,
      reason: "InternalServerError",
      retryAfter: "20",
    };
    const getPrefs = vi.fn(async () => prefs({
      paused: true,
      events: {
        replies: false,
        approvals: false,
        pairing: false,
        questions: false,
        liveActivity: false,
      },
    }));
    const setup = await harness({
      getPrefs,
      config: () => parseConfig({
        push: {
          relayUrl: "https://relay.example.com",
          events: { replies: false },
        },
      }),
      send: async () => ({ status: 200, body: response }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    const result = await setup.dispatcher.testAlert("device-1");

    expect(result).toEqual(response);
    expect(setup.sends).toHaveLength(1);
    expect(setup.sends[0]?.alert).toEqual({
      title: "Barb",
      body: "Notifications are working",
    });
    expect(getPrefs).not.toHaveBeenCalled();
  });

  it("normalizes an untrusted test-alert response to a safe SendResponse", async () => {
    const secret = "relay leaked this untrusted response";
    const setup = await harness({
      send: async () => ({
        status: 502,
        body: { ok: false, error: secret, detail: secret },
      }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    const result = await setup.dispatcher.testAlert("device-1");

    expect(result).toEqual({ ok: false, error: "apns_unavailable" });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("applies a dead-token classification to test-alert responses", async () => {
    const setup = await harness({
      send: async () => ({
        status: 200,
        body: { ok: false, apnsStatus: 410, reason: "Unregistered" },
      }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    const result = await setup.dispatcher.testAlert("device-1");

    expect(result).toEqual({
      ok: false,
      apnsStatus: 410,
      reason: "Unregistered",
    });
    expect((await setup.store.getDevice("device-1"))?.targets.alert.state)
      .toBe("invalid");
  });

  it("rejects test alerts when the content mode is invalid", async () => {
    const setup = await harness({
      config: () => parseConfig({
        push: {
          relayUrl: "https://relay.example.com",
          mode: "sealed",
        },
      }),
    });
    await registerDevice(setup.store, "device-1", "a".repeat(64));

    await expect(setup.dispatcher.testAlert("device-1"))
      .rejects.toThrow("unsupported content mode");
    expect(setup.sends).toHaveLength(0);
  });

  it("rejects test alerts when the alert target is inactive", async () => {
    const setup = await harness();
    await registerDevice(setup.store, "device-1", "a".repeat(64));
    const snapshot = await setup.store.snapshot("device-1");
    await setup.store.applyIfCurrent(snapshot!, (record) => {
      record.targets.alert.state = "invalid";
    });

    await expect(setup.dispatcher.testAlert("device-1"))
      .rejects.toThrow("no active alert target");
    expect(setup.sends).toHaveLength(0);
  });
});
