export const HOSTED_RELAY_URL = "https://push.getbarb.app";

export type ContentMode = "rich" | "private" | "invalid";

export interface EventSwitches {
  replies: boolean;
  approvals: boolean;
  pairing: boolean;
  questions: boolean;
  liveActivity: boolean;
}

export interface ParsedConfig {
  relayUrl: string;
  displayUrl: string;
  relayUrlValid: boolean;
  enabled: boolean;
  reason?: string;
  mode: ContentMode;
  relaySecret?: string;
  events: EventSwitches;
}

export interface ParseConfigOptions {
  nodeEnv?: string;
}

type UnknownRecord = Record<string, unknown>;

interface UrlValidation {
  valid: boolean;
  displayUrl: string;
  reason?: string;
}

interface ParsedEvents {
  events: EventSwitches;
  valid: boolean;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

function validateRelayUrl(
  value: string,
  nodeEnv: string | undefined,
): UrlValidation {
  if (value.length === 0 || value !== value.trim()) {
    return { valid: false, displayUrl: "<invalid relay URL>", reason: "invalid relay URL" };
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { valid: false, displayUrl: "<invalid relay URL>", reason: "invalid relay URL" };
  }

  const displayUrl = url.origin;
  if (!url.hostname) {
    return { valid: false, displayUrl: "<invalid relay URL>", reason: "invalid relay URL" };
  }
  if (url.username || url.password) {
    return {
      valid: false,
      displayUrl,
      reason: "relay URL must not contain credentials",
    };
  }
  if (url.hash) {
    return {
      valid: false,
      displayUrl,
      reason: "relay URL must not contain a fragment",
    };
  }
  if (url.protocol === "https:") return { valid: true, displayUrl };
  if (url.protocol !== "http:") {
    return {
      valid: false,
      displayUrl,
      reason: "relay URL must use HTTPS",
    };
  }
  if (nodeEnv !== "development" || !isLoopback(url.hostname)) {
    return {
      valid: false,
      displayUrl,
      reason: "HTTP relay URLs are permitted only for loopback development",
    };
  }
  return { valid: true, displayUrl };
}

function eventSwitches(
  value: unknown,
  wasProvided: boolean,
  validPushConfig: boolean,
): ParsedEvents {
  if (!validPushConfig || (wasProvided && !isRecord(value))) {
    return {
      events: {
        replies: false,
        approvals: false,
        pairing: false,
        questions: false,
        liveActivity: false,
      },
      valid: false,
    };
  }

  const rawEvents = isRecord(value) ? value : {};
  let valid = true;
  const read = (name: keyof EventSwitches): boolean => {
    const setting = rawEvents[name];
    if (setting === undefined) return true;
    if (typeof setting === "boolean") return setting;
    valid = false;
    return false;
  };

  return {
    events: {
      replies: read("replies"),
      approvals: read("approvals"),
      pairing: read("pairing"),
      questions: read("questions"),
      liveActivity: read("liveActivity"),
    },
    valid,
  };
}

export function parseConfig(
  raw: unknown,
  options: ParseConfigOptions = {},
): ParsedConfig {
  const rootIsValid = raw === undefined || isRecord(raw);
  const root = isRecord(raw) ? raw : {};
  const pushWasProvided = Object.hasOwn(root, "push");
  const pushIsValid =
    rootIsValid && (!pushWasProvided || isRecord(root.push));
  const push = isRecord(root.push) ? root.push : {};
  const relayUrl = pushIsValid && Object.hasOwn(push, "relayUrl")
    ? typeof push.relayUrl === "string"
      ? push.relayUrl
      : ""
    : HOSTED_RELAY_URL;
  const mode = !pushIsValid
    ? "invalid"
    : !Object.hasOwn(push, "mode")
    ? "rich"
    : push.mode === "rich" || push.mode === "private"
      ? push.mode
      : "invalid";
  const relaySecret = pushIsValid &&
      typeof push.relaySecret === "string" &&
      push.relaySecret.length > 0
      ? push.relaySecret
      : undefined;
  const url = validateRelayUrl(
    relayUrl,
    options.nodeEnv ?? process.env.NODE_ENV,
  );
  const parsedEvents = eventSwitches(
    push.events,
    Object.hasOwn(push, "events"),
    pushIsValid,
  );
  const reason = !pushIsValid
    ? "invalid push configuration"
    : !parsedEvents.valid
      ? "invalid event configuration"
      : mode === "invalid"
        ? "unsupported content mode"
        : url.reason;
  const enabled =
    pushIsValid &&
    parsedEvents.valid &&
    mode !== "invalid" &&
    url.valid;

  return {
    relayUrl,
    displayUrl: url.displayUrl,
    relayUrlValid: url.valid,
    enabled,
    ...(reason === undefined ? {} : { reason }),
    mode,
    ...(relaySecret === undefined ? {} : { relaySecret }),
    events: parsedEvents.events,
  };
}
