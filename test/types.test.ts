import { describe, expect, it } from "vitest";
import type {
  AlertTarget,
  BarbStatus,
  DeviceRecord,
  NotifPrefs,
  PushEvent,
  Snapshot,
  Target,
} from "../src/types.js";

const alertTarget: Target = {
  kind: "alert",
  token: "a".repeat(64),
  environment: "production",
  topic: "com.emeraldpi.barb",
  sendKey: "b".repeat(64),
  state: "active",
};

const device: DeviceRecord = {
  deviceId: "gateway-device-1",
  registrationId: "registration-1",
  clientRegistrationId: "client-registration-1",
  targets: { alert: alertTarget },
  registeredAt: "2026-12-04T00:00:00.000Z",
};

const snapshot: Snapshot = {
  deviceId: device.deviceId,
  registrationId: device.registrationId,
  clientRegistrationId: device.clientRegistrationId,
  target: {
    kind: "alert",
    token: alertTarget.token,
    environment: "production",
    topic: "com.emeraldpi.barb",
  },
  sendKey: alertTarget.sendKey,
};

const invalidAlertTarget: AlertTarget = {
  ...alertTarget,
  // @ts-expect-error An alert registration cannot contain a Live Activity target.
  kind: "liveactivity",
};

const prefs: NotifPrefs = {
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
  excludeSessionPatterns: ["agent:*:explicit:poller-*"],
  sessions: {},
};

const event: PushEvent = {
  type: "approval",
  eventId: "approval-1",
  approvalId: "approval-1",
  sessionKey: "agent:main:session-1",
  agentId: "main",
  createdAtMs: 1_796_428_800_000,
  expiresAtMs: 1_796_429_100_000,
};

const status: BarbStatus = {
  version: "0.1.0",
  protocol: 1,
  features: { liveActivity: false },
  mode: "rich",
  relay: { url: "https://push.getbarb.app" },
  events: prefs.events,
  conversationAccess: true,
  watcher: {
    approvals: "connecting",
    pairing: "unavailable",
    questions: "connecting",
    pairingRevocationCheck: false,
  },
  device: { state: "none" },
  deviceCount: 0,
};

// @ts-expect-error Phase 1 does not advertise Live Activities.
const invalidFeatures: BarbStatus["features"] = { liveActivity: true };

describe("shared plugin contracts", () => {
  it("keeps registration, preferences, event, and status contracts typed", () => {
    expect(device.targets.alert.state).toBe("active");
    expect(snapshot.target.kind).toBe("alert");
    expect(invalidAlertTarget.kind).toBe("liveactivity");
    expect(prefs.paused).toBe(false);
    expect(prefs.excludeSessionPatterns).toEqual(["agent:*:explicit:poller-*"]);
    expect(event.type).toBe("approval");
    expect(status.protocol).toBe(1);
    expect(invalidFeatures.liveActivity).toBe(true);
  });
});
