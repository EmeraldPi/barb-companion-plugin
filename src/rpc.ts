import { createHash } from "node:crypto";
import type { ParsedConfig } from "./config.js";
import type { PushDispatcher } from "./dispatch.js";
import type { RelayClient, RelayResponse } from "./relay-client.js";
import type { DeviceStore } from "./store.js";
import type {
  BarbStatus,
  DeviceRecord,
  NotifPrefs,
  NotifPrefsPatch,
  WatcherStatus,
} from "./types.js";

const DEFAULT_BUNDLE_ID = "com.emeraldpi.barb";
const HEALTH_CACHE_MS = 5 * 60 * 1_000;
const HEALTH_TIMEOUT_MS = 2_000;
const UNSUPPORTED_ACTIVITY =
  "live activities unsupported by this plugin version";
const FILTERS_IN_PLUGIN_SETTINGS =
  "session filters are configured in plugin settings";
const METHOD_SCOPES = [
  ["barb.status", "operator.read"],
  ["barb.push.register", "operator.write"],
  ["barb.push.unregister", "operator.write"],
  ["barb.push.test", "operator.write"],
  ["barb.prefs.get", "operator.read"],
  ["barb.prefs.patch", "operator.write"],
] as const;

type UnknownRecord = Record<string, unknown>;
type ErrorCode = "INVALID_REQUEST" | "FORBIDDEN" | "UNAVAILABLE";
type RpcResponseError = { code: ErrorCode; message: string };

export interface GatewayRpcContext {
  params: unknown;
  client?: unknown;
  respond(
    ok: boolean,
    payload?: unknown,
    error?: RpcResponseError,
  ): void;
}

export interface RpcPluginApi {
  registerGatewayMethod(
    name: string,
    handler: (context: GatewayRpcContext) => void | Promise<void>,
    options: { scope: "operator.read" | "operator.write" },
  ): void;
}

export interface RelayHealthStatus {
  reachable: boolean;
  contractOk: boolean;
  lastError?: string;
}

export interface RelayHealthLogger {
  error(message: string): void;
  warn?(message: string): void;
}

export interface RpcRuntime {
  store: DeviceStore;
  dispatcher: Pick<PushDispatcher, "testAlert">;
  watcher: Pick<{ status(): WatcherStatus }, "status">;
}

