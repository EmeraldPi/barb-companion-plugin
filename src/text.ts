import { createHash } from "node:crypto";
import type { ContentMode } from "./config.js";
import type { PushEvent, Snapshot } from "./types.js";
import {
  buildApnsPayload,
  type Alert,
  type PushData,
  type SendRequest,
} from "./wire/v1.js";

const MAX_APNS_PAYLOAD_BYTES = 4_096;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function stripControlCharacters(text: string): string {
  return text.replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, " ");
}

export function truncateGraphemes(text: string, limit: number): string {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError("grapheme limit must be a non-negative integer");
  }
  if (limit === 0) return "";

  const graphemes = Array.from(segmenter.segment(text), ({ segment }) => segment);
  if (graphemes.length <= limit) return text;
  if (limit === 1) return "…";
  return `${graphemes.slice(0, limit - 1).join("")}…`;
}

export function stripMarkdown(text: string): string {
  return collapseWhitespace(
    text
      .replace(/\r\n?/gu, "\n")
      .replace(/```[^\n]*\n?/gu, "")
      .replace(/~~~[^\n]*\n?/gu, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
      .replace(/^\s{0,3}#{1,6}\s?/gmu, "")
      .replace(/^\s{0,3}>\s?/gmu, "")
      .replace(/^\s{0,3}[-+*]\s+/gmu, "")
      .replace(/`{1,3}/gu, "")
      .replace(/(\*\*|__|~~)(.*?)\1/gu, "$2")
      .replace(/([*_~])(.+?)\1/gu, "$2"),
  );
}

export function sanitizeDisplayText(text: string, limit: number): string {
  return truncateGraphemes(
    collapseWhitespace(stripControlCharacters(text)),
    limit,
  );
}

function replyPreview(text: string, limit: number): string {
  return truncateGraphemes(stripMarkdown(text), limit);
}

function safeAgentName(name: string | undefined, agentId: string | undefined): string {
  const candidate = sanitizeDisplayText(name ?? "", 60) ||
    sanitizeDisplayText(agentId ?? "", 60);
  return candidate || "Agent";
}

function privateAlert(event: PushEvent): Alert {
  switch (event.type) {
    case "reply":
      return { title: "Barb", body: "Reply ready" };
    case "approval":
      return { title: "Barb", body: "Approval needed" };
    case "pairing":
      return { title: "Barb", body: "A new device wants to pair" };
    case "question":
      return event.secretStoreName === undefined
        ? { title: "Barb", body: "Question waiting" }
        : { title: "Barb", body: "Credential needed" };
    case "test":
      return { title: "Barb", body: "Notifications are working" };
  }
}

function richAlert(event: PushEvent): Alert {
  switch (event.type) {
    case "reply": {
      const subtitle = sanitizeDisplayText(event.sessionLabel ?? "", 80);
      return {
        title: safeAgentName(event.agentName, event.agentId),
        ...(subtitle.length === 0 ? {} : { subtitle }),
        body: replyPreview(event.preview, 200) || "Reply ready",
      };
    }
    case "approval": {
      const agent = safeAgentName(event.agentName, event.agentId ?? undefined);
      return {
        title: "Approval needed",
        body: `${agent} wants to run a command`,
      };
    }
    case "pairing": {
      const device = sanitizeDisplayText(event.displayName ?? "", 60) ||
        sanitizeDisplayText(event.platform ?? "", 60) ||
        "a device";
      return {
        title: "New device wants to pair",
        body: `${device} · approve in the Control UI`,
      };
    }
    case "question":
      if (event.secretStoreName === undefined) {
        return {
          title: "Question waiting",
          body: "An agent needs your input",
        };
      }
      return {
        title: "Credential needed",
        body: `An agent is requesting ${sanitizeDisplayText(event.secretStoreName, 60)}`,
      };
    case "test":
      return { title: "Barb", body: "Notifications are working" };
  }
}

function eventData(snapshot: Snapshot, event: PushEvent): PushData {
  const base: PushData = {
    v: 1,
    type: event.type,
    rid: snapshot.clientRegistrationId,
  };
  switch (event.type) {
    case "reply":
      return { ...base, sessionKey: event.sessionKey, agentId: event.agentId };
    case "approval":
      return {
        ...base,
        ...(event.sessionKey === undefined ? {} : { sessionKey: event.sessionKey }),
        approvalId: event.approvalId,
      };
    case "pairing":
      return { ...base, requestId: event.requestId };
    case "question":
      return {
        ...base,
        sessionKey: event.sessionKey,
        questionId: event.questionId,
      };
    case "test":
      return base;
  }
}

