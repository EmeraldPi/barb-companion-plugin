import { parseConfig, type ParsedConfig } from "./config.js";
import { registerBarbCompanionCli, type BarbCliIo } from "./cli.js";
import { handleBarbCommand, type BarbContext } from "./command.js";
import { createDispatcher } from "./dispatch.js";
import { createLedger, type PushLedger } from "./ledger.js";
import { createRelayClient, type RelayClient, type RelayClientOptions } from "./relay-client.js";
import {
  createRelayHealthProbe,
  registerRpcMethods,
  type RelayHealthLogger,
  type RpcRuntime,
} from "./rpc.js";
import { createStore, type DeviceStore, type DeviceStoreOptions } from "./store.js";
import { onAgentEnd, type AgentEndContext, type AgentEndEvent } from "./triggers/agent-end.js";
import {
  startWatcher,
  type GatewayWatcher,
  type WatcherApi,
} from "./triggers/watcher.js";
import type { PushEvent } from "./types.js";

const PLUGIN_ID = "barb-companion";

export const pluginAuthoringMetadata = Object.freeze({
  id: PLUGIN_ID,
  name: "Barb Companion",
  description: "Push notifications (and later Live Activities) for the Barb iOS app",
});

interface PluginLogger extends RelayHealthLogger {
  info?(message: string): void;
}

interface PluginApi {
  id: string;
  name?: string;
  description?: string;
  config: unknown;
  pluginConfig?: unknown;
  logger?: PluginLogger;
  runtime?: {
    config?: { current?: () => unknown };
  };
  registerGatewayMethod: RpcApi["registerGatewayMethod"];
  registerService(service: {
    id: string;
    start(): void | Promise<void>;
    stop(): void | Promise<void>;
  }): void;
  registerCli(
    registrar: (context: { program: Parameters<typeof registerBarbCompanionCli>[0] }) =>
      void | Promise<void>,
    options?: { commands?: string[] },
  ): void;
  registerCommand(command: {
    name: string;
    description: string;
    acceptsArgs: boolean;
    requireAuth: boolean;
    handler: (ctx: BarbContext) => Promise<{ text: string }>;
  }): void;
  on(
    hookName: "agent_end",
    handler: (event: unknown, context: unknown) => void | Promise<void>,
  ): void;
  createPairingClient?: WatcherApi["createPairingClient"];
  createApprovalsClient?: WatcherApi["createApprovalsClient"];
}

type RpcApi = Parameters<typeof registerRpcMethods>[0];
type CreateStore = (options?: DeviceStoreOptions) => Promise<DeviceStore>;
type CreateRelay = (options: RelayClientOptions) => RelayClient;

export interface BarbCompanionPluginDependencies {
  createStore?: CreateStore;
  createRelayClient?: CreateRelay;
  cliIo?: BarbCliIo;
  getConversationAccess?: (api: PluginApi) => boolean;
}

