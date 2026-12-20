import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  onAgentEnd,
  type AgentEndContext,
  type AgentEndEvent,
} from "../src/triggers/agent-end.js";
import type { PushEvent } from "../src/types.js";

function assistant(content: unknown, extras: Record<string, unknown> = {}) {
  return { role: "assistant", stopReason: "stop", content, ...extras };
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

  it.each([
    ["new user turn", { role: "user", content: "Continue" }],
    ["reasoning only", assistant([{ type: "thinking", thinking: "private" }], { stopReason: "stop" })],
    ["unmarked commentary", assistant([{ type: "text", text: "Checking the merge." }], { stopReason: undefined })],
    ["tool preamble", assistant("Checking", { stopReason: "toolUse" })],
    ["commentary phase", assistant("Checking", { phase: "commentary", stopReason: "stop" })],
    ["mixed tool step", assistant([{ type: "text", text: "Checking" }, { type: "toolCall" }], { stopReason: "stop" })],
    ["previous run", assistant("Old", { __openclaw: { runId: "previous" }, stopReason: "stop" })],
    ["pending tool result", { role: "toolResult", content: "internal" }],
  ])("emits no event even for generic alerts: %s", async (_name, last) => {
    const notify = vi.fn(async () => {});
    await onAgentEnd(context(), {
      success: true,
      messages: [assistant("Old answer", { stopReason: "stop" }), last],
    }, notify);
    expect(notify).not.toHaveBeenCalled();
  });

  it("keeps raw model-run and internal-effects output silent but sends poller and directed final replies", async () => {
    const notified: PushEvent[] = [];
    const verdict = "Verdict: APPROVE WITH CHANGES";
    const modelSession = "model-run-43a949b7-0485-4362-ad96-f00419520c71";
    const internalEffectsKey =
      "agent:main:internal-session-effects:40de9636-8d18-41c9-824a-d6c50bc2e7f9-061af19b45feb887";
    const pollerSession = "poller-1797700000123456789";
    async function finish(key: string, sessionId: string, text: string, runId: string) {
      await onAgentEnd(context({ sessionKey: key, sessionId, runId }), {
        success: true,
        runId,
        messages: [assistant([{ type: "text", text }], { runId })],
      }, async (event) => { notified.push(event); });
    }

    for (const text of [verdict, "Plan v1 Issue #68", "NONE"]) {
      await finish(`agent:main:explicit:${modelSession}`, modelSession, text, `review-${text.length}`);
      await finish(internalEffectsKey, internalEffectsKey, text, `internal-${text.length}`);
    }
    expect(notified).toEqual([]);

    // The poller shape alone no longer suppresses a final reply; only the
    // plugin-settings excludeSessionPatterns filter does (gate).
    await finish(`agent:homelab:explicit:${pollerSession}`, pollerSession, verdict, "poll");
    await finish("agent:main:explicit:issue-68", "issue-68", verdict, "direct");
    expect(notified).toMatchObject([
      { type: "reply", eventId: "poll", preview: verdict },
      { type: "reply", eventId: "direct", preview: verdict },
    ]);
  });

  it.each(["inter_session", "internal_system"])(
    "does not treat %s input provenance as proof the final reply is internal-only",
    async (kind) => {
      const notified: PushEvent[] = [];
      await onAgentEnd(context(), {
        success: true,
        messages: [
          { role: "user", content: "Review this change", provenance: { kind } },
          assistant("Verdict: APPROVE WITH CHANGES"),
        ],
      }, async (event) => { notified.push(event); });
      expect(notified).toMatchObject([
        { type: "reply", preview: "Verdict: APPROVE WITH CHANGES" },
      ]);
    },
  );

  it("keeps a final reply eligible when the trigger origin is absent", async () => {
    const notified: PushEvent[] = [];
    await onAgentEnd(context({ trigger: undefined }), {
      success: true,
      messages: [assistant("Ready")],
    }, async (event) => { notified.push(event); });
    expect(notified).toHaveLength(1);
  });

  it.each(["final", "final_answer"])("accepts a marked %s reply without stopReason", async (phase) => {
    const notified: PushEvent[] = [];
    await onAgentEnd(context(), {
      messages: [assistant("Ready", { phase, stopReason: undefined })],
    }, async (event) => { notified.push(event); });
    expect(notified).toMatchObject([{ type: "reply", preview: "Ready" }]);
  });

  it("accepts final text without a block type but skips commentary and thinking", async () => {
    const notified: PushEvent[] = [];
    await onAgentEnd(context(), {
      messages: [assistant([
        { phase: "commentary", text: "Checking" },
        { type: "thinking", text: "private" },
        { text: "Ready" },
      ], { stopReason: "stop" })],
    }, async (event) => { notified.push(event); });
    expect(notified).toMatchObject([{ type: "reply", preview: "Ready" }]);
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
          assistant("Checking the merge.", { stopReason: null }),
          assistant([
            { type: "thinking", thinking: "private" },
            { type: "text", phase: "commentary", text: "interim" },
            { type: "text", text: "## Finished" },
            { type: "image", url: "https://example.com/private.png" },
            { type: "text", text: "**with care**" },
          ], { stopReason: "stop", id: "last-message", timestamp: 1_796_428_800_000 }),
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
    ["pending tools", { stopReason: "toolUse" }],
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
