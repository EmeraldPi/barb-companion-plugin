import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  onAgentEnd,
  type AgentEndContext,
  type AgentEndEvent,
} from "../src/triggers/agent-end.js";
import type { PushEvent } from "../src/types.js";

function assistant(content: unknown, extras: Record<string, unknown> = {}) {
  return { role: "assistant", content, ...extras };
}

function context(overrides: Partial<AgentEndContext> = {}): AgentEndContext {
  return {
    runId: "context-run",
    sessionKey: "agent:main:session-1",
    sessionId: "session-1",
    trigger: "user",
    agents: {
      list: () => [
        {
          id: "main",
          name: "Fallback name",
          identity: { name: "Identity name" },
        },
      ],
    },
    ...overrides,
  };
}

describe("agent_end reply source", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00.000Z"));
  });

  it("uses the latest assistant text blocks, resolved agent name, and run id", async () => {
    const notified: PushEvent[] = [];

    await onAgentEnd(
      context(),
      {
        success: true,
        messages: [
          assistant("An earlier answer", { id: "old-message" }),
          { role: "user", content: "follow up" },
          assistant([
            { type: "text", text: "## Finished" },
            { type: "image", url: "https://example.com/private.png" },
            { type: "text", text: "**with care**" },
          ], { id: "last-message", timestamp: 1_796_428_800_000 }),
        ],
      },
      async (event) => {
        notified.push(event);
      },
    );

    expect(notified).toEqual([
      {
        type: "reply",
        eventId: "context-run",
        createdAtMs: Date.parse("2026-12-04T12:00:00.000Z"),
        sessionKey: "agent:main:session-1",
        agentId: "main",
        agentName: "Identity name",
        preview: "Finished with care",
        trigger: "user",
      },
    ]);
  });

  it("falls back from identity name to display name and then agent id", async () => {
    const messages = [assistant("Ready", { id: "assistant-message" })];
    const names: string[] = [];

    for (const agent of [
      { id: "main", name: "Fallback name" },
      { id: "main" },
    ]) {
      await onAgentEnd(
        context({ agents: [agent] }),
        { messages, success: true },
        async (event) => {
          if (event.type === "reply") names.push(event.agentName);
        },
      );
    }

    expect(names).toEqual(["Fallback name", "main"]);
  });

  it("hashes the session key and last assistant id when no run id exists", async () => {
    const notified: PushEvent[] = [];
    const sessionKey = "agent:main:session-1";

    await onAgentEnd(
      context({ runId: undefined, sessionKey }),
      { messages: [assistant("Ready", { id: "assistant-message-7" })] },
      async (event) => {
        notified.push(event);
      },
    );

    expect(notified[0]?.eventId).toBe(
      createHash("sha256")
        .update(`${sessionKey}assistant-message-7`)
        .digest("hex"),
    );
  });

  it("caps untrusted names and labels and preserves trigger metadata for gating", async () => {
    const notified: PushEvent[] = [];
    const name = `${"👩‍🚀".repeat(61)}\u0000`;
    const label = `${"🧑🏽‍💻".repeat(81)}\n`;

    await onAgentEnd(
      context({
        sessionLabel: label,
        trigger: "heartbeat",
        agents: [{ id: "main", identity: { name } }],
      }),
      { messages: [assistant("Ready", { id: "last" })] },
      async (event) => {
        notified.push(event);
      },
    );

    const event = notified[0];
    expect(event?.type).toBe("reply");
    if (event?.type !== "reply") return;
    expect(Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(event.agentName)))
      .toHaveLength(60);
    expect(Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(event.sessionLabel ?? "")))
      .toHaveLength(80);
    expect(event.agentName).not.toContain("\u0000");
    expect(event.trigger).toBe("heartbeat");
  });

  it("skips events without a session key, a final assistant message, or visible text", async () => {
    const cases: Array<{
      ctx: AgentEndContext;
      event: AgentEndEvent;
    }> = [
      { ctx: context({ sessionKey: undefined }), event: { messages: [assistant("Ready")] } },
      { ctx: context(), event: { messages: [{ role: "user", content: "Ready" }] } },
      { ctx: context(), event: { messages: [assistant("   ")] } },
      {
        ctx: context(),
        event: {
          messages: [assistant("Earlier answer"), assistant("NO_REPLY")],
        },
      },
      {
        ctx: context(),
        event: {
          messages: [assistant("REPLY_SKIP")],
        },
      },
      {
        ctx: context(),
        event: {
          messages: [assistant("ANNOUNCE_SKIP")],
        },
      },
      {
        ctx: context(),
        event: {
          messages: [assistant("HEARTBEAT_OK")],
        },
      },
    ];

    for (const { ctx, event } of cases) {
      let calls = 0;
      await onAgentEnd(ctx, event, async () => {
        calls += 1;
      });
      expect(calls, JSON.stringify(event)).toBe(0);
    }
  });

  it.each([
    ["unsuccessful run", { success: false }],
    ["reported error", { error: new Error("run failed") }],
    ["aborted run", { stopReason: "abort" }],
  ])("skips an explicit failure signal: %s", async (_label, failure) => {
    let calls = 0;

    await onAgentEnd(
      context(),
      {
        ...failure,
        messages: [assistant("A final-looking answer", { id: "last" })],
      },
      async () => {
        calls += 1;
      },
    );

    expect(calls).toBe(0);
  });

  it("uses event run id before the context run id", async () => {
    const notified: PushEvent[] = [];

    await onAgentEnd(
      context({ runId: "context-run" }),
      {
        runId: "event-run",
        messages: [assistant("Ready", { id: "last" })],
      },
      async (event) => {
        notified.push(event);
      },
    );

    expect(notified[0]?.eventId).toBe("event-run");
  });
});
