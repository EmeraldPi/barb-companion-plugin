import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLedger,
  type LedgerEntry,
  type LedgerOptions,
  type PushLedger,
} from "../src/ledger.js";
import { createStore, type DeviceStore } from "../src/store.js";

const roots: string[] = [];
const ledgers: PushLedger[] = [];
const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const TWO_MINUTES = 2 * 60 * 1_000;
const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1_000;

afterEach(async () => {
  await Promise.all(ledgers.splice(0).map((ledger) => ledger.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  vi.useRealTimers();
});

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "barb-ledger-test-"));
  roots.push(root);
  const store = await createStore({ stateDir: root });
  return { root, store, directory: store.directory };
}

async function makeLedger(store: DeviceStore, options?: LedgerOptions): Promise<PushLedger> {
  const ledger = await createLedger(store, options);
  ledgers.push(ledger);
  return ledger;
}

async function readEntries(path: string): Promise<Record<string, LedgerEntry>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, LedgerEntry>;
}

describe("persistent push ledger", () => {
  it("reserves before sending, skips fresh work, and preserves sent dedupe after finish", async () => {
    const { store, directory } = await harness();
    const ledger = await makeLedger(store, { now: () => NOW });
    const key = "reply:run-1:device-1:registration-1";
    const reservation = await ledger.reserve(key, NOW);

    expect(reservation).toEqual(expect.any(String));
    expect(await ledger.reserve(key, NOW + 1)).toBeUndefined();
    expect((await readEntries(join(directory, "ledger.json")))[key]).toEqual({
      state: "sending",
      at: NOW,
      reservationId: reservation,
    });

    await ledger.finish(key, "sent", NOW + 5, reservation!);

    expect(await ledger.reserve(key, NOW + 6)).toBeUndefined();
    expect((await readEntries(join(directory, "ledger.json")))[key]).toEqual({
      state: "sent",
      at: NOW + 5,
    });
  });

  it("changes a sending reservation to failed only after the two-minute boundary", async () => {
    const { store, directory } = await harness();
    const ledger = await makeLedger(store, { now: () => NOW });
    const key = "approval:approval-1:device-1:registration-1";
    const reservation = await ledger.reserve(key, NOW);

    expect(reservation).toEqual(expect.any(String));
    expect(await ledger.reserve(key, NOW + TWO_MINUTES)).toBeUndefined();
    expect((await readEntries(join(directory, "ledger.json")))[key]?.state)
      .toBe("sending");

    expect(await ledger.reserve(key, NOW + TWO_MINUTES + 1)).toBeUndefined();
    expect((await readEntries(join(directory, "ledger.json")))[key]).toEqual({
      state: "failed",
      at: NOW + TWO_MINUTES + 1,
    });
  });

  it("retries failed work only when the caller explicitly passes retry policy", async () => {
    const { store } = await harness();
    const ledger = await makeLedger(store, { now: () => NOW });
    const key = "pairing:request-1:device-1:registration-1";
    const firstReservation = await ledger.reserve(key, NOW);

    expect(firstReservation).toEqual(expect.any(String));
    await ledger.finish(key, "failed", NOW + 1, firstReservation!);

    expect(await ledger.reserve(key, NOW + 2)).toBeUndefined();
    const retryReservation = await ledger.reserve(key, NOW + 3, {
      retryFailed: true,
    });
    expect(retryReservation).toEqual(expect.any(String));
    expect(retryReservation).not.toBe(firstReservation);
  });

  it("does not let a late failed send overwrite a newer retry reservation", async () => {
    const { store, directory } = await harness();
    const ledger = await makeLedger(store, { now: () => NOW });
    const key = "approval:approval-late:device-1:registration-1";
    const originalReservation = await ledger.reserve(key, NOW);

    expect(originalReservation).toEqual(expect.any(String));
    expect(await ledger.reserve(key, NOW + TWO_MINUTES + 1)).toBeUndefined();
    const retryReservation = await ledger.reserve(
      key,
      NOW + TWO_MINUTES + 2,
      { retryFailed: true },
    );
    expect(retryReservation).toEqual(expect.any(String));
    expect(retryReservation).not.toBe(originalReservation);

    await ledger.finish(
      key,
      "failed",
      NOW + TWO_MINUTES + 3,
      originalReservation!,
    );

    expect((await readEntries(join(directory, "ledger.json")))[key]).toEqual({
      state: "sending",
      at: NOW + TWO_MINUTES + 2,
      reservationId: retryReservation,
    });
  });

  it("restores sent dedupe state after constructing a new store and ledger", async () => {
    const { root, store } = await harness();
    const ledger = await makeLedger(store, { now: () => NOW });
    const key = "reply:run-2:device-1:registration-1";
    const reservation = await ledger.reserve(key, NOW);
    expect(reservation).toEqual(expect.any(String));
    await ledger.finish(key, "sent", NOW + 1, reservation!);
    await ledger.close();

    const restartedStore = await createStore({ stateDir: root });
    const restartedLedger = await makeLedger(restartedStore, { now: () => NOW + 2 });

    expect(await restartedLedger.reserve(key, NOW + 2)).toBeUndefined();
  });

  it("serializes simultaneous reservations so only one sender owns a fresh key", async () => {
    const { store } = await harness();
    const ledger = await makeLedger(store, { now: () => NOW });
    const key = "reply:run-3:device-1:registration-1";

    const reservations = await Promise.all([
      ledger.reserve(key, NOW),
      ledger.reserve(key, NOW),
      ledger.reserve(key, NOW),
    ]);

    expect(reservations.filter(Boolean)).toHaveLength(1);
  });

  it("compacts expired entries and retains only the 5000 newest entries on load", async () => {
    const { store, directory } = await harness();
    const path = join(directory, "ledger.json");
    const entries: Record<string, LedgerEntry> = {
      expired: { state: "sent", at: NOW - SEVEN_DAYS - 1 },
    };
    for (let index = 0; index < 5_002; index += 1) {
      entries[`item-${index}`] = {
        state: "sent",
        at: NOW - 5_002 + index,
      };
    }
    await writeFile(path, JSON.stringify(entries));

    await makeLedger(store, { now: () => NOW });

    const saved = await readEntries(path);
    expect(saved).not.toHaveProperty("expired");
    expect(saved).not.toHaveProperty("item-0");
    expect(saved).not.toHaveProperty("item-1");
    expect(saved).toHaveProperty("item-2");
    expect(Object.keys(saved)).toHaveLength(5_000);
  });

  it("keeps an entry exactly seven days old", async () => {
    const { store, directory } = await harness();
    const path = join(directory, "ledger.json");
    await writeFile(
      path,
      JSON.stringify({
        boundary: { state: "sent", at: NOW - SEVEN_DAYS },
      }),
    );

    await makeLedger(store, { now: () => NOW });

    expect(await readEntries(path)).toHaveProperty("boundary");
  });

  it("compacts sending entries older than two minutes to failed on load", async () => {
    const { store, directory } = await harness();
    const path = join(directory, "ledger.json");
    await writeFile(
      path,
      JSON.stringify({
        stale: { state: "sending", at: NOW - TWO_MINUTES - 1 },
      }),
    );

    await makeLedger(store, { now: () => NOW });

    expect(await readEntries(path)).toEqual({
      stale: { state: "failed", at: NOW },
    });
  });

  it("runs another compaction hourly while the ledger is idle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { store, directory } = await harness();
    const ledger = await makeLedger(store, {
      compactIntervalMs: 60 * 60 * 1_000,
      now: () => Date.now(),
    });
    const expired = { state: "sent", at: NOW - SEVEN_DAYS - 1 };
    await store.mutateLedger((entries) => {
      entries.expiredDuringIdle = expired;
    });

    await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
    await ledger.close();

    expect(await readEntries(join(directory, "ledger.json")))
      .not.toHaveProperty("expiredDuringIdle");
  });
});
