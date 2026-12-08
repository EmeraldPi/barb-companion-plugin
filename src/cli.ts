import { createStore, type DeviceStore } from "./store.js";
import type { DeviceRecord } from "./types.js";

interface CliCommand {
  command(name: string): CliCommand;
  description(text: string): CliCommand;
  argument(name: string, description?: string): CliCommand;
  action(handler: (...args: unknown[]) => unknown): CliCommand;
}

export interface BarbCliIo {
  write(text: string): void;
}

export interface BarbCliOptions {
  getStore?: () => Promise<DeviceStore | undefined>;
  createStore?: () => Promise<DeviceStore>;
  io?: BarbCliIo;
}

export function safeDevice(record: DeviceRecord) {
  const target = record.targets.alert;
  return {
    deviceId: record.deviceId,
    clientRegistrationId: record.clientRegistrationId,
    state: target.state,
    environment: target.environment,
    topic: target.topic,
    registeredAt: record.registeredAt,
    ...(target.invalidReason === undefined
      ? {}
      : { invalidReason: target.invalidReason }),
  };
}

export function registerBarbCompanionCli(
  program: CliCommand,
  options: BarbCliOptions = {},
): void {
  const io = options.io ?? {
    write: (text: string) => {
      process.stdout.write(text);
    },
  };

  async function storeForCommand(): Promise<DeviceStore> {
    const active = await options.getStore?.();
    if (active !== undefined) return active;
    return (options.createStore ?? (() => createStore()))();
  }

  const root = program
    .command("barb-companion")
    .description("Manage Barb Companion push registrations");
  const devices = root
    .command("devices")
    .description("List or remove registered Barb devices");

  devices
    .command("list")
    .description("List registered Barb devices")
    .action(async () => {
      const store = await storeForCommand();
      const records = await store.listDevices();
      io.write(`${JSON.stringify(records.map(safeDevice), null, 2)}\n`);
    });

  devices
    .command("remove")
    .description("Remove a registered Barb device")
    .argument("<deviceId>", "Authenticated gateway device ID")
    .action(async (deviceId) => {
      if (typeof deviceId !== "string" || deviceId.length === 0) {
        throw new Error("deviceId is required");
      }
      const store = await storeForCommand();
      const removed = await store.removeDevice(deviceId);
      io.write(
        removed
          ? `Removed Barb Companion device ${deviceId}.\n`
          : `No Barb Companion device found for ${deviceId}.\n`,
      );
    });
}
