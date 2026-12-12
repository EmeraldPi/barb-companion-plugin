import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const checkScript = resolve(pluginRoot, "scripts/check-package-contents.ts");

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
      { files: [{ path: "package.json" }, { path: "src/index.js" }] },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Package contents check failed: Tarball is missing required entry file: dist/index.js",
    );
  });

  it("accepts pack metadata containing the declared runtime entry", () => {
    const result = checkPackageContents([
      { files: [{ path: "dist/index.js" }] },
    ]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "Package contents verified: all declared entry files are present.",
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
