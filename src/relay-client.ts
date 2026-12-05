import type {
  ActivityRequest,
  ActivityResponse,
  HealthResponse,
  PluginClass,
  RegisterRequest,
  RegisterResponse,
  SendRequest,
  SendResponse,
} from "./wire/v1.js";

export interface RelayResponse<T = unknown> {
  status: number;
  body: T;
}

export interface RelayClientOptions {
  relayUrl: string;
  relaySecret?: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface RelayClient {
  register(request: RegisterRequest): Promise<RelayResponse<RegisterResponse | unknown>>;
  send(request: SendRequest): Promise<RelayResponse<SendResponse | unknown>>;
  activity(request: ActivityRequest): Promise<RelayResponse<ActivityResponse | unknown>>;
  health(): Promise<RelayResponse<HealthResponse | unknown>>;
}

const DEFAULT_TIMEOUT_MS = 5_000;

function endpointBase(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid relay URL");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("relay URL must use HTTP or HTTPS");
  }
  if (url.username || url.password) {
    throw new Error("relay URL must not contain credentials");
  }
  if (url.hash) {
    throw new Error("relay URL must not contain a fragment");
  }

  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

function parseResponseBody(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function createRelayClient(options: RelayClientOptions): RelayClient {
  const base = endpointBase(options.relayUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("relay timeout must be a positive number");
  }
  const fetcher = options.fetch ?? globalThis.fetch;

  async function request(
    method: "GET" | "POST",
    route: string,
    body?: unknown,
  ): Promise<RelayResponse<unknown>> {
    const url = new URL(base);
    const basePath = base.pathname === "/" ? "" : base.pathname;
    url.pathname = `${basePath}${route}`;
    url.hash = "";

    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (
      route === "/v1/register" &&
      options.relaySecret !== undefined &&
      options.relaySecret.length > 0
    ) {
      headers.authorization = `Bearer ${options.relaySecret}`;
    }

    const init: RequestInit = {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    };
    const response = await fetcher(url.toString(), init);
    const text = await response.text();
    return {
      status: response.status,
      body: parseResponseBody(text),
    };
  }

  return {
    register: (registerRequest) => request("POST", "/v1/register", registerRequest),
    send: (sendRequest) => request("POST", "/v1/send", sendRequest),
    activity: (activityRequest) => request("POST", "/v1/activity", activityRequest),
    health: () => request("GET", "/health"),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PROVIDER_AUTH_FAILURES = new Set([
  "ExpiredProviderToken",
  "InvalidProviderToken",
  "MissingProviderToken",
  "BadCertificate",
  "BadCertificateEnvironment",
  "TopicDisallowed",
]);

export function classify(status: number, body: unknown): PluginClass {
  const response = isRecord(body) ? body : {};
  const relayError = typeof response.error === "string" ? response.error : undefined;

  switch (relayError) {
    case "invalid_send_key":
      return "re-key";
    case "unauthorized":
    case "topic_not_allowed":
      return "relay-fault";
    case "payload_too_large":
    case "bad_request":
      return "bug";
    case "rate_limited":
      return "throttled";
    case "apns_unavailable":
      return "transient";
  }

  if (status === 0) return "transient";

  const apnsStatus =
    typeof response.apnsStatus === "number" ? response.apnsStatus : undefined;
  const reason = typeof response.reason === "string" ? response.reason : undefined;

  if (apnsStatus !== undefined) {
    if (apnsStatus === 200) return "ok";
    if (
      (apnsStatus === 400 &&
        (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic")) ||
      (apnsStatus === 410 && reason === "Unregistered")
    ) {
      return "token-dead";
    }
    if (
      apnsStatus === 403 &&
      reason !== undefined &&
      (PROVIDER_AUTH_FAILURES.has(reason) || reason.startsWith("BadCertificate"))
    ) {
      return "relay-fault";
    }
    if (apnsStatus === 429) return "throttled";
    if (apnsStatus === 500 || apnsStatus === 503) return "transient";
    if (apnsStatus === 400 || apnsStatus === 410 || apnsStatus === 413) return "bug";
  }

  if (status === 200 && response.ok === true) return "ok";
  if (status === 401) return "relay-fault";
  if (status === 403) return "bug";
  if (status === 413) return "bug";
  if (status === 429) return "throttled";
  if (status >= 500 && status <= 599) return "transient";
  return "bug";
}
