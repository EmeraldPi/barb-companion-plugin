import { sanitizeDisplayText } from "../text.js";
import type { DeviceStore } from "../store.js";
import type {
  ApprovalPushEvent,
  DeviceRecord,
  PairingPushEvent,
  PushEvent,
  WatcherStatus,
} from "../types.js";

const GATEWAY_RUNTIME_IMPORT = "openclaw/plugin-sdk/gateway-runtime";
const APPROVALS_SCOPE = "operator.approvals";
const PAIRING_SCOPE = "operator.pairing";
const APPROVALS_CAP = "exec-approvals";
const APPROVALS_HELPER_CAP = "approvals";
const MAX_REPLAY_AGE_MS = 10 * 60 * 1_000;
const PAIRING_RECONCILE_INTERVAL_MS = 10 * 60 * 1_000;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const PAIRING_RECEIPT_NAMESPACE = "watcher";
const PAIRING_RECEIPT_KEY = "pairing-event-received";

type UnknownRecord = Record<string, unknown>;

export interface WatcherClientCallbacks {
  onEvent(eventOrFrame: unknown, payload?: unknown): void | Promise<void>;
  onHelloOk(hello: unknown): void | Promise<void>;
  onConnectError(error: unknown): void;
  onClose(code: number, reason: string): void;
}

export interface CombinedClientOptions {
  clientDisplayName: "Barb Companion";
  mode: "backend";
  caps: [typeof APPROVALS_CAP];
  scopes: [typeof APPROVALS_SCOPE, typeof PAIRING_SCOPE];
}

export interface WatcherGatewayClient {
  start(): void;
  stop?(): void;
  stopAndWait?(): Promise<void>;
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
}

interface PairingReceiptStore {
  lookup(key: string): Promise<unknown>;
  register(key: string, value: unknown): Promise<void>;
}

export interface WatcherApi {
  config: unknown;
  logger?: {
    warn?: (message: string) => void;
    error?: (message: string) => void;
  };
  runtime?: {
    config?: {
      current?: () => unknown;
    };
    state?: {
      openKeyedStore?: (options: {
        namespace: string;
        maxEntries: number;
        overflowPolicy: "evict-oldest";
      }) => PairingReceiptStore | Promise<PairingReceiptStore>;
    };
  };
  /** Injectable gateway factories keep watcher policy testable without a gateway host. */
  createCombinedClient?: (
    options: CombinedClientOptions,
    callbacks: WatcherClientCallbacks,
  ) => WatcherGatewayClient | Promise<WatcherGatewayClient>;
  createApprovalsClient?: (
    config: unknown,
    callbacks: WatcherClientCallbacks,
  ) => WatcherGatewayClient | Promise<WatcherGatewayClient>;
}

export interface GatewayWatcher {
  stop(): Promise<void>;
  status(): WatcherStatus;
  isPending(event: PushEvent): Promise<boolean>;
}

interface ParsedApproval {
  event: ApprovalPushEvent;
}

interface ParsedPairingList {
  pairedDeviceIds: string[];
  pending: Array<{
    requestId: string;
    deviceId: string;
    silent?: boolean;
  }>;
}

type ClientMode = "combined" | "approvals";

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordAt(value: unknown, key: string): UnknownRecord | undefined {
  return isRecord(value) && isRecord(value[key]) ? value[key] : undefined;
}

function listValue(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (isRecord(value) && Array.isArray(value.approvals)) return value.approvals;
  return undefined;
}

function parseApproval(value: unknown): ParsedApproval | undefined {
  if (!isRecord(value)) return undefined;
  const approvalId = nonEmptyString(value.id);
  const createdAtMs = finiteNumber(value.createdAtMs);
  const expiresAtMs = finiteNumber(value.expiresAtMs);
  const request = isRecord(value.request) ? value.request : undefined;
  if (
    approvalId === undefined ||
    createdAtMs === undefined ||
    expiresAtMs === undefined ||
    request === undefined
  ) {
    return undefined;
  }

  const sessionKey = nonEmptyString(request.sessionKey);
  const agentId = nonEmptyString(request.agentId);
  const event: ApprovalPushEvent = {
    type: "approval",
    eventId: approvalId,
    createdAtMs,
    expiresAtMs,
    approvalId,
    ...(sessionKey === undefined ? {} : { sessionKey }),
    ...(agentId === undefined ? {} : { agentId }),
  };
  return { event };
}

