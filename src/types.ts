import type { ContentMode, EventSwitches } from "./config.js";
import type { Environment, TargetKind } from "./wire/v1.js";

export type { Environment, PluginClass, TargetKind } from "./wire/v1.js";
export type { ContentMode, EventSwitches } from "./config.js";

interface TargetFields {
  token: string;
  environment: Environment;
  topic: string;
  sendKey: string;
  state: "active" | "invalid";
  invalidReason?: string;
  invalidAt?: string;
}

export interface AlertTarget extends TargetFields {
  kind: "alert";
}

export interface ActivityTarget extends TargetFields {
  kind: "liveactivity";
}

export type Target = AlertTarget | ActivityTarget;

export interface TargetTuple {
  kind: TargetKind;
  token: string;
  environment: Environment;
  topic: string;
}

export interface ActivityRegistration {
  activityId: string;
  sessionKey: string;
  target: ActivityTarget;
  startedAt: string;
}

export interface WatchedSession {
  sessionKey: string;
  until: string;
}

export interface DeviceRecord {
  deviceId: string;
  registrationId: string;
  clientRegistrationId: string;
  targets: {
    alert: AlertTarget;
    liveActivityStart?: ActivityTarget;
  };
  activities?: ActivityRegistration[];
  watched?: WatchedSession[];
  registeredAt: string;
  lastOkAt?: string;
  lastError?: string;
}

export interface Snapshot {
  deviceId: string;
  registrationId: string;
  clientRegistrationId: string;
  target: TargetTuple;
  sendKey: string;
  activityId?: string;
}

export interface SessionPreference {
  muted: true;
  until?: string;
}

export interface NotifPrefs {
  paused: boolean;
  pausedUntil: string | null;
  events: EventSwitches;
  // Legacy read shape for `barb.prefs.get`: these report the gateway's
  // effective plugin-settings filters, not a per-device policy. Stored
  // per-device copies from older versions are preserved but ignored.
  includeBackground: boolean;
  excludeSessionPatterns: string[];
  sessions: Record<string, SessionPreference>;
}

export interface NotifPrefsPatch {
  paused?: boolean;
  pausedUntil?: string | null;
  events?: Partial<EventSwitches>;
  sessions?: Record<string, SessionPreference | null>;
}

interface PushEventBase {
  eventId: string;
  createdAtMs: number;
  expiresAtMs?: number;
  replay?: boolean;
}

export interface ReplyPushEvent extends PushEventBase {
  type: "reply";
  sessionKey: string;
  agentId: string;
  agentName: string;
  sessionLabel?: string;
  preview: string;
  trigger?: "cron" | "heartbeat" | "user";
}

export interface ApprovalPushEvent extends PushEventBase {
  type: "approval";
  approvalId: string;
  sessionKey?: string;
  agentId?: string;
  agentName?: string;
  expiresAtMs: number;
}

export interface PairingPushEvent extends PushEventBase {
  type: "pairing";
  requestId: string;
  deviceId: string;
  displayName?: string;
  platform?: string;
  silent: boolean;
}

export interface QuestionPushEvent extends PushEventBase {
  type: "question";
  questionId: string;
  sessionKey: string;
  expiresAtMs: number;
  /// Set only when the record is exactly one `secrets` tool credential
  /// request (`isSecret` with a `secretStore` binding of kind `"secret"`).
  /// The entry name is metadata, never the value: pending secret questions
  /// carry no answers.
  secretStoreName?: string;
}

export interface TestPushEvent extends PushEventBase {
  type: "test";
}

export type PushEvent =
  | ReplyPushEvent
  | ApprovalPushEvent
  | PairingPushEvent
  | QuestionPushEvent
  | TestPushEvent;

export interface WatcherStatus {
  approvals: "live" | "connecting" | "unavailable";
  pairing: "live" | "subscribed" | "unavailable";
  questions: "live" | "connecting" | "unavailable";
  pairingRevocationCheck: boolean;
  reason?: string;
}

export interface BarbStatus {
  version: string;
  protocol: 1;
  features: {
    liveActivity: false;
  };
  mode: ContentMode;
  relay: {
    url: string;
    reachable?: boolean;
    contractOk?: boolean;
    lastError?: string;
  };
  events: EventSwitches;
  conversationAccess: boolean;
  watcher: WatcherStatus;
  device: {
    state: "none" | "active" | "invalid";
    clientRegistrationId?: string;
    environment?: Environment;
    topic?: string;
    tokenSha256?: string;
    registeredAt?: string;
    invalidReason?: string;
  };
  deviceCount: number;
}
