import { afterEach, describe, expect, it, vi } from "vitest";
import { startWatcher, type WatcherClientCallbacks } from "../src/triggers/watcher.js";
import type { DeviceStore } from "../src/store.js";
import type { DeviceRecord, PushEvent } from "../src/types.js";

type ClientOptions = {
  clientDisplayName: string;
  mode: "backend";
  caps: string[];
  scopes: string[];
};

class FakeClient {
  started = false;
  stopped = 0;
  requests: Array<{ method: string; params?: unknown }> = [];
  requestHandler: (method: string, params?: unknown) => Promise<unknown> =
    async () => ({ pending: [], paired: [] });

  constructor(readonly callbacks: WatcherClientCallbacks) {}

  start() {
    this.started = true;
  }

  async stopAndWait() {
    this.stopped += 1;
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    this.requests.push({ method, params });
    return this.requestHandler(method, params) as Promise<T>;
  }

  async hello(scopes: string[], capabilities?: string[]) {
    await this.callbacks.onHelloOk({
      auth: { scopes },
      ...(capabilities === undefined ? {} : { features: { capabilities } }),
    });
  }

  async event(event: string, payload: unknown) {
    await this.callbacks.onEvent(event, payload);
  }

  connectError(error: unknown) {
    this.callbacks.onConnectError(error);
  }
}

function approval(
  id: string,
  createdAtMs: number,
  expiresAtMs: number,
) {
  return {
    id,
    createdAtMs,
    expiresAtMs,
    request: {
      sessionKey: "agent:main:session-1",
      agentId: "main",
      command: "must not be forwarded",
    },
  };
}

function questionRecord(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: "question-record-1",
    questions: [{
      questionId: "color",
      header: "Color",
      question: "Question text must not be forwarded",
      options: [{ label: "Blue", value: "blue" }],
      multiSelect: false,
      isOther: false,
      allowEmpty: false,
      isSecret: false,
    }],
    sessionKey: "agent:main:session-1",
    runId: "run-question-1",
    createdAtMs: now,
    expiresAtMs: now + 60_000,
    status: "pending",
    answers: ["Answer text must not be forwarded"],
    ...overrides,
  };
}

function device(deviceId: string): DeviceRecord {
  return {
    deviceId,
    registrationId: `registration-${deviceId}`,
    clientRegistrationId: `client-${deviceId}`,
    targets: {
      alert: {
        kind: "alert",
        token: "a".repeat(64),
        environment: "production",
        topic: "com.emeraldpi.barb",
        sendKey: "secret",
        state: "active",
      },
    },
    registeredAt: "2026-12-04T11:00:00.000Z",
  };
}

function storeHarness(records: DeviceRecord[] = []) {
  const current = new Map(records.map((record) => [record.deviceId, structuredClone(record)]));
  const store = {
    getDevice: vi.fn(async (deviceId: string) => {
      const record = current.get(deviceId);
      return record === undefined ? undefined : structuredClone(record);
    }),
    listDevices: vi.fn(async () => [...current.values()].map((record) => structuredClone(record))),
    removeDevice: vi.fn(async (deviceId: string) => current.delete(deviceId)),
    mutateLedger: vi.fn(),
  } as unknown as DeviceStore;
  return { store, current };
}

function pluginStateHarness(values = new Map<string, unknown>()) {
  const keyedStore = {
    lookup: vi.fn(async (key: string) => values.get(key)),
    register: vi.fn(async (key: string, value: unknown) => {
      values.set(key, value);
    }),
  };
  const openKeyedStore = vi.fn(() => keyedStore);
  return {
    values,
    keyedStore,
    openKeyedStore,
    runtime: { state: { openKeyedStore } },
  };
}

