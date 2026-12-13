import { sanitizeDisplayText } from "../text.js";
import type { DeviceStore } from "../store.js";
import type {
  ApprovalPushEvent,
  DeviceRecord,
  PairingPushEvent,
  PushEvent,
  QuestionPushEvent,
  WatcherStatus,
} from "../types.js";

const GATEWAY_RUNTIME_IMPORT = "openclaw/plugin-sdk/gateway-runtime";
const APPROVALS_SCOPE = "operator.approvals";
const PAIRING_SCOPE = "operator.pairing";
const QUESTIONS_SCOPE = "operator.questions";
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

export interface PairingClientOptions {
  clientDisplayName: "Barb Companion";
  mode: "backend";
  caps: [];
  scopes: [typeof PAIRING_SCOPE];
}

export interface QuestionsClientOptions {
  clientDisplayName: "Barb Companion";
  mode: "backend";
  caps: [];
  scopes: [typeof QUESTIONS_SCOPE];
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
  createPairingClient?: (
    options: PairingClientOptions,
    callbacks: WatcherClientCallbacks,
  ) => WatcherGatewayClient | Promise<WatcherGatewayClient>;
  createApprovalsClient?: (
    config: unknown,
    callbacks: WatcherClientCallbacks,
  ) => WatcherGatewayClient | Promise<WatcherGatewayClient>;
  createQuestionsClient?: (
    options: QuestionsClientOptions,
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

type ClientRole = "approvals" | "pairing" | "questions";

interface ClientState {
  generation: number;
  client?: WatcherGatewayClient;
  connected: boolean;
  scopeGranted: boolean;
}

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

function questionFromLiveEvent(value: unknown): QuestionPushEvent | undefined {
  if (!isRecord(value)) return undefined;
  const questionId = nonEmptyString(value.id);
  const sessionKey = nonEmptyString(value.sessionKey);
  const createdAtMs = finiteNumber(value.createdAtMs);
  const expiresAtMs = finiteNumber(value.expiresAtMs);
  if (
    questionId === undefined ||
    sessionKey === undefined ||
    createdAtMs === undefined ||
    expiresAtMs === undefined ||
    value.status !== "pending" ||
    expiresAtMs <= Date.now()
  ) {
    return undefined;
  }

  return {
    type: "question",
    eventId: questionId,
    createdAtMs,
    expiresAtMs,
    questionId,
    sessionKey,
    ...secretStoreName(value),
  };
}

/// The entry name of a `secrets` tool credential request: exactly one
/// question, `isSecret` with a `secretStore` binding of kind `"secret"`
/// (and no `presentation`, which Barb cannot show). Anything else stays
/// a generic question. Only the name is taken; answers are never read.
function secretStoreName(value: Record<string, unknown>): {
  secretStoreName?: string;
} {
  if (!Array.isArray(value.questions) || value.questions.length !== 1) {
    return {};
  }
  const [only] = value.questions;
  if (!isRecord(only)) return {};
  if (only.isSecret !== true) return {};
  if (only.presentation !== undefined && only.presentation !== null) {
    return {};
  }
  const store = only.secretStore;
  if (!isRecord(store)) return {};
  if (store.kind !== "secret") return {};
  const name = nonEmptyString(store.name);
  if (name === undefined) return {};
  return { secretStoreName: name };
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
  options: PairingClientOptions | QuestionsClientOptions,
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

async function createPairingClient(
  api: WatcherApi,
  callbacks: WatcherClientCallbacks,
): Promise<WatcherGatewayClient> {
  const options: PairingClientOptions = {
    clientDisplayName: "Barb Companion",
    mode: "backend",
    caps: [],
    scopes: [PAIRING_SCOPE],
  };
  if (api.createPairingClient !== undefined) {
    return api.createPairingClient(options, callbacks);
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

async function createQuestionsClient(
  api: WatcherApi,
  callbacks: WatcherClientCallbacks,
): Promise<WatcherGatewayClient> {
  const options: QuestionsClientOptions = {
    clientDisplayName: "Barb Companion",
    mode: "backend",
    caps: [],
    scopes: [QUESTIONS_SCOPE],
  };
  if (api.createQuestionsClient !== undefined) {
    return api.createQuestionsClient(options, callbacks);
  }
  const runtime = await loadGatewayRuntime();
  return new runtime.GatewayClient(
    localGatewayClientOptions(configFor(api), options, callbacks),
  );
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
  const connections: Record<ClientRole, ClientState> = {
    approvals: { generation: 0, connected: false, scopeGranted: false },
    pairing: { generation: 0, connected: false, scopeGranted: false },
    questions: { generation: 0, connected: false, scopeGranted: false },
  };
  let approvalsStatus: WatcherStatus["approvals"] = "connecting";
  let pairingStatus: WatcherStatus["pairing"] = "unavailable";
  let questionsStatus: WatcherStatus["questions"] = "connecting";
  let pairingRevocationCheck = false;
  let approvalsReason: string | undefined;
  let pairingReason: string | undefined;
  let questionsReason: string | undefined;
  let pairingEventReceived = false;
  let pairingReceiptStore: PairingReceiptStore | undefined;
  let pairingTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = INITIAL_RETRY_MS;
  let questionsRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let questionsRetryDelayMs = INITIAL_RETRY_MS;
  let pairingRevision = 0;
  let pairingReconcileTail: Promise<void> = Promise.resolve();
  const clients = new Set<WatcherGatewayClient>();
  const pendingStarts = new Set<Promise<void>>();
  const pendingStops = new Set<Promise<void>>();

  const warn = (message: string) => {
    try {
      api.logger?.warn?.(message);
    } catch {
      // Diagnostics must not affect delivery behavior.
    }
  };

  const currentStatus = (): WatcherStatus => {
    const reason = approvalsReason ?? pairingReason ?? questionsReason;
    return {
      approvals: approvalsStatus,
      pairing: pairingStatus,
      questions: questionsStatus,
      pairingRevocationCheck,
      ...(reason === undefined ? {} : { reason }),
    };
  };
  const setApprovalsStatus = (
    status: WatcherStatus["approvals"],
    reason?: string,
  ) => {
    approvalsStatus = status;
    approvalsReason = reason;
  };
  const setPairingStatus = (
    status: WatcherStatus["pairing"],
    revocationCheck: boolean,
    reason?: string,
  ) => {
    pairingStatus = status;
    pairingRevocationCheck = revocationCheck;
    pairingReason = reason;
  };
  const setQuestionsStatus = (
    status: WatcherStatus["questions"],
    reason?: string,
  ) => {
    questionsStatus = status;
    questionsReason = reason;
  };
  const isCurrent = (role: ClientRole, generation: number) =>
    !stopped && generation === connections[role].generation;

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
    role: ClientRole,
    client: WatcherGatewayClient,
    generation: number,
    method: string,
  ): Promise<unknown> {
    const connection = connections[role];
    if (
      !isCurrent(role, generation) ||
      connection.client !== client ||
      !connection.connected ||
      !connection.scopeGranted
    ) {
      return undefined;
    }
    try {
      const result = await client.request(method);
      if (!isCurrent(role, generation) || connection.client !== client) return undefined;
      return result;
    } catch {
      return undefined;
    }
  }

  async function replayApprovals(
    client: WatcherGatewayClient,
    generation: number,
  ): Promise<void> {
    const response = await request("approvals", client, generation, "exec.approval.list");
    if (response === undefined) return;
    const approvals = parseApprovalList(response);
    if (approvals === undefined) {
      warn("Barb Companion received an incomplete pending-approval list.");
      return;
    }
    const now = Date.now();
    for (const approval of approvals) {
      if (
        !isCurrent("approvals", generation) ||
        connections.approvals.client !== client ||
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

    const response = await request("pairing", client, generation, "device.pair.list");
    if (response === undefined) return;
    const list = parsePairingList(response);
    if (
      list === undefined ||
      !isCurrent("pairing", generation) ||
      connections.pairing.client !== client ||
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
        !isCurrent("pairing", generation) ||
        connections.pairing.client !== client ||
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
    const connection = connections.pairing;
    const event = pairingFromLiveEvent(payload);
    if (
      event === undefined ||
      !isCurrent("pairing", generation) ||
      !connection.connected ||
      !connection.scopeGranted
    ) {
      return;
    }

    if (!pairingEventReceived) {
      pairingEventReceived = true;
      setPairingStatus("live", true);
      try {
        await pairingReceiptStore?.register(PAIRING_RECEIPT_KEY, true);
      } catch {
        warn("Barb Companion could not persist pairing watcher status.");
      }
    } else {
      setPairingStatus("live", true);
    }

    if (event.silent) return;
    let registered: DeviceRecord | undefined;
    try {
      registered = await store.getDevice(event.deviceId);
    } catch {
      warn("Barb Companion could not check whether a pairing target is registered.");
      return;
    }
    if (registered !== undefined || !isCurrent("pairing", generation)) return;
    await send(event);
  }

  async function handleEvent(
    role: ClientRole,
    eventOrFrame: unknown,
    payload: unknown,
    generation: number,
  ): Promise<void> {
    if (!isCurrent(role, generation)) return;
    const frame = eventFrame(eventOrFrame, payload);
    if (frame === undefined) return;

    if (role === "approvals") {
      if (frame.event === "exec.approval.requested") {
        const connection = connections.approvals;
        if (!connection.connected || !connection.scopeGranted) return;
        const approval = approvalFromLiveEvent(frame.payload);
        if (approval === undefined || approval.expiresAtMs <= Date.now()) return;
        await send(approval);
      }
      // Phase 1 resolution is intentionally silent: no notification or ledger mutation.
      return;
    }

    if (role === "questions") {
      if (frame.event !== "question.requested") return;
      const connection = connections.questions;
      if (!connection.connected || !connection.scopeGranted) return;
      const question = questionFromLiveEvent(frame.payload);
      if (question === undefined) return;
      await send(question);
      return;
    }

    if (frame.event === "device.pair.requested") {
      await acceptPairingEvent(frame.payload, generation);
      return;
    }

    if (frame.event === "device.pair.resolved" && connections.pairing.scopeGranted) {
      const data = frame.payload;
      if (
        !isRecord(data) ||
        nonEmptyString(data.requestId) === undefined ||
        nonEmptyString(data.deviceId) === undefined
      ) {
        return;
      }
      pairingRevision += 1;
      const client = connections.pairing.client;
      if (client !== undefined) {
        await queuePairingReconciliation(client, generation);
      }
    }
  }

  function trackStop(task: Promise<void>): Promise<void> {
    pendingStops.add(task);
    void task.then(
      () => pendingStops.delete(task),
      () => pendingStops.delete(task),
    );
    return task;
  }

  function trackStart(task: Promise<void>): Promise<void> {
    pendingStarts.add(task);
    void task.then(
      () => pendingStarts.delete(task),
      () => pendingStarts.delete(task),
    );
    return task;
  }

  async function disablePairingClient(generation: number, reason: string): Promise<void> {
    if (!isCurrent("pairing", generation)) return;
    const connection = connections.pairing;
    connection.generation += 1;
    connection.connected = false;
    connection.scopeGranted = false;
    const previous = connection.client;
    delete connection.client;
    if (pairingTimer !== undefined) {
      clearInterval(pairingTimer);
      pairingTimer = undefined;
    }
    setPairingStatus("unavailable", false, reason);
    await stopClient(previous);
  }

  async function handleHello(
    role: ClientRole,
    hello: unknown,
    generation: number,
  ): Promise<void> {
    if (!isCurrent(role, generation)) return;
    const connection = connections[role];
    const client = connection.client;
    if (client === undefined) return;
    const scopes = grantedScopes(hello);

    if (role === "approvals") {
      connection.connected = true;
      connection.scopeGranted = scopes.has(APPROVALS_SCOPE);
      retryDelayMs = INITIAL_RETRY_MS;
      if (!connection.scopeGranted) {
        setApprovalsStatus("unavailable", "approval events unavailable on this gateway");
        return;
      }
      setApprovalsStatus("live");
      await replayApprovals(client, generation);
      return;
    }

    if (role === "questions") {
      connection.connected = true;
      connection.scopeGranted = scopes.has(QUESTIONS_SCOPE);
      questionsRetryDelayMs = INITIAL_RETRY_MS;
      if (!connection.scopeGranted) {
        setQuestionsStatus("unavailable", "question events unavailable on this gateway");
        return;
      }
      setQuestionsStatus("live");
      return;
    }

    if (!scopes.has(PAIRING_SCOPE)) {
      await disablePairingClient(generation, "pairing scope unavailable on this gateway");
      return;
    }

    connection.connected = true;
    connection.scopeGranted = true;
    setPairingStatus(pairingEventReceived ? "live" : "subscribed", true);
    pairingRevision += 1;
    if (pairingTimer === undefined) {
      pairingTimer = setInterval(() => {
        const current = connections.pairing;
        if (!stopped && current.connected && current.scopeGranted && current.client !== undefined) {
          void queuePairingReconciliation(current.client, current.generation).catch(() => {
            warn("Barb Companion could not reconcile paired devices.");
          });
        }
      }, PAIRING_RECONCILE_INTERVAL_MS);
      pairingTimer.unref?.();
    }
    await queuePairingReconciliation(client, generation);
  }

  function markDisconnected(role: ClientRole, generation: number): void {
    if (!isCurrent(role, generation)) return;
    const connection = connections[role];
    const hadScope = connection.scopeGranted;
    connection.connected = false;
    connection.scopeGranted = false;
    if (role === "approvals") {
      setApprovalsStatus(hadScope ? "connecting" : "unavailable", "watcher reconnecting");
      return;
    }

    if (role === "questions") {
      setQuestionsStatus(hadScope ? "connecting" : "unavailable", "question watcher reconnecting");
      return;
    }

    if (pairingTimer !== undefined) {
      clearInterval(pairingTimer);
      pairingTimer = undefined;
    }
    setPairingStatus("unavailable", false, "watcher reconnecting");
  }

  function callbacksFor(role: ClientRole, generation: number): WatcherClientCallbacks {
    return {
      onEvent: (eventOrFrame, payload) =>
        handleEvent(role, eventOrFrame, payload, generation),
      onHelloOk: (hello) => handleHello(role, hello, generation),
      onConnectError: (error) => {
        if (!isCurrent(role, generation)) return;
        if (role === "pairing" && isPairingScopeRefusal(error)) {
          const task = trackStop(disablePairingClient(
            generation,
            "pairing scope unavailable on this gateway",
          ));
          void task.catch(() => {
            warn("Barb Companion could not stop its pairing watcher.");
          });
          return;
        }
        markDisconnected(role, generation);
      },
      onClose: () => markDisconnected(role, generation),
    };
  }

  function scheduleApprovalsRetry(): void {
    if (stopped || retryTimer !== undefined) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(MAX_RETRY_MS, retryDelayMs * 2);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void beginStart("approvals");
    }, delay);
    retryTimer.unref?.();
  }

  function scheduleQuestionsRetry(): void {
    if (stopped || questionsRetryTimer !== undefined) return;
    const delay = questionsRetryDelayMs;
    questionsRetryDelayMs = Math.min(MAX_RETRY_MS, questionsRetryDelayMs * 2);
    questionsRetryTimer = setTimeout(() => {
      questionsRetryTimer = undefined;
      void beginStart("questions");
    }, delay);
    questionsRetryTimer.unref?.();
  }

  async function startClient(role: ClientRole): Promise<void> {
    if (stopped) return;
    const connection = connections[role];
    const generation = ++connection.generation;
    const callbacks = callbacksFor(role, generation);
    let client: WatcherGatewayClient;
    try {
      client = role === "approvals"
        ? await createApprovalsClient(api, callbacks)
        : role === "questions"
          ? await createQuestionsClient(api, callbacks)
          : await createPairingClient(api, callbacks);
    } catch {
      if (!isCurrent(role, generation)) return;
      if (role === "approvals") {
        setApprovalsStatus("connecting", "approval watcher reconnecting");
        scheduleApprovalsRetry();
      } else if (role === "questions") {
        setQuestionsStatus("connecting", "question watcher reconnecting");
        scheduleQuestionsRetry();
      } else {
        setPairingStatus("unavailable", false, "pairing scope unavailable on this gateway");
      }
      return;
    }
    if (!isCurrent(role, generation)) {
      await harmlessStop(client);
      return;
    }
    connection.client = client;
    clients.add(client);
    try {
      client.start();
    } catch {
      delete connection.client;
      connection.connected = false;
      connection.scopeGranted = false;
      await stopClient(client);
      if (role === "approvals") {
        setApprovalsStatus("connecting", "approval watcher reconnecting");
        scheduleApprovalsRetry();
      } else if (role === "questions") {
        setQuestionsStatus("connecting", "question watcher reconnecting");
        scheduleQuestionsRetry();
      } else {
        setPairingStatus("unavailable", false, "pairing scope unavailable on this gateway");
      }
    }
  }

  function beginStart(role: ClientRole): Promise<void> {
    const task = startClient(role);
    return trackStart(task);
  }

  const approvalsStart = beginStart("approvals");
  void approvalsStart.catch(() => warn("Barb Companion could not start its approvals watcher."));
  const questionsStart = beginStart("questions");
  void questionsStart.catch(() => warn("Barb Companion could not start its questions watcher."));
  await beginStart("pairing");

  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const connection of Object.values(connections)) {
        connection.generation += 1;
        connection.connected = false;
        connection.scopeGranted = false;
        delete connection.client;
      }
      setApprovalsStatus("unavailable");
      setPairingStatus("unavailable", false);
      setQuestionsStatus("unavailable");
      if (pairingTimer !== undefined) {
        clearInterval(pairingTimer);
        pairingTimer = undefined;
      }
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      if (questionsRetryTimer !== undefined) {
        clearTimeout(questionsRetryTimer);
        questionsRetryTimer = undefined;
      }
      const starting = [...pendingStarts];
      const stopping = [...pendingStops];
      const currentClients = [...clients];
      await Promise.all([
        ...starting,
        ...stopping.map((task) => task.catch(() => undefined)),
        ...currentClients.map((client) => stopClient(client)),
      ]);
    },

    status: currentStatus,

    async isPending(event) {
      if (stopped) return false;
      const now = Date.now();

      if (event.type === "approval") {
        const connection = connections.approvals;
        const client = connection.client;
        if (
          !connection.connected ||
          !connection.scopeGranted ||
          client === undefined ||
          event.expiresAtMs <= now
        ) {
          return false;
        }
        const response = await request(
          "approvals",
          client,
          connection.generation,
          "exec.approval.list",
        );
        const approvals = parseApprovalList(response);
        return approvals?.some(
          (approval) =>
            approval.approvalId === event.approvalId &&
            approval.expiresAtMs > Date.now(),
        ) ?? false;
      }

      if (event.type === "pairing") {
        const connection = connections.pairing;
        const client = connection.client;
        if (!connection.connected || !connection.scopeGranted || client === undefined || event.silent) {
          return false;
        }
        const response = await request(
          "pairing",
          client,
          connection.generation,
          "device.pair.list",
        );
        const list = parsePairingList(response);
        return list?.pending.some(
          (pending) =>
            pending.requestId === event.requestId &&
            pending.deviceId === event.deviceId &&
            pending.silent !== true,
        ) ?? false;
      }

      if (event.type === "question") {
        const connection = connections.questions;
        return connection.connected &&
          connection.scopeGranted &&
          connection.client !== undefined &&
          event.expiresAtMs > now;
      }

      return false;
    },
  };
}
