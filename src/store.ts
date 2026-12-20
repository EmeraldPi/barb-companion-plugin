import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { lock as acquireFileLock } from "proper-lockfile";
import { normalizePrefs } from "./gate.js";
import { parseStoredExcludeSessionPatterns } from "./session-patterns.js";
import type {
  ActivityRegistration,
  DeviceRecord,
  EventSwitches,
  NotifPrefs,
  NotifPrefsPatch,
  SessionPreference,
  Snapshot,
  Target,
} from "./types.js";
import type {
  Environment,
  RegisterRequest,
  TargetKind,
} from "./wire/v1.js";

export interface RelayRegistrationResult {
  status: number;
  body: unknown;
}

export interface RegisterTargetValue {
  token: string;
  environment: Environment;
  topic: string;
}

export interface RegisterTargetParams {
  clientRegistrationId: string;
  alert: RegisterTargetValue;
  liveActivityStart?: RegisterTargetValue;
}

export interface RegistrationTransferJournal {
  version: 1;
  record: DeviceRecord;
  removeDeviceIds: string[];
}

export interface DeviceStoreOptions {
  /** OpenClaw's resolved state root; the plugin stores data in its own subdirectory. */
  stateDir?: string;
  /** Injectable SDK resolver, primarily useful when the optional peer is absent. */
  resolveSdkStateDir?: () => string | undefined | Promise<string | undefined>;
  /** Isolated home directory for tests; production defaults to os.homedir(). */
  homeDir?: string;
  registerWithRelay?: (
    request: RegisterRequest,
  ) => Promise<RelayRegistrationResult>;
  logger?: {
    error(message: string): void;
  };
  now?: () => Date;
  createRegistrationId?: () => string;
}

export interface DeviceStore {
  readonly directory: string;
  withDeviceLock<T>(id: string, fn: () => T | Promise<T>): Promise<T>;
  mutateLedger<T>(mutate: (ledger: Record<string, unknown>) => T): Promise<T>;
  registerTarget(id: string, params: RegisterTargetParams): Promise<DeviceRecord>;
  removeDevice(id: string): Promise<boolean>;
  getPrefs(id: string): Promise<NotifPrefs>;
  patchPrefs(id: string, patch: NotifPrefsPatch): Promise<NotifPrefs>;
  snapshot(
    id: string,
    kind?: TargetKind,
    activityId?: string,
  ): Promise<Snapshot | undefined>;
  applyIfCurrent(
    snapshot: Snapshot,
    fn: (record: DeviceRecord, snapshot: Snapshot) => void | Promise<void>,
  ): Promise<boolean>;
  getDevice(id: string): Promise<DeviceRecord | undefined>;
  listDevices(): Promise<DeviceRecord[]>;
}

interface StoreData {
  devices: DeviceRecord[];
  prefs: Record<string, unknown>;
  ledger: Record<string, unknown>;
}

interface QueueState {
  tail: Promise<void>;
}

type StateValidator<T> = (value: unknown) => value is T;

const STATE_IMPORT = "openclaw/plugin-sdk/state-paths";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isTarget(value: unknown, kind: TargetKind): value is Target {
  return isRecord(value) &&
    value.kind === kind &&
    isString(value.token) &&
    (value.environment === "sandbox" || value.environment === "production") &&
    isString(value.topic) &&
    isString(value.sendKey) &&
    (value.state === "active" || value.state === "invalid");
}

function isActivityRegistration(value: unknown): value is ActivityRegistration {
  return isRecord(value) &&
    isString(value.activityId) &&
    isString(value.sessionKey) &&
    isString(value.startedAt) &&
    isTarget(value.target, "liveactivity");
}

function isDeviceRecord(value: unknown): value is DeviceRecord {
  if (!isRecord(value) || !isRecord(value.targets)) return false;
  return isString(value.deviceId) &&
    isString(value.registrationId) &&
    isString(value.clientRegistrationId) &&
    isString(value.registeredAt) &&
    isTarget(value.targets.alert, "alert") &&
    (value.targets.liveActivityStart === undefined ||
      isTarget(value.targets.liveActivityStart, "liveactivity")) &&
    (value.activities === undefined ||
      (Array.isArray(value.activities) && value.activities.every(isActivityRegistration)));
}

function isDevices(value: unknown): value is DeviceRecord[] {
  return Array.isArray(value) && value.every(isDeviceRecord);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

function defaultPrefs(): NotifPrefs {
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
  };
}

