import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, createRelayClient } from "../src/relay-client.js";
import { createStore } from "../src/store.js";
import { buildSend, stripMarkdown, truncateGraphemes } from "../src/text.js";
import type { PushEvent, Snapshot } from "../src/types.js";
import {
  buildApnsPayload,
  type SendRequest,
} from "../src/wire/v1.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function snapshot(
  clientRegistrationId = "rid-current-registration",
): Snapshot {
  return {
    deviceId: "device-1",
    registrationId: "registration-1",
    clientRegistrationId,
    target: {
      kind: "alert",
      token: "a".repeat(64),
      environment: "production",
      topic: "com.emeraldpi.barb",
    },
    sendKey: "s".repeat(64),
  } as Snapshot;
}

const reply: PushEvent = {
  type: "reply",
  eventId: "run-1",
  createdAtMs: Date.parse("2026-12-04T12:00:00.000Z"),
  sessionKey: "agent:main:session-1",
  agentId: "main",
  agentName: "Ada",
  sessionLabel: "Terminal",
  preview: "# Ready **now** [details](https://example.com) and `run`",
};

const approval: PushEvent = {
  type: "approval",
  eventId: "approval-1",
  createdAtMs: Date.parse("2026-12-04T12:00:00.000Z"),
  approvalId: "approval-id",
  sessionKey: "agent:main:session-1",
  agentId: "main",
  agentName: "Ada",
  expiresAtMs: Date.parse("2026-12-04T12:01:00.000Z"),
};

const pairing: PushEvent = {
  type: "pairing",
  eventId: "request-1",
  createdAtMs: Date.parse("2026-12-04T12:00:00.000Z"),
  requestId: "request-1",
  deviceId: "device-requesting-pairing",
  displayName: "Pocket Barb",
  platform: "iOS",
  silent: false,
};

const question: PushEvent = {
  type: "question",
  eventId: "question-event-1",
  createdAtMs: Date.parse("2026-12-04T12:00:00.000Z"),
  questionId: "question-record-1",
  sessionKey: "agent:main:session-1",
  expiresAtMs: Date.parse("2026-12-04T12:01:00.000Z"),
};

const testEvent: PushEvent = {
  type: "test",
  eventId: "test-1",
  createdAtMs: Date.parse("2026-12-04T12:00:00.000Z"),
};

function payloadBytes(request: SendRequest): number {
  return new TextEncoder().encode(
    JSON.stringify(buildApnsPayload(request, 0)),
  ).byteLength;
}

function replyHash(sessionKey: string): string {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 32);
}

