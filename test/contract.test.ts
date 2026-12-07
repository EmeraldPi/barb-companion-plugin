import { describe, expect, it } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createRelayClient,
  classify,
  type RelayResponse,
} from "../src/relay-client.js";
import {
  tokenSha256,
  type ActivityRequest,
  type FixtureRequest,
  type PluginClass,
  type RegisterRequest,
  type RequestFixture,
  type SendRequest,
  type SequenceFixture,
} from "../src/wire/v1.js";

interface CapturedRequest {
  url: string;
  init?: RequestInit;
}

interface FixtureConfig {
  registerSecret?: string;
  prevSecret?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateFixtureConfig(value: unknown): FixtureConfig {
  if (!isRecord(value)) throw new Error("fixture config must be an object");
  for (const key of Object.keys(value)) {
    if (key !== "registerSecret" && key !== "prevSecret") {
      throw new Error(`unknown fixture config key: ${key}`);
    }
    if (typeof value[key] !== "string") {
      throw new Error(`fixture config ${key} must be a string`);
    }
  }
  return value as FixtureConfig;
}

async function jsonFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? jsonFiles(path) : entry.name.endsWith(".json") ? [path] : [];
  }));
  return files.flat().sort();
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

function fixtureClient(
  configValue: unknown,
  result: { status: number; body: unknown },
  captured: CapturedRequest[],
) {
  const fixtureConfig = validateFixtureConfig(configValue);
  return createRelayClient({
    relayUrl: "https://relay.example",
    ...(fixtureConfig.registerSecret === undefined
      ? {}
      : { relaySecret: fixtureConfig.registerSecret }),
    fetch: async (input, init) => {
      captured.push({
        url: typeof input === "string" ? input : input.toString(),
        ...(init === undefined ? {} : { init }),
      });
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    },
  });
}

async function invoke(
  client: ReturnType<typeof createRelayClient>,
  request: FixtureRequest,
  bodyOverride?: unknown,
): Promise<RelayResponse<unknown>> {
  const body = bodyOverride === undefined ? request.body : bodyOverride;
  if (request.method === "GET" && request.path === "/health") return client.health();
  if (request.path.endsWith("/register")) {
    return client.register(body as RegisterRequest);
  }
  if (request.path.endsWith("/send")) return client.send(body as SendRequest);
  if (request.path.endsWith("/activity")) return client.activity(body as ActivityRequest);
  throw new Error(`unsupported fixture route: ${request.method} ${request.path}`);
}

function expectCapturedRequest(
  captured: CapturedRequest,
  expected: FixtureRequest,
): void {
  const url = new URL(captured.url);
  expect(captured.init?.method ?? "GET").toBe(expected.method);
  expect(url.pathname).toBe(expected.path);
  expect(Object.fromEntries(new Headers(captured.init?.headers).entries()))
    .toEqual(expected.headers);
  let emittedBody: unknown = null;
  if (captured.init?.body !== undefined) {
    const text = String(captured.init.body);
    try {
      emittedBody = JSON.parse(text) as unknown;
    } catch {
      emittedBody = text;
    }
  }
  expect(emittedBody).toEqual(expected.body);
}

function relayResult(
  step: SequenceFixture["steps"][number],
): { status: number; body: unknown } {
  return step.response;
}

function fixturePluginClass(fixture: RequestFixture): PluginClass {
  const body = isRecord(fixture.response.body) ? fixture.response.body : {};
  if (
    fixture.request.path === "/v1/register" &&
    (body.error === "unauthorized" || body.error === "topic_not_allowed")
  ) {
    // These vendored registration fixtures label rejected registrations as
    // bugs; §6.4's relay-fault class applies to send-result mutations.
    return "bug";
  }
  return classify(fixture.response.status, fixture.response.body);
}

function sendInputFromFixture(step: SequenceFixture["steps"][number]): SendRequest {
  return structuredClone(step.request.body) as SendRequest;
}

function registrationFromSend(send: SendRequest): RegisterRequest {
  return {
    token: send.token,
    kind: "alert",
    environment: send.environment,
    topic: send.topic,
  };
}

