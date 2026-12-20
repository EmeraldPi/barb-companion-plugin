import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import packagePlugin from "../index.js";
import {
  default as srcPlugin,
  createBarbCompanionPlugin,
  pluginAuthoringMetadata,
} from "../src/index.js";
import type { BarbContext } from "../src/command.js";
import { createRelayClient } from "../src/relay-client.js";
import { createStore } from "../src/store.js";
import type { WatcherClientCallbacks } from "../src/triggers/watcher.js";

type CommandAction = (...args: unknown[]) => unknown;
type BarbCommandDefinition = {
  name: string;
  description: string;
  acceptsArgs: boolean;
  requireAuth: boolean;
  handler: (ctx: BarbContext) => Promise<{ text: string }>;
};

class FakeCommand {
  readonly children = new Map<string, FakeCommand>();
  actionHandler?: CommandAction;

  constructor(readonly name: string) {}

  command(name: string) {
    const child = new FakeCommand(name);
    this.children.set(name, child);
    return child;
  }

  description() {
    return this;
  }

  argument() {
    return this;
  }

  action(handler: CommandAction) {
    this.actionHandler = handler;
    return this;
  }

  async execute(path: string[], args: unknown[] = []): Promise<unknown> {
    const [first, ...rest] = path;
    if (first === undefined) {
      return this.actionHandler?.(...args);
    }
    const child = this.children.get(first);
    if (child === undefined) throw new Error(`missing command ${first}`);
    return child.execute(rest, args);
  }
}

class FakeGatewayClient {
  started = false;
  stopped = 0;

  constructor(readonly callbacks: WatcherClientCallbacks) {}

  start() {
    this.started = true;
  }

  async stopAndWait() {
    this.stopped += 1;
  }

  async request<T>(method: string): Promise<T> {
    if (method === "exec.approval.list") return [] as T;
    if (method === "device.pair.list") return { pending: [], paired: [] } as T;
    throw new Error(`unexpected gateway request: ${method}`);
  }
}

type RegisteredMethod = (
  options: {
    params: unknown;
    client: { connect: { device: { id: string } } } | null;
    respond: (
      ok: boolean,
      payload?: unknown,
      error?: { code: string; message: string },
    ) => void;
  },
) => void | Promise<void>;

function rpcInvoker(methods: Map<string, RegisteredMethod>) {
  return async (name: string, params: unknown = {}, deviceId = "phone-1") => {
    let result:
      | {
          ok: boolean;
          payload?: unknown;
          error?: { code: string; message: string };
        }
      | undefined;
    await methods.get(name)?.({
      params,
      client: { connect: { device: { id: deviceId } } },
      respond: (ok, payload, error) => {
        result = { ok, payload, error };
      },
    });
    return result;
  };
}

