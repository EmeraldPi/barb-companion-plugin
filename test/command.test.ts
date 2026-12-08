import { describe, expect, it } from "vitest";
import { parseBarbArgs, type BarbAction } from "../src/command.js";

const usage: BarbAction = { kind: "usage" };

describe("parseBarbArgs", () => {
  it.each([
    ["undefined", undefined],
    ["empty input", ""],
    ["an explicit slash command", "/barb devices list"],
    ["an unknown devices verb", "devices lists"],
    ["a remove command without an ID", "devices remove"],
    ["a remove command with extra arguments", "devices remove A B"],
    ["status with an extra argument", "status now"],
    ["prefs get with an extra argument", "prefs get A"],
    ["prefs get", "prefs get"],
    ["prefs set null", "prefs set null"],
    ["prefs set an array", "prefs set []"],
    ["prefs set an object", 'prefs set {"sessions":{"a  b":null}}'],
    ["malformed prefs JSON", "prefs set {broken"],
    ["prefs JSON with trailing input", 'prefs set {"ok":true} trailing'],
  ] as const)("returns usage for %s", (_description, args) => {
    expect(parseBarbArgs(args)).toEqual(usage);
  });

  it.each([
    ["surrounding whitespace and a tab", " devices\tlist ", { kind: "list" }],
    [
      "a device ID without modifying it",
      "devices remove Ab-12",
      { kind: "remove", deviceId: "Ab-12" },
    ],
    ["the exact status command", "status", { kind: "status" }],
  ] satisfies Array<[string, string, BarbAction]>)(
    "parses %s",
    (_description, args, expected) => {
      expect(parseBarbArgs(args)).toEqual(expected);
    },
  );
});
