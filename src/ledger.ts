import { randomUUID } from "node:crypto";
import type { DeviceStore } from "./store.js";

export type LedgerState = "sending" | "sent" | "failed";

export interface LedgerEntry {
  state: LedgerState;
  at: number;
  reservationId?: string;
}

export interface LedgerOptions {
  compactIntervalMs?: number;
  now?: () => number;
}

export interface ReserveOptions {
  /** Set only after the caller has re-checked the event's retry policy. */
  retryFailed?: boolean;
}

export interface PushLedger {
  reserve(
    key: string,
    now: number,
    options?: ReserveOptions,
  ): Promise<string | undefined>;
  finish(
    key: string,
    state: "sent" | "failed",
    now: number,
    reservationId: string,
  ): Promise<void>;
  compact(now: number): Promise<void>;
  close(): Promise<void>;
}

const SENDING_TIMEOUT_MS = 2 * 60 * 1_000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_ENTRIES = 5_000;
const DEFAULT_COMPACT_INTERVAL_MS = 60 * 60 * 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEntry(value: unknown): LedgerEntry | undefined {
  if (
    !isRecord(value) ||
    (value.state !== "sending" &&
      value.state !== "sent" &&
      value.state !== "failed") ||
    typeof value.at !== "number" ||
    !Number.isFinite(value.at)
  ) {
    return undefined;
  }
  return {
    state: value.state,
    at: value.at,
    ...(typeof value.reservationId === "string" && value.reservationId.length > 0
      ? { reservationId: value.reservationId }
      : {}),
  };
}

function compactEntries(
  entries: Record<string, unknown>,
  now: number,
): void {
  for (const [key, value] of Object.entries(entries)) {
    const entry = parseEntry(value);
    if (entry === undefined || now - entry.at > MAX_AGE_MS) {
      delete entries[key];
      continue;
    }
    if (entry.state === "sending" && now - entry.at > SENDING_TIMEOUT_MS) {
      entries[key] = { state: "failed", at: now };
    }
  }

  const keysByAge = Object.keys(entries).sort((left, right) => {
    const leftAt = parseEntry(entries[left])?.at ?? Number.NEGATIVE_INFINITY;
    const rightAt = parseEntry(entries[right])?.at ?? Number.NEGATIVE_INFINITY;
    return leftAt - rightAt || left.localeCompare(right);
  });
  for (const key of keysByAge.slice(0, Math.max(0, keysByAge.length - MAX_ENTRIES))) {
    delete entries[key];
  }
}

export async function createLedger(
  store: DeviceStore,
  options: LedgerOptions = {},
): Promise<PushLedger> {
  const compactIntervalMs = options.compactIntervalMs ?? DEFAULT_COMPACT_INTERVAL_MS;
  if (!Number.isFinite(compactIntervalMs) || compactIntervalMs <= 0) {
    throw new Error("ledger compaction interval must be positive");
  }
  const clock = options.now ?? Date.now;

  await store.mutateLedger((entries) => {
    compactEntries(entries, clock());
  });

  let closed = false;
  let pendingCompaction: Promise<void> = Promise.resolve();
  let lastCompactionError: unknown;
  const timer = setInterval(() => {
    if (closed) return;
    const now = clock();
    pendingCompaction = pendingCompaction.then(async () => {
      await store.mutateLedger((entries) => compactEntries(entries, now));
    }).catch((error: unknown) => {
      lastCompactionError = error;
    });
  }, compactIntervalMs);
  timer.unref?.();

  return {
    async reserve(key, now, reserveOptions = {}) {
      return store.mutateLedger((entries) => {
        compactEntries(entries, now);
        let entry = parseEntry(entries[key]);

        if (
          entry?.state === "sending" &&
          now - entry.at > SENDING_TIMEOUT_MS
        ) {
          entry = { state: "failed", at: now };
          entries[key] = entry;
        }

        if (entry?.state === "sent") return undefined;
        if (
          entry?.state === "sending" ||
          (entry?.state === "failed" && reserveOptions.retryFailed !== true)
        ) {
          return undefined;
        }

        const reservationId = randomUUID();
        entries[key] = { state: "sending", at: now, reservationId };
        return reservationId;
      });
    },

    async finish(key, state, now, reservationId) {
      await store.mutateLedger((entries) => {
        compactEntries(entries, now);
        const existing = parseEntry(entries[key]);
        if (existing === undefined) return;
        if (existing.state === "sent" && state !== "sent") return;
        if (
          state === "failed" &&
          (existing.state !== "sending" ||
            existing.reservationId !== reservationId)
        ) {
          return;
        }
        entries[key] = { state, at: now };
      });
    },

    async compact(now) {
      await store.mutateLedger((entries) => compactEntries(entries, now));
    },

    async close() {
      if (!closed) {
        closed = true;
        clearInterval(timer);
      }
      await pendingCompaction;
      if (lastCompactionError !== undefined) throw lastCompactionError;
    },
  };
}