function apiHarness(options: {
  makePairing?: (callbacks: WatcherClientCallbacks) => FakeClient | Promise<FakeClient>;
  makeApprovals?: (callbacks: WatcherClientCallbacks) => FakeClient | Promise<FakeClient>;
  makeQuestions?: (callbacks: WatcherClientCallbacks) => FakeClient | Promise<FakeClient>;
  state?: ReturnType<typeof pluginStateHarness>;
} = {}) {
  const combinedClients: FakeClient[] = [];
  const approvalClients: FakeClient[] = [];
  const questionsClients: FakeClient[] = [];
  const combinedOptions: ClientOptions[] = [];
  const questionsOptions: ClientOptions[] = [];
  const config = { gateway: { port: 18789 } };
  const state = options.state ?? pluginStateHarness();
  const api = {
    config,
    runtime: state.runtime,
    logger: { warn: vi.fn(), error: vi.fn() },
    createPairingClient: vi.fn(async (clientOptions: ClientOptions, callbacks: WatcherClientCallbacks) => {
      combinedOptions.push(clientOptions);
      const client = (await options.makePairing?.(callbacks)) ?? new FakeClient(callbacks);
      combinedClients.push(client);
      return client;
    }),
    createApprovalsClient: vi.fn(async (_config: unknown, callbacks: WatcherClientCallbacks) => {
      const client = (await options.makeApprovals?.(callbacks)) ?? new FakeClient(callbacks);
      approvalClients.push(client);
      return client;
    }),
    createQuestionsClient: vi.fn(async (clientOptions: ClientOptions, callbacks: WatcherClientCallbacks) => {
      questionsOptions.push(clientOptions);
      const client = (await options.makeQuestions?.(callbacks)) ?? new FakeClient(callbacks);
      questionsClients.push(client);
      return client;
    }),
  };
  return {
    api,
    combinedClients,
    approvalClients,
    questionsClients,
    combinedOptions,
    questionsOptions,
    state,
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("gateway watcher", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("connects separate pairing and approvals clients, then replays only recent approvals", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00.000Z"));
    const old = approval("approval-old", Date.now() - 10 * 60_000 - 1, Date.now() + 60_000);
    const expired = approval("approval-expired", Date.now() - 60_000, Date.now());
    const fresh = approval("approval-fresh", Date.now() - 60_000, Date.now() + 60_000);
    const { store } = storeHarness();
    const harness = apiHarness();
    const notified: PushEvent[] = [];
    const watcher = await startWatcher(harness.api, async (event) => {
      notified.push(event);
    }, store);
    await vi.waitFor(() => expect(harness.approvalClients).toHaveLength(1));
    const approvals = harness.approvalClients[0]!;
    const pairing = harness.combinedClients[0]!;

    expect(harness.combinedOptions).toEqual([{
      clientDisplayName: "Barb Companion",
      mode: "backend",
      caps: [],
      scopes: ["operator.pairing"],
    }]);
    expect(approvals.started).toBe(true);
    expect(pairing.started).toBe(true);

    approvals.requestHandler = async (method) => {
      if (method === "exec.approval.list") return [old, { id: "malformed-approval" }, expired, fresh];
      throw new Error(`unexpected approvals request: ${method}`);
    };
    pairing.requestHandler = async (method) => {
      if (method === "device.pair.list") return { pending: [], paired: [] };
      throw new Error(`unexpected pairing request: ${method}`);
    };
    await approvals.hello(["operator.approvals"], ["approvals"]);
    await pairing.hello(["operator.pairing"]);

    expect(watcher.status()).toMatchObject({
      approvals: "live",
      pairing: "subscribed",
      pairingRevocationCheck: true,
    });
    expect(notified).toEqual([{
      type: "approval",
      eventId: "approval-fresh",
      createdAtMs: fresh.createdAtMs,
      expiresAtMs: fresh.expiresAtMs,
      approvalId: "approval-fresh",
      sessionKey: "agent:main:session-1",
      agentId: "main",
      replay: true,
    }]);
    expect(JSON.stringify(notified)).not.toContain("must not be forwarded");
    expect(store.mutateLedger).not.toHaveBeenCalled();
    expect(approvals.requests.map(({ method }) => method)).toContain("exec.approval.list");
    expect(pairing.requests.map(({ method }) => method)).toContain("device.pair.list");

    await watcher.stop();
  });

  it("routes approvals through the trusted client without losing pairing status or events", async () => {
    const { store } = storeHarness();
    const harness = apiHarness();
    const notified: PushEvent[] = [];
    const watcher = await startWatcher(harness.api, async (event) => {
      notified.push(event);
    }, store);

    try {
      await vi.waitFor(() => expect(harness.approvalClients).toHaveLength(1));
      const approvals = harness.approvalClients[0];
      expect(approvals).toBeDefined();
      if (approvals === undefined) return;

      const pairing = harness.combinedClients[0]!;
      approvals.requestHandler = async () => [];
      pairing.requestHandler = async () => ({ pending: [], paired: [] });

      await pairing.hello(["operator.pairing"]);
      expect(watcher.status()).toMatchObject({
        approvals: "connecting",
        pairing: "subscribed",
        pairingRevocationCheck: true,
      });

      await approvals.hello([]);
      expect(watcher.status()).toMatchObject({
        approvals: "unavailable",
        pairing: "subscribed",
        pairingRevocationCheck: true,
      });

      await approvals.hello(["operator.approvals"], ["approvals"]);
      expect(watcher.status()).toMatchObject({
        approvals: "live",
        pairing: "subscribed",
        pairingRevocationCheck: true,
      });
      await pairing.event("exec.approval.requested", approval(
        "untrusted-duplicate",
        Date.now(),
        Date.now() + 60_000,
      ));
      await approvals.event("exec.approval.requested", approval(
        "approval-live",
        Date.now(),
        Date.now() + 60_000,
      ));
      await pairing.event("device.pair.requested", {
        requestId: "pairing-live",
        deviceId: "new-device",
        displayName: "New phone",
        platform: "iOS",
        silent: false,
        ts: Date.now(),
      });

      expect(notified.map(({ type }) => type)).toEqual(["approval", "pairing"]);
      expect(watcher.status()).toMatchObject({
        approvals: "live",
        pairing: "live",
        pairingRevocationCheck: true,
      });

      approvals.connectError(new Error("temporary approvals connection loss"));
      expect(watcher.status()).toMatchObject({
        approvals: "connecting",
        pairing: "live",
        pairingRevocationCheck: true,
      });
      pairing.connectError(new Error("temporary pairing connection loss"));
      expect(watcher.status()).toMatchObject({
        approvals: "connecting",
        pairing: "unavailable",
        pairingRevocationCheck: false,
      });
      expect(harness.combinedOptions).toEqual([{
        clientDisplayName: "Barb Companion",
        mode: "backend",
        caps: [],
        scopes: ["operator.pairing"],
      }]);
    } finally {
      await watcher.stop();
    }
  });

  it("does not notify or write the ledger when an approval resolves", async () => {
    const { store } = storeHarness();
    const harness = apiHarness();
    const notify = vi.fn();
    const watcher = await startWatcher(harness.api, notify, store);
    await vi.waitFor(() => expect(harness.approvalClients).toHaveLength(1));
    const client = harness.approvalClients[0]!;
    client.requestHandler = async () => [];
    await client.hello(["operator.approvals"], ["approvals"]);
    await client.event("exec.approval.resolved", {
      id: "approval-1",
      decision: "approved",
    });

    expect(notify).not.toHaveBeenCalled();
    expect(store.mutateLedger).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it("uses a dedicated questions scope and emits only safe fields for pending question requests", async () => {
    const { store } = storeHarness();
    const harness = apiHarness();
    const notified: PushEvent[] = [];
    const watcher = await startWatcher(harness.api, async (event) => {
      notified.push(event);
    }, store);

    try {
      await vi.waitFor(() => expect(harness.questionsClients).toHaveLength(1));
      const questions = harness.questionsClients[0]!;
      const approvals = harness.approvalClients[0]!;
      const pairing = harness.combinedClients[0]!;
      const pending = questionRecord();
      questions.requestHandler = async (method) => {
        throw new Error(`questions must not be listed or replayed: ${method}`);
      };
      approvals.requestHandler = async () => [];
      pairing.requestHandler = async () => ({ pending: [], paired: [] });

      await approvals.hello(["operator.approvals"], ["approvals"]);
      await pairing.hello(["operator.pairing"]);
      await questions.hello(["operator.questions"]);
      await questions.event("question.requested", pending);
      await approvals.event("question.requested", pending);
      await pairing.event("question.requested", pending);
      await questions.event("question.resolved", pending);

      expect(harness.questionsOptions).toEqual([{
        clientDisplayName: "Barb Companion",
        mode: "backend",
        caps: [],
        scopes: ["operator.questions"],
      }]);
      expect(questions.started).toBe(true);
      expect(questions).not.toBe(approvals);
      expect(questions).not.toBe(pairing);
      expect(watcher.status()).toMatchObject({
        approvals: "live",
        pairing: "subscribed",
        questions: "live",
      });
      expect(notified).toEqual([{
        type: "question",
        eventId: "question-record-1",
        createdAtMs: pending.createdAtMs,
        expiresAtMs: pending.expiresAtMs,
        questionId: "question-record-1",
        sessionKey: "agent:main:session-1",
      }]);
      expect(await watcher.isPending(notified[0]!)).toBe(true);
      expect(await watcher.isPending({ ...notified[0]!, expiresAtMs: Date.now() })).toBe(false);
      expect(questions.requests).toEqual([]);
      expect(JSON.stringify(notified)).not.toContain("Question text must not be forwarded");
      expect(JSON.stringify(notified)).not.toContain("Answer text must not be forwarded");
    } finally {
      await watcher.stop();
    }
  });

  it("flags secret-store credential requests without forwarding the value", async () => {
    const { store } = storeHarness();
    const harness = apiHarness();
    const notified: PushEvent[] = [];
    const watcher = await startWatcher(harness.api, async (event) => {
      notified.push(event);
    }, store);

    try {
      await vi.waitFor(() => expect(harness.questionsClients).toHaveLength(1));
      const questions = harness.questionsClients[0]!;
      questions.requestHandler = async (method) => {
        throw new Error(`questions must not be listed or replayed: ${method}`);
      };
      await questions.hello(["operator.questions"]);

      const now = Date.now();
      const secret = questionRecord({
        id: "secret-record-1",
        questions: [{
          questionId: "api_key",
          header: "API key",
          question: "Enter the key. It must not be forwarded.",
          options: [],
          isSecret: true,
          secretStore: {
            name: "STRIPE_API_KEY",
            kind: "secret",
            allowedHosts: ["api.example.test"],
            reason: "Needed for checkout",
          },
          secretStoreExisting: { updatedAtMs: now, updatedBy: "ipad" },
        }],
        answers: ["s3cr3t-value-must-not-be-forwarded"],
      });
      await questions.event("question.requested", secret);

      // Anything that is not exactly one secret-store question stays generic.
      const secretQuestion = secret.questions[0] as Record<string, unknown>;
      const withoutStore = questionRecord({
        id: "plain-secret-1",
        questions: [{ ...secretQuestion, secretStore: undefined }],
      });
      await questions.event("question.requested", withoutStore);
      const mixed = questionRecord({
        id: "mixed-record-1",
        questions: [secretQuestion, { questionId: "other", question: "Pick one.", options: [] }],
      });
      await questions.event("question.requested", mixed);

      expect(notified).toEqual([
        {
          type: "question",
          eventId: "secret-record-1",
          createdAtMs: secret.createdAtMs,
          expiresAtMs: secret.expiresAtMs,
          questionId: "secret-record-1",
          sessionKey: "agent:main:session-1",
          secretStoreName: "STRIPE_API_KEY",
        },
        {
          type: "question",
          eventId: "plain-secret-1",
          createdAtMs: withoutStore.createdAtMs,
          expiresAtMs: withoutStore.expiresAtMs,
          questionId: "plain-secret-1",
          sessionKey: "agent:main:session-1",
        },
        {
          type: "question",
          eventId: "mixed-record-1",
          createdAtMs: mixed.createdAtMs,
          expiresAtMs: mixed.expiresAtMs,
          questionId: "mixed-record-1",
          sessionKey: "agent:main:session-1",
        },
      ]);
      expect(JSON.stringify(notified)).not.toContain("s3cr3t");
      expect(JSON.stringify(notified)).not.toContain("Enter the key");
    } finally {
      await watcher.stop();
    }
  });

  it("ignores malformed, non-pending, resolved, and expired question events", async () => {
    const { store } = storeHarness();
    const harness = apiHarness();
    const notify = vi.fn(async (_event: PushEvent) => {});
    const watcher = await startWatcher(harness.api, notify, store);

    try {
      await vi.waitFor(() => expect(harness.questionsClients).toHaveLength(1));
      const questions = harness.questionsClients[0]!;
      await questions.hello(["operator.questions"]);
      const valid = questionRecord();
      for (const record of [
        { ...valid, id: "  " },
        { ...valid, sessionKey: "\n " },
        { ...valid, sessionKey: undefined },
        { ...valid, status: "answered" },
        { ...valid, status: "cancelled" },
        { ...valid, createdAtMs: Number.NaN },
        { ...valid, expiresAtMs: Date.now() },
        { ...valid, expiresAtMs: Number.NaN },
      ]) {
        await questions.event("question.requested", record);
      }
      await questions.event("question.resolved", valid);

      expect(notify).not.toHaveBeenCalled();
      expect(questions.requests).toEqual([]);
    } finally {
      await watcher.stop();
    }
  });

  it("keeps questions scope and connection status independent from approvals and pairing", async () => {
    const { store } = storeHarness();
    const harness = apiHarness();
    const notify = vi.fn(async (_event: PushEvent) => {});
    const watcher = await startWatcher(harness.api, notify, store);

    try {
      await vi.waitFor(() => expect(harness.questionsClients).toHaveLength(1));
      const questions = harness.questionsClients[0]!;
      const approvals = harness.approvalClients[0]!;
      const pairing = harness.combinedClients[0]!;
      approvals.requestHandler = async () => [];
      pairing.requestHandler = async () => ({ pending: [], paired: [] });
      await approvals.hello(["operator.approvals"], ["approvals"]);
      await pairing.hello(["operator.pairing"]);

      await questions.hello([]);
      await questions.event("question.requested", questionRecord());
      expect(watcher.status()).toMatchObject({
        approvals: "live",
        pairing: "subscribed",
        questions: "unavailable",
      });
      expect(notify).not.toHaveBeenCalled();

      await questions.hello(["operator.questions"]);
      expect(watcher.status().questions).toBe("live");
      questions.connectError(new Error("temporary question disconnect"));
      expect(watcher.status()).toMatchObject({
        approvals: "live",
        pairing: "subscribed",
        questions: "connecting",
      });
    } finally {
      await watcher.stop();
    }
  });

  it("uses the capped retry schedule for questions and stop cancels a pending retry", async () => {
    vi.useFakeTimers();
    const { store } = storeHarness();
    let attempts = 0;
    const harness = apiHarness({
      makeQuestions: () => {
        attempts += 1;
        throw new Error("temporary question-client failure");
      },
    });
    const watcher = await startWatcher(harness.api, async () => {}, store);
    await flush();

    try {
      expect(attempts).toBe(1);
      for (const [delay, expectedAttempts] of [
        [1_000, 2],
        [2_000, 3],
        [4_000, 4],
        [8_000, 5],
        [16_000, 6],
        [30_000, 7],
        [30_000, 8],
      ]) {
        await vi.advanceTimersByTimeAsync(delay);
        expect(attempts).toBe(expectedAttempts);
      }
      await vi.advanceTimersByTimeAsync(29_999);
      expect(attempts).toBe(8);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(9);
      expect(harness.approvalClients).toHaveLength(1);
    } finally {
      await watcher.stop();
    }

    const attemptsAtStop = attempts;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts).toBe(attemptsAtStop);
  });

  it("marks pairing live only after receiving a request, skips silent and already-registered targets, and persists the observation", async () => {
    const { store } = storeHarness([device("registered-device")]);
    const harness = apiHarness();
    const notify = vi.fn(async (_event: PushEvent) => {});
    const watcher = await startWatcher(harness.api, notify, store);
    const client = harness.combinedClients[0]!;
    client.requestHandler = async () => [];
    await client.hello(["operator.pairing"]);

    expect(watcher.status().pairing).toBe("subscribed");
    await client.event("device.pair.requested", {
      requestId: "silent-request",
      deviceId: "new-device",
      silent: true,
      ts: Date.now(),
    });
    await client.event("device.pair.requested", {
      requestId: "existing-request",
      deviceId: "registered-device",
      silent: false,
      ts: Date.now(),
    });
    expect(notify).not.toHaveBeenCalled();

    await client.event("device.pair.requested", {
      requestId: "new-request",
      deviceId: "new-device",
      displayName: "New phone",
      platform: "iOS",
      silent: false,
      ts: Date.now(),
      publicKey: "must not be forwarded",
      scopes: ["operator.admin"],
      remoteIp: "192.0.2.1",
    });

    expect(watcher.status().pairing).toBe("live");
    expect(harness.state.keyedStore.register).toHaveBeenCalledWith(
      "pairing-event-received",
      true,
    );
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      type: "pairing",
      eventId: "new-request",
      requestId: "new-request",
      deviceId: "new-device",
      displayName: "New phone",
      platform: "iOS",
      silent: false,
    }));
    expect(JSON.stringify(notify.mock.calls)).not.toContain("must not be forwarded");
    expect(JSON.stringify(notify.mock.calls)).not.toContain("192.0.2.1");
    expect(JSON.stringify(notify.mock.calls)).not.toContain("operator.admin");

    await watcher.stop();
  });

  it("restores the pairing live status only when the persisted receipt and current scope both exist", async () => {
    const state = pluginStateHarness(new Map([["pairing-event-received", true]]));
    const { store } = storeHarness();
    const harness = apiHarness({ state });
    const watcher = await startWatcher(harness.api, async () => {}, store);
    const client = harness.combinedClients[0]!;
    client.requestHandler = async () => [];
    await client.hello(["operator.pairing"]);
    expect(watcher.status().pairing).toBe("live");
    await watcher.stop();

    const withoutScope = apiHarness({ state });
    const secondWatcher = await startWatcher(withoutScope.api, async () => {}, store);
    withoutScope.combinedClients[0]!.connectError(new Error("operator.pairing scope refused"));
    await flush();
    expect(secondWatcher.status().pairing).toBe("unavailable");
    await secondWatcher.stop();
  });

  it.each([
    ["explicit pairing-scope refusal", "connect-error"],
    ["missing granted pairing scope", "missing-scope"],
  ])("keeps the approvals watcher independent after %s", async (_label, reason) => {
    const { store } = storeHarness();
    const harness = apiHarness();
    const watcher = await startWatcher(harness.api, async () => {}, store);
    const combined = harness.combinedClients[0]!;
    combined.requestHandler = async () => [];
    await vi.waitFor(() => expect(harness.approvalClients).toHaveLength(1));

    if (reason === "connect-error") {
      combined.connectError(new Error("operator.pairing scope refused"));
    } else {
      await combined.hello([]);
    }
    await vi.waitFor(() => expect(combined.stopped).toBe(1));

    expect(harness.api.createPairingClient).toHaveBeenCalledTimes(1);
    expect(harness.approvalClients).toHaveLength(1);
    expect(watcher.status().pairing).toBe("unavailable");
    expect(watcher.status().pairingRevocationCheck).toBe(false);
    expect(watcher.status().reason).toMatch(/pairing scope/i);

    const approvals = harness.approvalClients[0]!;
    await approvals.hello(["operator.approvals"], ["approvals"]);
    expect(watcher.status().approvals).toBe("live");
    expect(approvals.requests.map(({ method }) => method)).toContain("exec.approval.list");

    await watcher.stop();
  });

  it("falls back when a pairing scope-upgrade refusal omits the requested scope name", async () => {
    const { store } = storeHarness();
    const harness = apiHarness();
    const watcher = await startWatcher(harness.api, async () => {}, store);
    const combined = harness.combinedClients[0]!;
    await vi.waitFor(() => expect(harness.approvalClients).toHaveLength(1));

    combined.connectError({
      code: "NOT_PAIRED",
      details: {
        code: "PAIRING_REQUIRED",
        reason: "scope-upgrade",
        requestId: "pairing-request",
      },
    });
    expect(combined.stopped).toBe(1);
    expect(harness.api.createPairingClient).toHaveBeenCalledTimes(1);
    expect(harness.approvalClients).toHaveLength(1);
    expect(watcher.status().pairing).toBe("unavailable");
    await watcher.stop();
  });

  it("reports approvals unavailable when the approval scope is not granted", async () => {
    const { store } = storeHarness();
    const harness = apiHarness();
    const watcher = await startWatcher(harness.api, async () => {}, store);
    const approvals = harness.approvalClients[0]!;
    const client = harness.combinedClients[0]!;
    approvals.requestHandler = async () => [];
    client.requestHandler = async () => ({ pending: [], paired: [] });
    await approvals.hello([]);
    await client.hello(["operator.pairing"]);

    expect(watcher.status()).toMatchObject({
      approvals: "unavailable",
      pairing: "subscribed",
      pairingRevocationCheck: true,
    });
    expect(harness.combinedOptions[0]?.caps).toEqual([]);
    expect(client.requests.map(({ method }) => method)).toContain("device.pair.list");
    expect(approvals.requests.map(({ method }) => method)).not.toContain("exec.approval.list");
    await watcher.stop();
  });

  it("checks pending approval and pairing events by id and returns false without pairing scope", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00.000Z"));
    const { store } = storeHarness();
    const harness = apiHarness();
    const watcher = await startWatcher(harness.api, async () => {}, store);
    await vi.waitFor(() => expect(harness.approvalClients).toHaveLength(1));
    const approvals = harness.approvalClients[0]!;
    const pairing = harness.combinedClients[0]!;
    approvals.requestHandler = async (method) => {
      if (method === "exec.approval.list") return [approval("approval-pending", Date.now() - 1_000, Date.now() + 1_000)];
      throw new Error(`unexpected approvals request: ${method}`);
    };
    pairing.requestHandler = async (method) => {
      if (method === "device.pair.list") {
        return {
          pending: [{ requestId: "pairing-pending", deviceId: "new-device" }],
          paired: [],
        };
      }
      throw new Error(`unexpected pairing request: ${method}`);
    };
    await approvals.hello(["operator.approvals"], ["approvals"]);
    await pairing.hello(["operator.pairing"]);
    const approvalEvent: PushEvent = {
      type: "approval",
      eventId: "approval-pending",
      approvalId: "approval-pending",
      createdAtMs: Date.now() - 1_000,
      expiresAtMs: Date.now() + 1_000,
    };
    const pairingEvent: PushEvent = {
      type: "pairing",
      eventId: "pairing-pending",
      requestId: "pairing-pending",
      deviceId: "new-device",
      createdAtMs: Date.now(),
      silent: false,
    };
    expect(await watcher.isPending(approvalEvent)).toBe(true);
    expect(await watcher.isPending(pairingEvent)).toBe(true);
    expect(await watcher.isPending({ ...approvalEvent, approvalId: "not-pending" })).toBe(false);

    await watcher.stop();

    const noPairScope = apiHarness();
    const fallbackWatcher = await startWatcher(noPairScope.api, async () => {}, store);
    await vi.waitFor(() => expect(noPairScope.approvalClients).toHaveLength(1));
    noPairScope.combinedClients[0]!.connectError(new Error("operator.pairing scope refused"));
    expect(await fallbackWatcher.isPending(pairingEvent)).toBe(false);
    expect(noPairScope.approvalClients[0]!.requests).toHaveLength(0);
    await fallbackWatcher.stop();
  });

  it("revokes absent registrations only from complete paired lists and retries reconciliation on resolution", async () => {
    vi.useFakeTimers();
    const { store, current } = storeHarness([
      device("still-paired"),
      device("unpaired"),
    ]);
    const harness = apiHarness();
    const watcher = await startWatcher(harness.api, async () => {}, store);
    const client = harness.combinedClients[0]!;
    let pairListCalls = 0;
    client.requestHandler = async (method) => {
      if (method === "device.pair.list") {
        pairListCalls += 1;
        if (pairListCalls === 1) throw new Error("temporary failure");
        if (pairListCalls === 2) return { paired: [{ deviceId: "still-paired" }] };
        return {
          pending: [],
          paired: [{ deviceId: "still-paired" }],
        };
      }
      throw new Error(`unexpected request: ${method}`);
    };
    await client.hello(["operator.pairing"]);
    await flush();
    expect(current.has("unpaired")).toBe(true);
    expect(store.removeDevice).not.toHaveBeenCalled();

    await client.event("device.pair.resolved", {
      requestId: "resolved-request",
      deviceId: "another-device",
      decision: "approved",
      ts: Date.now(),
    });
    await flush();
    expect(store.removeDevice).not.toHaveBeenCalled();
    expect(current.has("still-paired")).toBe(true);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await flush();
    expect(store.removeDevice).toHaveBeenCalledTimes(1);
    expect(store.removeDevice).toHaveBeenCalledWith("unpaired");
    await watcher.stop();
  });

  it("does not revoke a registration created while the paired list is in flight", async () => {
    const { store, current } = storeHarness([device("already-paired")]);
    const harness = apiHarness();
    const watcher = await startWatcher(harness.api, async () => {}, store);
    const client = harness.combinedClients[0]!;
    client.requestHandler = async (method) => {
      if (method === "device.pair.list") {
        current.set("just-registered", device("just-registered"));
        return {
          pending: [],
          paired: [{ deviceId: "already-paired" }],
        };
      }
      throw new Error(`unexpected request: ${method}`);
    };

    await client.hello(["operator.pairing"]);

    expect(current.has("just-registered")).toBe(true);
    expect(store.removeDevice).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it("starts pairing reconciliation without waiting for replay notification work", async () => {
    const { store } = storeHarness([device("unpaired")]);
    const harness = apiHarness();
    let releaseNotify!: () => void;
    const blockedNotify = new Promise<void>((resolve) => {
      releaseNotify = resolve;
    });
    const watcher = await startWatcher(harness.api, async () => blockedNotify, store);
    await vi.waitFor(() => expect(harness.approvalClients).toHaveLength(1));
    const approvals = harness.approvalClients[0]!;
    const pairing = harness.combinedClients[0]!;
    approvals.requestHandler = async (method) => {
      if (method === "exec.approval.list") {
        return [approval("approval-live", Date.now(), Date.now() + 60_000)];
      }
      throw new Error(`unexpected approvals request: ${method}`);
    };
    pairing.requestHandler = async (method) => {
      if (method === "device.pair.list") {
        return { pending: [], paired: [] };
      }
      throw new Error(`unexpected pairing request: ${method}`);
    };

    const approvalHello = approvals.hello(["operator.approvals"], ["approvals"]);
    const pairingHello = pairing.hello(["operator.pairing"]);
    await vi.waitFor(() => expect(store.removeDevice).toHaveBeenCalledWith("unpaired"));

    releaseNotify();
    await Promise.all([approvalHello, pairingHello]);
    await watcher.stop();
  });

  it("backs off approval-helper creation from one to thirty seconds and stop clears retries", async () => {
    vi.useFakeTimers();
    const { store } = storeHarness();
    let failures = 0;
    const harness = apiHarness({
      makeApprovals: (callbacks) => {
        failures += 1;
        if (failures <= 7) throw new Error("temporary helper failure");
        return new FakeClient(callbacks);
      },
    });
    const watcher = await startWatcher(harness.api, async () => {}, store);
    expect(harness.combinedClients[0]?.started).toBe(true);
    expect(failures).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(failures).toBe(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(failures).toBe(3);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(failures).toBe(4);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(failures).toBe(5);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(failures).toBe(6);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(failures).toBe(7);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(failures).toBe(8);

    await watcher.stop();
    expect(harness.approvalClients[0]?.stopped).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failures).toBe(8);
  });

  it("stop releases clients and periodic subscriptions/timers", async () => {
    vi.useFakeTimers();
    const { store } = storeHarness();
    const harness = apiHarness();
    const watcher = await startWatcher(harness.api, async () => {}, store);
    await vi.waitFor(() => expect(harness.approvalClients).toHaveLength(1));
    await vi.waitFor(() => expect(harness.questionsClients).toHaveLength(1));
    const approvals = harness.approvalClients[0]!;
    const pairing = harness.combinedClients[0]!;
    const questions = harness.questionsClients[0]!;
    approvals.requestHandler = async () => [];
    pairing.requestHandler = async () => ({ pending: [], paired: [] });
    questions.requestHandler = async (method) => {
      throw new Error(`questions must not be listed or replayed: ${method}`);
    };
    await approvals.hello(["operator.approvals"], ["approvals"]);
    await pairing.hello(["operator.pairing"]);
    await questions.hello(["operator.questions"]);
    await flush();

    await watcher.stop();
    expect(approvals.stopped).toBe(1);
    expect(pairing.stopped).toBe(1);
    expect(questions.stopped).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(pairing.requests.filter(({ method }) => method === "device.pair.list")).toHaveLength(1);
    expect(approvals.requests.filter(({ method }) => method === "exec.approval.list")).toHaveLength(1);
  });
});
