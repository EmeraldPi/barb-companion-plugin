import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type PeerMetadata = {
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
const lockPath = fileURLToPath(new URL("../package-lock.json", import.meta.url));
const packageJson = JSON.parse(readFileSync(packagePath, "utf8")) as PeerMetadata & {
  openclaw?: { extensions?: string[] };
  files?: string[];
  scripts?: Record<string, string>;
  repository?: { type?: string; url?: string };
};
const packageLock = JSON.parse(readFileSync(lockPath, "utf8")) as {
  packages: Record<string, PeerMetadata>;
};

describe("OpenClaw peer metadata", () => {
  it("declares the tested minimum as an optional host-provided peer", () => {
    expect(packageJson.peerDependencies?.openclaw).toBe(">=2026.12.1");
    expect(packageJson.peerDependenciesMeta?.openclaw?.optional).toBe(true);
    expect(packageLock.packages[""]?.peerDependencies?.openclaw).toBe(
      ">=2026.12.1",
    );
    expect(
      packageLock.packages[""]?.peerDependenciesMeta?.openclaw?.optional,
    ).toBe(true);
  });

  it("does not resolve the OpenClaw host runtime into the project lockfile", () => {
    expect(packageLock.packages["node_modules/openclaw"]).toBeUndefined();
  });

  it("points OpenClaw at the package-root TypeScript entry", () => {
    expect(packageJson.openclaw?.extensions).toEqual(["./index.ts"]);
  });

  it("includes privacy documentation in the published package", () => {
    expect(packageJson.files).toContain("PRIVACY.md");
  });

  it("provides the lint command required by plugin CI", () => {
    expect(packageJson.scripts?.lint).toBeTruthy();
  });

  it("identifies the GitHub repository for npm trusted publishing", () => {
    expect(packageJson.repository).toEqual({
      type: "git",
      url: "https://github.com/EmeraldPi/barb-companion-plugin.git",
    });
  });
});
