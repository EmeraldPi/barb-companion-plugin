import { createHash } from "node:crypto";
import {
  sanitizeDisplayText,
  stripMarkdown,
  truncateGraphemes,
} from "../text.js";
import { isInternalOnlySessionKey } from "../session-patterns.js";
import type { PushEvent, ReplyPushEvent } from "../types.js";

export interface AgentDirectoryEntry {
  id: string;
  name?: string;
  identity?: {
    name?: string;
  };
}

export type AgentDirectory =
  | AgentDirectoryEntry[]
  | {
      list(): AgentDirectoryEntry[] | Promise<AgentDirectoryEntry[]>;
    };

export interface AgentEndContext {
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
  sessionLabel?: string;
  trigger?: "cron" | "heartbeat" | "user";
  /** Optional adapter fields supplied by the plugin registration wrapper. */
  agentId?: string;
  agents?: AgentDirectory;
}

export interface AgentEndEvent {
  runId?: string;
  success?: boolean;
  error?: unknown;
  stopReason?: string;
  messages?: unknown[];
}

type UnknownRecord = Record<string, unknown>;

interface AssistantMessage {
  value: UnknownRecord;
  text: string;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function isFinalPhase(phase: unknown): boolean {
  return phase === "final_answer" || phase === "final";
}

function assistantMessageText(value: UnknownRecord): string | undefined {
  const content = value.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) return undefined;
  if (content.some((part) => isRecord(part) && part.type === "toolCall")) return undefined;

  const blocks = content.flatMap((part) => {
    if (typeof part === "string") return [part];
    if (!isRecord(part)) return [];
    if (part.type !== undefined && part.type !== "text") return [];
    if (part.phase != null && !isFinalPhase(part.phase)) return [];
    return typeof part.text === "string" ? [part.text] : [];
  });
  return blocks.length === 0 ? undefined : blocks.join(" ");
}

function finalAssistantReply(ctx: AgentEndContext, event: AgentEndEvent): AssistantMessage | undefined {
  // History can include previous turns. Never search backwards past a new
  // prompt, a tool result, or a silent final step to find something to send.
  const value = event.messages?.at(-1);
  if (!isRecord(value) || value.role !== "assistant") return undefined;
  const meta = isRecord(value.__openclaw) ? value.__openclaw : undefined;
  const runId = nonEmptyString(event.runId) ?? nonEmptyString(ctx.runId);
  const messageRun = nonEmptyString(meta?.runId) ?? nonEmptyString(value.runId);
  if (runId && messageRun && messageRun !== runId) return undefined;

  // A successful hook alone does not mean the last text was a reply.
  if (value.phase != null && !isFinalPhase(value.phase)) return undefined;
  if (value.stopReason != null && value.stopReason !== "stop") return undefined;
  if (value.stopReason !== "stop" && !isFinalPhase(value.phase)) return undefined;
  const text = assistantMessageText(value);
  return text === undefined ? undefined : { value, text };
}

function resolveAgentId(ctx: AgentEndContext, sessionKey: string): string {
  const explicit = nonEmptyString(ctx.agentId);
  if (explicit !== undefined) return explicit;
  const fromKey = /^agent:([^:]+):/u.exec(sessionKey)?.[1];
  if (fromKey !== undefined) return fromKey;
  const fallback = sessionKey.split(/[:/]/u)[0];
  return fallback || "unknown";
}

async function listAgents(
  directory: AgentDirectory | undefined,
): Promise<AgentDirectoryEntry[]> {
  if (directory === undefined) return [];
  try {
    return Array.isArray(directory) ? directory : await directory.list();
  } catch {
    return [];
  }
}

function resolveAgentName(
  agentId: string,
  agents: AgentDirectoryEntry[],
): string {
  const agent = agents.find((candidate) => candidate.id === agentId);
  const name = nonEmptyString(agent?.identity?.name) ??
    nonEmptyString(agent?.name) ??
    agentId;
  return sanitizeDisplayText(name, 60) || sanitizeDisplayText(agentId, 60);
}

function stableMessageIdentifier(message: UnknownRecord): string | undefined {
  const id = nonEmptyString(message.id) ?? nonEmptyString(message.messageId);
  if (id !== undefined) return id;

  const timestamp = message.timestamp ?? message.createdAtMs;
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
    return String(timestamp);
  }
  if (typeof timestamp === "string" && timestamp.length > 0) return timestamp;
  return undefined;
}

function eventId(
  ctx: AgentEndContext,
  event: AgentEndEvent,
  sessionKey: string,
  message: AssistantMessage,
): string {
  const runId = nonEmptyString(event.runId) ?? nonEmptyString(ctx.runId);
  if (runId !== undefined) return runId;

  const stableId = stableMessageIdentifier(message.value) ?? String(Date.now());
  return createHash("sha256").update(`${sessionKey}${stableId}`).digest("hex");
}

function hasExplicitFailure(event: AgentEndEvent): boolean {
  if (event.success === false || Boolean(event.error)) return true;
  const reason = event.stopReason?.trim().toLowerCase();
  return reason === "abort" || reason === "aborted" || reason === "tooluse";
}

function isMetaReply(text: string): boolean {
  return new Set([
    "NO_REPLY",
    "REPLY_SKIP",
    "ANNOUNCE_SKIP",
    "HEARTBEAT_OK",
  ]).has(text);
}

export async function onAgentEnd(
  ctx: AgentEndContext,
  event: AgentEndEvent,
  notify: (event: PushEvent) => Promise<void>,
): Promise<void> {
  if (hasExplicitFailure(event)) return;
  const sessionKey = nonEmptyString(ctx.sessionKey);
  // Raw gateway model runs return their output to the caller, never to a
  // chat. OpenClaw also stores suppressed run effects in hidden internal
  // session-effects sessions. Every other session stays eligible here; the
  // plugin-settings reply filters and background gate decide at dispatch
  // time. The run's input provenance (for example inter_session or
  // internal_system) does not by itself prove the final output was
  // internal-only.
  if (sessionKey === undefined || isInternalOnlySessionKey(sessionKey)) return;

  const finalMessage = finalAssistantReply(ctx, event);
  if (finalMessage === undefined) return;
  const plainText = stripMarkdown(finalMessage.text);
  if (plainText.length === 0 || isMetaReply(plainText)) return;

  const agentId = resolveAgentId(ctx, sessionKey);
  const agents = await listAgents(ctx.agents);
  const agentName = resolveAgentName(agentId, agents);
  const sessionLabel = sanitizeDisplayText(ctx.sessionLabel ?? "", 80);
  const reply: ReplyPushEvent = {
    type: "reply",
    eventId: eventId(ctx, event, sessionKey, finalMessage),
    createdAtMs: Date.now(),
    sessionKey,
    agentId,
    agentName,
    ...(sessionLabel.length === 0 ? {} : { sessionLabel }),
    preview: truncateGraphemes(plainText, 200),
    ...(ctx.trigger === undefined ? {} : { trigger: ctx.trigger }),
  };
  await notify(reply);
}
