import { readFileSync } from "node:fs";
import { join } from "node:path";

type JsonRecord = Record<string, unknown>;

interface PublishInputs {
  packageVersion: string;
  manifestVersion: string;
  pluginTag: string;
  vendorTag: string;
  sourceUrl: string;
  manifestUrl: string;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function hostedUrlFromSource(source: string): string {
  const declaration = source.match(
    /^\s*export const HOSTED_RELAY_URL\s*=\s*("(?:\\.|[^"\\])*")\s*;\s*$/m,
  );
  if (!declaration?.[1]) {
    throw new Error("could not read HOSTED_RELAY_URL from src/config.ts");
  }
  const value: unknown = JSON.parse(declaration[1]);
  if (typeof value !== "string") {
    throw new Error("HOSTED_RELAY_URL in src/config.ts must be a string");
  }
  return value;
}

function manifestHostedUrl(manifest: unknown): string {
  if (!isRecord(manifest) || !isRecord(manifest.configSchema)) return "";
  const properties = manifest.configSchema.properties;
  if (!isRecord(properties) || !isRecord(properties.push)) return "";
  const pushProperties = properties.push.properties;
  if (!isRecord(pushProperties) || !isRecord(pushProperties.relayUrl)) return "";
  const value = pushProperties.relayUrl.default;
  return typeof value === "string" ? value : "";
}

function vendorTagFromManifest(manifest: unknown): string {
  return isRecord(manifest) && typeof manifest.tag === "string"
    ? manifest.tag
    : "";
}

export function publishGuardErrors(inputs: PublishInputs): string[] {
  const errors: string[] = [];

  if (!inputs.packageVersion) {
    errors.push("package version is missing");
  }
  if (!inputs.manifestVersion) {
    errors.push("plugin manifest version is missing");
  } else if (inputs.manifestVersion !== inputs.packageVersion) {
    errors.push(
      `plugin manifest version ${inputs.manifestVersion} does not match package version ${inputs.packageVersion || "<missing>"}`,
    );
  }
  if (inputs.pluginTag !== `plugin-v${inputs.packageVersion}`) {
    errors.push(
      `tag ${inputs.pluginTag || "<missing>"} does not match package version ${inputs.packageVersion || "<missing>"}`,
    );
  }
  if (inputs.vendorTag !== "relay-v1.0.1") {
    errors.push("vendor tag must be relay-v1.0.1");
  }
  if (inputs.sourceUrl !== inputs.manifestUrl) {
    errors.push("hosted relay URLs do not match");
  }

  const url = inputs.sourceUrl.trim();
  const placeholder = url.length === 0 || /<[^>]+>/.test(url);
  if (placeholder) {
    errors.push("hosted relay URL is still a placeholder");
  } else {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:") {
        errors.push("hosted relay URL must use HTTPS");
      } else if (parsed.username || parsed.password || parsed.hash) {
        errors.push("hosted relay URL must not contain credentials or a fragment");
      }
    } catch {
      errors.push("hosted relay URL must be a valid HTTPS URL");
    }
  }

  return errors;
}

function loadInputs(root: string, pluginTag: string): PublishInputs {
  const packageJson = readJson(join(root, "package.json"));
  const vendorManifest = readJson(join(root, "src/wire/VENDORED.json"));
  const pluginManifest = readJson(join(root, "openclaw.plugin.json"));
  const configSource = readFileSync(join(root, "src/config.ts"), "utf8");

  return {
    packageVersion: isRecord(packageJson) && typeof packageJson.version === "string"
      ? packageJson.version
      : "",
    manifestVersion: isRecord(pluginManifest) && typeof pluginManifest.version === "string"
      ? pluginManifest.version
      : "",
    pluginTag,
    vendorTag: vendorTagFromManifest(vendorManifest),
    sourceUrl: hostedUrlFromSource(configSource),
    manifestUrl: manifestHostedUrl(pluginManifest),
  };
}

const errors = publishGuardErrors(
  loadInputs(process.cwd(), process.env.GITHUB_REF_NAME ?? ""),
);
if (errors.length > 0) {
  for (const error of errors) console.error(`Publish guard failed: ${error}`);
  process.exitCode = 1;
} else {
  console.log(`Publish guard passed for ${process.env.GITHUB_REF_NAME}`);
}