export interface RpcRegistrationOptions {
  getRuntime: () => RpcRuntime | undefined;
  getConfig: () => ParsedConfig;
  getConversationAccess: () => boolean;
  getHealthStatus: () => Promise<RelayHealthStatus>;
  getRelayLastError: () => string | undefined;
  logger: RelayHealthLogger;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownKeysOnly(
  value: UnknownRecord,
  allowed: readonly string[],
): boolean {
  const keys = new Set(allowed);
  return Object.keys(value).every((key) => keys.has(key));
}

function exactRecord(
  value: unknown,
  allowed: readonly string[],
): UnknownRecord | undefined {
  if (value === undefined) return {};
  if (!isRecord(value) || !ownKeysOnly(value, allowed)) return undefined;
  return value;
}

function callError(
  context: GatewayRpcContext,
  code: ErrorCode,
  message: string,
): void {
  context.respond(false, undefined, { code, message });
}

function identityFromContext(context: GatewayRpcContext): string | undefined {
  if (!isRecord(context.client)) return undefined;
  const connect = context.client.connect;
  if (!isRecord(connect) || !isRecord(connect.device)) return undefined;
  const id = connect.device.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function isAllowedIdentifier(value: unknown, minimum: number, maximum: number): value is string {
  return typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum &&
    Array.from(value).every((character) =>
      /^[A-Za-z0-9-]$/u.test(character)
    );
}

function isHexToken(value: unknown): value is string {
  return typeof value === "string" &&
    value.length >= 64 &&
    value.length <= 200 &&
    Array.from(value).every((character) =>
      /^[A-Fa-f0-9]$/u.test(character)
    );
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" &&
    Number.isFinite(Date.parse(value));
}

export function tokenSha256(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function deviceStatus(record: DeviceRecord): BarbStatus["device"] {
  const target = record.targets.alert;
  return {
    state: target.state,
    clientRegistrationId: record.clientRegistrationId,
    environment: target.environment,
    topic: target.topic,
    tokenSha256: tokenSha256(target.token),
    registeredAt: record.registeredAt,
    ...(target.invalidReason === undefined
      ? {}
      : { invalidReason: target.invalidReason }),
  };
}

function emptyDeviceStatus(): BarbStatus["device"] {
  return { state: "none" };
}

function safeStatus(
  config: ParsedConfig,
  conversationAccess: boolean,
  watcher: WatcherStatus,
  relay: RelayHealthStatus,
  relayLastError: string | undefined,
  device: BarbStatus["device"],
  deviceCount: number,
): BarbStatus {
  const lastError = relayLastError ?? relay.lastError;
  return {
    version: "0.1.0",
    protocol: 1,
    features: { liveActivity: false },
    mode: config.mode,
    relay: {
      url: config.displayUrl,
      reachable: relay.reachable,
      contractOk: relay.contractOk,
      ...(lastError === undefined ? {} : { lastError }),
    },
    events: { ...config.events },
    conversationAccess,
    watcher: { ...watcher },
    device,
    deviceCount,
  };
}

function unavailableMessage(error: unknown): string {
  if (error instanceof Error && error.message === "unsupported content mode") {
    return "unsupported content mode";
  }
  return "Barb Companion is unavailable";
}

function prefsPatch(value: unknown): NotifPrefsPatch | undefined {
  const record = exactRecord(value, [
    "paused",
    "pausedUntil",
    "events",
    "includeBackground",
    "excludeSessionPatterns",
    "sessions",
  ]);
  if (record === undefined) return undefined;

  const patch: NotifPrefsPatch = {};
  if (Object.hasOwn(record, "paused")) {
    if (typeof record.paused !== "boolean") return undefined;
    patch.paused = record.paused;
  }
  if (Object.hasOwn(record, "pausedUntil")) {
    if (record.pausedUntil !== null && !isIsoDate(record.pausedUntil)) {
      return undefined;
    }
    patch.pausedUntil = record.pausedUntil as string | null;
  }
  // Filter keys never reach this parser: the patch handler rejects them
  // explicitly before any write, so a mixed patch cannot half-apply.

  if (Object.hasOwn(record, "events")) {
    const events = exactRecord(record.events, [
      "replies",
      "approvals",
      "pairing",
      "questions",
      "liveActivity",
    ]);
    if (events === undefined) return undefined;
    const eventPatch: NotifPrefsPatch["events"] = {};
    for (const [key, setting] of Object.entries(events)) {
      if (typeof setting !== "boolean") return undefined;
      eventPatch[key as keyof NonNullable<NotifPrefsPatch["events"]>] = setting;
    }
    patch.events = eventPatch;
  }

  if (Object.hasOwn(record, "sessions")) {
    if (!isRecord(record.sessions)) return undefined;
    const sessions: NonNullable<NotifPrefsPatch["sessions"]> = {};
    for (const [sessionKey, setting] of Object.entries(record.sessions)) {
      if (sessionKey.length === 0) return undefined;
      if (setting === null) {
        sessions[sessionKey] = null;
        continue;
      }
      const mute = exactRecord(setting, ["muted", "until"]);
      if (
        mute === undefined ||
        mute.muted !== true ||
        (Object.hasOwn(mute, "until") && !isIsoDate(mute.until))
      ) {
        return undefined;
      }
      sessions[sessionKey] = {
        muted: true,
        ...(typeof mute.until === "string" ? { until: mute.until } : {}),
      };
    }
    patch.sessions = sessions;
  }
  return patch;
}

function withEffectiveFilters(
  prefs: NotifPrefs,
  config: ParsedConfig,
): NotifPrefs {
  return {
    ...prefs,
    includeBackground: config.includeBackgroundSessions,
    excludeSessionPatterns: [...config.excludeSessionPatterns],
  };
}

function logSafely(logger: RelayHealthLogger, message: string): void {
  try {
    logger.error(message);
  } catch {
    // Diagnostics must not affect RPC behavior.
  }
}

function healthFromResponse(response: RelayResponse): RelayHealthStatus {
  if (
    response.status !== 200 ||
    !isRecord(response.body) ||
    response.body.ok !== true
  ) {
    return {
      reachable: false,
      contractOk: false,
      lastError: "relay health check failed",
    };
  }
  const contract = response.body.contract;
  if (Array.isArray(contract) && contract.includes("v1")) {
    return { reachable: true, contractOk: true };
  }
  return {
    reachable: true,
    contractOk: false,
    lastError: "relay does not advertise contract v1",
  };
}

export function createRelayHealthProbe(options: {
  getRelay: () => Pick<RelayClient, "health"> | undefined;
  now?: () => number;
  timeoutMs?: number;
  logger: RelayHealthLogger;
}): () => Promise<RelayHealthStatus> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? HEALTH_TIMEOUT_MS;
  let checkedAt: number | undefined;
  let cached: RelayHealthStatus | undefined;
  let inFlight: Promise<RelayHealthStatus> | undefined;

  return () => {
    const startedAt = now();
    if (
      cached !== undefined &&
      checkedAt !== undefined &&
      startedAt - checkedAt < HEALTH_CACHE_MS
    ) {
      return Promise.resolve(cached);
    }
    if (inFlight !== undefined) return inFlight;

    checkedAt = startedAt;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<RelayHealthStatus>((resolve) => {
      timeout = setTimeout(() => {
        resolve({
          reachable: false,
          contractOk: false,
          lastError: "relay health check timed out",
        });
      }, timeoutMs);
      timeout.unref?.();
    });
    const health = Promise.resolve().then(async () => {
      const relay = options.getRelay();
      if (relay === undefined) {
        return {
          reachable: false,
          contractOk: false,
          lastError: "relay health check failed",
        };
      }
      return healthFromResponse(await relay.health());
    }).catch((): RelayHealthStatus => ({
      reachable: false,
      contractOk: false,
      lastError: "relay health check failed",
    }));

    const probe: Promise<RelayHealthStatus> = Promise.race([health, timedOut])
      .then((result) => {
        cached = result;
        if (result.contractOk === false) {
          const message = result.lastError === "relay does not advertise contract v1"
            ? "Barb Companion relay does not advertise contract v1."
            : result.lastError === "relay health check timed out"
              ? "Barb Companion relay health check timed out."
              : "Barb Companion relay health check failed.";
          logSafely(options.logger, message);
        }
        return result;
      })
      .finally(() => {
        if (timeout !== undefined) clearTimeout(timeout);
        if (inFlight === probe) inFlight = undefined;
      });
    inFlight = probe;
    return probe;
  };
}

export function registerRpcMethods(
  api: RpcPluginApi,
  options: RpcRegistrationOptions,
): void {
  const register = (
    name: (typeof METHOD_SCOPES)[number][0],
    handler: (context: GatewayRpcContext) => Promise<void>,
  ) => {
    const scope = METHOD_SCOPES.find(([method]) => method === name)![1];
    api.registerGatewayMethod(name, handler, { scope });
  };

  const getRequestContext = (
    context: GatewayRpcContext,
  ): { deviceId: string; runtime: RpcRuntime } | undefined => {
    const deviceId = identityFromContext(context);
    if (deviceId === undefined) {
      callError(context, "FORBIDDEN", "authenticated device identity is required");
      return undefined;
    }
    let runtime: RpcRuntime | undefined;
    try {
      runtime = options.getRuntime();
    } catch {
      runtime = undefined;
    }
    if (runtime === undefined) {
      callError(context, "UNAVAILABLE", "Barb Companion is not started");
      return undefined;
    }
    return { deviceId, runtime };
  };

  register("barb.status", async (context) => {
    const params = exactRecord(context.params, []);
    if (params === undefined) {
      callError(context, "INVALID_REQUEST", "unknown or invalid parameters");
      return;
    }
    const request = getRequestContext(context);
    if (request === undefined) return;
    try {
      const config = options.getConfig();
      const [record, devices, health] = await Promise.all([
        request.runtime.store.getDevice(request.deviceId),
        request.runtime.store.listDevices(),
        options.getHealthStatus(),
      ]);
      let watcher = request.runtime.watcher.status();
      if (!isRecord(watcher)) {
        watcher = {
          approvals: "unavailable",
          pairing: "unavailable",
          questions: "unavailable",
          pairingRevocationCheck: false,
        };
      }
      const result = safeStatus(
        config,
        options.getConversationAccess(),
        watcher as unknown as WatcherStatus,
        health,
        options.getRelayLastError(),
        record === undefined ? emptyDeviceStatus() : deviceStatus(record),
        devices.length,
      );
      context.respond(true, result);
    } catch {
      callError(context, "UNAVAILABLE", "Barb Companion status is unavailable");
    }
  });

  register("barb.push.register", async (context) => {
    const raw = isRecord(context.params) ? context.params : undefined;
    if (raw !== undefined && Object.hasOwn(raw, "liveActivityStartToken")) {
      callError(context, "INVALID_REQUEST", UNSUPPORTED_ACTIVITY);
      return;
    }
    const params = exactRecord(context.params, [
      "pushToken",
      "environment",
      "bundleId",
      "clientRegistrationId",
    ]);
    if (
      params === undefined ||
      !isHexToken(params.pushToken) ||
      (params.environment !== "sandbox" &&
        params.environment !== "production") ||
      !isAllowedIdentifier(params.clientRegistrationId, 16, 64) ||
      (params.bundleId !== undefined &&
        params.bundleId !== DEFAULT_BUNDLE_ID)
    ) {
      callError(context, "INVALID_REQUEST", "invalid registration parameters");
      return;
    }
    const request = getRequestContext(context);
    if (request === undefined) return;
    const config = options.getConfig();
    if (config.mode === "invalid") {
      callError(context, "UNAVAILABLE", "unsupported content mode");
      return;
    }
    const topic = params.bundleId === undefined
      ? DEFAULT_BUNDLE_ID
      : params.bundleId as string;
    try {
      await request.runtime.store.registerTarget(request.deviceId, {
        clientRegistrationId: params.clientRegistrationId,
        alert: {
          token: params.pushToken,
          environment: params.environment,
          topic,
        },
      });
      const record = await request.runtime.store.getDevice(request.deviceId);
      if (record === undefined) {
        callError(context, "UNAVAILABLE", "registration could not be stored");
        return;
      }
      context.respond(true, { ok: true, device: deviceStatus(record) });
    } catch {
      callError(context, "UNAVAILABLE", "relay registration failed");
    }
  });

  register("barb.push.unregister", async (context) => {
    if (exactRecord(context.params, []) === undefined) {
      callError(context, "INVALID_REQUEST", "unknown or invalid parameters");
      return;
    }
    const request = getRequestContext(context);
    if (request === undefined) return;
    try {
      const removed = await request.runtime.store.removeDevice(request.deviceId);
      context.respond(true, { ok: true, removed });
    } catch {
      callError(context, "UNAVAILABLE", "device could not be unregistered");
    }
  });

  register("barb.push.test", async (context) => {
    const params = exactRecord(context.params, ["kind"]);
    if (params === undefined) {
      callError(context, "INVALID_REQUEST", "unknown or invalid parameters");
      return;
    }
    if (params.kind === "activity") {
      callError(context, "INVALID_REQUEST", UNSUPPORTED_ACTIVITY);
      return;
    }
    if (params.kind !== undefined && params.kind !== "alert") {
      callError(context, "INVALID_REQUEST", "unsupported test kind");
      return;
    }
    const request = getRequestContext(context);
    if (request === undefined) return;
    const config = options.getConfig();
    if (config.mode === "invalid") {
      callError(context, "UNAVAILABLE", "unsupported content mode");
      return;
    }
    try {
      const result = await request.runtime.dispatcher.testAlert(request.deviceId);
      context.respond(true, result);
    } catch (error) {
      callError(context, "UNAVAILABLE", unavailableMessage(error));
    }
  });

  register("barb.prefs.get", async (context) => {
    if (exactRecord(context.params, []) === undefined) {
      callError(context, "INVALID_REQUEST", "unknown or invalid parameters");
      return;
    }
    const request = getRequestContext(context);
    if (request === undefined) return;
    try {
      const stored = await request.runtime.store.getPrefs(request.deviceId);
      context.respond(
        true,
        withEffectiveFilters(stored, options.getConfig()),
      );
    } catch {
      callError(context, "UNAVAILABLE", "notification preferences are unavailable");
    }
  });

  register("barb.prefs.patch", async (context) => {
    if (
      isRecord(context.params) &&
      (Object.hasOwn(context.params, "includeBackground") ||
        Object.hasOwn(context.params, "excludeSessionPatterns"))
    ) {
      callError(context, "INVALID_REQUEST", FILTERS_IN_PLUGIN_SETTINGS);
      return;
    }
    const patch = prefsPatch(context.params);
    if (patch === undefined) {
      callError(context, "INVALID_REQUEST", "invalid notification preferences");
      return;
    }
    const request = getRequestContext(context);
    if (request === undefined) return;
    try {
      const prefs = await request.runtime.store.patchPrefs(
        request.deviceId,
        patch,
      );
      context.respond(
        true,
        withEffectiveFilters(prefs, options.getConfig()),
      );
    } catch {
      callError(context, "UNAVAILABLE", "notification preferences could not be saved");
    }
  });
}
