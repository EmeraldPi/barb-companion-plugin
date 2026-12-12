import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const checkScript = resolve(pluginRoot, "scripts/check-package-contents.ts");
const packageManifest = JSON.parse(
  readFileSync(resolve(pluginRoot, "package.json"), "utf8"),
) as { name: string; version: string };

function checkPackageContents(packOutput: unknown, rawInput?: string) {
  return spawnSync(process.execPath, ["--import", "tsx", checkScript], {
    cwd: pluginRoot,
    encoding: "utf8",
    input: rawInput ?? JSON.stringify(packOutput),
  });
}

describe("package contents check", () => {
  it("rejects a tarball missing the OpenClaw runtime entry", () => {
    const result = checkPackageContents([
      {
        name: packageManifest.name,
        version: packageManifest.version,
        files: [
          { path: "package.json", size: 100 },
          { path: "openclaw.plugin.json", size: 100 },
          { path: "src/index.js", size: 1 },
        ],
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Package contents check failed: Tarball is missing required entry file: dist/index.js",
    );
  });

  it("accepts pack metadata containing the declared runtime entry", () => {
    const result = checkPackageContents([
      {
        name: packageManifest.name,
        version: packageManifest.version,
        files: [
          { path: "package.json", size: 100 },
          { path: "openclaw.plugin.json", size: 100 },
          { path: "dist/index.js", size: 95 },
        ],
      },
    ]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "Package contents verified: all declared entry files are present.",
    );
  });

  it("requires the OpenClaw plugin manifest in the tarball", () => {
    const result = checkPackageContents([
      {
        name: packageManifest.name,
        version: packageManifest.version,
        files: [
          { path: "package.json", size: 100 },
          { path: "dist/index.js", size: 95 },
        ],
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Package contents check failed: Tarball is missing required entry file: openclaw.plugin.json",
    );
  });

  it("rejects an empty compiled runtime entry", () => {
    const result = checkPackageContents([
      {
        name: packageManifest.name,
        version: packageManifest.version,
        files: [
          { path: "package.json", size: 100 },
          { path: "openclaw.plugin.json", size: 100 },
          { path: "dist/index.js", size: 0 },
        ],
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Package contents check failed: Tarball runtime entry file is empty: dist/index.js",
    );
  });

  it("rejects a tarball for a different package identity", () => {
    const result = checkPackageContents([
      {
        name: "@other/package",
        version: "0.0.0",
        files: [
          { path: "package.json", size: 100 },
          { path: "openclaw.plugin.json", size: 100 },
          { path: "dist/index.js", size: 95 },
        ],
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `Package contents check failed: Tarball name @other/package does not match package.json name ${packageManifest.name}`,
    );
    expect(result.stderr).toContain(
      `Package contents check failed: Tarball version 0.0.0 does not match package.json version ${packageManifest.version}`,
    );
  });

  it("rejects pack metadata without a single files list", () => {
    const result = checkPackageContents([]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "npm pack --json must describe exactly one package with a files list",
    );
  });

  it("rejects invalid JSON from npm pack", () => {
    const result = checkPackageContents(undefined, "not json");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Package contents check failed: npm pack output is not valid JSON.",
    );
  });
});