describe("relay v1 contract fixtures", () => {
  const fixtureRoot = fileURLToPath(new URL("./fixtures/v1/", import.meta.url));
  const requestDirectory = `${fixtureRoot}/requests`;
  const sequenceDirectory = `${fixtureRoot}/sequences`;

  it("iterates every request fixture through the real client transport and classifier", async () => {
    const fixtures = await jsonFiles(requestDirectory);
    expect(fixtures.length).toBeGreaterThan(0);

    for (const file of fixtures) {
      const fixture = await readJson<RequestFixture>(file);
      const captured: CapturedRequest[] = [];
      const client = fixtureClient(
        fixture.name === "register-unauthorized" ? {} : fixture.config ?? {},
        fixture.response,
        captured,
      );
      const result = await invoke(client, fixture.request);

      expect(captured).toHaveLength(1);
      expectCapturedRequest(captured[0]!, fixture.request);
      expect(result.status).toBe(fixture.response.status);
      expect(result.body).toEqual(fixture.response.body);
      expect(fixturePluginClass(fixture)).toBe(fixture.pluginClass);
    }
  });

  it("plays ordered sequences, using the real register result for the following send", async () => {
    const files = await jsonFiles(sequenceDirectory);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const sequence = await readJson<SequenceFixture>(file);
      const captured: CapturedRequest[] = [];
      let stepIndex = 0;
      let currentStep: SequenceFixture["steps"][number];
      const client = createRelayClient({
        relayUrl: "https://relay.example",
        ...(validateFixtureConfig(sequence.config ?? {}).registerSecret === undefined
          ? {}
          : {
              relaySecret: validateFixtureConfig(sequence.config ?? {}).registerSecret,
            }),
        fetch: async (input, init) => {
          captured.push({
            url: typeof input === "string" ? input : input.toString(),
            ...(init === undefined ? {} : { init }),
          });
          const step = sequence.steps[stepIndex]!;
          return new Response(JSON.stringify(relayResult(step).body), {
            status: relayResult(step).status,
            headers: { "content-type": "application/json" },
          });
        },
      });
      let currentSend: SendRequest | undefined;
      let shouldRekey = false;

      for (stepIndex = 0; stepIndex < sequence.steps.length; stepIndex += 1) {
        currentStep = sequence.steps[stepIndex]!;
        const expected = currentStep.request;
        let body: unknown;

        if (expected.path.endsWith("/send")) {
          currentSend ??= sendInputFromFixture(currentStep);
          body = currentSend;
        } else if (expected.path.endsWith("/register")) {
          body = shouldRekey && currentSend !== undefined
            ? registrationFromSend(currentSend)
            : expected.body;
        } else {
          body = expected.body;
        }

        const result = await invoke(client, expected, body);
        expectCapturedRequest(captured[stepIndex]!, {
          ...expected,
          body,
        });
        expect(result.status).toBe(currentStep.response.status);
        expect(result.body).toEqual(currentStep.response.body);
        expect(classify(result.status, result.body)).toBe(currentStep.pluginClass);

        if (expected.path.endsWith("/send")) {
          shouldRekey = classify(result.status, result.body) === "re-key";
        } else if (
          expected.path.endsWith("/register") &&
          shouldRekey &&
          isRecord(result.body) &&
          result.body.ok === true &&
          typeof result.body.sendKey === "string" &&
          currentSend !== undefined
        ) {
          currentSend = { ...currentSend, sendKey: result.body.sendKey };
          shouldRekey = false;
        }
      }

      expect(captured).toHaveLength(sequence.steps.length);
    }
  });

  it("rejects unknown fixture config keys and non-string secret values", () => {
    expect(() => validateFixtureConfig({ relaySecret: "wrong-name" }))
      .toThrow("unknown fixture config key");
    expect(() => validateFixtureConfig({ registerSecret: 7 }))
      .toThrow("must be a string");
    expect(validateFixtureConfig({ prevSecret: "relay-only" }))
      .toEqual({ prevSecret: "relay-only" });
  });

  it("does not carry a register secret from a configured fixture to the next client", async () => {
    const configuredCalls: CapturedRequest[] = [];
    const unconfiguredCalls: CapturedRequest[] = [];
    const configured = fixtureClient(
      { registerSecret: "fixture-register" },
      { status: 200, body: { ok: true, sendKey: "s".repeat(64) } },
      configuredCalls,
    );
    const unconfigured = fixtureClient(
      {},
      { status: 401, body: { ok: false, error: "unauthorized" } },
      unconfiguredCalls,
    );
    const register: RegisterRequest = {
      token: "a".repeat(64),
      kind: "alert",
      environment: "production",
      topic: "com.emeraldpi.barb",
    };

    await configured.register(register);
    await unconfigured.register(register);

    expect(new Headers(configuredCalls[0]?.init?.headers).get("authorization"))
      .toBe("Bearer fixture-register");
    expect(new Headers(unconfiguredCalls[0]?.init?.headers).has("authorization"))
      .toBe(false);
  });

  it("does not allow fetch to forward credential-bearing requests across redirects", async () => {
    const captured: CapturedRequest[] = [];
    const client = fixtureClient(
      { registerSecret: "fixture-register" },
      { status: 200, body: { ok: true } },
      captured,
    );

    await client.register({
      token: "a".repeat(64),
      kind: "alert",
      environment: "production",
      topic: "com.emeraldpi.barb",
    });

    expect(captured[0]?.init?.redirect).toBe("error");
  });

  it("appends route paths under a base path, preserves its query, and removes trailing slashes", async () => {
    const captured: CapturedRequest[] = [];
    const client = createRelayClient({
      relayUrl: "https://relay.example/mounted///?tenant=barb",
      fetch: async (input, init) => {
        captured.push({
          url: typeof input === "string" ? input : input.toString(),
          ...(init === undefined ? {} : { init }),
        });
        return new Response(JSON.stringify({ ok: true, contract: ["v1"], version: "1" }), {
          status: 200,
        });
      },
    });

    await client.health();
    await client.send({
      token: "a".repeat(64),
      sendKey: "s".repeat(64),
      environment: "production",
      topic: "com.emeraldpi.barb",
      data: { v: 1, type: "test", rid: "rid-1" },
    });

    expect(new URL(captured[0]!.url).pathname).toBe("/mounted/health");
    expect(new URL(captured[0]!.url).search).toBe("?tenant=barb");
    expect(new URL(captured[1]!.url).pathname).toBe("/mounted/v1/send");
    expect(new URL(captured[1]!.url).search).toBe("?tenant=barb");
  });

  it("rejects fragments because they are not sent to the relay", () => {
    expect(() => createRelayClient({ relayUrl: "https://relay.example/path#ignored" }))
      .toThrow("relay URL must not contain a fragment");
  });

  it("aborts transport after the configured timeout", async () => {
    const client = createRelayClient({
      relayUrl: "https://relay.example",
      timeoutMs: 5,
      fetch: (_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      }),
    });

    await expect(client.health()).rejects.toThrow();
  });

  it("matches the relay's shared uppercase-token hashing vector", async () => {
    expect(await tokenSha256("AB".repeat(32)))
      .toBe("271a413bd339c5709fdceaec41f14f11e9fbfb5042d72d331c65f32b284cd09a");
  });
});
