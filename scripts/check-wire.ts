import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST_PATH = "src/wire/VENDORED.json";
const VENDORED_ROOTS = ["wire/v1.ts", "wire/fixtures/v1/"] as const;

interface VendorManifest {
  tag: string;
  commit: string;
  files: Record<string, string>;
}

interface CheckWireOptions {
  pluginRoot: string;
  relayRepo: string;
}

interface CheckWireResult {
  tag: string;
  commit: string;
  fileCount: number;
}

function gitBuffer(args: string[], cwd: string): Buffer {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitText(args: string[], cwd: string): string {
  return gitBuffer(args, cwd).toString("utf8").trim();
}

function sha256(contents: Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readManifest(pluginRoot: string): VendorManifest {
  const manifestPath = resolve(pluginRoot, MANIFEST_PATH);
  if (!existsSync(manifestPath)) {
    throw new Error(`missing vendoring manifest: ${MANIFEST_PATH}`);
  }
  if (!lstatSync(manifestPath).isFile()) {
    throw new Error(`non-regular local file: ${MANIFEST_PATH}`);
  }

  let value: unknown;
  try {
    value = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`invalid vendoring manifest JSON: ${String(error)}`, {
      cause: error,
    });
  }

  if (
    !isRecord(value) ||
    typeof value.tag !== "string" ||
    value.tag.length === 0 ||
    typeof value.commit !== "string" ||
    !/^[0-9a-f]{40}$/.test(value.commit) ||
    !isRecord(value.files)
  ) {
    throw new Error("invalid vendoring manifest shape");
  }

  const files: Record<string, string> = {};
  for (const [path, hash] of Object.entries(value.files)) {
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error(`invalid SHA-256 in vendoring manifest for ${path}`);
    }
    files[path] = hash;
  }

  return { tag: value.tag, commit: value.commit, files };
}

function relayPathsAtTag(tag: string, relayRepo: string): string[] {
  const output = gitBuffer(
    [
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      `refs/tags/${tag}`,
      "--",
      ...VENDORED_ROOTS,
    ],
    relayRepo,
  );
  return output.toString("utf8").split("\0").filter(Boolean);
}

function localPathForRelayPath(relayPath: string): string {
  if (relayPath === "wire/v1.ts") return "src/wire/v1.ts";
  if (relayPath.startsWith("wire/fixtures/v1/")) {
    return relayPath.replace("wire/fixtures/v1/", "test/fixtures/v1/");
  }
  throw new Error(`unexpected relay contract path: ${relayPath}`);
}

function localFiles(directory: string, label: string): string[] {
  let rootInfo;
  try {
    rootInfo = lstatSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error(`non-regular local directory: ${label}`);
  }

  const paths: string[] = [];
  const visit = (currentDirectory: string): void => {
    for (const entry of readdirSync(currentDirectory, { withFileTypes: true })) {
      const absolutePath = join(currentDirectory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`non-regular local file: ${label}/${entry.name}`);
      } else if (entry.isDirectory()) {
        visit(absolutePath);
      } else if (entry.isFile()) {
        paths.push(relative(directory, absolutePath).split(sep).join("/"));
      } else {
        throw new Error(`non-regular local file: ${label}/${entry.name}`);
      }
    }
  };

  visit(directory);
  return paths.sort();
}