describe("notification text and send payloads", () => {
  it("includes the current Barb registration id in a device snapshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "barb-snapshot-rid-"));
    roots.push(root);
    const store = await createStore({
      stateDir: root,
      registerWithRelay: async () => ({
        status: 200,
        body: { ok: true, sendKey: "s".repeat(64) },
      }),
      createRegistrationId: () => "registration-1",
    });
    await store.registerTarget("device-1", {
      clientRegistrationId: "rid-from-barb",
      alert: {
        token: "a".repeat(64),
        environment: "production",
        topic: "com.emeraldpi.barb",
      },
    });

    expect(await store.snapshot("device-1")).toMatchObject({
      clientRegistrationId: "rid-from-barb",
    });
  });

  it("strips Markdown and collapses whitespace without losing link text", async () => {
    expect(
      stripMarkdown("## **Ready**\nSee [the docs](https://example.com) and `run`"),
    ).toBe("Ready See the docs and run");
  });

  it("truncates on grapheme boundaries and counts the ellipsis within the limit", async () => {
    const family = "👨‍👩‍👧‍👦";

    expect(truncateGraphemes(family.repeat(5), 3)).toBe(`${family}${family}…`);
  });

  it("builds a rich reply with sanitized text, routing data, and the session hash", async () => {
    const request = buildSend(
      snapshot("rid-current"),
      {
        ...reply,
        agentName: "Ada\u0000\nLovelace\u202EAdmin",
        sessionLabel: "  Terminal\n1 ",
      },
      "rich",
    );

    expect(request.alert).toEqual({
      title: "Ada Lovelace Admin",
      subtitle: "Terminal 1",
      body: "Ready now details and run",
    });
    expect(request.data).toEqual({
      v: 1,
      type: "reply",
      rid: "rid-current",
      sessionKey: "agent:main:session-1",
      agentId: "main",
    });
    expect(request.threadId).toBe("agent:main:session-1");
    expect(request.collapseId).toBe(replyHash("agent:main:session-1"));
    expect(request.interruptionLevel).toBe("active");
    expect(buildApnsPayload(request, 0).aps).toMatchObject({
      sound: "default",
      "interruption-level": "active",
    });
    expect(payloadBytes(request)).toBeLessThanOrEqual(4096);
  });

  it("builds rich approval and pairing alerts without sensitive request fields", async () => {
    const approvalRequest = buildSend(snapshot("rid-current"), approval, "rich");
    const pairingRequest = buildSend(snapshot("rid-current"), pairing, "rich");

    expect(approvalRequest.alert).toEqual({
      title: "Approval needed",
      body: "Ada wants to run a command",
    });
    expect(approvalRequest.data).toEqual({
      v: 1,
      type: "approval",
      rid: "rid-current",
      sessionKey: "agent:main:session-1",
      approvalId: "approval-id",
    });
    expect(approvalRequest.threadId).toBe("agent:main:session-1");
    expect(approvalRequest.collapseId).toBe("approval-id");
    expect(approvalRequest.interruptionLevel).toBe("active");

    expect(pairingRequest.alert).toEqual({
      title: "New device wants to pair",
      body: "Pocket Barb · approve in the Control UI",
    });
    expect(pairingRequest.data).toEqual({
      v: 1,
      type: "pairing",
      rid: "rid-current",
      requestId: "request-1",
    });
    expect(pairingRequest.threadId).toBe("pairing");
    expect(pairingRequest.collapseId).toBe("request-1");
    expect(pairingRequest.interruptionLevel).toBe("active");
    expect(JSON.stringify(pairingRequest)).not.toMatch(
      /device-requesting-pairing|command|cwd|remoteIp|publicKey|scopes/,
    );
  });

  it("builds generic question alerts with only the approved routing fields", () => {
    const rich = buildSend(snapshot("rid-current"), question, "rich");
    const privateAlert = buildSend(snapshot("rid-current"), question, "private");
    const sensitiveQuestion = Object.assign({}, question, {
      prompt: "Which production command should run?",
      answers: ["deploy", "delete"],
    }) as PushEvent;
    const richSensitive = buildSend(
      snapshot("rid-current"),
      sensitiveQuestion,
      "rich",
    );
    const privateSensitive = buildSend(
      snapshot("rid-current"),
      sensitiveQuestion,
      "private",
    );
    const routingData = {
      v: 1,
      type: "question",
      rid: "rid-current",
      sessionKey: "agent:main:session-1",
      questionId: "question-record-1",
    };

    expect(rich.alert).toEqual({
      title: "Question waiting",
      body: "An agent needs your input",
    });
    expect(rich.data).toEqual(routingData);
    expect(rich.threadId).toBe("agent:main:session-1");
    expect(rich.collapseId).toBe("question-record-1");
    expect(privateAlert.alert).toEqual({ title: "Barb", body: "Question waiting" });
    expect(privateAlert.data).toEqual(routingData);
    expect(privateAlert.threadId).toBe("agent:main:session-1");
    expect(privateAlert.collapseId).toBe("question-record-1");
    for (const request of [richSensitive, privateSensitive]) {
      expect(JSON.stringify(request)).not.toContain("Which production command");
      expect(JSON.stringify(request)).not.toContain("deploy");
      expect(JSON.stringify(request)).not.toContain("delete");
      expect(payloadBytes(request)).toBeLessThanOrEqual(4096);
    }
  });

  it("builds a dedicated credential alert for secret-store questions", () => {
    const secretQuestion: PushEvent = {
      type: "question",
      eventId: "question-event-secret",
      createdAtMs: Date.parse("2026-12-04T12:00:00.000Z"),
      questionId: "secret-record-1",
      sessionKey: "agent:main:session-1",
      expiresAtMs: Date.parse("2026-12-04T12:01:00.000Z"),
      secretStoreName: "STRIPE_API_KEY",
    };
    const rich = buildSend(snapshot("rid-current"), secretQuestion, "rich");
    const privateAlert = buildSend(
      snapshot("rid-current"),
      secretQuestion,
      "private",
    );

    expect(rich.alert).toEqual({
      title: "Credential needed",
      body: "An agent is requesting STRIPE_API_KEY",
    });
    expect(rich.data).toEqual({
      v: 1,
      type: "question",
      rid: "rid-current",
      sessionKey: "agent:main:session-1",
      questionId: "secret-record-1",
    });
    expect(rich.threadId).toBe("agent:main:session-1");
    expect(rich.collapseId).toBe("secret-record-1");
    // Private mode names the need, not the entry.
    expect(privateAlert.alert).toEqual({ title: "Barb", body: "Credential needed" });
    expect(privateAlert.data).toEqual(rich.data);
  });

  it("sanitizes the secret entry name and never includes the value", () => {
    const nasty: PushEvent = {
      type: "question",
      eventId: "question-event-secret",
      createdAtMs: Date.parse("2026-12-04T12:00:00.000Z"),
      questionId: "secret-record-1",
      sessionKey: "agent:main:session-1",
      expiresAtMs: Date.parse("2026-12-04T12:01:00.000Z"),
      secretStoreName: "  BAD\u0000NAME  ",
    };
    const rich = buildSend(snapshot("rid-current"), nasty, "rich");
    expect(rich.alert?.body).toBe("An agent is requesting BAD NAME");

    const long: PushEvent = { ...nasty, secretStoreName: "A".repeat(100) };
    const capped = buildSend(snapshot("rid-current"), long, "rich");
    expect(capped.alert?.body).toBe(`An agent is requesting ${"A".repeat(59)}…`);

    const withValue = Object.assign({}, nasty, {
      answers: ["s3cr3t-value-must-not-be-forwarded"],
    }) as PushEvent;
    const request = buildSend(snapshot("rid-current"), withValue, "rich");
    expect(JSON.stringify(request)).not.toContain("s3cr3t");
    expect(payloadBytes(request)).toBeLessThanOrEqual(4096);
  });

  it("preserves question routing data when payload fallback drops the thread id", () => {
    const sessionKey = "s".repeat(2100);
    const request = buildSend(
      snapshot("rid-current"),
      { ...question, sessionKey },
      "rich",
    );

    expect(request.data).toEqual({
      v: 1,
      type: "question",
      rid: "rid-current",
      sessionKey,
      questionId: "question-record-1",
    });
    expect(request.threadId).toBeUndefined();
    expect(request.collapseId).toBe("question-record-1");
    expect(payloadBytes(request)).toBeLessThanOrEqual(4096);
  });

  it("caps pairing device text and falls back to the platform for an empty name", async () => {
    const platformFallback = buildSend(
      snapshot(),
      { ...pairing, displayName: "", platform: "iOS" },
      "rich",
    );
    const longName = buildSend(
      snapshot(),
      {
        ...pairing,
        displayName: `${"📱".repeat(61)}\u0000`,
      },
      "rich",
    );

    expect(platformFallback.alert?.body)
      .toBe("iOS · approve in the Control UI");
    expect(longName.alert?.body)
      .toBe(`${"📱".repeat(59)}… · approve in the Control UI`);
  });

  it("uses the exact private alert copy and keeps each event's routing data", async () => {
    const cases: Array<{
      event: PushEvent;
      alert: { title: string; body: string };
      data: Record<string, unknown>;
    }> = [
      {
        event: reply,
        alert: { title: "Barb", body: "Reply ready" },
        data: {
          v: 1,
          type: "reply",
          rid: "rid-current",
          sessionKey: "agent:main:session-1",
          agentId: "main",
        },
      },
      {
        event: approval,
        alert: { title: "Barb", body: "Approval needed" },
        data: {
          v: 1,
          type: "approval",
          rid: "rid-current",
          sessionKey: "agent:main:session-1",
          approvalId: "approval-id",
        },
      },
      {
        event: pairing,
        alert: { title: "Barb", body: "A new device wants to pair" },
        data: {
          v: 1,
          type: "pairing",
          rid: "rid-current",
          requestId: "request-1",
        },
      },
      {
        event: testEvent,
        alert: { title: "Barb", body: "Notifications are working" },
        data: { v: 1, type: "test", rid: "rid-current" },
      },
    ];

    for (const { event, alert, data } of cases) {
      const request = buildSend(snapshot("rid-current"), event, "private");
      expect(request.alert).toEqual(alert);
      expect(request.data).toEqual(data);
      expect(request.interruptionLevel).toBe("active");
    }
  });

  it("omits collapse ids above 64 UTF-8 bytes, including multibyte identifiers", async () => {
    const exact = buildSend(
      snapshot(),
      { ...approval, approvalId: "a".repeat(64) },
      "rich",
    );
    const multibyte = "é".repeat(33);
    const oversized = buildSend(
      snapshot(),
      { ...approval, approvalId: multibyte },
      "rich",
    );

    expect(new TextEncoder().encode(exact.collapseId).byteLength).toBe(64);
    expect(exact.collapseId).toBe("a".repeat(64));
    expect(multibyte.length).toBe(33);
    expect(new TextEncoder().encode(multibyte).byteLength).toBe(66);
    expect(oversized.collapseId).toBeUndefined();
  });

  it("reduces the preview to 40 graphemes before falling back to private text", async () => {
    const longKey = "s".repeat(1800);
    const request = buildSend(
      snapshot(),
      {
        ...reply,
        sessionKey: longKey,
        agentName: "A".repeat(60),
        sessionLabel: "S".repeat(80),
        preview: "p".repeat(200),
      },
      "rich",
    );

    expect(request.alert?.title).toBe("A".repeat(60));
    expect(request.alert?.subtitle).toBe("S".repeat(80));
    expect(request.alert?.body).toBe(`${"p".repeat(39)}…`);
    expect(request.data.sessionKey).toBe(longKey);
    expect(payloadBytes(request)).toBeLessThanOrEqual(4096);
  });

  it("switches to generic private text without a subtitle when rich text still exceeds APNs size", async () => {
    const longKey = "s".repeat(1900);
    const request = buildSend(
      snapshot(),
      {
        ...reply,
        sessionKey: longKey,
        agentName: "A".repeat(60),
        sessionLabel: "S".repeat(80),
        preview: "p".repeat(200),
      },
      "rich",
    );

    expect(request.alert).toEqual({ title: "Barb", body: "Reply ready" });
    expect(request.data).toMatchObject({
      type: "reply",
      rid: "rid-current-registration",
      sessionKey: longKey,
      agentId: "main",
    });
    expect(payloadBytes(request)).toBeLessThanOrEqual(4096);
  });

  it("delivers a minimal private alert for a multibyte session key larger than 4096 UTF-8 bytes", async () => {
    const sessionKey = "é".repeat(2200);
    const request = buildSend(
      snapshot("rid-safe"),
      { ...reply, sessionKey, preview: "A".repeat(200) },
      "rich",
    );
    const sentBodies: string[] = [];
    const relay = createRelayClient({
      relayUrl: "https://relay.example.com",
      fetch: async (_input, init) => {
        sentBodies.push(String(init?.body));
        return new Response('{"ok":true,"apnsStatus":200}', { status: 200 });
      },
    });

    const response = await relay.send(request);

    expect(request.alert).toEqual({ title: "Barb", body: "Reply ready" });
    expect(request.data).toEqual({
      v: 1,
      type: "reply",
      rid: "rid-safe",
    });
    expect(request.threadId).toBeUndefined();
    expect(payloadBytes(request)).toBeLessThanOrEqual(4096);
    expect(sentBodies).toHaveLength(1);
    expect(JSON.parse(sentBodies[0]!)).toEqual(request);
    expect(response).toMatchObject({
      status: 200,
      body: { ok: true, apnsStatus: 200 },
    });
    expect(classify(response.status, response.body)).toBe("ok");
  });

  it("refuses to build any alert when the content mode is invalid", async () => {
    expect(() => buildSend(snapshot(), reply, "invalid")).toThrow(
      "unsupported content mode",
    );
  });
});
