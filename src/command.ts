import { safeDevice } from "./cli.js";
import { tokenSha256 } from "./rpc.js";
import type { DeviceStore } from "./store.js";
import type { ParsedConfig } from "./config.js";
import type { WatcherStatus } from "./types.js";

const BARB_USAGE =
  "Usage: /barb devices list | /barb devices remove DEVICE_ID | /barb status";
const BARB_UNAVAILABLE = "Barb Companion is unavailable.";
const BARB_PERMISSION_DENIED = "Permission denied.";

export type BarbAction =
  | { kind: "usage" | "list" | "status" }
  | { kind: "remove"; deviceId: string };

export interface BarbContext {
  args?: string;
  isAuthorizedSender: boolean;
  gatewayClientScopes?: readonly string[];
}

export interface BarbCommandDeps {
  getStore(): Pick<DeviceStore, "listDevices" | "removeDevice"> | undefined;
  getStatus(): Promise<{
    mode: ParsedConfig["mode"];
    deviceCount: number;
    relayReachable: boolean;
    watcher: Pick<WatcherStatus, "approvals" | "pairing" | "questions">;
  } | undefined>;
}

export async function handleBarbCommand(
  ctx: BarbContext,
  deps: BarbCommandDeps,
): Promise<{ text: string }> {
  const action = parseBarbArgs(ctx.args);
  if (action.kind === "usage") return { text: BARB_USAGE };
  if (!ctx.isAuthorizedSender) return { text: BARB_PERMISSION_DENIED };

  const scopes = ctx.gatewayClientScopes ?? [];
  const hasAdminScope = scopes.includes("operator.admin");
  if (
    action.kind === "remove"
      ? !hasAdminScope
      : !hasAdminScope &&
        !scopes.includes("operator.read") &&
        !scopes.includes("operator.write")
  ) {
    return { text: BARB_PERMISSION_DENIED };
  }

  try {
    if (action.kind === "status") {
      const status = await deps.getStatus();
      if (status === undefined) return { text: BARB_UNAVAILABLE };
      return {
        text:
          `Mode: ${status.mode}\n` +
          `Registered devices: ${status.deviceCount}\n` +
          `Relay reachable: ${status.relayReachable}\n` +
          `Approvals watcher: ${status.watcher.approvals}\n` +
          `Pairing watcher: ${status.watcher.pairing}\n` +
          `Questions watcher: ${status.watcher.questions}`,
      };
    }

    const store = deps.getStore();
    if (store === undefined) return { text: BARB_UNAVAILABLE };

    if (action.kind === "list") {
      const records = await store.listDevices();
      const devices = records.map((record) => {
        const safe = safeDevice(record);
        return {
          deviceId: safe.deviceId,
          clientRegistrationId: safe.clientRegistrationId,
          state: safe.state,
          environment: safe.environment,
          topic: safe.topic,
          registeredAt: safe.registeredAt,
          tokenSha256: tokenSha256(record.targets.alert.token),
        };
      });
      return { text: JSON.stringify(devices) };
    }

    if (action.kind !== "remove") return { text: BARB_UNAVAILABLE };

    const removed = await store.removeDevice(action.deviceId);
    return {
      text: removed
        ? `Removed Barb Companion device ${action.deviceId}.`
        : `No Barb Companion device found for ${action.deviceId}.`,
    };
  } catch {
    return { text: BARB_UNAVAILABLE };
  }
}

export function parseBarbArgs(args?: string): BarbAction {
  const words = args?.trim().split(/\s+/u) ?? [];

  if (words.length === 2 && words[0] === "devices" && words[1] === "list") {
    return { kind: "list" };
  }

  if (
    words.length === 3 &&
    words[0] === "devices" &&
    words[1] === "remove"
  ) {
    return { kind: "remove", deviceId: words[2] };
  }

  if (words.length === 1 && words[0] === "status") {
    return { kind: "status" };
  }

  return { kind: "usage" };
}
