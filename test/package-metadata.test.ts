import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type PeerMetadata = {
  version?: string;
  main?: string;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  devDependencies?: Record<string, string>;
};

const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
const lockPath = fileURLToPath(new URL("../package-lock.json", import.meta.url));
const clawhubPackagePath = fileURLToPath(
  new URL("../scripts/clawhub/package.json", import.meta.url),
);
const clawhubLockPath = fileURLToPath(
  new URL("../scripts/clawhub/package-lock.json", import.meta.url),
);
const pluginManifestPath = fileURLToPath(
  new URL("../openclaw.plugin.json", import.meta.url),
);
const packageJson = JSON.parse(readFileSync(packagePath, "utf8")) as PeerMetadata & {
  openclaw?: {
    extensions?: string[];
    compat?: { pluginApi?: string };
    build?: { openclawVersion?: string };
  };
  files?: string[];
  scripts?: Record<string, string>;
  devDependencies?: Record<string, string>;
  repository?: { type?: string; url?: string };
};
const packageLock = JSON.parse(readFileSync(lockPath, "utf8")) as {
  version?: string;
  packages: Record<string, PeerMetadata>;
};
const clawhubPackage = JSON.parse(
  readFileSync(clawhubPackagePath, "utf8"),
) as { private?: boolean; dependencies?: Record<string, string> };
const clawhubLock = JSON.parse(readFileSync(clawhubLockPath, "utf8")) as {
  packages: Record<string, { version?: string; dependencies?: Record<string, string> }>;
};
const pluginManifest = JSON.parse(
  readFileSync(pluginManifestPath, "utf8"),
) as { version?: string };

describe("ClawHub package metadata", () => {
  it("declares the verified OpenClaw compatibility and build baseline", () => {
    expect(packageJson.openclaw?.compat?.pluginApi).toBe(">=2026.12.1");
    expect(packageJson.openclaw?.build?.openclawVersion).toBe("2026.12.1");
  });

  it("keeps package, lockfile, and OpenClaw manifest versions aligned", () => {
    expect(packageLock.version).toBe(packageJson.version);
    expect(packageLock.packages[""]?.version).toBe(packageJson.version);
    expect(pluginManifest.version).toBe(packageJson.version);
  });

  it("pins the ClawHub CLI and its dependency tree in the lockfile", () => {
    expect(packageJson.devDependencies?.clawhub).toBeUndefined();
    expect(packageLock.packages["node_modules/clawhub"]).toBeUndefined();
    expect(clawhubPackage.private).toBe(true);
    expect(clawhubPackage.dependencies?.clawhub).toBe("0.28.0");
    expect(clawhubLock.packages[""]?.dependencies?.clawhub).toBe("0.28.0");
    expect(clawhubLock.packages["node_modules/clawhub"]?.version).toBe("0.28.0");
  });
});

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

  it("points the package and OpenClaw at the compiled runtime entry", () => {
    expect(packageJson.main).toBe("./dist/index.js");
    expect(packageJson.openclaw?.extensions).toEqual(["./dist/index.js"]);
    expect(packageJson.files).toContain("dist");
    expect(packageJson.scripts?.build).toBe("tsc -p tsconfig.build.json");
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
