import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOSTED_RELAY_URL, parseConfig } from "../src/config.js";

describe("parseConfig", () => {
  it("defaults to the hosted relay, rich mode, and all event switches", () => {
    const config = parseConfig({});

    expect(config).toMatchObject({
      relayUrl: "https://push.getbarb.app",
      displayUrl: "https://push.getbarb.app",
      relayUrlValid: true,
      mode: "rich",
      enabled: true,
      events: {
        replies: true,
        approvals: true,
        pairing: true,
        questions: true,
        liveActivity: true,
      },
      includeBackgroundSessions: false,
      excludeSessionPatterns: [],
      sessionFiltersValid: true,
    });
    expect(HOSTED_RELAY_URL).toBe("https://push.getbarb.app");
    expect(config.relaySecret).toBeUndefined();
  });

  it("honors plugin-settings session filters and trims patterns", () => {
    const config = parseConfig({
      push: {
        relayUrl: "https://relay.example.com",
        includeBackgroundSessions: true,
        excludeSessionPatterns: [" agent:*:explicit:poller-* "],
      },
    });

    expect(config.enabled).toBe(true);
    expect(config.includeBackgroundSessions).toBe(true);
    expect(config.excludeSessionPatterns).toEqual([
      "agent:*:explicit:poller-*",
    ]);
    expect(config.sessionFiltersValid).toBe(true);
  });

  it("marks session filters invalid without disabling pushes for malformed plugin-settings filters", () => {
    const invalidPushes: Array<Record<string, unknown>> = [
      { includeBackgroundSessions: "yes" },
      { excludeSessionPatterns: "agent:*" },
      { excludeSessionPatterns: [42] },
      { excludeSessionPatterns: [""] },
      { excludeSessionPatterns: ["a", " a "] },
      { excludeSessionPatterns: ["a\tb"] },
      { excludeSessionPatterns: ["x".repeat(257)] },
      {
        excludeSessionPatterns: Array.from(
          { length: 33 },
          (_, index) => `agent:main:s${index}`,
        ),
      },
    ];
    for (const push of invalidPushes) {
      const config = parseConfig({
        push: { relayUrl: "https://relay.example.com", ...push },
      });
      // Replies fail closed via the gate; the plugin itself stays enabled
      // so approvals, questions, pairing, and test pushes are unaffected.
      expect(config.enabled).toBe(true);
      expect(config.sessionFiltersValid).toBe(false);
      expect(config.reason).toBeUndefined();
      expect(config.includeBackgroundSessions).toBe(false);
      expect(config.excludeSessionPatterns).toEqual([]);
    }
  });

  it("honors an explicit staging HTTPS URL override", () => {
    const config = parseConfig({
      push: { relayUrl: "https://barb-push-relay-staging.example.workers.dev" },
    });

    expect(config.relayUrl).toBe(
      "https://barb-push-relay-staging.example.workers.dev",
    );
    expect(config.relayUrlValid).toBe(true);
    expect(config.displayUrl).toBe(
      "https://barb-push-relay-staging.example.workers.dev",
    );
    expect(config.enabled).toBe(true);
  });

  it("honors an explicit global questions switch", () => {
    const config = parseConfig({
      push: {
        relayUrl: "https://relay.example.com",
        events: { questions: false },
      },
    });

    expect(config.enabled).toBe(true);
    expect(config.events.questions).toBe(false);
  });

  it("accepts a mounted relay base path with query parameters but rejects fragments", () => {
    const mounted = parseConfig({
      push: { relayUrl: "https://relay.example/push/?tenant=barb" },
    });
    const fragment = parseConfig({
      push: { relayUrl: "https://relay.example/push#not-sent" },
    });

    expect(mounted.relayUrlValid).toBe(true);
    expect(mounted.enabled).toBe(true);
    expect(mounted.displayUrl).toBe("https://relay.example");
    expect(fragment.relayUrlValid).toBe(false);
    expect(fragment.enabled).toBe(false);
    expect(fragment.reason).toBe("relay URL must not contain a fragment");
  });

  it("marks unknown content modes invalid instead of falling back to rich", () => {
    const config = parseConfig({
      push: {
        mode: "sealed",
        relayUrl: "https://relay.example.com",
      },
    });

    expect(config.mode).toBe("invalid");
    expect(config.enabled).toBe(false);
    expect(config.reason).toBe("unsupported content mode");
  });

  it("rejects non-HTTPS relay URLs outside loopback development", () => {
    const config = parseConfig({
      push: { relayUrl: "http://relay.example.com" },
    });

    expect(config.relayUrlValid).toBe(false);
    expect(config.reason).toBe(
      "HTTP relay URLs are permitted only for loopback development",
    );
  });

  it("allows loopback HTTP only in development", () => {
    for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
      const url = `http://${hostname}:8787`;
      expect(
        parseConfig({ push: { relayUrl: url } }, { nodeEnv: "development" })
          .relayUrlValid,
      ).toBe(true);
      expect(
        parseConfig({ push: { relayUrl: url } }, { nodeEnv: "production" })
          .relayUrlValid,
      ).toBe(false);
    }
  });

  it("disables pushes for malformed config containers instead of using defaults", () => {
    const malformedPush = parseConfig({ push: "private" });
    const malformedEvents = parseConfig({
      push: {
        relayUrl: "https://relay.example.com",
        events: "off",
      },
    });

    expect(malformedPush.mode).toBe("invalid");
    expect(malformedPush.events).toEqual({
      replies: false,
      approvals: false,
      pairing: false,
      questions: false,
      liveActivity: false,
    });
    expect(malformedPush.enabled).toBe(false);
    expect(malformedPush.reason).toBe("invalid push configuration");
    expect(malformedEvents.events).toEqual({
      replies: false,
      approvals: false,
      pairing: false,
      questions: false,
      liveActivity: false,
    });
    expect(malformedEvents.enabled).toBe(false);
    expect(malformedEvents.reason).toBe("invalid event configuration");
  });

  it("rejects relay URLs with credentials and exposes only a sanitized display URL", () => {
    const config = parseConfig({
      push: {
        relayUrl:
          "https://relay-user:relay-password@relay.example.com/path?token=private#fragment",
      },
    });

    expect(config.relayUrlValid).toBe(false);
    expect(config.enabled).toBe(false);
    expect(config.displayUrl).toBe("https://relay.example.com");
    expect(config.displayUrl).not.toContain("relay-user");
    expect(config.displayUrl).not.toContain("relay-password");
    expect(config.displayUrl).not.toContain("private");
    expect(config.reason).toBe("relay URL must not contain credentials");
  });

  it("does not treat arbitrary localhost subdomains as loopback", () => {
    const config = parseConfig(
      { push: { relayUrl: "http://relay.evil.localhost:8787" } },
      { nodeEnv: "development" },
    );

    expect(config.relayUrlValid).toBe(false);
  });

  it("keeps the manifest default and hosted relay URL in sync", () => {
    const manifestPath = fileURLToPath(
      new URL("../openclaw.plugin.json", import.meta.url),
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      id: string;
      activation: { onStartup: boolean };
      contracts: { conversationAccess: string };
      configSchema: {
        properties: {
          push: {
            properties: {
              relayUrl: { default: string };
              events: { properties: { questions: { default: boolean } } };
              includeBackgroundSessions: { default: boolean };
              excludeSessionPatterns: {
                default: string[];
                items: { type: string };
                maxItems: number;
              };
            };
          };
        };
      };
      uiHints: {
        "push.relaySecret": { sensitive: boolean };
        "push.includeBackgroundSessions": { label: string };
        "push.excludeSessionPatterns": { label: string };
      };
    };

    expect(manifest.id).toBe("barb-companion");
    expect(manifest.activation.onStartup).toBe(true);
    expect(manifest.contracts.conversationAccess).toEqual(["read"]);
    expect(manifest.configSchema.properties.push.properties.relayUrl.default)
      .toBe("https://push.getbarb.app");
    expect(manifest.configSchema.properties.push.properties.relayUrl.default)
      .toBe(HOSTED_RELAY_URL);
    expect(manifest.configSchema.properties.push.properties.events.properties.questions.default)
      .toBe(true);
    expect(manifest.uiHints["push.relaySecret"].sensitive).toBe(true);
    expect(
      manifest.configSchema.properties.push.properties
        .includeBackgroundSessions.default,
    ).toBe(false);
    expect(
      manifest.configSchema.properties.push.properties
        .excludeSessionPatterns.default,
    ).toEqual([]);
    expect(
      manifest.configSchema.properties.push.properties
        .excludeSessionPatterns.items.type,
    ).toBe("string");
    expect(
      manifest.configSchema.properties.push.properties
        .excludeSessionPatterns.maxItems,
    ).toBe(32);
    expect(manifest.uiHints["push.includeBackgroundSessions"].label)
      .toBe("Include Background Sessions");
    expect(manifest.uiHints["push.excludeSessionPatterns"].label)
      .toBe("Excluded Session Patterns");
  });

  it("does not mark the release package private", () => {
    const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
    const packageJson = JSON.parse(readFileSync(packagePath, "utf8")) as {
      private?: boolean;
    };

    expect(packageJson.private).toBeUndefined();
  });
});