function parsePrefs(value: unknown, now: number): NotifPrefs {
  const defaults = defaultPrefs();
  if (!isRecord(value)) return defaults;

  const events: EventSwitches = { ...defaults.events };
  if (isRecord(value.events)) {
    for (const key of Object.keys(events) as Array<keyof EventSwitches>) {
      if (typeof value.events[key] === "boolean") {
        events[key] = value.events[key] as boolean;
      }
    }
  }

  const sessions: Record<string, SessionPreference> = {};
  if (isRecord(value.sessions)) {
    for (const [key, session] of Object.entries(value.sessions)) {
      if (
        key.length > 0 &&
        isRecord(session) &&
        session.muted === true &&
        (session.until === undefined || isString(session.until))
      ) {
        sessions[key] = {
          muted: true,
          ...(isString(session.until) ? { until: session.until } : {}),
        };
      }
    }
  }

  return normalizePrefs({
    paused: typeof value.paused === "boolean" ? value.paused : defaults.paused,
    pausedUntil: value.pausedUntil === null || isString(value.pausedUntil)
      ? value.pausedUntil
      : defaults.pausedUntil,
    events,
    includeBackground: typeof value.includeBackground === "boolean"
      ? value.includeBackground
      : defaults.includeBackground,
    excludeSessionPatterns: parseStoredExcludeSessionPatterns(
      value.excludeSessionPatterns,
    ),
    sessions,
  }, now);
}

function isJournal(value: unknown): value is RegistrationTransferJournal {
  return isRecord(value) &&
    value.version === 1 &&
    isDeviceRecord(value.record) &&
    Array.isArray(value.removeDeviceIds) &&
    value.removeDeviceIds.every(isString);
}

async function resolveSdkStateDir(): Promise<string | undefined> {
  try {
    const module = await import(STATE_IMPORT) as {
      resolveStateDir?: () => string;
    };
    const directory = module.resolveStateDir?.();
    return typeof directory === "string" && directory.length > 0
      ? directory
      : undefined;
  } catch {
    return undefined;
  }
}