export function checkWire(options: CheckWireOptions): CheckWireResult {
  const pluginRoot = resolve(options.pluginRoot);
  const relayRepo = resolve(options.relayRepo);
  if (!existsSync(relayRepo)) {
    throw new Error(
      `relay repository not found at ${relayRepo}; set BARB_PUSH_RELAY_REPO`,
    );
  }

  const localWirePaths = localFiles(
    resolve(pluginRoot, "src/wire"),
    "src/wire",
  );
  const expectedWirePaths = ["VENDORED.json", "v1.ts"];
  const extraWirePaths = localWirePaths.filter(
    (path) => !expectedWirePaths.includes(path),
  );
  if (extraWirePaths.length > 0) {
    throw new Error(`extra local wire file(s): ${extraWirePaths.join(", ")}`);
  }

  const manifest = readManifest(pluginRoot);

  let resolvedCommit: string;
  try {
    resolvedCommit = gitText(
      ["rev-parse", "--verify", `refs/tags/${manifest.tag}^{commit}`],
      relayRepo,
    );
  } catch {
    throw new Error(`relay tag is unavailable locally: ${manifest.tag}`);
  }
  if (resolvedCommit !== manifest.commit) {
    throw new Error(
      `relay tag moved: ${manifest.tag} resolves to ${resolvedCommit}, manifest records ${manifest.commit}`,
    );
  }

  const relayPaths = relayPathsAtTag(manifest.tag, relayRepo).sort();
  if (!relayPaths.includes("wire/v1.ts")) {
    throw new Error(`relay tag ${manifest.tag} is missing wire/v1.ts`);
  }
  if (!relayPaths.some((path) => path.startsWith("wire/fixtures/v1/"))) {
    throw new Error(`relay tag ${manifest.tag} has no v1 fixtures`);
  }

  const manifestPaths = Object.keys(manifest.files).sort();
  if (
    manifestPaths.length !== relayPaths.length ||
    manifestPaths.some((path, index) => path !== relayPaths[index])
  ) {
    throw new Error(
      `manifest file list does not match relay tag tree (manifest: ${manifestPaths.length}, tree: ${relayPaths.length})`,
    );
  }

  const expectedFixturePaths = relayPaths
    .filter((path) => path.startsWith("wire/fixtures/v1/"))
    .sort();
  const fixtureRoot = resolve(pluginRoot, "test/fixtures/v1");
  const actualFixturePaths = localFiles(fixtureRoot, "test/fixtures/v1")
    .map((path) => `wire/fixtures/v1/${path}`);
  const extraFixtures = actualFixturePaths.filter(
    (path) => !expectedFixturePaths.includes(path),
  );
  if (extraFixtures.length > 0) {
    throw new Error(`extra local file(s): ${extraFixtures.join(", ")}`);
  }

  for (const relayPath of relayPaths) {
    const localPath = resolve(pluginRoot, localPathForRelayPath(relayPath));
    if (!existsSync(localPath)) {
      throw new Error(`missing local vendored file for ${relayPath}`);
    }
    if (!lstatSync(localPath).isFile()) {
      throw new Error(`non-regular local file for ${relayPath}`);
    }

    const upstreamBytes = gitBuffer(
      ["show", `refs/tags/${manifest.tag}:${relayPath}`],
      relayRepo,
    );
    const localBytes = readFileSync(localPath);
    const upstreamHash = sha256(upstreamBytes);
    const localHash = sha256(localBytes);

    if (manifest.files[relayPath] !== upstreamHash) {
      throw new Error(`manifest hash mismatch for ${relayPath}`);
    }
    if (localHash !== manifest.files[relayPath] || !localBytes.equals(upstreamBytes)) {
      throw new Error(
        `hash mismatch for ${relayPath}: local ${localHash}, expected ${manifest.files[relayPath]}`,
      );
    }
  }

  return {
    tag: manifest.tag,
    commit: resolvedCommit,
    fileCount: relayPaths.length,
  };
}

export function findRelayRepo(pluginRoot: string): string {
  const override = process.env.BARB_PUSH_RELAY_REPO;
  if (override) return resolve(override);

  const commonGitDir = gitText(
    ["rev-parse", "--git-common-dir"],
    pluginRoot,
  );
  const absoluteCommonGitDir = resolve(pluginRoot, commonGitDir);
  const mainCheckout = basename(absoluteCommonGitDir) === ".git"
    ? dirname(absoluteCommonGitDir)
    : pluginRoot;
  const siblingRelay = resolve(mainCheckout, "..", "barb-push-relay");
  if (existsSync(siblingRelay)) return siblingRelay;

  return resolve(pluginRoot, "..", "barb-push-relay");
}

function runAsCli(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    return (
      realpathSync(resolve(process.argv[1])) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (runAsCli()) {
  try {
    const pluginRoot = process.cwd();
    const result = checkWire({
      pluginRoot,
      relayRepo: findRelayRepo(pluginRoot),
    });
    console.log(
      `Wire contract ${result.tag} verified at ${result.commit} (${result.fileCount} files).`,
    );
  } catch (error) {
    console.error(
      `Wire contract check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
