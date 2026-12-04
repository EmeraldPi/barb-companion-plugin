import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkWire } from "../scripts/check-wire.js";

const TAG = "relay-v1.0.0-rc.1";
const RELAY_FILES = {
  "wire/v1.ts": "export const wireVersion = 1;\n",
  "wire/fixtures/v1/requests/health-ok.json": '{"ok":true}\n',
  "wire/fixtures/v1/requests/health-☕.json": '{"ok":true,"variant":"unicode"}\n',
};

let testRoot: string | undefined;
let pluginRoot: string;
let relayRepo: string;
let pinnedCommit: string;

function git(args: string[], cwd: string): string {
  return execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    },
  ).trim();
}

function sha256(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}

function writeFile(root: string, path: string, contents: string): void {
  const destination = join(root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, contents);
}

function makeValidFixture(): void {
  testRoot = mkdtempSync(join(tmpdir(), "barb-check-wire-"));
  pluginRoot = join(testRoot, "plugin");
  relayRepo = join(testRoot, "relay");
  mkdirSync(pluginRoot, { recursive: true });
  mkdirSync(relayRepo, { recursive: true });

  git(["init", "--quiet", "--initial-branch=main"], relayRepo);
  git(["config", "user.email", "wire-test@example.invalid"], relayRepo);
  git(["config", "user.name", "Wire Test"], relayRepo);

  for (const [relayPath, contents] of Object.entries(RELAY_FILES)) {
    writeFile(relayRepo, relayPath, contents);
    const localPath = relayPath === "wire/v1.ts"
      ? "src/wire/v1.ts"
      : relayPath.replace("wire/fixtures/v1/", "test/fixtures/v1/");
    writeFile(pluginRoot, localPath, contents);
  }

  git(["add", "."], relayRepo);
  git(["commit", "--quiet", "-m", "relay fixture"], relayRepo);
  pinnedCommit = git(["rev-parse", "HEAD^{commit}"], relayRepo);
  git(["tag", TAG, pinnedCommit], relayRepo);

  writeFile(
    pluginRoot,
    "src/wire/VENDORED.json",
    `${JSON.stringify({
      tag: TAG,
      commit: pinnedCommit,
      files: Object.fromEntries(
        Object.entries(RELAY_FILES).map(([path, contents]) => [
          path,
          sha256(contents),
        ]),
      ),
    }, null, 2)}\n`,
  );
}

afterEach(() => {
  if (testRoot) rmSync(testRoot, { recursive: true, force: true });
  testRoot = undefined;
});

describe("checkWire", () => {
  it("accepts a complete byte-identical tree pinned to its tag commit", () => {
    makeValidFixture();

    expect(() => checkWire({ pluginRoot, relayRepo })).not.toThrow();
  });

  it("rejects a mutated vendored fixture", () => {
    makeValidFixture();
    writeFile(pluginRoot, "test/fixtures/v1/requests/health-ok.json", "{}\n");

    expect(() => checkWire({ pluginRoot, relayRepo })).toThrow(/hash mismatch/i);
  });

  it("rejects a missing local fixture", () => {
    makeValidFixture();
    unlinkSync(join(pluginRoot, "test/fixtures/v1/requests/health-ok.json"));

    expect(() => checkWire({ pluginRoot, relayRepo })).toThrow(/missing local/i);
  });

  it("rejects an extra local fixture", () => {
    makeValidFixture();
    writeFile(pluginRoot, "test/fixtures/v1/requests/extra.json", "{}\n");

    expect(() => checkWire({ pluginRoot, relayRepo })).toThrow(/extra local file/i);
  });

  it("rejects symlinks that masquerade as vendored fixtures", () => {
    makeValidFixture();
    const localFixture = join(
      pluginRoot,
      "test/fixtures/v1/requests/health-ok.json",
    );
    const externalCopy = join(testRoot!, "external.json");
    writeFileSync(
      externalCopy,
      RELAY_FILES["wire/fixtures/v1/requests/health-ok.json"],
    );
    unlinkSync(localFixture);
    symlinkSync(externalCopy, localFixture);

    expect(() => checkWire({ pluginRoot, relayRepo })).toThrow(/non-regular local file/i);
  });

  it("rejects a symlink replacing the entire local fixture directory", () => {
    makeValidFixture();
    const fixtureRoot = join(pluginRoot, "test/fixtures/v1");
    const externalRoot = join(testRoot!, "external-fixtures");
    renameSync(fixtureRoot, externalRoot);
    symlinkSync(externalRoot, fixtureRoot, "dir");

    expect(() => checkWire({ pluginRoot, relayRepo })).toThrow(
      /non-regular local directory/i,
    );
  });

  it("rejects extra symlink entries under the fixture tree", () => {
    makeValidFixture();
    const externalCopy = join(testRoot!, "external.json");
    writeFileSync(externalCopy, "{}\n");
    symlinkSync(
      externalCopy,
      join(pluginRoot, "test/fixtures/v1/requests/extra.json"),
    );

    expect(() => checkWire({ pluginRoot, relayRepo })).toThrow(/non-regular local file/i);
  });

  it("rejects extra files in the relay wire source directory", () => {
    makeValidFixture();
    writeFile(pluginRoot, "src/wire/extra.ts", "export const duplicate = true;\n");

    expect(() => checkWire({ pluginRoot, relayRepo })).toThrow(/extra local wire file/i);
  });

  it("rejects a fixture omitted from the vendoring manifest", () => {
    makeValidFixture();
    const manifestPath = join(pluginRoot, "src/wire/VENDORED.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      files: Record<string, string>;
    };
    delete manifest.files["wire/v1.ts"];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    expect(() => checkWire({ pluginRoot, relayRepo })).toThrow(/manifest.*tree/i);
  });

  it("rejects a relay tag that moved after the vendored commit was recorded", () => {
    makeValidFixture();
    writeFile(relayRepo, "wire/v1.ts", "export const wireVersion = 2;\n");
    git(["add", "wire/v1.ts"], relayRepo);
    git(["commit", "--quiet", "-m", "move tag target"], relayRepo);
    git(["tag", "--force", TAG, "HEAD"], relayRepo);

    expect(() => checkWire({ pluginRoot, relayRepo })).toThrow(/tag moved/i);
  });

  it("runs the checker through a symlinked CLI path and fails on tampered bytes", () => {
    makeValidFixture();
    writeFile(pluginRoot, "src/wire/v1.ts", "export const wireVersion = 9;\n");

    const cliLink = join(testRoot!, "check-wire.ts");
    symlinkSync(resolve(process.cwd(), "scripts/check-wire.ts"), cliLink);
    const result = spawnSync(
      resolve(process.cwd(), "node_modules/.bin/tsx"),
      [cliLink],
      {
        cwd: pluginRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          BARB_PUSH_RELAY_REPO: relayRepo,
        },
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("hash mismatch for wire/v1.ts");
  });
});
