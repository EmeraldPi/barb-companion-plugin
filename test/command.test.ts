import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { parseBarbArgs, type BarbAction } from "../src/command.js";
import { handleBarbCommand } from "../src/command.js";
import type { DeviceRecord } from "../src/types.js";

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

const listRecord: DeviceRecord = {
  deviceId: "Gateway-MixedCase-01",
  registrationId: "registration-canary",
  clientRegistrationId: "client-registration-01",
  targets: {
    alert: {
      kind: "alert",
      token: "alert-token-canary",
      environment: "sandbox",
      topic: "com.example.alerts",
      sendKey: "alert-send-key-canary",
      state: "invalid",
      invalidReason: "alert-invalid-reason-canary",
      invalidAt: "2026-12-07T10:00:00.000Z",
    },
    liveActivityStart: {
      kind: "liveactivity",
      token: "activity-token-canary",
      environment: "production",
      topic: "com.example.activities",
      sendKey: "activity-send-key-canary",
      state: "active",
    },
  },
  activities: [
    {
      activityId: "activity-id-canary",
      sessionKey: "session-key-canary",
      target: {
        kind: "liveactivity",
        token: "activity-record-token-canary",
        environment: "production",
        topic: "com.example.activities",
        sendKey: "activity-record-send-key-canary",
        state: "active",
      },
      startedAt: "2026-12-07T09:00:00.000Z",
    },
  ],
  registeredAt: "2026-12-01T12:34:56.000Z",
  lastError: "device-last-error-canary",
};

