import { randomUUID } from "node:crypto";
import { shouldPush } from "./gate.js";
import { invalidateTarget, type DeviceStore } from "./store.js";
import type { ParsedConfig } from "./config.js";
import { buildSend } from "./text.js";
import type { NotifPrefs, PushEvent, Snapshot } from "./types.js";
import type { PushLedger } from "./ledger.js";
import {
  classify,
  type RelayClient,
  type RelayResponse,
} from "./relay-client.js";
import type {
  PluginClass,
  RelayErrorCode,
  SendResponse,
} from "./wire/v1.js";
import type { GatewayWatcher } from "./triggers/watcher.js";

const SAFE_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
  "PayloadTooLarge",
  "ExpiredProviderToken",
  "InvalidProviderToken",
  "MissingProviderToken",
  "BadCertificate",
  "BadCertificateEnvironment",
  "BadCertificateRevoked",
  "TopicDisallowed",
  "TooManyRequests",
  "InternalServerError",
  "ServiceUnavailable",
  "TooManyProviderTokenUpdates",
  "bad_request",
  "unauthorized",
  "invalid_send_key",
  "topic_not_allowed",
  "payload_too_large",
  "rate_limited",
  "apns_unavailable",
]);

export interface DispatcherOptions {
  store: DeviceStore;
  ledger: PushLedger;
  relay: Pick<RelayClient, "register" | "send">;
  config: () => ParsedConfig;
  getPrefs: (deviceId: string) => Promise<NotifPrefs | undefined>;
  watcher: Pick<GatewayWatcher, "isPending">;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  onRelayFault?: (message: string) => void;
  logger?: {
    warn(message: string): void;
  };
}