function parseApprovalList(value: unknown): ApprovalPushEvent[] | undefined {
  const approvals = listValue(value);
  if (approvals === undefined) return undefined;
  const parsed: ApprovalPushEvent[] = [];
  for (const approval of approvals) {
    const result = parseApproval(approval);
    if (result !== undefined) parsed.push(result.event);
  }
  return parsed;
}

function parsePairingList(value: unknown): ParsedPairingList | undefined {
  if (!isRecord(value) || !Array.isArray(value.pending) || !Array.isArray(value.paired)) {
    return undefined;
  }

  const pairedDeviceIds: string[] = [];
  for (const row of value.paired) {
    if (!isRecord(row)) return undefined;
    const deviceId = nonEmptyString(row.deviceId);
    if (deviceId === undefined) return undefined;
    pairedDeviceIds.push(deviceId);
  }

  const pending: ParsedPairingList["pending"] = [];
  for (const row of value.pending) {
    if (!isRecord(row)) return undefined;
    const requestId = nonEmptyString(row.requestId);
    const deviceId = nonEmptyString(row.deviceId);
    if (
      requestId === undefined ||
      deviceId === undefined ||
      (row.silent !== undefined && typeof row.silent !== "boolean")
    ) {
      return undefined;
    }
    pending.push({
      requestId,
      deviceId,
      ...(typeof row.silent === "boolean" ? { silent: row.silent } : {}),
    });
  }

  return { pairedDeviceIds, pending };
}

function approvalFromLiveEvent(value: unknown): ApprovalPushEvent | undefined {
  return parseApproval(value)?.event;
}

function pairingFromLiveEvent(value: unknown): PairingPushEvent | undefined {
  if (!isRecord(value)) return undefined;
  const requestId = nonEmptyString(value.requestId);
  const deviceId = nonEmptyString(value.deviceId);
  const createdAtMs = finiteNumber(value.ts);
  if (requestId === undefined || deviceId === undefined || createdAtMs === undefined) {
    return undefined;
  }
  const displayName = typeof value.displayName === "string"
    ? sanitizeDisplayText(value.displayName, 60)
    : "";
  const platform = typeof value.platform === "string"
    ? sanitizeDisplayText(value.platform, 60)
    : "";
  return {
    type: "pairing",
    eventId: requestId,
    createdAtMs,
    requestId,
    deviceId,
    ...(displayName.length === 0 ? {} : { displayName }),
    ...(platform.length === 0 ? {} : { platform }),
    silent: value.silent === true,
  };
}

function eventFrame(
  eventOrFrame: unknown,
  payload?: unknown,
): { event: string; payload: unknown } | undefined {
  if (typeof eventOrFrame === "string") return { event: eventOrFrame, payload };
  if (!isRecord(eventOrFrame)) return undefined;
  const event = nonEmptyString(eventOrFrame.event);
  if (event === undefined) return undefined;
  return { event, payload: eventOrFrame.payload };
}

function grantedScopes(hello: unknown): Set<string> {
  const scopes = recordAt(hello, "auth")?.scopes;
  if (!Array.isArray(scopes)) return new Set();
  return new Set(scopes.filter((scope): scope is string => typeof scope === "string"));
}

function configFor(api: WatcherApi): unknown {
  try {
    return api.runtime?.config?.current?.() ?? api.config;
  } catch {
    return api.config;
  }
}

function localGatewayClientOptions(
  config: unknown,
  options: CombinedClientOptions,
  callbacks: WatcherClientCallbacks,
): Record<string, unknown> {
  const gateway = recordAt(config, "gateway");
  const auth = gateway === undefined || !isRecord(gateway.auth)
    ? {}
    : gateway.auth;
  const port = finiteNumber(gateway?.port);
  const validPort = port !== undefined && Number.isInteger(port) && port > 0 && port <= 65_535
    ? port
    : 18_789;
  const token = nonEmptyString(auth.token);
  const password = nonEmptyString(auth.password);
  return {
    url: `ws://127.0.0.1:${validPort}`,
    ...(token === undefined ? {} : { token }),
    ...(password === undefined ? {} : { password }),
    clientName: "gateway-client",
    clientDisplayName: options.clientDisplayName,
    mode: options.mode,
    caps: options.caps,
    scopes: options.scopes,
    deviceIdentity: null,
    onEvent: callbacks.onEvent,
    onHelloOk: callbacks.onHelloOk,
    onConnectError: callbacks.onConnectError,
    onClose: callbacks.onClose,
  };
}