describe("handleBarbCommand", () => {
  it("lists only safe alert metadata and a SHA-256 token digest", async () => {
    const store = {
      listDevices: vi.fn(async () => [listRecord]),
      removeDevice: vi.fn(async () => false),
    };
    const reply = await handleBarbCommand(
      {
        args: "devices list",
        isAuthorizedSender: true,
        gatewayClientScopes: ["operator.read"],
      },
      { getStore: () => store, getStatus: async () => undefined },
    );

    expect(JSON.parse(reply.text)).toEqual([
      {
        deviceId: "Gateway-MixedCase-01",
        clientRegistrationId: "client-registration-01",
        state: "invalid",
        environment: "sandbox",
        topic: "com.example.alerts",
        registeredAt: "2026-12-01T12:34:56.000Z",
        tokenSha256: createHash("sha256")
          .update("alert-token-canary")
          .digest("hex"),
      },
    ]);
  });

  it("returns an empty JSON array for an empty store", async () => {
    const store = {
      listDevices: vi.fn(async () => []),
      removeDevice: vi.fn(async () => false),
    };
    const reply = await handleBarbCommand(
      {
        args: "devices list",
        isAuthorizedSender: true,
        gatewayClientScopes: ["operator.read"],
      },
      { getStore: () => store, getStatus: async () => undefined },
    );

    expect(reply.text).toBe("[]");
  });

  it.each([
    ["missing scopes", true, undefined],
    ["no scopes", true, []],
    ["read scope", true, ["operator.read"]],
    ["write scope", true, ["operator.write"]],
    ["unauthorized sender with admin scope", false, ["operator.admin"]],
  ] as const)(
    "denies remove with %s without opening the store",
    async (_description, isAuthorizedSender, gatewayClientScopes) => {
      const getStore = vi.fn(() => ({
        listDevices: vi.fn(async () => []),
        removeDevice: vi.fn(async () => false),
      }));
      const reply = await handleBarbCommand(
        {
          args: "devices remove AbC-123",
          isAuthorizedSender,
          gatewayClientScopes,
        },
        { getStore, getStatus: async () => undefined },
      );

      expect(reply.text).toBe("Permission denied.");
      expect(getStore).not.toHaveBeenCalled();
    },
  );

  it.each([
    [true, "Removed Barb Companion device MiXeD-AbC-123."],
    [false, "No Barb Companion device found for MiXeD-AbC-123."],
  ])(
    "returns the matching result when admin removes a device (%s)",
    async (removed, expected) => {
      const removeDevice = vi.fn(async () => removed);
      const getStore = vi.fn(() => ({
        listDevices: vi.fn(async () => []),
        removeDevice,
      }));
      const reply = await handleBarbCommand(
        {
          args: "devices remove MiXeD-AbC-123",
          isAuthorizedSender: true,
          gatewayClientScopes: ["operator.admin"],
        },
        { getStore, getStatus: async () => undefined },
      );

      expect(reply.text).toBe(expected);
      expect(removeDevice).toHaveBeenCalledTimes(1);
      expect(removeDevice).toHaveBeenCalledWith("MiXeD-AbC-123");
    },
  );

  it("returns fixed usage for malformed remove without echoing input or opening the store", async () => {
    const secretInput = "token-canary";
    const getStore = vi.fn(() => ({
      listDevices: vi.fn(async () => []),
      removeDevice: vi.fn(async () => false),
    }));
    const reply = await handleBarbCommand(
      {
        args: `devices remove ${secretInput} extra`,
        isAuthorizedSender: true,
        gatewayClientScopes: ["operator.admin"],
      },
      { getStore, getStatus: async () => undefined },
    );

    expect(reply.text).toBe(
      "Usage: /barb devices list | /barb devices remove DEVICE_ID | /barb status",
    );
    expect(reply.text).not.toContain(secretInput);
    expect(getStore).not.toHaveBeenCalled();
  });

  it("returns unavailable for a pending status action", async () => {
    const getStatus = vi.fn(async () => undefined);
    const reply = await handleBarbCommand(
      {
        args: "status",
        isAuthorizedSender: true,
        gatewayClientScopes: ["operator.read"],
      },
      { getStore: () => undefined, getStatus },
    );

    expect(reply.text).toBe("Barb Companion is unavailable.");
    expect(getStatus).toHaveBeenCalledOnce();
  });

  it("requires read scope before looking up status", async () => {
    const getStatus = vi.fn(async () => ({
      mode: "rich" as const,
      deviceCount: 1,
      relayReachable: true,
      watcher: {
        approvals: "live" as const,
        pairing: "subscribed" as const,
        questions: "connecting" as const,
        pairingRevocationCheck: true,
      },
    }));
    const reply = await handleBarbCommand(
      {
        args: "status",
        isAuthorizedSender: true,
        gatewayClientScopes: [],
      },
      { getStore: () => undefined, getStatus },
    );

    expect(reply.text).toBe("Permission denied.");
    expect(getStatus).not.toHaveBeenCalled();
  });

  it("formats all watcher states for a read-scoped sender", async () => {
    const getStatus = vi.fn(async () => ({
      mode: "private" as const,
      deviceCount: 2,
      relayReachable: false,
      watcher: {
        approvals: "connecting" as const,
        pairing: "subscribed" as const,
        questions: "unavailable" as const,
        pairingRevocationCheck: true,
      },
    }));
    const reply = await handleBarbCommand(
      {
        args: "status",
        isAuthorizedSender: true,
        gatewayClientScopes: ["operator.read"],
      },
      { getStore: () => undefined, getStatus },
    );

    expect(reply.text).toBe(
      "Mode: private\nRegistered devices: 2\nRelay reachable: false\n" +
        "Approvals watcher: connecting\nPairing watcher: subscribed\n" +
        "Questions watcher: unavailable",
    );
    expect(getStatus).toHaveBeenCalledOnce();
  });

  it("returns fixed unavailable when status lookup rejects with a credential", async () => {
    const secretCredential = "relay-secret-canary";
    const getStatus = vi.fn(async () => {
      throw new Error(`health failed with ${secretCredential}`);
    });
    const reply = await handleBarbCommand(
      {
        args: "status",
        isAuthorizedSender: true,
        gatewayClientScopes: ["operator.read"],
      },
      { getStore: () => undefined, getStatus },
    );

    expect(reply.text).toBe("Barb Companion is unavailable.");
    expect(reply.text).not.toContain(secretCredential);
    expect(getStatus).toHaveBeenCalledOnce();
  });

  it("returns unavailable when the store is missing", async () => {
    const getStore = vi.fn(() => undefined);
    const reply = await handleBarbCommand(
      {
        args: "devices list",
        isAuthorizedSender: true,
        gatewayClientScopes: ["operator.read"],
      },
      { getStore, getStatus: async () => undefined },
    );

    expect(reply.text).toBe("Barb Companion is unavailable.");
  });

  it("returns unavailable when a store operation throws", async () => {
    const secretCredential = "relay-secret-canary";
    const getStore = vi.fn(() => ({
      listDevices: vi.fn(async () => {
        throw new Error(`store failed with ${secretCredential}`);
      }),
      removeDevice: vi.fn(async () => false),
    }));
    const reply = await handleBarbCommand(
      {
        args: "devices list",
        isAuthorizedSender: true,
        gatewayClientScopes: ["operator.read"],
      },
      { getStore, getStatus: async () => undefined },
    );

    expect(reply.text).toBe("Barb Companion is unavailable.");
    expect(reply.text).not.toContain(secretCredential);
  });
});