export interface PushDispatcher {
  /** Resolves after the initial sends; eligible retries continue in the background. */
  notify(event: PushEvent): Promise<void>;
  testAlert(deviceId: string): Promise<SendResponse>;
  /** Waits for all currently scheduled retry sequences to settle. */
  waitForRetries(): Promise<void>;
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

function replayIsNewerThanRegistration(
  registeredAt: string,
  event: PushEvent,
): boolean {
  if (!event.replay) return true;
  const registeredAtMs = Date.parse(registeredAt);
  return Number.isFinite(registeredAtMs) && event.createdAtMs > registeredAtMs;
}

function isExpired(event: PushEvent, at: number): boolean {
  return event.expiresAtMs !== undefined &&
    (!Number.isFinite(event.expiresAtMs) || event.expiresAtMs <= at);
}

function reasonFromResponse(response: RelayResponse): string {
  if (typeof response.body === "object" && response.body !== null) {
    const body = response.body as Record<string, unknown>;
    for (const value of [body.reason, body.error]) {
      if (typeof value === "string" && SAFE_REASONS.has(value)) {
        return value;
      }
    }
  }
  return "unexpected relay response";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameSnapshot(left: Snapshot, right: Snapshot): boolean {
  return left.deviceId === right.deviceId &&
    left.registrationId === right.registrationId &&
    left.clientRegistrationId === right.clientRegistrationId &&
    left.target.kind === right.target.kind &&
    left.target.token === right.target.token &&
    left.target.environment === right.target.environment &&
    left.target.topic === right.target.topic &&
    left.activityId === right.activityId;
}

function retryAfterMilliseconds(response: RelayResponse, at: number): number {
  if (typeof response.body !== "object" || response.body === null) return 0;
  const retryAfter = (response.body as Record<string, unknown>).retryAfter;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter)) {
    return Math.max(0, retryAfter * 1_000);
  }
  if (typeof retryAfter !== "string" || retryAfter.trim().length === 0) return 0;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(retryAfter);
  return Number.isFinite(date) ? Math.max(0, date - at) : 0;
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;

const RELAY_ERROR_CODES = new Set<RelayErrorCode>([
  "bad_request",
  "unauthorized",
  "invalid_send_key",
  "topic_not_allowed",
  "payload_too_large",
  "rate_limited",
  "apns_unavailable",
]);

function isRelayErrorCode(value: unknown): value is RelayErrorCode {
  return typeof value === "string" &&
    RELAY_ERROR_CODES.has(value as RelayErrorCode);
}

function normalizeSendResponse(value: unknown): SendResponse {
  if (!isRecord(value)) return { ok: false, error: "apns_unavailable" };

  if (
    value.ok === false &&
    isRelayErrorCode(value.error)
  ) {
    return { ok: false, error: value.error };
  }

  if (
    typeof value.ok !== "boolean" ||
    typeof value.apnsStatus !== "number" ||
    !Number.isInteger(value.apnsStatus) ||
    value.apnsStatus < 100 ||
    value.apnsStatus > 599
  ) {
    return { ok: false, error: "apns_unavailable" };
  }

  const normalized: {
    ok: boolean;
    apnsStatus: number;
    reason?: string;
    retryAfter?: string;
  } = {
    ok: value.ok,
    apnsStatus: value.apnsStatus,
  };
  if (typeof value.reason === "string" && SAFE_REASONS.has(value.reason)) {
    normalized.reason = value.reason;
  }
  if (typeof value.retryAfter === "string" && value.retryAfter.length <= 128) {
    const seconds = Number(value.retryAfter);
    if (
      (Number.isFinite(seconds) && seconds >= 0) ||
      Number.isFinite(Date.parse(value.retryAfter))
    ) {
      normalized.retryAfter = value.retryAfter;
    }
  }
  return normalized;
}

export function createDispatcher(options: DispatcherOptions): PushDispatcher {
  const now = options.now ?? Date.now;
  const logger = options.logger ?? { warn: (message: string) => console.warn(message) };
  const retryTasks = new Set<Promise<void>>();

  async function applyResult(
    snapshot: Snapshot,
    response: RelayResponse,
    terminalRekey = false,
  ): Promise<PluginClass> {
    const resultClass = classify(response.status, response.body);
    const reason = reasonFromResponse(response);
    const current = await options.store.applyIfCurrent(snapshot, (record) => {
      if (resultClass === "ok") {
        record.lastOkAt = new Date(now()).toISOString();
      } else if (resultClass === "token-dead") {
        invalidateTarget(record, snapshot, reason, new Date(now()).toISOString());
      } else if (resultClass === "bug") {
        record.lastError = reason;
      } else if (resultClass === "re-key" && terminalRekey) {
        record.lastError = "invalid_send_key";
      }
    });
    if (
      current &&
      (resultClass === "relay-fault" ||
        (resultClass === "re-key" && terminalRekey))
    ) {
      try {
        options.onRelayFault?.(
          resultClass === "re-key" ? "invalid_send_key" : reason,
        );
      } catch {
        // Status reporting must not affect delivery.
      }
    }
    return resultClass;
  }

  async function refreshSendKey(
    snapshot: Snapshot,
  ): Promise<Snapshot | undefined> {
    let registrationResponse: RelayResponse | undefined;
    let newSendKey: string | undefined;
    let registrationClass: PluginClass | undefined;
    const current = await options.store.applyIfCurrent(
      snapshot,
      async (record) => {
        try {
          registrationResponse = await options.relay.register({
            token: snapshot.target.token,
            kind: snapshot.target.kind,
            environment: snapshot.target.environment,
            topic: snapshot.target.topic,
          });
        } catch {
          registrationResponse = {
            status: 0,
            body: { error: "network_error" },
          };
        }

        const body = registrationResponse.body;
        if (
          registrationResponse.status === 200 &&
          isRecord(body) &&
          body.ok === true &&
          typeof body.sendKey === "string" &&
          body.sendKey.length > 0
        ) {
          newSendKey = body.sendKey;
          record.targets.alert.sendKey = body.sendKey;
          return;
        }

        registrationClass = classify(
          registrationResponse.status,
          registrationResponse.body,
        );
        if (registrationClass === "bug") {
          record.lastError = reasonFromResponse(registrationResponse);
        }
      },
    );
    if (!current || newSendKey === undefined) {
      if (
        current &&
        registrationClass === "relay-fault" &&
        registrationResponse !== undefined
      ) {
        try {
          options.onRelayFault?.(reasonFromResponse(registrationResponse));
        } catch {
          // Status reporting must not affect delivery.
        }
      }
      return undefined;
    }

    const refreshed = await options.store.snapshot(snapshot.deviceId);
    return refreshed !== undefined && sameSnapshot(snapshot, refreshed)
      ? refreshed
      : undefined;
  }

  async function sendRequest(
    snapshot: Snapshot,
    event: PushEvent,
    mode: ParsedConfig["mode"],
  ): Promise<RelayResponse> {
    try {
      return await options.relay.send(buildSend(snapshot, event, mode));
    } catch {
      return { status: 0, body: { error: "network_error" } };
    }
  }

  async function prepareSend(
    event: PushEvent,
    deviceId: string,
    previousSnapshot?: Snapshot,
  ) {
    const config = options.config();
    const at = now();
    if (!config.enabled || config.mode === "invalid" || isExpired(event, at)) {
      return undefined;
    }
    const device = await options.store.getDevice(deviceId);
    if (
      device === undefined ||
      !replayIsNewerThanRegistration(device.registeredAt, event)
    ) {
      return undefined;
    }
    const snapshot = await options.store.snapshot(deviceId);
    if (
      snapshot === undefined ||
      snapshot.registrationId !== device.registrationId ||
      snapshot.clientRegistrationId !== device.clientRegistrationId ||
      (previousSnapshot !== undefined &&
        !sameSnapshot(previousSnapshot, snapshot))
    ) {
      return undefined;
    }

    const preferences = await options.getPrefs(deviceId) ?? defaultPrefs();
    if (!shouldPush(device, preferences, event, config, at)) return undefined;
    return { config, snapshot };
  }

  async function sendReserved(
    event: PushEvent,
    config: ParsedConfig,
    initialSnapshot: Snapshot,
    key: string,
    reservation: string,
    rekeyAttempted: boolean,
  ): Promise<{
    snapshot: Snapshot;
    response: RelayResponse;
    resultClass: PluginClass;
    rekeyAttempted: boolean;
    mayRetry: boolean;
  }> {
    let snapshot = initialSnapshot;
    let response = await sendRequest(snapshot, event, config.mode);
    let resultClass = classify(response.status, response.body);
    if (resultClass === "re-key" && !rekeyAttempted) {
      rekeyAttempted = true;
      const refreshed = await refreshSendKey(snapshot);
      if (refreshed === undefined) {
        await options.ledger.finish(key, "failed", now(), reservation);
        return {
          snapshot,
          response,
          resultClass,
          rekeyAttempted,
          mayRetry: false,
        };
      }
      snapshot = refreshed;
      response = await sendRequest(snapshot, event, config.mode);
      resultClass = classify(response.status, response.body);
    }
    try {
      resultClass = await applyResult(
        snapshot,
        response,
        resultClass === "re-key" && rekeyAttempted,
      );
    } catch {
      resultClass = classify(response.status, response.body);
    }
    await options.ledger.finish(
      key,
      resultClass === "ok" ? "sent" : "failed",
      now(),
      reservation,
    );
    return {
      snapshot,
      response,
      resultClass,
      rekeyAttempted,
      mayRetry: true,
    };
  }

  function shouldRetry(event: PushEvent, resultClass: PluginClass): boolean {
    return (event.type === "approval" || event.type === "pairing") &&
      (resultClass === "throttled" || resultClass === "transient");
  }

  async function retrySleep(milliseconds: number): Promise<void> {
    if (options.sleep !== undefined) {
      await options.sleep(milliseconds);
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, milliseconds);
      timer.unref?.();
    });
  }

  async function continueRetries(
    event: PushEvent,
    deviceId: string,
    key: string,
    previous: Awaited<ReturnType<typeof sendReserved>>,
    retryNumber: number,
  ): Promise<void> {
    if (!previous.mayRetry || !shouldRetry(event, previous.resultClass)) return;
    const defaultDelay = retryNumber === 1 ? 5_000 : 30_000;
    const delay = Math.max(
      defaultDelay,
      retryAfterMilliseconds(previous.response, now()),
    );
    if (
      !Number.isFinite(delay) ||
      delay > MAX_TIMER_DELAY_MS ||
      (event.expiresAtMs !== undefined &&
        delay >= event.expiresAtMs - now())
    ) {
      return;
    }
    await retrySleep(delay);

    let pending: boolean;
    try {
      pending = await options.watcher.isPending(event);
    } catch {
      return;
    }
    if (!pending) return;

    const next = await prepareSend(event, deviceId, previous.snapshot);
    if (next === undefined) return;
    const reservation = await options.ledger.reserve(key, now(), {
      retryFailed: true,
    });
    if (reservation === undefined) return;

    const result = await sendReserved(
      event,
      next.config,
      next.snapshot,
      key,
      reservation,
      previous.rekeyAttempted,
    );
    if (retryNumber < 2) {
      await continueRetries(event, deviceId, key, result, retryNumber + 1);
    }
  }

  function trackRetry(task: Promise<void>): void {
    const tracked = task
      .catch(() => {
        try {
          logger.warn("Barb Companion could not retry a push notification.");
        } catch {
          // Retry reporting must not create an unhandled background rejection.
        }
      })
      .finally(() => retryTasks.delete(tracked));
    retryTasks.add(tracked);
  }

  async function deliver(
    event: PushEvent,
    deviceId: string,
    prepared: NonNullable<Awaited<ReturnType<typeof prepareSend>>>,
    key: string,
    reservation: string,
  ): Promise<void> {
    const result = await sendReserved(
      event,
      prepared.config,
      prepared.snapshot,
      key,
      reservation,
      false,
    );
    if (shouldRetry(event, result.resultClass)) {
      trackRetry(continueRetries(event, deviceId, key, result, 1));
    }
  }

  async function dispatchToDevice(
    event: PushEvent,
    deviceId: string,
  ): Promise<void> {
    const prepared = await prepareSend(event, deviceId);
    if (prepared === undefined) return;
    const key = `${event.type}:${event.eventId}:${deviceId}:${prepared.snapshot.registrationId}`;
    const reservation = await options.ledger.reserve(key, now());
    if (reservation === undefined) return;
    await deliver(event, deviceId, prepared, key, reservation);
  }

  async function testAlert(deviceId: string): Promise<SendResponse> {
    const config = options.config();
    if (config.mode === "invalid") {
      throw new Error("unsupported content mode");
    }
    if (!config.enabled) {
      throw new Error(config.reason ?? "push is unavailable");
    }

    const device = await options.store.getDevice(deviceId);
    if (device?.targets.alert.state !== "active") {
      throw new Error("no active alert target");
    }
    let snapshot = await options.store.snapshot(deviceId);
    if (
      snapshot === undefined ||
      snapshot.registrationId !== device.registrationId ||
      snapshot.clientRegistrationId !== device.clientRegistrationId
    ) {
      throw new Error("no active alert target");
    }

    const event: PushEvent = {
      type: "test",
      eventId: randomUUID(),
      createdAtMs: now(),
    };
    let response = await sendRequest(snapshot, event, config.mode);
    let rekeyAttempted = false;
    if (classify(response.status, response.body) === "re-key") {
      rekeyAttempted = true;
      const refreshed = await refreshSendKey(snapshot);
      if (refreshed !== undefined) {
        snapshot = refreshed;
        response = await sendRequest(snapshot, event, config.mode);
      }
    }
    try {
      await applyResult(
        snapshot,
        response,
        rekeyAttempted && classify(response.status, response.body) === "re-key",
      );
    } catch {
      // A local status-write failure must not replace the relay result.
    }
    if (response.status === 0) return { ok: false, error: "apns_unavailable" };
    return normalizeSendResponse(response.body);
  }

  return {
    async notify(event) {
      if (event.type === "test") return;
      let devices;
      try {
        devices = await options.store.listDevices();
      } catch {
        logger.warn("Barb Companion could not read registered devices for push dispatch.");
        return;
      }
      await Promise.all(devices.map(async (device) => {
        try {
          await dispatchToDevice(event, device.deviceId);
        } catch {
          logger.warn("Barb Companion could not dispatch a push notification.");
        }
      }));
    },
    testAlert,
    async waitForRetries() {
      await Promise.all([...retryTasks]);
    },
  };
}