interface GatewayRuntimeModule {
  GatewayClient: new (options: Record<string, unknown>) => WatcherGatewayClient;
  createOperatorApprovalsGatewayClient: (options: Record<string, unknown>) => Promise<WatcherGatewayClient>;
}

async function loadGatewayRuntime(): Promise<GatewayRuntimeModule> {
  return await import(GATEWAY_RUNTIME_IMPORT) as unknown as GatewayRuntimeModule;
}

async function createCombinedClient(
  api: WatcherApi,
  callbacks: WatcherClientCallbacks,
): Promise<WatcherGatewayClient> {
  const options: CombinedClientOptions = {
    clientDisplayName: "Barb Companion",
    mode: "backend",
    caps: [APPROVALS_CAP],
    scopes: [APPROVALS_SCOPE, PAIRING_SCOPE],
  };
  if (api.createCombinedClient !== undefined) {
    return api.createCombinedClient(options, callbacks);
  }
  const runtime = await loadGatewayRuntime();
  return new runtime.GatewayClient(
    localGatewayClientOptions(configFor(api), options, callbacks),
  );
}

async function createApprovalsClient(
  api: WatcherApi,
  callbacks: WatcherClientCallbacks,
): Promise<WatcherGatewayClient> {
  const config = configFor(api);
  if (api.createApprovalsClient !== undefined) {
    return api.createApprovalsClient(config, callbacks);
  }
  const runtime = await loadGatewayRuntime();
  return runtime.createOperatorApprovalsGatewayClient({
    config,
    clientDisplayName: "Barb Companion",
    onEvent: callbacks.onEvent,
    onHelloOk: callbacks.onHelloOk,
    onConnectError: callbacks.onConnectError,
    onClose: callbacks.onClose,
  });
}

function isPairingScopeRefusal(error: unknown): boolean {
  if (!isRecord(error)) {
    return typeof error === "string" &&
      /operator\.pairing/u.test(error) &&
      /(scope|refus|denied|grant|permission)/iu.test(error);
  }
  const details = isRecord(error.details) ? error.details : {};
  const text = [
    error.message,
    error.code,
    error.gatewayCode,
    details.reason,
    details.scope,
    details.code,
    details.message,
  ].filter((part): part is string => typeof part === "string").join(" ").toLowerCase();
  const namesPairingScope = text.includes(PAIRING_SCOPE) &&
    ["scope", "refus", "denied", "grant", "permission"].some((part) => text.includes(part));
  const isScopeUpgradeRefusal =
    details.code === "PAIRING_REQUIRED" && details.reason === "scope-upgrade";
  return namesPairingScope || isScopeUpgradeRefusal;
}

function harmlessStop(client: WatcherGatewayClient): Promise<void> {
  try {
    if (client.stopAndWait !== undefined) return client.stopAndWait().catch(() => undefined);
    client.stop?.();
  } catch {
    // Stop is best-effort; no gateway or device data belongs in diagnostics.
  }
  return Promise.resolve();
}