describe("plugin entry and startup wiring", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    ));
    vi.useRealTimers();
  });

  it("exports a metadata-backed source entry and package-root entrypoint", () => {
    expect(packagePlugin).toBe(srcPlugin);
    expect(typeof createBarbCompanionPlugin).toBe("function");
    expect(pluginAuthoringMetadata).toEqual({
      id: "barb-companion",
      name: "Barb Companion",
      description: "Push notifications (and later Live Activities) for the Barb iOS app",
    });
  });

  it("starts the watcher and dispatches an agent-end reply through the real store and relay", async () => {
    const directory = await mkdtemp(join(tmpdir(), "barb-startup-test-"));
    directories.push(directory);
    const stateDir = join(directory, "state");
    const sent: Array<{ url: string; body: unknown }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === "string"
        ? JSON.parse(init.body) as unknown
        : undefined;
      if (url.endsWith("/v1/register")) {
        return new Response(JSON.stringify({ ok: true, sendKey: "relay-send-key" }), {
          status: 200,
        });
      }
      if (url.endsWith("/v1/send")) {
        sent.push({ url, body });
        return new Response(JSON.stringify({ ok: true, apnsStatus: 200 }), {
          status: 200,
        });
      }
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({
          ok: true,
          contract: ["v1"],
          version: "test",
        }), { status: 200 });
      }
      throw new Error(`unexpected relay route: ${url}`);
    };

    const approvalsClients: FakeGatewayClient[] = [];
    const pairingClients: FakeGatewayClient[] = [];
    const questionsClients: FakeGatewayClient[] = [];
    const methods = new Map<string, RegisteredMethod>();
    const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
    let service: { start(): Promise<void>; stop(): Promise<void> } | undefined;
    let barbCommand: BarbCommandDefinition | undefined;
    let storeCreationCount = 0;
    let cli:
      | {
          registrar: (context: { program: FakeCommand }) => void | Promise<void>;
          options: unknown;
        }
      | undefined;
    const stdout: string[] = [];
    const plugin = createBarbCompanionPlugin({
      createStore: (options) =>
        (storeCreationCount += 1, createStore({ ...options, stateDir })),
      createRelayClient: (options) =>
        createRelayClient({ ...options, fetch: fetcher }),
      cliIo: { write: (text) => stdout.push(text) },
    });
    const api = {
      id: "barb-companion",
      name: "Barb Companion",
      description: "Push notifications for the Barb iOS app",
      config: {
        gateway: { port: 18_789 },
        agents: {
          list: [{ id: "main", identity: { name: "Main agent" } }],
        },
      },
      pluginConfig: {
        push: { relayUrl: "https://relay.example.test", mode: "rich" },
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      runtime: {
        config: {
          current: () => ({
            plugins: {
              entries: {
                "barb-companion": {
                  hooks: { allowConversationAccess: false },
                },
              },
            },
            agents: {
              list: [{ id: "main", identity: { name: "Main agent" } }],
            },
          }),
        },
      },
      registerGatewayMethod: vi.fn((
        name: string,
        handler: RegisteredMethod,
      ) => methods.set(name, handler)),
      registerService: vi.fn((value: typeof service) => {
        service = value;
      }),
      registerCli: vi.fn((
        registrar: (context: { program: FakeCommand }) => void | Promise<void>,
        options: unknown,
      ) => {
        cli = { registrar, options };
      }),
      registerCommand: vi.fn((definition: BarbCommandDefinition) => {
        barbCommand = definition;
      }),
      on: vi.fn((
        name: string,
        handler: (event: unknown, context: unknown) => Promise<void>,
      ) => hooks.set(name, handler)),
      createPairingClient: vi.fn((
        _options: unknown,
        callbacks: WatcherClientCallbacks,
      ) => {
        const client = new FakeGatewayClient(callbacks);
        pairingClients.push(client);
        return client;
      }),
      createApprovalsClient: vi.fn((
        _config: unknown,
        callbacks: WatcherClientCallbacks,
      ) => {
        const client = new FakeGatewayClient(callbacks);
        approvalsClients.push(client);
        return client;
      }),
      createQuestionsClient: vi.fn((
        _options: unknown,
        callbacks: WatcherClientCallbacks,
      ) => {
        const client = new FakeGatewayClient(callbacks);
        questionsClients.push(client);
        return client;
      }),
    };

    plugin.register(api as never);
    expect(service).toBeDefined();
    expect(hooks.has("agent_end")).toBe(true);
    expect(cli).toBeDefined();
    expect(api.registerCommand).toHaveBeenCalledOnce();
    expect(barbCommand).toMatchObject({
      name: "barb",
      acceptsArgs: true,
      requireAuth: true,
    });
    expect(barbCommand?.description.trim().length).toBeGreaterThan(0);
    const readStatus = () => barbCommand!.handler({
      args: "status",
      isAuthorizedSender: true,
      gatewayClientScopes: ["operator.read"],
    });
    expect((await readStatus()).text).toBe("Barb Companion is unavailable.");
    expect(storeCreationCount).toBe(0);

    await service!.start();
    await vi.waitFor(() => {
      expect(approvalsClients[0]?.started).toBe(true);
      expect(pairingClients[0]?.started).toBe(true);
      expect(questionsClients[0]?.started).toBe(true);
    });
    await approvalsClients[0]!.callbacks.onHelloOk({
      auth: { scopes: ["operator.approvals"] },
    });
    await pairingClients[0]!.callbacks.onHelloOk({
      auth: { scopes: ["operator.pairing"] },
    });
    await questionsClients[0]!.callbacks.onHelloOk({
      auth: { scopes: ["operator.questions"] },
    });

    const invoke = rpcInvoker(methods);
    const registration = await invoke("barb.push.register", {
      pushToken: "a".repeat(64),
      environment: "production",
      bundleId: "com.emeraldpi.barb",
      clientRegistrationId: "client-registration-01",
    });
    expect(registration?.ok).toBe(true);
    expect((await readStatus()).text).toBe(
      "Mode: rich\nRegistered devices: 1\nRelay reachable: true\n" +
        "Approvals watcher: live\nPairing watcher: subscribed\n" +
        "Questions watcher: live",
    );

    await hooks.get("agent_end")!(
      {
        runId: "run-42",
        success: true,
        messages: [{
          role: "assistant",
          stopReason: "stop",
          content: "The reply is ready.",
          id: "message-42",
        }],
      },
      {
        runId: "run-42",
        sessionKey: "agent:main:session-1",
        sessionId: "session-1",
        trigger: "user",
      },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({
      alert: {
        title: "Main agent",
        body: "The reply is ready.",
      },
      data: {
        v: 1,
        type: "reply",
        rid: "client-registration-01",
        sessionKey: "agent:main:session-1",
        agentId: "main",
      },
    });
    await invoke("barb.prefs.patch", { paused: true });
    const unregister = await invoke("barb.push.unregister");
    expect(unregister?.payload).toEqual({ ok: true, removed: true });

    await invoke("barb.push.register", {
      pushToken: "b".repeat(64),
      environment: "production",
      clientRegistrationId: "client-registration-02",
    });
    const prefs = await invoke("barb.prefs.get");
    expect(prefs?.payload).toMatchObject({ paused: false });

    const commandRoot = new FakeCommand("root");
    await cli!.registrar({ program: commandRoot });
    await commandRoot.execute(["barb-companion", "devices", "list"]);
    expect(stdout.join("")).toContain("phone-1");
    expect(stdout.join("")).not.toContain("b".repeat(64));
    expect(stdout.join("")).not.toContain("relay-send-key");

    await commandRoot.execute(
      ["barb-companion", "devices", "remove"],
      ["phone-1"],
    );
    const status = await invoke("barb.status");
    expect(status?.payload).toMatchObject({
      device: { state: "none" },
      deviceCount: 0,
      conversationAccess: false,
    });
    const removedPrefs = await invoke("barb.prefs.get");
    expect(removedPrefs?.payload).toMatchObject({
      paused: false,
      events: { replies: true, approvals: true, pairing: true },
      sessions: {},
    });

    await service!.stop();
    expect(approvalsClients[0]?.stopped).toBe(1);
    expect(pairingClients[0]?.stopped).toBe(1);
    expect(questionsClients[0]?.stopped).toBe(1);
    const creationsAfterStop = storeCreationCount;
    expect((await readStatus()).text).toBe("Barb Companion is unavailable.");
    expect(storeCreationCount).toBe(creationsAfterStop);
  });
});
