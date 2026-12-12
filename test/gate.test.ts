import { describe, expect, it } from "vitest";
import { parseConfig, type ParsedConfig } from "../src/config.js";
import { normalizePrefs, shouldPush } from "../src/gate.js";
import type { DeviceRecord, NotifPrefs, PushEvent } from "../src/types.js";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");

function config(events: Partial<ParsedConfig["events"]> = {}): ParsedConfig {
  return parseConfig({
    push: {
      relayUrl: "https://relay.example.com",
      events,
    },
  });
}

function device(state: "active" | "invalid" = "active"): DeviceRecord {
  return {
    deviceId: "device-1",
    registrationId: "registration-1",
    clientRegistrationId: "client-registration-1",
    targets: {
      alert: {
        kind: "alert",
        token: "a".repeat(64),
        environment: "production",
        topic: "com.emeraldpi.barb",
        sendKey: "s".repeat(64),
        state,
      },
    },
    registeredAt: "2026-12-04T00:00:00.000Z",
  };
}

function prefs(overrides: Partial<NotifPrefs> = {}): NotifPrefs {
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
    sessions: {},
    ...overrides,
  };
}

const reply: PushEvent = {
  type: "reply",
  eventId: "run-1",
  createdAtMs: NOW,
  sessionKey: "agent:main:session-1",
  agentId: "main",
  agentName: "Main",
  preview: "Done",
};

const approval: PushEvent = {
  type: "approval",
  eventId: "approval-1",
  createdAtMs: NOW,
  approvalId: "approval-1",
  sessionKey: "agent:main:session-1",
  agentId: "main",
  expiresAtMs: NOW + 60_000,
};

const pairing: PushEvent = {
  type: "pairing",
  eventId: "request-1",
  createdAtMs: NOW,
  requestId: "request-1",
  deviceId: "new-device",
  silent: false,
};

const question: PushEvent = {
  type: "question",
  eventId: "question-1",
  createdAtMs: NOW,
  questionId: "question-1",
  sessionKey: "agent:main:session-1",
  expiresAtMs: NOW + 60_000,
};

describe("push gate", () => {
  it("requires a valid mode, the gateway switch, and an active alert target", async () => {
    const invalidMode = parseConfig({
      push: { relayUrl: "https://relay.example.com", mode: "sealed" },
    });

    expect(shouldPush(device(), prefs(), reply, invalidMode, NOW)).toBe(false);
    expect(shouldPush(device(), prefs(), reply, config({ replies: false }), NOW))
      .toBe(false);
    expect(shouldPush(device("invalid"), prefs(), reply, config(), NOW)).toBe(false);
    expect(shouldPush(device(), prefs(), reply, config(), NOW)).toBe(true);
  });

  it("honors pause and per-device toggles, except pairing ignores pause only", async () => {
    const paused = prefs({ paused: true });

    expect(shouldPush(device(), paused, pairing, config(), NOW)).toBe(true);
    expect(
      shouldPush(
        device(),
        prefs({ ...paused, events: { ...paused.events, pairing: false } }),
        pairing,
        config(),
        NOW,
      ),
    ).toBe(false);
    expect(shouldPush(device(), paused, approval, config(), NOW)).toBe(false);
    expect(
      shouldPush(
        device(),
        prefs({ events: { ...prefs().events, approvals: false } }),
        approval,
        config(),
        NOW,
      ),
    ).toBe(false);
  });

  it("honors global and per-device question switches and pause", () => {
    const questionSession = "agent:main:cron:daily";
    const hiddenMutedQuestion = {
      ...question,
      sessionKey: questionSession,
    } as PushEvent;

    expect(shouldPush(device(), prefs(), question, config(), NOW)).toBe(true);
    expect(
      shouldPush(device(), prefs(), question, config({ questions: false }), NOW),
    ).toBe(false);
    expect(
      shouldPush(
        device(),
        prefs({ events: { ...prefs().events, questions: false } }),
        question,
        config(),
        NOW,
      ),
    ).toBe(false);
    expect(shouldPush(device(), prefs({ paused: true }), question, config(), NOW))
      .toBe(false);
    expect(
      shouldPush(
        device(),
        prefs({ pausedUntil: "2026-12-04T12:00:00.001Z" }),
        question,
        config(),
        NOW,
      ),
    ).toBe(false);
    expect(
      shouldPush(
        device(),
        prefs({ sessions: { [questionSession]: { muted: true } } }),
        hiddenMutedQuestion,
        config(),
        NOW,
      ),
    ).toBe(true);
  });

  it("suppresses expired questions", () => {
    expect(
      shouldPush(
        device(),
        prefs(),
        { ...question, expiresAtMs: NOW },
        config(),
        NOW,
      ),
    ).toBe(false);
    expect(
      shouldPush(
        device(),
        prefs(),
        { ...question, expiresAtMs: NOW + 1 },
        config(),
        NOW,
      ),
    ).toBe(true);
  });

  it("lets approvals bypass session mutes while replies respect them", async () => {
    const muted = prefs({
      sessions: { "agent:main:session-1": { muted: true } },
    });

    expect(shouldPush(device(), muted, approval, config(), NOW)).toBe(true);
    expect(shouldPush(device(), muted, reply, config(), NOW)).toBe(false);
  });

  it("gates hidden reply sessions unless background notifications are included", async () => {
    const cronReply: PushEvent = {
      ...reply,
      sessionKey: "agent:main:cron:daily",
      trigger: "cron",
    };

    expect(shouldPush(device(), prefs(), cronReply, config(), NOW)).toBe(false);
    expect(
      shouldPush(
        device(),
        prefs({ includeBackground: true }),
        cronReply,
        config(),
        NOW,
      ),
    ).toBe(true);
    expect(
      shouldPush(
        device(),
        prefs(),
        { ...reply, sessionKey: "agent:main:subagent:worker-1" },
        config(),
        NOW,
      ),
    ).toBe(false);
    expect(
      shouldPush(
        device(),
        prefs(),
        {
          ...reply,
          sessionKey: "agent:main:subagent:worker-1",
          trigger: "user",
        },
        config(),
        NOW,
      ),
    ).toBe(false);
  });

  it("normalizes an expired pause on read without mutating stored preferences", async () => {
    const expired = prefs({
      paused: true,
      pausedUntil: "2026-12-04T11:59:59.999Z",
    });

    const normalized = normalizePrefs(expired, NOW);

    expect(normalized).toMatchObject({ paused: false, pausedUntil: null });
    expect(expired).toMatchObject({
      paused: true,
      pausedUntil: "2026-12-04T11:59:59.999Z",
    });
    expect(shouldPush(device(), expired, reply, config(), NOW)).toBe(true);
  });

  it("keeps a pause-until value active at its exact future boundary", async () => {
    const pausedUntil = prefs({
      paused: false,
      pausedUntil: "2026-12-04T12:00:00.001Z",
    });

    expect(shouldPush(device(), pausedUntil, reply, config(), NOW)).toBe(false);
  });
});
