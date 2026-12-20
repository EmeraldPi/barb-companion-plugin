import { describe, expect, it } from "vitest";
import {
  isInternalOnlySessionKey,
  isInternalSessionEffectsKey,
  isRawModelRunSessionKey,
  matchesAnySessionPattern,
  matchesSessionPattern,
  parseStoredExcludeSessionPatterns,
  validateExcludeSessionPatterns,
} from "../src/session-patterns.js";

const MODEL_RUN_KEY =
  "agent:main:explicit:model-run-43a949b7-0485-4362-ad96-f00419520c71";
const INTERNAL_EFFECTS_KEY =
  "agent:main:internal-session-effects:40de9636-8d18-41c9-824a-d6c50bc2e7f9-061af19b45feb887";
const POLLER_KEY = "agent:homelab:explicit:poller-1797700000123456789";

describe("session pattern matching", () => {
  it.each([
    ["agent:main:session-1", "agent:main:session-1", true],
    ["agent:main:session-1", "agent:main:session-2", false],
    ["agent:*:explicit:poller-*", POLLER_KEY, true],
    ["agent:*:explicit:poller-*", MODEL_RUN_KEY, false],
    ["*", "agent:main:cron:daily", true],
    ["agent:main:*", "agent:main:", true],
    ["agent:main:*", "agent:main", false],
    ["agent:main", "agent:main:session-1", false],
    ["Agent:main:*", "agent:main:x", false],
    ["agent:main:session.1", "agent:main:sessionx1", false],
    ["agent:main:session?1", "agent:main:session?1", true],
    ["agent:main:session?1", "agent:main:session1", false],
    ["agent:main:session+1", "agent:main:session+1", true],
    ["agent:main:session+1", "agent:main:sessionn1", false],
    ["agent:main:(x)[y]", "agent:main:(x)[y]", true],
    ["**", "anything:with:colons", true],
    ["a**b", "ab", true],
    ["a**b", "acb", true],
    ["a*b*c", "aXbYc", true],
    ["a*b*c", "acb", false],
    ["agent:*:cron:*", "agent:main:cron:daily:run:1", true],
    ["agent:main:*", "agent:main:*", true],
    ["agent:*", "agent:*abc", true],
    ["agent:main:café-*", "agent:main:café-日本", true],
    ["agent:main:café", "agent:main:café", false],
    ["", "", true],
    ["", "x", false],
    ["*", "", true],
  ])("pattern %j against %j is %s", (pattern, sessionKey, expected) => {
    expect(matchesSessionPattern(pattern, sessionKey)).toBe(expected);
  });

  it("matches any pattern and tolerates a missing pattern list", () => {
    expect(matchesAnySessionPattern(undefined, POLLER_KEY)).toBe(false);
    expect(matchesAnySessionPattern([], POLLER_KEY)).toBe(false);
    expect(
      matchesAnySessionPattern(
        ["agent:main:*", "agent:*:explicit:poller-*"],
        POLLER_KEY,
      ),
    ).toBe(true);
  });
});

