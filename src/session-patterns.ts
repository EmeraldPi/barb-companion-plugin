export const MAX_EXCLUDE_SESSION_PATTERNS = 32;
export const MAX_SESSION_PATTERN_BYTES = 256;

const ASCII_SPACE = 0x20;
const STAR_BYTE = 0x2a;
function hasAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const RAW_MODEL_RUN_SESSION_KEY =
  /^agent:[^:]+:explicit:model-run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const INTERNAL_SESSION_EFFECTS_KEY =
  /^agent:[^:]+:internal-session-effects:[^\s:]+$/iu;

/**
 * Whether a session key is a raw gateway model run
 * (`agent:<id>:explicit:model-run-<UUIDv4>`). The run's output returns to its
 * caller instead of a conversation, so a final reply from one is never a chat
 * delivery, whatever the triggering input's provenance was.
 */
export function isRawModelRunSessionKey(sessionKey: string): boolean {
  return RAW_MODEL_RUN_SESSION_KEY.test(sessionKey);
}

/**
 * Whether a session key names a hidden OpenClaw session that exists only to
 * contain suppressed run effects (`agent:<id>:internal-session-effects:<run>`).
 * OpenClaw assigns these to internal session effects, including raw model runs.
 */
export function isInternalSessionEffectsKey(sessionKey: string): boolean {
  return INTERNAL_SESSION_EFFECTS_KEY.test(sessionKey);
}

/**
 * Whether a session key can never deliver to a conversation: a raw gateway
 * model run or a hidden internal session-effects session.
 */
export function isInternalOnlySessionKey(sessionKey: string): boolean {
  return isRawModelRunSessionKey(sessionKey) || isInternalSessionEffectsKey(sessionKey);
}

function trimAsciiSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === ASCII_SPACE) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === ASCII_SPACE) {
    end -= 1;
  }
  return value.slice(start, end);
}

function normalizePattern(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const pattern = trimAsciiSpaces(value);
  if (pattern.length === 0) return undefined;
  if (hasAsciiControl(pattern)) return undefined;
  if (new TextEncoder().encode(pattern).length > MAX_SESSION_PATTERN_BYTES) {
    return undefined;
  }
  return pattern;
}

/**
 * Strict validation for the plugin-settings `excludeSessionPatterns`: returns the trimmed patterns, or
 * `undefined` when the value is not an array of at most 32 unique, non-empty
 * rules of at most 256 UTF-8 bytes each without ASCII controls. An empty
 * array is valid and clears the exclusions.
 */
export function validateExcludeSessionPatterns(
  value: unknown,
): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_EXCLUDE_SESSION_PATTERNS) {
    return undefined;
  }
  const patterns: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const pattern = normalizePattern(entry);
    if (pattern === undefined || seen.has(pattern)) return undefined;
    seen.add(pattern);
    patterns.push(pattern);
  }
  return patterns;
}

/**
 * Lenient parsing for persisted preferences: drops invalid or duplicate rules
 * and caps the result, so records saved before this field existed (or edited
 * by hand) load as a valid pattern list.
 */
export function parseStoredExcludeSessionPatterns(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const patterns: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (patterns.length >= MAX_EXCLUDE_SESSION_PATTERNS) break;
    const pattern = normalizePattern(entry);
    if (pattern === undefined || seen.has(pattern)) continue;
    seen.add(pattern);
    patterns.push(pattern);
  }
  return patterns;
}

/**
 * Full-key, case-sensitive wildcard match over UTF-8 bytes: `*` matches zero
 * or more bytes (including `:`), and every other byte is literal. There is no
 * escape syntax and no regular expression.
 */
export function matchesSessionPattern(
  pattern: string,
  sessionKey: string,
): boolean {
  const patternBytes = new TextEncoder().encode(pattern);
  const keyBytes = new TextEncoder().encode(sessionKey);
  let patternIndex = 0;
  let keyIndex = 0;
  let starIndex = -1;
  let retryIndex = 0;
  while (keyIndex < keyBytes.length) {
    if (
      patternIndex < patternBytes.length &&
      patternBytes[patternIndex] !== STAR_BYTE &&
      patternBytes[patternIndex] === keyBytes[keyIndex]
    ) {
      patternIndex += 1;
      keyIndex += 1;
    } else if (
      patternIndex < patternBytes.length &&
      patternBytes[patternIndex] === STAR_BYTE
    ) {
      starIndex = patternIndex;
      retryIndex = keyIndex;
      patternIndex += 1;
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      retryIndex += 1;
      keyIndex = retryIndex;
    } else {
      return false;
    }
  }
  while (
    patternIndex < patternBytes.length &&
    patternBytes[patternIndex] === STAR_BYTE
  ) {
    patternIndex += 1;
  }
  return patternIndex === patternBytes.length;
}

export function matchesAnySessionPattern(
  patterns: readonly string[] | undefined,
  sessionKey: string,
): boolean {
  if (!Array.isArray(patterns)) return false;
  return patterns.some((pattern) => matchesSessionPattern(pattern, sessionKey));
}
