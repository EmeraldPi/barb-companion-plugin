import type { ParsedConfig } from "./config.js";
import {
  isInternalOnlySessionKey,
  matchesAnySessionPattern,
} from "./session-patterns.js";
import type { DeviceRecord, NotifPrefs, PushEvent } from "./types.js";

const BACKGROUND_SESSION_PARTS = new Set(["cron", "heartbeat", "subagent"]);

function isHiddenSession(sessionKey: string): boolean {
  return sessionKey
    .toLowerCase()
    .split(/[:/]+/)
    .some((part) => BACKGROUND_SESSION_PARTS.has(part));
}

function isPauseUntilActive(value: string | null, now: number): boolean {
  if (value === null) return false;
  const until = Date.parse(value);
  return !Number.isFinite(until) || until > now;
}

function isSessionMuteActive(
  prefs: NotifPrefs,
  sessionKey: string,
  now: number,
): boolean {
  const mute = prefs.sessions[sessionKey];
  if (mute === undefined) return false;
  if (mute.until === undefined) return true;
  const until = Date.parse(mute.until);
  return !Number.isFinite(until) || until > now;
}

export function normalizePrefs(
  prefs: NotifPrefs,
  now = Date.now(),
): NotifPrefs {
  const normalized: NotifPrefs = {
    ...prefs,
    events: { ...prefs.events },
    // Records saved before this field existed have no patterns to copy.
    excludeSessionPatterns: [...(prefs.excludeSessionPatterns ?? [])],
    sessions: { ...prefs.sessions },
  };
  if (normalized.pausedUntil === null) return normalized;

  const until = Date.parse(normalized.pausedUntil);
  if (Number.isFinite(until) && until <= now) {
    normalized.paused = false;
    normalized.pausedUntil = null;
  }
  return normalized;
}

export function shouldPush(
  device: DeviceRecord,
  prefs: NotifPrefs,
  event: PushEvent,
  config: ParsedConfig,
  now = Date.now(),
): boolean {
  if (!config.enabled || config.mode === "invalid") return false;
  if (event.type === "test") return false;

  const gatewayEvent = event.type === "reply"
    ? "replies"
    : event.type === "approval"
      ? "approvals"
      : event.type === "question"
        ? "questions"
        : "pairing";
  if (!config.events[gatewayEvent]) return false;
  if (device.targets.alert.state !== "active") return false;

  const normalized = normalizePrefs(prefs, now);
  if (
    event.type !== "pairing" &&
    (normalized.paused || isPauseUntilActive(normalized.pausedUntil, now))
  ) {
    return false;
  }
  if (!normalized.events[gatewayEvent]) return false;

  if (event.type === "reply") {
    // Malformed plugin-settings filters fail closed for replies only;
    // approvals, questions, pairing, and test pushes never reach this.
    if (!config.sessionFiltersValid) return false;
    if (isInternalOnlySessionKey(event.sessionKey)) return false;
    // Session filters come from the gateway's plugin settings and apply to
    // every device. Any per-device copies in stored prefs are legacy data:
    // they still round-trip through the store but never gate a push.
    if (
      matchesAnySessionPattern(
        config.excludeSessionPatterns,
        event.sessionKey,
      )
    ) {
      return false;
    }
    const hidden = isHiddenSession(event.sessionKey) ||
      event.trigger === "cron" ||
      event.trigger === "heartbeat";
    if (hidden && !config.includeBackgroundSessions) return false;
    if (isSessionMuteActive(normalized, event.sessionKey, now)) return false;
  }

  if (
    (event.type === "approval" || event.type === "question") &&
    event.expiresAtMs <= now
  ) {
    return false;
  }
  if (event.type === "pairing" && event.silent) return false;

  return true;
}
