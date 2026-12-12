import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const publishScript = join(pluginRoot, "scripts/check-publish.ts");
const tsx = resolve(pluginRoot, "node_modules/.bin/tsx");
let fixtureRoot: string | undefined;
const originalGitHubRefName = process.env.GITHUB_REF_NAME;

function writeFixture(
  options: {
    version?: string;
    manifestVersion?: string;
    pluginTag?: string;
    relayTag?: string;
    sourceUrl?: string;
    manifestUrl?: string;
  } = {},
): string {
  fixtureRoot = mkdtempSync(join(tmpdir(), "barb-publish-guard-"));
  const sourceUrl = options.sourceUrl ?? "https://push.example.com";
  const manifestUrl = options.manifestUrl ?? sourceUrl;
  const version = options.version ?? "0.1.0";
  const manifestVersion = options.manifestVersion ?? version;
  const pluginTag = options.pluginTag ?? `plugin-v${version}`;
  const relayTag = options.relayTag ?? "relay-v1.0.1";

  mkdirSync(join(fixtureRoot, "src/wire"), { recursive: true });
  writeFileSync(
    join(fixtureRoot, "package.json"),
    JSON.stringify({ version }),
  );
  writeFileSync(
    join(fixtureRoot, "src/config.ts"),
    `export const HOSTED_RELAY_URL = ${JSON.stringify(sourceUrl)};\n`,
  );
  writeFileSync(
    join(fixtureRoot, "src/wire/VENDORED.json"),
    JSON.stringify({ tag: relayTag }),
  );
  writeFileSync(
    join(fixtureRoot, "openclaw.plugin.json"),
    JSON.stringify({
      version: manifestVersion,
      configSchema: {
        properties: {
          push: {
            properties: {
              relayUrl: { default: manifestUrl },
            },
          },
        },
      },
    }),
  );
  process.env.GITHUB_REF_NAME = pluginTag;
  return fixtureRoot;
}

function runGuard(cwd: string) {
  return spawnSync(tsx, [publishScript], {
    cwd,
    encoding: "utf8",
    env: { ...process.env },
  });
}

afterEach(() => {
  if (originalGitHubRefName === undefined) {
    delete process.env.GITHUB_REF_NAME;
  } else {
    process.env.GITHUB_REF_NAME = originalGitHubRefName;
  }
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
  fixtureRoot = undefined;
});

describe("npm publish guard", () => {
  it("accepts a matching package tag, stable relay tag, and hosted HTTPS URL", () => {
    const result = runGuard(writeFixture());

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("plugin-v0.1.0");
  });

  it("rejects the hosted URL placeholder without attempting to publish", () => {
    const result = runGuard(writeFixture({
      sourceUrl: "<HOSTED_RELAY_URL>",
      manifestUrl: "<HOSTED_RELAY_URL>",
    }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("hosted relay URL is still a placeholder");
    expect(result.stdout).not.toContain("npm publish");
  });

  it("rejects a source and manifest URL mismatch", () => {
    const result = runGuard(writeFixture({
      manifestUrl: "https://other.example.com",
    }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("hosted relay URLs do not match");
  });

  it("rejects non-HTTPS hosted URLs", () => {
    const result = runGuard(writeFixture({
      sourceUrl: "http://push.example.com",
    }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("hosted relay URL must use HTTPS");
  });

  it("rejects the RC vendor tag for a stable plugin publish", () => {
    const result = runGuard(writeFixture({ relayTag: "relay-v1.0.0-rc.1" }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("vendor tag must be relay-v1.0.1");
  });

  it("rejects a tag that does not match the package version", () => {
    const result = runGuard(writeFixture({
      pluginTag: "plugin-v0.2.0",
    }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not match package version 0.1.0");
  });

  it("rejects a plugin manifest version that does not match the package", () => {
    const result = runGuard(writeFixture({ manifestVersion: "0.1.1" }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "plugin manifest version 0.1.1 does not match package version 0.1.0",
    );
  });
});
