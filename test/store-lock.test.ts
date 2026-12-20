import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStore,
  invalidateTarget,
  type RelayRegistrationResult,
  type RegistrationTransferJournal,
} from "../src/store.js";
import type { DeviceRecord, NotifPrefs, Snapshot } from "../src/types.js";
import type { RegisterRequest } from "../src/wire/v1.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function alertTarget(token: string) {
  return {
    token,
    environment: "production" as const,
    topic: "com.emeraldpi.barb",
  };
}

function registration(
  token: string,
  clientRegistrationId = "client-registration-id",
) {
  return {
    clientRegistrationId,
    alert: alertTarget(token),
  };
}

function preferences(paused: boolean): NotifPrefs {
  return {
    paused,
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
  };
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function makeHarness(options: {
  registerWithRelay?: (
    request: RegisterRequest,
  ) => Promise<RelayRegistrationResult>;
  logger?: { error(message: string): void };
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "barb-store-test-"));
  roots.push(root);
  const store = await createStore({
    stateDir: root,
    registerWithRelay: options.registerWithRelay ?? (async (request) => ({
      status: 200,
      body: {
        ok: true,
        sendKey: request.token.toLowerCase().padEnd(64, "s").slice(0, 64),
      },
    })),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    createRegistrationId: randomUUID,
    now: () => new Date("2026-12-04T12:00:00.000Z"),
  });

  return { store, root, directory: join(root, "barb-companion") };
}