function minimalData(snapshot: Snapshot, event: PushEvent): PushData {
  if (event.type === "question") {
    return {
      v: 1,
      type: event.type,
      rid: snapshot.clientRegistrationId,
      sessionKey: event.sessionKey,
      questionId: event.questionId,
    };
  }

  return {
    v: 1,
    type: event.type,
    rid: snapshot.clientRegistrationId,
  };
}

function threadId(event: PushEvent): string | undefined {
  switch (event.type) {
    case "reply":
      return event.sessionKey;
    case "approval":
      return event.sessionKey;
    case "pairing":
      return "pairing";
    case "question":
      return event.sessionKey;
    case "test":
      return undefined;
  }
}

function collapseId(event: PushEvent): string | undefined {
  let value: string | undefined;
  switch (event.type) {
    case "reply":
      value = createHash("sha256").update(event.sessionKey).digest("hex").slice(0, 32);
      break;
    case "approval":
      value = event.approvalId;
      break;
    case "pairing":
      value = event.requestId;
      break;
    case "question":
      value = event.questionId;
      break;
    case "test":
      return undefined;
  }
  return new TextEncoder().encode(value).byteLength <= 64 ? value : undefined;
}

function payloadBytes(request: SendRequest): number {
  const payload = JSON.stringify(buildApnsPayload(request, 0));
  return new TextEncoder().encode(payload).byteLength;
}

function requestFor(
  snapshot: Snapshot,
  event: PushEvent,
  alert: Alert,
  data: PushData,
  sessionThreadId: string | undefined,
  eventCollapseId: string | undefined,
): SendRequest {
  return {
    token: snapshot.target.token,
    sendKey: snapshot.sendKey,
    environment: snapshot.target.environment,
    topic: snapshot.target.topic,
    alert,
    data,
    ...(sessionThreadId === undefined ? {} : { threadId: sessionThreadId }),
    ...(eventCollapseId === undefined ? {} : { collapseId: eventCollapseId }),
    interruptionLevel: "active",
  };
}

export function buildSend(
  snapshot: Snapshot,
  event: PushEvent,
  mode: ContentMode,
): SendRequest {
  if (mode === "invalid") throw new Error("unsupported content mode");
  if (snapshot.target.kind !== "alert") {
    throw new Error("push alerts require an alert target");
  }

  const data = eventData(snapshot, event);
  const eventThreadId = threadId(event);
  const eventCollapseId = collapseId(event);
  const candidates: SendRequest[] = [];

  if (mode === "rich") {
    if (event.type === "reply") {
      candidates.push(
        requestFor(
          snapshot,
          event,
          richAlert(event),
          data,
          eventThreadId,
          eventCollapseId,
        ),
      );
      const fortyGraphemeAlert: Alert = {
        ...richAlert(event),
        body: replyPreview(event.preview, 40) || "Reply ready",
      };
      candidates.push(
        requestFor(
          snapshot,
          event,
          fortyGraphemeAlert,
          data,
          eventThreadId,
          eventCollapseId,
        ),
      );
    } else {
      candidates.push(
        requestFor(
          snapshot,
          event,
          richAlert(event),
          data,
          eventThreadId,
          eventCollapseId,
        ),
      );
    }
  }

  const generic = privateAlert(event);
  candidates.push(
    requestFor(
      snapshot,
      event,
      generic,
      data,
      eventThreadId,
      eventCollapseId,
    ),
  );

  const minimal = requestFor(
    snapshot,
    event,
    generic,
    minimalData(snapshot, event),
    eventThreadId,
    eventCollapseId,
  );
  candidates.push(minimal);

  for (const candidate of candidates) {
    if (payloadBytes(candidate) <= MAX_APNS_PAYLOAD_BYTES) return candidate;
  }

  const withoutSessionThreadId = {
    ...minimal,
    threadId: undefined,
  };
  if (payloadBytes(withoutSessionThreadId) <= MAX_APNS_PAYLOAD_BYTES) {
    return withoutSessionThreadId;
  }

  throw new Error("notification payload exceeds APNs size limit");
}