describe("excludeSessionPatterns validation", () => {
  it("accepts and trims ASCII-space padded rules", () => {
    expect(validateExcludeSessionPatterns([])).toEqual([]);
    expect(validateExcludeSessionPatterns([" agent:main:* ", "*"]))
      .toEqual(["agent:main:*", "*"]);
    expect(validateExcludeSessionPatterns(["é".repeat(128)]))
      .toEqual(["é".repeat(128)]);
    expect(
      validateExcludeSessionPatterns(
        Array.from({ length: 32 }, (_, index) => `agent:main:s${index}`),
      ),
    ).toHaveLength(32);
  });

  it.each([
    ["not an array", "agent:main:*"],
    ["missing value", undefined],
    ["null entry", [null]],
    ["numeric entry", [42]],
    ["nested array entry", [["agent:main:*"]]],
    ["empty rule", [""]],
    ["spaces only rule", ["   "]],
    ["tab control", ["a\tb"]],
    ["newline control", ["a\nb"]],
    ["del control", ["a\u007fb"]],
    ["nul control", ["a\u0000b"]],
    ["duplicate rules", ["a:b", "a:b"]],
    ["duplicate after trim", ["a:b", " a:b "]],
    ["257 ascii bytes", ["a".repeat(257)]],
    ["257 utf-8 bytes", ["é".repeat(128) + "x"]],
    [
      "33 rules",
      Array.from({ length: 33 }, (_, index) => `agent:main:s${index}`),
    ],
  ])("rejects %s", (_name, value) => {
    expect(validateExcludeSessionPatterns(value)).toBeUndefined();
  });

  it("parses stored patterns leniently, deduplicating and capping valid rules", () => {
    expect(parseStoredExcludeSessionPatterns(undefined)).toEqual([]);
    expect(parseStoredExcludeSessionPatterns(null)).toEqual([]);
    expect(parseStoredExcludeSessionPatterns("agent:main:*")).toEqual([]);
    expect(
      parseStoredExcludeSessionPatterns([
        " agent:main:* ",
        "agent:main:*",
        "",
        42,
        "a\tb",
        "x".repeat(257),
        "agent:other:*",
      ]),
    ).toEqual(["agent:main:*", "agent:other:*"]);
    expect(
      parseStoredExcludeSessionPatterns(
        Array.from({ length: 40 }, (_, index) => `agent:main:s${index}`),
      ),
    ).toHaveLength(32);
  });
});

describe("raw model-run session keys", () => {
  it("recognizes only the gateway model-run UUIDv4 explicit shape", () => {
    expect(isRawModelRunSessionKey(MODEL_RUN_KEY)).toBe(true);
    expect(
      isRawModelRunSessionKey(
        "agent:main:explicit:model-run-43A949B7-0485-4362-AD96-F00419520C71",
      ),
    ).toBe(true);
  });

  it.each([
    POLLER_KEY,
    "agent:main:explicit:model-run-43a949b7-0485-5362-ad96-f00419520c71",
    "agent:main:explicit:model-run-43a949b7-0485-4362-ad96-f00419520c7",
    "agent:main:model-run-43a949b7-0485-4362-ad96-f00419520c71",
    "agent:main:explicit:model-run-43a949b7-0485-4362-ad96-f00419520c71:x",
    "agent:main:explicit:issue-68",
    "agent:main:session-1",
  ])("does not treat %s as a raw model run", (sessionKey) => {
    expect(isRawModelRunSessionKey(sessionKey)).toBe(false);
  });
});

describe("internal-only session keys", () => {
  it.each([
    INTERNAL_EFFECTS_KEY,
    "agent:main:internal-session-effects:legacy-run-1797700000-061af19b45feb887",
    "agent:homelab:internal-session-effects:incognito-run-061af19b45feb887",
    "agent:main:internal-session-effects:run_1.2-3",
  ])("recognizes hidden internal-effects key %s", (sessionKey) => {
    expect(isInternalSessionEffectsKey(sessionKey)).toBe(true);
    expect(isInternalOnlySessionKey(sessionKey)).toBe(true);
  });

  it.each([
    MODEL_RUN_KEY,
    POLLER_KEY,
    "agent:main:internal-session-effects:",
    "agent:main:internal-session-effects:run:extra",
    "agent:main:internal-session-effects:run with space",
    "agent::internal-session-effects:run",
    "agent:main:foo:internal-session-effects:run",
    "internal-session-effects:run",
  ])("does not classify %s as hidden internal-effects", (sessionKey) => {
    expect(isInternalSessionEffectsKey(sessionKey)).toBe(false);
  });

  it("treats both raw model runs and hidden internal-effects keys as internal-only", () => {
    expect(isInternalOnlySessionKey(MODEL_RUN_KEY)).toBe(true);
    expect(isInternalOnlySessionKey(INTERNAL_EFFECTS_KEY)).toBe(true);
    expect(isInternalOnlySessionKey("agent:main:explicit:issue-68")).toBe(false);
  });
});
