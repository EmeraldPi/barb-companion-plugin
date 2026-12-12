import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function entryPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/^\.\//, "");
}

function declaredEntryFiles(packageManifest: unknown): Set<string> {
  const entries = new Set([
    "package.json",
    "openclaw.plugin.json",
    "dist/index.js",
  ]);
  if (!isRecord(packageManifest)) return entries;

  const main = entryPath(packageManifest.main);
  if (main) entries.add(main);

  const openclaw = packageManifest.openclaw;
  if (isRecord(openclaw) && Array.isArray(openclaw.extensions)) {
    for (const extension of openclaw.extensions) {
      const entry = entryPath(extension);
      if (entry) entries.add(entry);
    }
  }

  return entries;
}

function checkPackageContents(
  packOutput: unknown,
  packageManifest: unknown,
): string[] {
  const pack =
    Array.isArray(packOutput) && packOutput.length === 1
      ? packOutput[0]
      : undefined;
  if (!isRecord(pack) || !Array.isArray(pack.files)) {
    return [
      "npm pack --json must describe exactly one package with a files list",
    ];
  }

  const errors: string[] = [];
  if (isRecord(packageManifest)) {
    if (typeof packageManifest.name === "string" && pack.name !== packageManifest.name) {
      errors.push(
        `Tarball name ${String(pack.name ?? "<missing>")} does not match package.json name ${packageManifest.name}`,
      );
    }
    if (
      typeof packageManifest.version === "string" &&
      pack.version !== packageManifest.version
    ) {
      errors.push(
        `Tarball version ${String(pack.version ?? "<missing>")} does not match package.json version ${packageManifest.version}`,
      );
    }
  }

  const fileSizes = new Map<string, unknown>();
  for (const file of pack.files) {
    if (isRecord(file) && typeof file.path === "string") {
      fileSizes.set(file.path, file.size);
    }
  }

  for (const entry of declaredEntryFiles(packageManifest)) {
    if (!fileSizes.has(entry)) {
      errors.push(`Tarball is missing required entry file: ${entry}`);
    }
  }

  const runtimeEntrySize = fileSizes.get("dist/index.js");
  if (
    fileSizes.has("dist/index.js") &&
    (typeof runtimeEntrySize !== "number" || runtimeEntrySize <= 0)
  ) {
    errors.push("Tarball runtime entry file is empty: dist/index.js");
  }

  return errors;
}

function run(): void {
  let packOutput: unknown;
  try {
    packOutput = JSON.parse(readFileSync(0, "utf8")) as unknown;
  } catch {
    console.error("Package contents check failed: npm pack output is not valid JSON.");
    process.exitCode = 1;
    return;
  }

  const packageManifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as unknown;
  const errors = checkPackageContents(packOutput, packageManifest);
  if (errors.length > 0) {
    for (const error of errors) console.error(`Package contents check failed: ${error}`);
    process.exitCode = 1;
    return;
  }

  console.log("Package contents verified: all declared entry files are present.");
}

const invokedScript = process.argv[1];
if (
  invokedScript &&
  import.meta.url === pathToFileURL(resolve(invokedScript)).href
) {
  run();
}