export async function startWatcher(
  api: WatcherApi,
  notify: (event: PushEvent) => Promise<void>,
  store: DeviceStore,
): Promise<GatewayWatcher> {
  let stopped = false;
  let mode: ClientMode = "combined";
  let clientGeneration = 0;
  let activeClient: WatcherGatewayClient | undefined;
  let connected = false;
  let pairingScopeGranted = false;
  let approvalsScopeGranted = false;
  let pairingEventReceived = false;
  let pairingReceiptStore: PairingReceiptStore | undefined;
  let pairingTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = INITIAL_RETRY_MS;
  let pairingRevision = 0;
  let pairingReconcileTail: Promise<void> = Promise.resolve();
  let fallbackTask: Promise<void> | undefined;
  const clients = new Set<WatcherGatewayClient>();
  let statusValue: WatcherStatus = {
    approvals: "connecting",
    pairing: "unavailable",
    pairingRevocationCheck: false,
  };

  const warn = (message: string) => {
    try {
      api.logger?.warn?.(message);
    } catch {
      // Diagnostics must not affect delivery behavior.
    }
  };

  const currentStatus = (): WatcherStatus => ({ ...statusValue });
  const isCurrent = (generation: number) =>
    !stopped && generation === clientGeneration;

  try {
    const openKeyedStore = api.runtime?.state?.openKeyedStore;
    if (openKeyedStore !== undefined) {
      pairingReceiptStore = await openKeyedStore({
        namespace: PAIRING_RECEIPT_NAMESPACE,
        maxEntries: 1,
        overflowPolicy: "evict-oldest",
      });
      pairingEventReceived =
        (await pairingReceiptStore.lookup(PAIRING_RECEIPT_KEY)) === true;
    }
  } catch {
    warn("Barb Companion could not load persisted watcher status.");
  }

  async function stopClient(client: WatcherGatewayClient | undefined): Promise<void> {
    if (client === undefined) return;
    clients.delete(client);
    await harmlessStop(client);
  }

  async function send(event: PushEvent): Promise<void> {
    if (stopped) return;
    try {
      await notify(event);
    } catch {
      warn("Barb Companion could not enqueue a watcher notification.");
    }
  }

  async function request(
    client: WatcherGatewayClient,
    generation: number,
    method: string,
  ): Promise<unknown> {
    if (!isCurrent(generation) || activeClient !== client || !connected) {
      return undefined;
    }
    try {
      const result = await client.request(method);
      if (!isCurrent(generation) || activeClient !== client) return undefined;
      return result;
    } catch {
      return undefined;
    }
  }

  async function replayApprovals(
    client: WatcherGatewayClient,
    generation: number,
  ): Promise<void> {
    const response = await request(client, generation, "exec.approval.list");
    if (response === undefined) return;
    const approvals = parseApprovalList(response);
    if (approvals === undefined) {
      warn("Barb Companion received an incomplete pending-approval list.");
      return;
    }
    const now = Date.now();
    for (const approval of approvals) {
      if (
        !isCurrent(generation) ||
        activeClient !== client ||
        approval.expiresAtMs <= now ||
        now - approval.createdAtMs > MAX_REPLAY_AGE_MS
      ) {
        continue;
      }
      await send({ ...approval, replay: true });
    }
  }

  async function reconcilePairing(
    client: WatcherGatewayClient,
    generation: number,
    revision: number,
  ): Promise<void> {
    let devices;
    try {
      devices = await store.listDevices();
    } catch {
      warn("Barb Companion could not read registered devices for pairing reconciliation.");
      return;
    }

    const response = await request(client, generation, "device.pair.list");
    if (response === undefined) return;
    const list = parsePairingList(response);
    if (
      list === undefined ||
      !isCurrent(generation) ||
      activeClient !== client ||
      revision !== pairingRevision
    ) {
      if (list === undefined) {
        warn("Barb Companion received an incomplete paired-device list.");
      }
      return;
    }

    const pairedIds = new Set(list.pairedDeviceIds);
    for (const device of devices) {
      if (
        !isCurrent(generation) ||
        activeClient !== client ||
        revision !== pairingRevision
      ) {
        return;
      }
      if (!pairedIds.has(device.deviceId)) {
        try {
          await store.removeDevice(device.deviceId);
        } catch {
          warn("Barb Companion could not remove a registration for an unpaired device.");
        }
      }
    }
  }

  function queuePairingReconciliation(
    client: WatcherGatewayClient,
    generation: number,
  ): Promise<void> {
    const revision = pairingRevision;
    const task = pairingReconcileTail.then(
      () => reconcilePairing(client, generation, revision),
      () => reconcilePairing(client, generation, revision),
    );
    pairingReconcileTail = task.catch(() => undefined);
    return task;
  }

  async function acceptPairingEvent(payload: unknown, generation: number): Promise<void> {
    const event = pairingFromLiveEvent(payload);
    if (
      event === undefined ||
      !isCurrent(generation) ||
      !connected ||
      !pairingScopeGranted
    ) {
      return;
    }

    if (!pairingEventReceived) {
      pairingEventReceived = true;
      statusValue = {
        ...statusValue,
        pairing: "live",
      };
      try {
        await pairingReceiptStore?.register(PAIRING_RECEIPT_KEY, true);
      } catch {
        warn("Barb Companion could not persist pairing watcher status.");
      }
    } else {
      statusValue = { ...statusValue, pairing: "live" };
    }

    if (event.silent) return;
    let registered: DeviceRecord | undefined;
    try {
      registered = await store.getDevice(event.deviceId);
    } catch {
      warn("Barb Companion could not check whether a pairing target is registered.");
      return;
    }
    if (registered !== undefined || !isCurrent(generation)) return;
    await send(event);
  }

  async function handleEvent(
    eventOrFrame: unknown,
    payload: unknown,
    generation: number,
  ): Promise<void> {
    if (!isCurrent(generation)) return;
    const frame = eventFrame(eventOrFrame, payload);
    if (frame === undefined) return;

    if (frame.event === "exec.approval.requested") {
      if (!connected || !approvalsScopeGranted) return;
      const approval = approvalFromLiveEvent(frame.payload);
      if (approval === undefined || approval.expiresAtMs <= Date.now()) return;
      await send(approval);
      return;
    }

    if (frame.event === "exec.approval.resolved") {
      // Phase 1 resolution is intentionally silent: no notification and no ledger mutation.
      return;
    }

    if (frame.event === "device.pair.requested") {
      await acceptPairingEvent(frame.payload, generation);
      return;
    }

    if (frame.event === "device.pair.resolved" && pairingScopeGranted) {
      const data = frame.payload;
      if (
        !isRecord(data) ||
        nonEmptyString(data.requestId) === undefined ||
        nonEmptyString(data.deviceId) === undefined
      ) {
        return;
      }
      pairingRevision += 1;
      const client = activeClient;
      if (client !== undefined) {
        await queuePairingReconciliation(client, generation);
      }
    }
  }

  async function fallbackFromCombined(generation: number): Promise<void> {
    if (!isCurrent(generation) || mode !== "combined") return;
    mode = "approvals";
    clientGeneration += 1;
    connected = false;
    pairingScopeGranted = false;
    approvalsScopeGranted = false;
    if (pairingTimer !== undefined) {
      clearInterval(pairingTimer);
      pairingTimer = undefined;
    }
    const previous = activeClient;
    activeClient = undefined;
    statusValue = {
      approvals: "connecting",
      pairing: "unavailable",
      pairingRevocationCheck: false,
      reason: "pairing scope unavailable on this gateway",
    };
    await stopClient(previous);
    if (!stopped) await startApprovalsClient();
  }

  async function handleHello(
    hello: unknown,
    generation: number,
    clientMode: ClientMode,
  ): Promise<void> {
    if (!isCurrent(generation) || activeClient === undefined) return;
    const client = activeClient;
    const scopes = grantedScopes(hello);
    const hasPairingScope = scopes.has(PAIRING_SCOPE);
    if (clientMode === "combined" && !hasPairingScope) {
      await fallbackFromCombined(generation);
      return;
    }

    connected = true;
    pairingScopeGranted = hasPairingScope;
    approvalsScopeGranted = scopes.has(APPROVALS_SCOPE);
    retryDelayMs = INITIAL_RETRY_MS;
    // Hello-ok does not echo handshake caps. Both client constructors request their
    // approval cap, so the granted operator.approvals scope is the post-connect check.
    const approvalsLive = approvalsScopeGranted;
    const pairing = pairingScopeGranted
      ? pairingEventReceived ? "live" : "subscribed"
      : "unavailable";
    const reason = !approvalsLive
      ? "approval events unavailable on this gateway"
      : !pairingScopeGranted
        ? "pairing scope unavailable on this gateway"
        : undefined;
    statusValue = {
      approvals: approvalsLive ? "live" : "unavailable",
      pairing,
      pairingRevocationCheck: pairingScopeGranted,
      ...(reason === undefined ? {} : { reason }),
    };

    if (pairingScopeGranted) {
      pairingRevision += 1;
      if (pairingTimer === undefined) {
        pairingTimer = setInterval(() => {
          if (!stopped && connected && pairingScopeGranted && activeClient !== undefined) {
            void queuePairingReconciliation(activeClient, clientGeneration).catch(() => {
              warn("Barb Companion could not reconcile paired devices.");
            });
          }
        }, PAIRING_RECONCILE_INTERVAL_MS);
        pairingTimer.unref?.();
      }
    } else if (pairingTimer !== undefined) {
      clearInterval(pairingTimer);
      pairingTimer = undefined;
    }

    const replay = approvalsLive
      ? replayApprovals(client, generation)
      : Promise.resolve();
    const reconciliation = pairingScopeGranted
      ? queuePairingReconciliation(client, generation)
      : Promise.resolve();
    await Promise.all([replay, reconciliation]);
  }

  function markDisconnected(generation: number): void {
    if (!isCurrent(generation)) return;
    connected = false;
    const hadApprovalScope = approvalsScopeGranted;
    pairingScopeGranted = false;
    approvalsScopeGranted = false;
    statusValue = {
      approvals: hadApprovalScope ? "connecting" : "unavailable",
      pairing: "unavailable",
      pairingRevocationCheck: false,
      reason: "watcher reconnecting",
    };
  }

  function callbacksFor(
    generation: number,
    clientMode: ClientMode,
  ): WatcherClientCallbacks {
    return {
      onEvent: (eventOrFrame, payload) =>
        handleEvent(eventOrFrame, payload, generation),
      onHelloOk: (hello) => handleHello(hello, generation, clientMode),
      onConnectError: (error) => {
        if (!isCurrent(generation)) return;
        if (clientMode === "combined" && isPairingScopeRefusal(error)) {
          fallbackTask = fallbackFromCombined(generation);
          void fallbackTask.catch(() => {
            warn("Barb Companion could not start its approvals watcher.");
          });
          return;
        }
        markDisconnected(generation);
      },
      onClose: () => markDisconnected(generation),
    };
  }

  function scheduleApprovalsRetry(): void {
    if (stopped || retryTimer !== undefined || mode !== "approvals") return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(MAX_RETRY_MS, retryDelayMs * 2);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void startApprovalsClient();
    }, delay);
    retryTimer.unref?.();
  }

  async function startApprovalsClient(): Promise<void> {
    if (stopped || mode !== "approvals") return;
    const generation = ++clientGeneration;
    const callbacks = callbacksFor(generation, "approvals");
    let client: WatcherGatewayClient;
    try {
      client = await createApprovalsClient(api, callbacks);
    } catch {
      statusValue = {
        approvals: "connecting",
        pairing: "unavailable",
        pairingRevocationCheck: false,
        reason: "approval watcher reconnecting",
      };
      scheduleApprovalsRetry();
      return;
    }
    if (!isCurrent(generation)) {
      await harmlessStop(client);
      return;
    }
    activeClient = client;
    clients.add(client);
    try {
      client.start();
    } catch {
      activeClient = undefined;
      await stopClient(client);
      scheduleApprovalsRetry();
    }
  }

  async function startCombinedClient(): Promise<void> {
    if (stopped || mode !== "combined") return;
    const generation = ++clientGeneration;
    const callbacks = callbacksFor(generation, "combined");
    let client: WatcherGatewayClient;
    try {
      client = await createCombinedClient(api, callbacks);
    } catch {
      await fallbackFromCombined(generation);
      return;
    }
    if (!isCurrent(generation)) {
      await harmlessStop(client);
      return;
    }
    activeClient = client;
    clients.add(client);
    try {
      client.start();
    } catch {
      await fallbackFromCombined(generation);
    }
  }

  await startCombinedClient();

  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      clientGeneration += 1;
      connected = false;
      pairingScopeGranted = false;
      approvalsScopeGranted = false;
      if (pairingTimer !== undefined) {
        clearInterval(pairingTimer);
        pairingTimer = undefined;
      }
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      const current = activeClient;
      activeClient = undefined;
      const pendingFallback = fallbackTask;
      await Promise.all([
        stopClient(current),
        ...(pendingFallback === undefined ? [] : [pendingFallback.catch(() => undefined)]),
        ...[...clients].map((client) => stopClient(client)),
      ]);
    },

    status: currentStatus,

    async isPending(event) {
      if (stopped || !connected || activeClient === undefined) return false;
      const client = activeClient;
      const generation = clientGeneration;
      const now = Date.now();

      if (event.type === "approval") {
        if (
          !approvalsScopeGranted ||
          event.expiresAtMs <= now
        ) {
          return false;
        }
        const response = await request(client, generation, "exec.approval.list");
        const approvals = parseApprovalList(response);
        return approvals?.some(
          (approval) =>
            approval.approvalId === event.approvalId &&
            approval.expiresAtMs > Date.now(),
        ) ?? false;
      }

      if (event.type === "pairing") {
        if (!pairingScopeGranted || event.silent) return false;
        const response = await request(client, generation, "device.pair.list");
        const list = parsePairingList(response);
        return list?.pending.some(
          (pending) =>
            pending.requestId === event.requestId &&
            pending.deviceId === event.deviceId &&
            pending.silent !== true,
        ) ?? false;
      }

      return false;
    },
  };
}