interface PluginRuntime extends RpcRuntime {
  store: DeviceStore;
  ledger: PushLedger;
  dispatcher: ReturnType<typeof createDispatcher>;
  watcher: GatewayWatcher;
  relay?: RelayClient;
  relayLastError?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeLog(
  logger: PluginLogger | undefined,
  level: "error" | "warn" | "info",
  message: string,
): void {
  try {
    logger?.[level]?.(message);
  } catch {
    // Host diagnostics must not interrupt plugin startup or event delivery.
  }
}

function hostConfig(api: PluginApi): unknown {
  try {
    return api.runtime?.config?.current?.() ?? api.config;
  } catch {
    return api.config;
  }
}

function conversationAccess(api: PluginApi): boolean {
  const config = hostConfig(api);
  if (!isRecord(config) || !isRecord(config.plugins)) return true;
  const plugins = config.plugins;
  if (!isRecord(plugins.entries)) return true;
  const entry = plugins.entries[PLUGIN_ID];
  if (!isRecord(entry) || !isRecord(entry.hooks)) return true;
  return entry.hooks.allowConversationAccess !== false;
}

function agentDirectory(api: PluginApi): AgentEndContext["agents"] {
  const config = hostConfig(api);
  if (!isRecord(config) || !isRecord(config.agents)) return undefined;
  const list = config.agents.list;
  return Array.isArray(list)
    ? list.filter((entry): entry is { id: string } =>
      isRecord(entry) && typeof entry.id === "string"
    )
    : undefined;
}

function toAgentEndEvent(value: unknown): AgentEndEvent {
  return isRecord(value) ? value as AgentEndEvent : {};
}

function toAgentEndContext(
  value: unknown,
  api: PluginApi,
): AgentEndContext {
  const context = isRecord(value) ? value as AgentEndContext : {};
  return {
    ...context,
    agents: context.agents ?? agentDirectory(api),
  };
}

export function createBarbCompanionPlugin(
  dependencies: BarbCompanionPluginDependencies = {},
) {
  const makeStore = dependencies.createStore ?? createStore;
  const makeRelay = dependencies.createRelayClient ?? createRelayClient;

  return {
    ...pluginAuthoringMetadata,
    register(api: PluginApi): void {
      const config: ParsedConfig = parseConfig(api.pluginConfig ?? {});
      let runtime: PluginRuntime | undefined;
      let starting: Promise<void> | undefined;
      let relayLastError: string | undefined;

      if (config.mode === "invalid") {
        safeLog(api.logger, "error", "Barb Companion has an unsupported content mode; pushes are disabled.");
      } else if (!config.relayUrlValid) {
        safeLog(api.logger, "error", "Barb Companion has an invalid relay URL; pushes are disabled.");
      } else if (!config.sessionFiltersValid) {
        safeLog(api.logger, "warn", "Barb Companion has invalid reply session filters in plugin settings; reply notifications are disabled until the settings are fixed.");
      }

      const healthProbe = createRelayHealthProbe({
        getRelay: () => runtime?.relay,
        logger: {
          error: (message) => safeLog(api.logger, "error", message),
          warn: (message) => safeLog(api.logger, "warn", message),
        },
      });
      const getHealthStatus = () => config.relayUrlValid
        ? healthProbe()
        : Promise.resolve({
          reachable: false,
          contractOk: false,
          lastError: config.reason ?? "invalid relay URL",
        });

      registerRpcMethods(api as RpcApi, {
        getRuntime: () => runtime,
        getConfig: () => config,
        getConversationAccess: () =>
          dependencies.getConversationAccess?.(api) ?? conversationAccess(api),
        getHealthStatus,
        getRelayLastError: () => runtime?.relayLastError ?? relayLastError,
        logger: {
          error: (message) => safeLog(api.logger, "error", message),
          warn: (message) => safeLog(api.logger, "warn", message),
        },
      });

      api.on("agent_end", async (event, context) => {
        const active = runtime;
        if (active === undefined) return;
        await onAgentEnd(
          toAgentEndContext(context, api),
          toAgentEndEvent(event),
          active.dispatcher.notify,
        );
      });

      async function initialize(): Promise<void> {
        let store: DeviceStore | undefined;
        let ledger: PushLedger | undefined;
        let watcher: GatewayWatcher | undefined;
        try {
          let relay: RelayClient | undefined;
          if (config.relayUrlValid) {
            try {
              relay = makeRelay({
                relayUrl: config.relayUrl,
                ...(config.relaySecret === undefined
                  ? {}
                  : { relaySecret: config.relaySecret }),
              });
            } catch {
              safeLog(api.logger, "error", "Barb Companion could not initialize the relay client.");
            }
          }

          store = await makeStore({
            logger: { error: (message) => safeLog(api.logger, "error", message) },
            ...(relay === undefined
              ? {}
              : { registerWithRelay: (request) => relay!.register(request) }),
          });
          ledger = await createLedger(store);
          // The dispatcher is wired first; the watcher exists after startWatcher resolves.
          // eslint-disable-next-line prefer-const
          let activeWatcher: GatewayWatcher | undefined;
          const unavailableRelay = {
            async register() {
              return { status: 0, body: { error: "apns_unavailable" } };
            },
            async send() {
              return { status: 0, body: { error: "apns_unavailable" } };
            },
          };
          const dispatcher = createDispatcher({
            store,
            ledger,
            relay: relay ?? unavailableRelay,
            config: () => config,
            getPrefs: (deviceId) => store!.getPrefs(deviceId),
            watcher: {
              isPending: (event: PushEvent) =>
                activeWatcher?.isPending(event) ?? Promise.resolve(false),
            },
            onRelayFault: (message) => {
              relayLastError = message;
              safeLog(api.logger, "error", `Barb Companion relay fault: ${message}`);
            },
            logger: {
              warn: (message) => safeLog(api.logger, "warn", message),
            },
          });

          watcher = await startWatcher(api as unknown as WatcherApi, dispatcher.notify, store);
          activeWatcher = watcher;
          runtime = {
            store,
            ledger,
            dispatcher,
            watcher,
            ...(relay === undefined ? {} : { relay }),
            get relayLastError() {
              return relayLastError;
            },
          };
        } catch (error) {
          await watcher?.stop().catch(() => undefined);
          await ledger?.close().catch(() => undefined);
          throw error;
        }
      }

      const service = {
        id: PLUGIN_ID,
        async start(): Promise<void> {
          if (runtime !== undefined) return;
          if (starting !== undefined) return starting;
          const task = initialize();
          starting = task;
          try {
            await task;
          } finally {
            if (starting === task) starting = undefined;
          }
        },
        async stop(): Promise<void> {
          const pending = starting;
          if (pending !== undefined) await pending.catch(() => undefined);
          const active = runtime;
          runtime = undefined;
          if (active === undefined) return;
          const results = await Promise.allSettled([
            active.watcher.stop(),
            active.ledger.close(),
          ]);
          if (results.some((result) => result.status === "rejected")) {
            safeLog(api.logger, "warn", "Barb Companion shutdown did not complete cleanly.");
          }
        },
      };
      api.registerService(service);

      api.registerCli(({ program }) => {
        registerBarbCompanionCli(program, {
          getStore: async () => runtime?.store,
          createStore: () => makeStore({
            logger: { error: (message) => safeLog(api.logger, "error", message) },
          }),
          ...(dependencies.cliIo === undefined
            ? {}
            : { io: dependencies.cliIo }),
        });
      }, { commands: ["barb-companion"] });

      api.registerCommand({
        name: "barb",
        description: "List or remove Barb Companion devices and check status.",
        acceptsArgs: true,
        requireAuth: true,
        handler: (ctx) =>
          handleBarbCommand(ctx, {
            getStore: () => runtime?.store,
            getStatus: async () => {
              const active = runtime;
              if (active === undefined) return undefined;
              const [devices, health] = await Promise.all([
                active.store.listDevices(),
                getHealthStatus(),
              ]);
              return {
                mode: config.mode,
                deviceCount: devices.length,
                relayReachable: health.reachable,
                watcher: active.watcher.status(),
              };
            },
          }),
      });
    },
  };
}

const plugin = createBarbCompanionPlugin();

export default plugin;