function enqueue<T>(queue: QueueState, operation: () => Promise<T>): Promise<T> {
  const result = queue.tail.then(operation);
  queue.tail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function createDeviceLocks(
  withProcessLock: <T>(id: string, fn: () => T | Promise<T>) => Promise<T>,
) {
  const tails = new Map<string, Promise<void>>();

  async function withLock<T>(id: string, fn: () => T | Promise<T>): Promise<T> {
    const previous = tails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const tail = previous.then(() => gate);
    tails.set(id, tail);
    await previous;

    try {
      return await withProcessLock(id, fn);
    } finally {
      release();
      if (tails.get(id) === tail) tails.delete(id);
    }
  }

  async function withLocks<T>(ids: string[], fn: () => T | Promise<T>): Promise<T> {
    const sorted = [...new Set(ids)].sort();
    const acquire = (index: number): Promise<T> => index === sorted.length
      ? Promise.resolve(fn())
      : withLock(sorted[index]!, () => acquire(index + 1));
    return acquire(0);
  }

  return { withLock, withLocks };
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isInvalidJson(error: unknown): boolean {
  return error instanceof SyntaxError;
}

function makeQuarantinePath(path: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${path}.corrupt-${timestamp}-${randomUUID()}`;
}

function targetForSnapshot(
  record: DeviceRecord,
  snapshot: Snapshot,
): Target | undefined {
  if (snapshot.target.kind === "alert") {
    return snapshot.activityId === undefined ? record.targets.alert : undefined;
  }
  if (snapshot.activityId !== undefined) {
    return record.activities?.find(
      (activity) => activity.activityId === snapshot.activityId,
    )?.target;
  }
  return record.targets.liveActivityStart;
}

function sameTarget(target: Target | undefined, snapshot: Snapshot): boolean {
  return target !== undefined &&
    target.kind === snapshot.target.kind &&
    target.token === snapshot.target.token &&
    target.environment === snapshot.target.environment &&
    target.topic === snapshot.target.topic;
}

function snapshotTarget(target: Target, deviceId: string, record: DeviceRecord, activityId?: string): Snapshot {
  return {
    deviceId,
    registrationId: record.registrationId,
    clientRegistrationId: record.clientRegistrationId,
    target: {
      kind: target.kind,
      token: target.token,
      environment: target.environment,
      topic: target.topic,
    },
    sendKey: target.sendKey,
    ...(activityId === undefined ? {} : { activityId }),
  };
}

export function invalidateTarget(
  record: DeviceRecord,
  snapshot: Snapshot,
  reason: string,
  at: string,
): void {
  if (snapshot.target.kind === "alert") {
    record.targets.alert.state = "invalid";
    record.targets.alert.invalidReason = reason;
    record.targets.alert.invalidAt = at;
    return;
  }
  if (snapshot.activityId !== undefined) {
    record.activities = (record.activities ?? []).filter(
      (activity) => activity.activityId !== snapshot.activityId,
    );
    return;
  }
  delete record.targets.liveActivityStart;
}

export async function createStore(options: DeviceStoreOptions = {}): Promise<DeviceStore> {
  const sdkStateDir = options.stateDir ??
    await (options.resolveSdkStateDir ?? resolveSdkStateDir)();
  const directory = sdkStateDir === undefined
    ? join(options.homeDir ?? homedir(), ".openclaw", "barb-companion")
    : join(sdkStateDir, "barb-companion");
  const files = {
    devices: join(directory, "devices.json"),
    prefs: join(directory, "prefs.json"),
    ledger: join(directory, "ledger.json"),
    transfer: join(directory, "registration-transfer.json"),
  };
  const writerQueue: QueueState = { tail: Promise.resolve() };
  const ownershipQueue: QueueState = { tail: Promise.resolve() };
  const logger = options.logger ?? { error: (message: string) => console.error(message) };
  const now = options.now ?? (() => new Date());
  const createRegistrationId = options.createRegistrationId ?? randomUUID;

  async function withProcessLock<T>(
    target: string,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const release = await acquireFileLock(target, {
      realpath: false,
      stale: 30_000,
      update: 10_000,
      retries: {
        retries: 120,
        factor: 1.2,
        minTimeout: 10,
        maxTimeout: 250,
        randomize: true,
      },
    });
    try {
      return await operation();
    } finally {
      await release();
    }
  }

  const locks = createDeviceLocks((id, operation) =>
    withProcessLock(
      join(directory, `.device-${createHash("sha256").update(id).digest("hex")}`),
      operation,
    )
  );
  const withStoreLock = <T>(operation: () => T | Promise<T>) =>
    withProcessLock(join(directory, ".store-state"), operation);

  async function ensureDirectory(): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }

  async function quarantine(path: string, name: string): Promise<void> {
    const quarantined = makeQuarantinePath(path);
    await rename(path, quarantined);
    await chmod(quarantined, 0o600);
    logger.error(
      `Corrupt Barb Companion state file ${name}; moved it aside and started empty.`,
    );
  }

  async function readStateFile<T>(
    path: string,
    name: string,
    fallback: T,
    validate: StateValidator<T>,
  ): Promise<T> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (isMissing(error)) return fallback;
      throw error;
    }

    let value: unknown;
    try {
      value = JSON.parse(text) as unknown;
    } catch (error) {
      if (!isInvalidJson(error)) throw error;
      await quarantine(path, name);
      return fallback;
    }
    if (!validate(value)) {
      await quarantine(path, name);
      return fallback;
    }
    return value;
  }

  async function loadData(): Promise<StoreData> {
    return {
      devices: await readStateFile(files.devices, "devices.json", [], isDevices),
      prefs: await readStateFile(files.prefs, "prefs.json", {}, isObjectRecord),
      ledger: await readStateFile(files.ledger, "ledger.json", {}, isObjectRecord),
    };
  }

  async function atomicWrite(path: string, value: unknown): Promise<void> {
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await chmod(temporary, 0o600);
      await rename(temporary, path);
      await chmod(path, 0o600);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  async function writeAll(data: StoreData): Promise<void> {
    await atomicWrite(files.devices, data.devices);
    await atomicWrite(files.prefs, data.prefs);
    await atomicWrite(files.ledger, data.ledger);
  }

  async function readJournal(): Promise<RegistrationTransferJournal | undefined> {
    return readStateFile(
      files.transfer,
      "registration-transfer.json",
      undefined,
      isJournal,
    );
  }

  async function applyTransferJournal(journal: RegistrationTransferJournal): Promise<void> {
    const data = await loadData();
    const removeIds = new Set(journal.removeDeviceIds);
    data.devices = data.devices.filter(
      (record) =>
        record.deviceId !== journal.record.deviceId &&
        !removeIds.has(record.deviceId),
    );
    data.devices.push(journal.record);
    for (const id of removeIds) {
      if (id !== journal.record.deviceId) delete data.prefs[id];
    }
    await atomicWrite(files.devices, data.devices);
    await atomicWrite(files.prefs, data.prefs);
  }

  async function recoverTransfer(): Promise<void> {
    const journal = await readJournal();
    if (journal === undefined) return;
    await applyTransferJournal(journal);
    await unlink(files.transfer);
  }

  async function readCurrentDataUnlocked(): Promise<StoreData> {
    await recoverTransfer();
    return loadData();
  }

  async function readCurrentData(): Promise<StoreData> {
    return withStoreLock(readCurrentDataUnlocked);
  }

  async function removeTransferJournal(): Promise<void> {
    try {
      await unlink(files.transfer);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  await enqueue(writerQueue, async () => {
    await ensureDirectory();
    await withStoreLock(async () => {
      await recoverTransfer();
      await writeAll(await loadData());
    });
  });

  async function registerRelayTarget(
    target: RegisterTargetValue,
    kind: TargetKind,
  ): Promise<Target> {
    if (options.registerWithRelay === undefined) {
      throw new Error("relay registration is unavailable");
    }
    const request: RegisterRequest = {
      token: target.token,
      kind,
      environment: target.environment,
      topic: target.topic,
    };
    let result: RelayRegistrationResult;
    try {
      result = await options.registerWithRelay(request);
    } catch {
      throw new Error("relay registration failed");
    }
    if (result.status !== 200 || !isRecord(result.body) ||
      result.body.ok !== true ||
      typeof result.body.sendKey !== "string" ||
      result.body.sendKey.length === 0) {
      throw new Error("relay registration failed");
    }
    return {
      kind,
      token: target.token,
      environment: target.environment,
      topic: target.topic,
      sendKey: result.body.sendKey,
      state: "active",
    } as Target;
  }

  async function findOwners(token: string, exceptId: string): Promise<string[]> {
    const data = await enqueue(writerQueue, readCurrentData);
    const normalizedToken = token.toLowerCase();
    return data.devices
      .filter(
        (record) =>
          record.deviceId !== exceptId &&
          record.targets.alert.token.toLowerCase() === normalizedToken,
      )
      .map((record) => record.deviceId);
  }

  const store: DeviceStore = {
    directory,

    withDeviceLock: <T>(id: string, fn: () => T | Promise<T>) =>
      locks.withLock(id, fn),

    mutateLedger<T>(mutate: (ledger: Record<string, unknown>) => T) {
      return enqueue(writerQueue, () =>
        withStoreLock(async () => {
          const data = await readCurrentDataUnlocked();
          const result = mutate(data.ledger);
          await atomicWrite(files.ledger, data.ledger);
          return result;
        })
      );
    },

    async registerTarget(id, params) {
      return enqueue(ownershipQueue, async () => {
        const ownerIds = await findOwners(params.alert.token, id);
        const lockIds = [...new Set([id, ...ownerIds])];

        return locks.withLocks(lockIds, async () => {
          const beforeRegistration = await enqueue(writerQueue, readCurrentData);
          const currentOwners = beforeRegistration.devices
            .filter(
              (record) =>
                record.deviceId !== id &&
                record.targets.alert.token.toLowerCase() ===
                  params.alert.token.toLowerCase(),
            )
            .map((record) => record.deviceId);
          if (currentOwners.some((ownerId) => !lockIds.includes(ownerId))) {
            throw new Error("device ownership changed during registration");
          }

          const alert = await registerRelayTarget(params.alert, "alert");
          const liveActivityStart = params.liveActivityStart === undefined
            ? undefined
            : await registerRelayTarget(params.liveActivityStart, "liveactivity");
          const record: DeviceRecord = {
            deviceId: id,
            registrationId: createRegistrationId(),
            clientRegistrationId: params.clientRegistrationId,
            targets: {
              alert: alert as Extract<Target, { kind: "alert" }>,
              ...(liveActivityStart === undefined
                ? {}
                : {
                    liveActivityStart: liveActivityStart as Extract<
                      Target,
                      { kind: "liveactivity" }
                    >,
                  }),
            },
            registeredAt: now().toISOString(),
          };

          return enqueue(writerQueue, async () => {
            return withStoreLock(async () => {
              await recoverTransfer();
              const latest = await loadData();
              const latestOwners = latest.devices
                .filter(
                  (device) =>
                    device.deviceId !== id &&
                    device.targets.alert.token.toLowerCase() ===
                      params.alert.token.toLowerCase(),
                )
                .map((device) => device.deviceId);
              if (latestOwners.some((ownerId) => !lockIds.includes(ownerId))) {
                throw new Error("device ownership changed during registration");
              }
              const journal: RegistrationTransferJournal = {
                version: 1,
                record,
                removeDeviceIds: latestOwners,
              };
              await atomicWrite(files.transfer, journal);
              await applyTransferJournal(journal);
              await removeTransferJournal();
              return structuredClone(record);
            });
          });
        });
      });
    },

    async removeDevice(id) {
      return enqueue(ownershipQueue, () =>
        locks.withLock(id, () =>
          enqueue(writerQueue, () =>
            withStoreLock(async () => {
              await recoverTransfer();
              const data = await loadData();
              const nextDevices = data.devices.filter((record) => record.deviceId !== id);
              const hadDevice = nextDevices.length !== data.devices.length;
              const hadPrefs = Object.hasOwn(data.prefs, id);
              if (!hadDevice && !hadPrefs) return false;
              data.devices = nextDevices;
              delete data.prefs[id];
              await atomicWrite(files.devices, data.devices);
              await atomicWrite(files.prefs, data.prefs);
              return true;
            })
          ),
        ),
      );
    },

    async getPrefs(id) {
      return enqueue(writerQueue, async () => {
        const data = await readCurrentData();
        return parsePrefs(data.prefs[id], now().getTime());
      });
    },

    async patchPrefs(id, patch) {
      return locks.withLock(id, () =>
        enqueue(writerQueue, () =>
          withStoreLock(async () => {
            const data = await readCurrentDataUnlocked();
            const current = parsePrefs(data.prefs[id], now().getTime());
            const next: NotifPrefs = {
              ...current,
              ...(patch.paused === undefined ? {} : { paused: patch.paused }),
              ...(patch.pausedUntil === undefined
                ? {}
                : { pausedUntil: patch.pausedUntil }),
              ...(patch.includeBackground === undefined
                ? {}
                : { includeBackground: patch.includeBackground }),
              ...(patch.excludeSessionPatterns === undefined
                ? {}
                : {
                    excludeSessionPatterns: [
                      ...patch.excludeSessionPatterns,
                    ],
                  }),
              events: {
                ...current.events,
                ...(patch.events ?? {}),
              },
              sessions: { ...current.sessions },
            };
            for (const [sessionKey, preference] of Object.entries(
              patch.sessions ?? {},
            )) {
              if (preference === null) {
                delete next.sessions[sessionKey];
              } else {
                next.sessions[sessionKey] = structuredClone(preference);
              }
            }

            const normalized = normalizePrefs(next, now().getTime());
            data.prefs[id] = normalized;
            await atomicWrite(files.prefs, data.prefs);
            return structuredClone(normalized);
          })
        ),
      );
    },

    async snapshot(id, kind = "alert", activityId) {
      if (kind === "alert" && activityId !== undefined) return undefined;
      return locks.withLock(id, () =>
        enqueue(writerQueue, async () => {
          const data = await readCurrentData();
          const record = data.devices.find((device) => device.deviceId === id);
          if (record === undefined) return undefined;
          let target: Target | undefined;
          if (kind === "alert") {
            target = record.targets.alert;
          } else if (activityId !== undefined) {
            target = record.activities?.find(
              (activity) => activity.activityId === activityId,
            )?.target;
          } else {
            target = record.targets.liveActivityStart;
          }
          if (target === undefined || target.state !== "active") return undefined;
          return snapshotTarget(target, id, record, activityId);
        }),
      );
    },

    async applyIfCurrent(snapshot, fn) {
      return locks.withLock(snapshot.deviceId, async () => {
        const before = await enqueue(writerQueue, readCurrentData);
        const current = before.devices.find(
          (record) => record.deviceId === snapshot.deviceId,
        );
        if (
          current === undefined ||
          current.registrationId !== snapshot.registrationId ||
          !sameTarget(targetForSnapshot(current, snapshot), snapshot)
        ) {
          return false;
        }

        const updated = structuredClone(current);
        await fn(updated, snapshot);
        if (updated.deviceId !== snapshot.deviceId) {
          throw new Error("device mutation cannot change the device id");
        }

        return enqueue(writerQueue, () =>
          withStoreLock(async () => {
            await recoverTransfer();
            const latest = await loadData();
            const latestRecord = latest.devices.find(
              (record) => record.deviceId === snapshot.deviceId,
            );
            if (
              latestRecord === undefined ||
              latestRecord.registrationId !== snapshot.registrationId ||
              !sameTarget(targetForSnapshot(latestRecord, snapshot), snapshot)
            ) {
              return false;
            }
            latest.devices = latest.devices.map((record) =>
              record.deviceId === snapshot.deviceId ? updated : record,
            );
            await atomicWrite(files.devices, latest.devices);
            return true;
          })
        );
      });
    },

    async getDevice(id) {
      return enqueue(writerQueue, async () => {
        const data = await readCurrentData();
        const record = data.devices.find((device) => device.deviceId === id);
        return record === undefined ? undefined : structuredClone(record);
      });
    },

    async listDevices() {
      return enqueue(writerQueue, async () => {
        const data = await readCurrentData();
        return structuredClone(data.devices);
      });
    },
  };

  return store;
}