describe("durable device store", () => {
  it("leaves the current record and preferences unchanged when relay registration fails", async () => {
    const { store, directory } = await makeHarness();
    await store.registerTarget("device-1", registration("a".repeat(64)));
    const oldPrefs = preferences(true);
    await writeFile(
      join(directory, "prefs.json"),
      JSON.stringify({ "device-1": oldPrefs }),
    );
    const before = await readJson<DeviceRecord[]>(join(directory, "devices.json"));

    const failingStore = await createStore({
      stateDir: roots[roots.length - 1],
      registerWithRelay: async () => ({
        status: 401,
        body: { ok: false, error: "unauthorized" },
      }),
    });

    await expect(
      failingStore.registerTarget("device-1", registration("b".repeat(64))),
    ).rejects.toThrow("relay registration failed");

    expect(await readJson<DeviceRecord[]>(join(directory, "devices.json"))).toEqual(before);
    expect(await readJson<Record<string, NotifPrefs>>(join(directory, "prefs.json"))).toEqual({
      "device-1": oldPrefs,
    });
  });

  it("serializes concurrent token ownership transfers and keeps only the final owner's preferences", async () => {
    const { store, directory } = await makeHarness({
      registerWithRelay: async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return {
          status: 200,
          body: { ok: true, sendKey: request.token.toLowerCase().padEnd(64, "s") },
        };
      },
    });
    const sharedToken = "a".repeat(64);
    await store.registerTarget(
      "old-device",
      registration(sharedToken.toUpperCase(), "rid-old"),
    );

    await writeFile(
      join(directory, "prefs.json"),
      JSON.stringify({
        "old-device": preferences(true),
        "new-device-a": preferences(false),
        "new-device-b": { ...preferences(false), includeBackground: true },
      }),
    );

    await Promise.all([
      store.registerTarget("new-device-a", registration(sharedToken, "rid-a")),
      store.registerTarget("new-device-b", registration(sharedToken, "rid-b")),
    ]);

    const devices = await readJson<DeviceRecord[]>(join(directory, "devices.json"));
    const prefs = await readJson<Record<string, NotifPrefs>>(join(directory, "prefs.json"));
    expect(devices).toHaveLength(1);
    expect(["new-device-a", "new-device-b"]).toContain(devices[0]?.deviceId);
    expect(devices[0]?.targets.alert.token).toBe(sharedToken);
    expect(Object.keys(prefs)).toEqual([devices[0]?.deviceId]);
    expect(prefs[devices[0]!.deviceId]).toEqual(
      devices[0]?.deviceId === "new-device-a"
        ? preferences(false)
        : { ...preferences(false), includeBackground: true },
    );
  });

  it("preserves same-device preferences across a successful replacement registration", async () => {
    const { store, directory } = await makeHarness();
    await writeFile(
      join(directory, "prefs.json"),
      JSON.stringify({ "device-1": preferences(true) }),
    );

    await store.registerTarget("device-1", registration("c".repeat(64)));

    expect(await readJson<Record<string, NotifPrefs>>(join(directory, "prefs.json"))).toEqual({
      "device-1": preferences(true),
    });
  });

  it("defaults legacy question preferences on and persists an explicit opt-out", async () => {
    const { store, directory } = await makeHarness();
    const legacyPrefs = {
      paused: false,
      pausedUntil: null,
      events: {
        replies: true,
        approvals: true,
        pairing: true,
        liveActivity: true,
      },
      includeBackground: false,
      sessions: {},
    };
    await writeFile(
      join(directory, "prefs.json"),
      JSON.stringify({ "legacy-device": legacyPrefs }),
    );

    expect((await store.getPrefs("legacy-device")).events.questions).toBe(true);
    expect((await store.getPrefs("legacy-device")).excludeSessionPatterns)
      .toEqual([]);

    const patched = await store.patchPrefs("legacy-device", {
      events: { questions: false },
    });
    expect(patched.events.questions).toBe(false);
    expect(
      await readJson<Record<string, { events: { questions?: boolean } }>>(
        join(directory, "prefs.json"),
      ),
    ).toMatchObject({ "legacy-device": { events: { questions: false } } });

    const reopened = await createStore({
      stateDir: roots[roots.length - 1]!,
      now: () => new Date("2026-12-04T12:00:00.000Z"),
    });
    expect((await reopened.getPrefs("legacy-device")).events.questions).toBe(false);
  });

  it("preserves legacy stored session filters untouched when patching other preferences", async () => {
    const { store, directory } = await makeHarness();
    // Records saved by older versions may still carry per-device filter
    // fields. They are no longer a policy (plugin settings are), but the
    // stored values must not be deleted or rewritten by unrelated patches.
    await writeFile(
      join(directory, "prefs.json"),
      JSON.stringify({
        "device-1": {
          ...preferences(false),
          includeBackground: true,
          excludeSessionPatterns: ["agent:*:explicit:poller-*"],
          sessions: { "agent:main:muted": { muted: true } },
        },
      }),
    );

    const patched = await store.patchPrefs("device-1", {
      events: { replies: false },
      sessions: { "agent:main:other": { muted: true } },
    });
    expect(patched.excludeSessionPatterns).toEqual([
      "agent:*:explicit:poller-*",
    ]);
    expect(patched.includeBackground).toBe(true);
    expect(patched.events.replies).toBe(false);
    expect(patched.sessions).toEqual({
      "agent:main:muted": { muted: true },
      "agent:main:other": { muted: true },
    });

    const reopened = await createStore({
      stateDir: roots[roots.length - 1]!,
      now: () => new Date("2026-12-04T12:00:00.000Z"),
    });
    const stored = await reopened.getPrefs("device-1");
    expect(stored.excludeSessionPatterns)
      .toEqual(["agent:*:explicit:poller-*"]);
    expect(stored.includeBackground).toBe(true);
    expect((await reopened.getPrefs("device-2")).excludeSessionPatterns)
      .toEqual([]);
  });

  it("does not apply a stale send result after the registration changes", async () => {
    const { store } = await makeHarness();
    await store.registerTarget("device-1", registration("a".repeat(64)));
    const stale = await store.snapshot("device-1");
    expect(stale).toBeDefined();

    await store.registerTarget("device-1", registration("b".repeat(64), "rid-new"));

    const applied = await store.applyIfCurrent(stale as Snapshot, (record) => {
      record.targets.alert.state = "invalid";
      record.targets.alert.invalidReason = "Unregistered";
    });

    expect(applied).toBe(false);
    expect((await store.getDevice("device-1"))?.targets.alert.state).toBe("active");
  });

  it("does not attach an activity id to an alert snapshot", async () => {
    const { store } = await makeHarness();
    await store.registerTarget("device-1", registration("a".repeat(64)));

    expect(await store.snapshot("device-1", "alert", "activity-1")).toBeUndefined();
  });

  it("does not apply a send result when its target tuple changed under the same registration id", async () => {
    const { store, directory } = await makeHarness();
    await store.registerTarget("device-1", registration("a".repeat(64)));
    const stale = await store.snapshot("device-1");
    const devices = await readJson<DeviceRecord[]>(join(directory, "devices.json"));
    devices[0]!.targets.alert.topic = "com.emeraldpi.other";
    await writeFile(join(directory, "devices.json"), JSON.stringify(devices));

    const applied = await store.applyIfCurrent(stale as Snapshot, (record) => {
      record.targets.alert.state = "invalid";
    });

    expect(applied).toBe(false);
    expect((await store.getDevice("device-1"))?.targets.alert).toMatchObject({
      topic: "com.emeraldpi.other",
      state: "active",
    });
  });

  it("marks a current dead alert invalid without deleting its preferences", async () => {
    const { store, directory } = await makeHarness();
    await store.registerTarget("device-1", registration("a".repeat(64)));
    const prefs = preferences(true);
    await writeFile(join(directory, "prefs.json"), JSON.stringify({ "device-1": prefs }));
    const current = await store.snapshot("device-1");
    expect(current).toBeDefined();

    const applied = await store.applyIfCurrent(current as Snapshot, (record, snapshot) => {
      invalidateTarget(record, snapshot, "Unregistered", "2026-12-04T12:01:00.000Z");
    });

    expect(applied).toBe(true);
    expect((await store.getDevice("device-1"))?.targets.alert).toMatchObject({
      state: "invalid",
      invalidReason: "Unregistered",
      invalidAt: "2026-12-04T12:01:00.000Z",
    });
    expect(await readJson<Record<string, NotifPrefs>>(join(directory, "prefs.json"))).toEqual({
      "device-1": prefs,
    });
  });

  it("removes only the dead Live Activity target and preserves the alert target", async () => {
    const { store } = await makeHarness();
    await store.registerTarget("device-1", {
      ...registration("a".repeat(64)),
      liveActivityStart: alertTarget("b".repeat(64)),
    });
    const start = await store.snapshot("device-1", "liveactivity");
    expect(start).toBeDefined();

    const applied = await store.applyIfCurrent(start as Snapshot, (record, snapshot) => {
      invalidateTarget(record, snapshot, "Unregistered", "2026-12-04T12:01:00.000Z");
    });

    expect(applied).toBe(true);
    const device = await store.getDevice("device-1");
    expect(device?.targets.alert.state).toBe("active");
    expect(device?.targets.liveActivityStart).toBeUndefined();
  });

  it("removes only the matching dead activity registration", async () => {
    const { store, directory } = await makeHarness();
    await store.registerTarget("device-1", {
      ...registration("a".repeat(64)),
      liveActivityStart: alertTarget("b".repeat(64)),
    });
    const devices = await readJson<DeviceRecord[]>(join(directory, "devices.json"));
    devices[0]!.activities = [
      {
        activityId: "activity-1",
        sessionKey: "session-1",
        target: {
          kind: "liveactivity",
          ...alertTarget("c".repeat(64)),
          sendKey: "d".repeat(64),
          state: "active",
        },
        startedAt: "2026-12-04T12:00:00.000Z",
      },
      {
        activityId: "activity-2",
        sessionKey: "session-2",
        target: {
          kind: "liveactivity",
          ...alertTarget("e".repeat(64)),
          sendKey: "f".repeat(64),
          state: "active",
        },
        startedAt: "2026-12-04T12:00:00.000Z",
      },
    ];
    await writeFile(join(directory, "devices.json"), JSON.stringify(devices));
    const firstActivity = await store.snapshot("device-1", "liveactivity", "activity-1");
    expect(firstActivity).toBeDefined();

    const applied = await store.applyIfCurrent(
      firstActivity as Snapshot,
      (record, snapshot) => invalidateTarget(
        record,
        snapshot,
        "Unregistered",
        "2026-12-04T12:01:00.000Z",
      ),
    );

    expect(applied).toBe(true);
    expect((await store.getDevice("device-1"))?.activities?.map(({ activityId }) => activityId))
      .toEqual(["activity-2"]);
  });

  it("loads missing state with private permissions and quarantines corrupt state without logging contents", async () => {
    const root = await mkdtemp(join(tmpdir(), "barb-store-corrupt-"));
    roots.push(root);
    const directory = join(root, "barb-companion");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "devices.json"), "TOP_SECRET malformed data");
    const diagnostics: string[] = [];

    const store = await createStore({
      stateDir: root,
      registerWithRelay: async () => ({ status: 200, body: { ok: true, sendKey: "s".repeat(64) } }),
      logger: { error: (message) => diagnostics.push(message) },
    });

    expect(await store.getDevice("device-1")).toBeUndefined();
    const names = await readdir(directory);
    expect(names.some((name) => name.startsWith("devices.json.corrupt-"))).toBe(true);
    for (const name of ["devices.json", "prefs.json", "ledger.json"]) {
      expect((await stat(join(directory, name))).mode & 0o777).toBe(0o600);
    }
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect(diagnostics.join("\n")).not.toContain("TOP_SECRET");
    expect(diagnostics.length).toBeGreaterThan(0);
  });

  it("falls back under ~/.openclaw when no SDK state root is available", async () => {
    const home = await mkdtemp(join(tmpdir(), "barb-store-home-"));
    roots.push(home);
    const store = await createStore({
      homeDir: home,
      resolveSdkStateDir: async () => undefined,
      registerWithRelay: async () => ({ status: 200, body: { ok: true, sendKey: "s".repeat(64) } }),
    });

    expect(store.directory).toBe(join(home, ".openclaw", "barb-companion"));
    expect(await readdir(store.directory)).toEqual(
      expect.arrayContaining(["devices.json", "prefs.json", "ledger.json"]),
    );
  });

  it("uses the SDK-resolved state root when available", async () => {
    const root = await mkdtemp(join(tmpdir(), "barb-store-sdk-root-"));
    roots.push(root);
    const sdkStateDir = join(root, "openclaw-state");
    const store = await createStore({
      homeDir: root,
      resolveSdkStateDir: () => sdkStateDir,
      registerWithRelay: async () => ({ status: 200, body: { ok: true, sendKey: "s".repeat(64) } }),
    });

    expect(store.directory).toBe(join(sdkStateDir, "barb-companion"));
  });

  it("recovers an interrupted ownership transfer before exposing stored records", async () => {
    const { directory, store } = await makeHarness();
    await store.registerTarget("old-device", registration("a".repeat(64), "rid-old"));
    await writeFile(
      join(directory, "prefs.json"),
      JSON.stringify({
        "old-device": preferences(true),
        "new-device": preferences(false),
      }),
    );
    const newRecord: DeviceRecord = {
      deviceId: "new-device",
      registrationId: "registration-new",
      clientRegistrationId: "rid-new",
      targets: {
        alert: {
          kind: "alert",
          ...alertTarget("a".repeat(64)),
          sendKey: "s".repeat(64),
          state: "active",
        },
      },
      registeredAt: "2026-12-04T12:00:00.000Z",
    };
    const journal: RegistrationTransferJournal = {
      version: 1,
      record: newRecord,
      removeDeviceIds: ["old-device"],
    };
    await writeFile(
      join(directory, "registration-transfer.json"),
      JSON.stringify(journal),
    );

    const recovered = await createStore({
      stateDir: roots[roots.length - 1],
      registerWithRelay: async () => ({ status: 200, body: { ok: true, sendKey: "s".repeat(64) } }),
    });

    expect(await recovered.getDevice("old-device")).toBeUndefined();
    expect(await recovered.getDevice("new-device")).toEqual(newRecord);
    expect(await readJson<Record<string, NotifPrefs>>(join(directory, "prefs.json"))).toEqual({
      "new-device": preferences(false),
    });
    expect(await readdir(directory)).not.toContain("registration-transfer.json");
  });

  it("does not lose concurrent writes for different devices", async () => {
    const registerWithRelay = vi.fn(async (request: RegisterRequest) => ({
      status: 200,
      body: { ok: true, sendKey: request.token.toLowerCase().padEnd(64, "s") },
    }));
    const { store, directory } = await makeHarness({ registerWithRelay });

    await Promise.all([
      store.registerTarget("device-a", registration("a".repeat(64))),
      store.registerTarget("device-b", registration("b".repeat(64))),
    ]);

    expect(registerWithRelay).toHaveBeenCalledTimes(2);
    const devices = await readJson<DeviceRecord[]>(join(directory, "devices.json"));
    expect(devices.map(({ deviceId }) => deviceId).sort()).toEqual(["device-a", "device-b"]);
  });

  it("serializes callbacks for one device while allowing a different device lock to proceed", async () => {
    const { store } = await makeHarness();
    let active = 0;
    let sameDeviceSecondStarted = false;
    let releaseFirst!: () => void;
    let signalFirstStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve;
    });

    const first = store.withDeviceLock("device-a", async () => {
      active += 1;
      signalFirstStarted();
      await firstGate;
      active -= 1;
    });
    await firstStarted;
    const second = store.withDeviceLock("device-a", () => {
      sameDeviceSecondStarted = true;
    });
    await store.withDeviceLock("device-b", () => {
      expect(active).toBe(1);
    });
    expect(sameDeviceSecondStarted).toBe(false);

    releaseFirst();
    await Promise.all([first, second]);
    expect(sameDeviceSecondStarted).toBe(true);
  });

  it("serializes CLI-style removal with a gateway store instance", async () => {
    const { store: gatewayStore } = await makeHarness();
    const stateDir = roots[roots.length - 1]!;
    await gatewayStore.registerTarget("device-1", registration("a".repeat(64)));
    const cliStore = await createStore({ stateDir });

    let signalLocked!: () => void;
    let releaseLock!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const gatewayOperation = gatewayStore.withDeviceLock("device-1", async () => {
      signalLocked();
      await gate;
    });
    await locked;

    let removeFinished = false;
    const removal = cliStore.removeDevice("device-1").then((removed) => {
      removeFinished = true;
      return removed;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(removeFinished).toBe(false);

    releaseLock();
    await gatewayOperation;
    await expect(removal).resolves.toBe(true);
    await expect(gatewayStore.getDevice("device-1")).resolves.toBeUndefined();
  });

  it("waits for another store instance before writing shared state files", async () => {
    const { store: gatewayStore, directory } = await makeHarness();
    const stateDir = roots[roots.length - 1]!;
    const cliStore = await createStore({ stateDir });
    const stateLock = join(directory, ".store-state.lock");
    await mkdir(stateLock);

    let writeFinished = false;
    const write = cliStore.patchPrefs("device-1", { paused: true }).then((prefs) => {
      writeFinished = true;
      return prefs;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(writeFinished).toBe(false);

    await rm(stateLock, { recursive: true, force: true });
    await expect(write).resolves.toMatchObject({ paused: true });
    await expect(gatewayStore.getPrefs("device-1")).resolves.toMatchObject({
      paused: true,
    });
  });

  it("removes both the record and its preferences on explicit device removal", async () => {
    const { store, directory } = await makeHarness();
    await store.registerTarget("device-1", registration("a".repeat(64)));
    await writeFile(
      join(directory, "prefs.json"),
      JSON.stringify({ "device-1": preferences(true) }),
    );

    expect(await store.removeDevice("device-1")).toBe(true);
    expect(await store.getDevice("device-1")).toBeUndefined();
    expect(await readJson<Record<string, NotifPrefs>>(join(directory, "prefs.json")))
      .not.toHaveProperty("device-1");
  });

  it("lists a cloned snapshot of every registered device", async () => {
    const { store } = await makeHarness();
    await store.registerTarget("device-1", registration("a".repeat(64)));
    await store.registerTarget("device-2", registration("b".repeat(64)));

    const devices = await store.listDevices();
    expect(devices.map((device) => device.deviceId)).toEqual(["device-1", "device-2"]);
    devices[0]!.targets.alert.state = "invalid";
    expect((await store.getDevice("device-1"))?.targets.alert.state).toBe("active");
  });
});
