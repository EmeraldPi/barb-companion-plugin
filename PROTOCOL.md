# Barb Companion plugin protocol

This document describes the plugin ↔ Barb payload contract. The relay ↔
plugin contract is vendored unchanged from
`relay-v1.0.1` (commit
`a21dcdd221a06859b78253048532a979eb7a35f5`). The exact source files are
listed with SHA-256 hashes in `src/wire/VENDORED.json`.

Run `npm run check:wire` to compare the vendored files with that local relay
tag. By default the checker looks for the `barb-push-relay` checkout beside
the main plugin checkout; set `BARB_PUSH_RELAY_REPO` to use another local
checkout. The checker does not fetch from or push to a remote.

## OpenClaw SDK and event evidence

Compatibility is pinned to [OpenClaw 2026.12.1](https://www.npmjs.com/package/openclaw/v/2026.12.1),
tag [`v2026.12.1`](https://github.com/openclaw/openclaw/tree/6a27c358fd6ccffdaa274b0760eb99085835b588)
(commit `6a27c358fd6ccffdaa274b0760eb99085835b588`). It is the first stable
release containing the complete contract this plugin needs. The preceding
stable release, [2026.11.13](https://github.com/openclaw/openclaw/tree/v2026.11.13),
already exports the
[gateway client APIs](https://github.com/openclaw/openclaw/blob/v2026.11.13/src/plugin-sdk/gateway-runtime.ts#L36-L40)
and
[`resolveStateDir`](https://github.com/openclaw/openclaw/blob/v2026.11.13/src/plugin-sdk/state-paths.ts#L1-L14),
but its
[manifest contract-key list](https://github.com/openclaw/openclaw/blob/v2026.11.13/src/plugins/manifest-contract-keys.ts)
does not yet include `conversationAccess`.

OpenClaw models manifest contracts as arrays:
[`PluginManifestContracts`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/plugins/manifest-types.ts#L596-L598)
maps contract names to `string[]`, and
[normalization](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/plugins/manifest-capability-normalizers.ts#L450-L461)
passes each value through an array-only
[`normalizeTrimmedStringList`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/packages/normalization-core/src/string-normalization.ts#L71-L80).
Consequently, scalar `"read"` is silently discarded; the manifest declares
`contracts.conversationAccess: ["read"]`. The contract key and capability
surface are defined in
[`manifest-contract-keys.ts`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/plugins/manifest-contract-keys.ts#L39-L45).

The minimum peer is `openclaw >=2026.12.1`. It is marked optional to npm because
the OpenClaw gateway host supplies this peer; this prevents development
installs from pulling the host application's dependency tree into the plugin.
At that exact package version, TypeScript compilation and runtime imports
verified:

- `GatewayClient` and `createOperatorApprovalsGatewayClient` from
  [`openclaw/plugin-sdk/gateway-runtime`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/plugin-sdk/gateway-runtime.ts#L36-L40).
- `resolveStateDir` from
  [`openclaw/plugin-sdk/state-paths`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/plugin-sdk/state-paths.ts#L1-L14).
  Its default is `~/.openclaw` (profile-specific when configured), with
  `OPENCLAW_STATE_DIR` honored by
  [`resolveStateDir`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/config/state-dir.ts#L18-L42).
- The approvals helper creates a backend client with the `approvals` capability
  and `operator.approvals` scope:
  [`createOperatorApprovalsGatewayClient`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/gateway/operator-approvals-client.ts#L20-L64).
  The server's live-delivery gate requires an approval scope and a recognized
  client/capability; it accepts the helper's `approvals` capability, while
  `exec-approvals` is also accepted for exec events. Thus the helper is a valid
  approvals-only fallback, but scope alone does not establish live delivery:
  [`canDeliverApprovals`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/gateway/server-request-context.ts#L195-L220).

`agent_end` provides `runId?`, `messages`, `success`, and `error?` in its
event; its context provides `runId?`, `sessionKey?`, `sessionId?`, and
`trigger?`. The typed context has no `sessionKind` or abort signal:
[`hook-agent-finalize.types.ts`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/plugins/hook-agent-finalize.types.ts#L4-L18),
[`hook-agent-context.types.ts`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/plugins/hook-agent-context.types.ts#L36-L64).
Skip `success === false`, a reported error, or a run explicitly listed by
[`run_stopped`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/plugins/hook-run-stopped.types.ts#L3-L14);
when there is no explicit failure/stop signal, require final non-meta assistant
text before emitting a reply event. Inspect only the last row, never an older
answer. Reject a mismatched run ID, a tool call or a non-final phase. Require
the assistant message's `stopReason: "stop"` or, when absent, an explicit
`final_answer` or `final` phase. Unmarked text alone cannot establish a reply:
providers without either signal will not produce reply alerts. Exclude
reasoning and commentary blocks before composing the preview. These checks
precede dispatch, so private mode cannot turn an internal step into a generic alert.

Two internal-only session shapes are not chat delivery. The historical
explicit shape, `agent:<id>:explicit:model-run-<UUIDv4>`, comes from
[OpenClaw gateway
inference](https://github.com/openclaw/openclaw/blob/v2026.12.1/src/cli/capability-cli/model.ts#L370-L398).
In OpenClaw 2026.12.10, `sessionEffects: "internal"` stores suppressed run
effects under a hidden identity
`agent:<id>:internal-session-effects:<run>-<digest>` (with optional
`incognito-` or `legacy-` run prefixes) from
[`internal-session-key.ts`](https://github.com/openclaw/openclaw/blob/0f68edcaed4adacaf1ce2df4d887bf603949b664/src/config/sessions/internal-session-key.ts#L10-L55),
used by the embedded command path for suppressed model-run effects
([`run-embedded-attempt.ts`](https://github.com/openclaw/openclaw/blob/0f68edcaed4adacaf1ce2df4d887bf603949b664/src/agents/command/run-embedded-attempt.ts#L133-L150)).
A gateway model run returns its output to the caller, and hidden
internal-effects sessions contain only suppressed effects, so the producer and
the dispatch gate skip both even with background alerts on. These are naming
conventions, not delivery receipts; recheck them when upgrading the CLI.

The issue poller's `agent:<id>:explicit:poller-<19 decimal digits>` sessions
are not skipped by shape. A final reply from one is eligible like any other
explicit session unless the plugin settings exclude it with
`excludeSessionPatterns` (below) or the background gate hides it. More
generally, the provenance of
the input that prompted a run — for example inter-session or internal-system
input — does not by itself prove the final output was internal-only, and an
absent or ambiguous origin keeps the session's existing eligibility. Send
user-facing summaries to a conversation session when they must bypass the
plugin-settings exclusions.

The hook context has no `sessionKind`; its `trigger` is the preferred
background signal when it is `cron` or `heartbeat` (the declared trigger
values are `cron`, `heartbeat`, and `user`:
[`hook-types.ts`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/plugins/hook-types.ts#L187-L195)).
If `trigger` is absent, OpenClaw's session-key helpers recognize parsed cron
keys (`agent:<id>:cron:<job>[:run:<id>]`) and subagent keys
([`session-key-utils.ts`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/sessions/session-key-utils.ts#L60-L120)).
The core session-kind classifier also uses session-store metadata such as
`spawnedBy`, which is not included in this hook context:
[`classify-session-kind.ts`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/sessions/classify-session-kind.ts#L3-L28).

Exec approval request broadcasts contain `id`, `request`, `createdAtMs`, and
`expiresAtMs`; `request.sessionKey` and `request.agentId` are optional routing
fields. Resolution is a separate event and is not a Phase 1 push:
[`approval-shared.ts`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/gateway/server-methods/approval-shared.ts#L52-L61),
[`exec-approvals.ts`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/packages/gateway-protocol/src/schema/exec-approvals.ts#L334-L343).
Only the approval id and routing fields are relevant; never forward command
data.

`device.pair.requested` carries `requestId`, `deviceId`, optional display and
platform metadata, and sensitive fields including public key, scopes, and
remote IP. It is pairing-scope gated and broadcasts use `dropIfSlow`:
[`devices.ts` schema](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/packages/gateway-protocol/src/schema/devices.ts#L102-L129),
[`broadcast scope`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/gateway/server-broadcast-scopes.ts#L78-L83),
[`request broadcast`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/gateway/server-methods/device-scope-upgrade.ts#L131-L138).
`device.pair.resolved` reports approval/rejection, not removal. The direct
`device.pair.remove` handler emits no pairing broadcast; `device.pair.changed`
is emitted by the rename handler, not as a removal signal. Therefore paired
registrations must be reconciled against a successful complete
[`device.pair.list`](https://github.com/openclaw/openclaw/blob/6a27c358fd6ccffdaa274b0760eb99085835b588/src/gateway/server-methods/devices.ts#L424-L451)
on connect and periodically; failed or partial reads never revoke records.
Never include pairing public keys, scopes, or remote IP in a notification.

OpenClaw 2026.12.4 emits live `question.requested` records to clients with
`operator.questions`, subject to its session-recipient filter. The plugin uses
a dedicated questions connection, accepts only pending and unexpired records,
and does not list or replay them on reconnect; the Barb app fetches pending
questions when its gateway connection starts.

**Live owner-gateway observation:** not performed; no authorized owner gateway
endpoint/session was available. Observed gateway version and sanitized live
field names: none. The owner's actual hook values, granted watcher scope/cap,
and receipt of a live pairing request remain unknown; the source evidence above
is not presented as live observation.

At OpenClaw 2026.12.1, `openclaw plugins validate` is the tool/feature
authoring validator: it requires metadata attached by `defineToolPlugin` or
`defineFeaturePlugin` (read by the host's `getToolPluginMetadata`) and validates generated
`contracts.tools`, config schema, and `package.json.openclaw.extensions`.
Barb Companion is a hook/service/RPC plugin and intentionally registers no
tools or features, so it uses the standard plugin-entry identity metadata
instead. The generic validator is not a hook-plugin validator; no placeholder
tool or feature capability is added merely to make that command accept this
plugin.

## Configuration

The plugin manifest declares startup activation and read-only conversation
access. `push.mode` defaults to `rich`; `private` sends generic alert text.
The gateway-wide `push.events.replies`, `approvals`, `pairing`, `questions`, and
`liveActivity` switches default to `true`.

The manifest and config parser default to the hosted production relay at
`https://push.getbarb.app`. Configure an explicit HTTPS relay URL for staging
or self-hosted testing.
HTTP is accepted only for loopback relay development. Invalid relay URLs are
disabled, and an unknown content mode is `invalid`; it must never fall back
to rich content. When reporting relay configuration, use the parser's
sanitized `displayUrl` and `reason`; never expose or log the raw `relayUrl`.
`push.relaySecret` is a sensitive, advanced setting for self-hosted relays
only.

## RPC contract — protocol 1

The caller's device is always the authenticated OpenClaw connection's
`client.connect.device.id`. No RPC accepts a device ID. A request without an
authenticated device identity fails with `FORBIDDEN`. Unknown parameters and
unknown object keys fail with `INVALID_REQUEST`; unavailable runtime or relay
operations fail with `UNAVAILABLE`.

| Method | Required scope | Parameters | Success result |
| --- | --- | --- | --- |
| `barb.status` | `operator.read` | none | `BarbStatus` below |
| `barb.push.register` | `operator.write` | `{pushToken, environment, bundleId?, clientRegistrationId}` | `{ok: true, device}` |
| `barb.push.unregister` | `operator.write` | none | `{ok: true, removed: boolean}` |
| `barb.push.test` | `operator.write` | `{kind?: "alert"}` | relay/APNs test result |
| `barb.prefs.get` | `operator.read` | none | `NotifPrefs` below |
| `barb.prefs.patch` | `operator.write` | partial preference object | merged `NotifPrefs` |

### Device registration

- `pushToken` is a hexadecimal APNs token. `environment` is exactly
  `"sandbox"` or `"production"`.
- `bundleId` is optional and defaults to the only allowed APNs topic,
  `"com.emeraldpi.barb"`. Any other value is rejected; the client cannot
  choose an arbitrary topic.
- `clientRegistrationId` must be 16–64 ASCII characters matching the fully
  anchored expression `[A-Za-z0-9-]{16,64}`.
- Live Activity start-token registration is not available in protocol 1.
  Supplying `liveActivityStartToken` fails with `INVALID_REQUEST` and the exact
  message `live activities unsupported by this plugin version`. There are no
  `barb.activity.*` methods in this phase; `features.liveActivity` is `false`.
- The plugin obtains send keys only from `/v1/register`. It calls the relay
  before changing local state. A failed or rejected relay registration returns
  `UNAVAILABLE` and leaves an existing registration unchanged. A successful
  registration replaces the device's targets, assigns a new internal
  `registrationId`, and keeps that device's preferences. Reinstalling with
  the same alert token transfers ownership to the new gateway device and
  removes the older record and its preferences.
- Unregister removes the local device record and its notification preferences.
  It does not revoke the APNs token at Apple or erase already delivered
  notifications.
- `openclaw barb-companion devices list` prints redacted device JSON;
  `openclaw barb-companion devices remove <deviceId>` removes that record and
  its preferences. Removal shares process-wide device and store locks with the
  gateway, so a separate CLI process serializes with registration and state
  writes.

### Status

`barb.status` returns the following shape. `device` describes only the
authenticated caller; `deviceCount` counts all registered devices.

```ts
type BarbStatus = {
  version: string;
  protocol: 1;
  features: { liveActivity: false };
  mode: "rich" | "private" | "invalid";
  relay: {
    url: string;
    reachable?: boolean;
    contractOk?: boolean;
    lastError?: string;
  };
  events: {
    replies: boolean;
    approvals: boolean;
    pairing: boolean;
    questions: boolean;
    liveActivity: boolean;
  };
  conversationAccess: boolean;
  watcher: {
    approvals: "live" | "connecting" | "unavailable";
    pairing: "live" | "subscribed" | "unavailable";
    questions: "live" | "connecting" | "unavailable";
    pairingRevocationCheck: boolean;
    reason?: string;
  };
  device: {
    state: "none" | "active" | "invalid";
    clientRegistrationId?: string;
    environment?: "sandbox" | "production";
    topic?: string;
    tokenSha256?: string; // full hexadecimal SHA-256; never the raw token
    registeredAt?: string;
    invalidReason?: string;
  };
  deviceCount: number;
};
```

Relay health comes from cached `GET /health`. Concurrent status requests share
one probe; probes refresh no more often than once per five minutes and wait no
longer than two seconds. `reachable` reports an HTTP 200 health response with
`ok: true`; `contractOk` is true only when `contract` includes `"v1"`. A
reachable relay that omits `"v1"` reports `contractOk: false` and writes a
content-free diagnostic. Relay status and CLI output never contain APNs
tokens, relay send keys, notification content, or registration secrets.
`conversationAccess` reflects the plugin's effective conversation-hook policy;
an explicit `false` at
`plugins.entries.barb-companion.hooks.allowConversationAccess` overrides the
manifest capability grant and is reported as `false`.

Barb reconciles the complete registration tuple
`{state: "active", clientRegistrationId, environment, topic, tokenSha256}`.
Any mismatch requires a fresh registration.

### Preferences

```ts
type NotifPrefs = {
  paused: boolean; // default false; pairing alerts ignore pause
  pausedUntil: string | null; // ISO 8601; expired values normalize on read
  events: {
    replies: boolean;
    approvals: boolean;
    pairing: boolean;
    questions: boolean;
    liveActivity: boolean;
  }; // all true by default
  includeBackground: boolean; // legacy read shape: effective plugin setting (default false)
  excludeSessionPatterns: string[]; // legacy read shape: effective plugin setting (default [])
  sessions: Record<string, { muted: true; until?: string }>;
};
```

`barb.prefs.patch` merges top-level fields, merges `events` one key at a time,
and merges `sessions` one session key at a time. A session value of `null`
deletes that mute. It does not replace unspecified event switches or session
mutes. An expired `pausedUntil` is normalized to `paused: false` and
`pausedUntil: null`; a session mute with a past `until` remains in the stored
map but no longer suppresses notifications. Older saved preferences that omit
`events.questions` default it to `true`.

Session filters are gateway-wide plugin settings, not per-device
preferences: `push.includeBackgroundSessions` (boolean, default `false`)
and `push.excludeSessionPatterns` (default `[]`) under
`plugins.entries.barb-companion.config.push`. They apply identically to
every registered device. There is no setting for raw model runs or hidden
internal-effects sessions; those are always suppressed at the gate.

`excludeSessionPatterns` suppresses reply alerts — only replies — whose full
session key matches a rule, regardless of `includeBackgroundSessions` or the
reply preview. Approvals, pairing alerts, and questions are unaffected.
Matching is case-sensitive over the full UTF-8 session key: `*` matches zero
or more bytes (including `:`) and every other character is literal; there is
no escape syntax or regular expression. The list has at most 32 rules; a
rule is empty after trimming ASCII spaces, contains ASCII control
characters, exceeds 256 UTF-8 bytes, or duplicates another rule after
trimming — or a non-boolean `includeBackgroundSessions` — makes the filters
malformed. Malformed filters fail closed for replies only: the gateway
logs one warning at startup and suppresses every reply alert, while
approvals, questions, pairing alerts, live activities, and test pushes are
unaffected. Fixing the plugin settings restores reply alerts; no other
configuration is disabled by malformed filters.

For compatibility, `barb.prefs.get` (and `barb.prefs.patch` responses)
still report `includeBackground` and `excludeSessionPatterns`, always with
the effective plugin-settings values. `barb.prefs.patch` rejects any patch
containing either field with `INVALID_REQUEST` and the message `session
filters are configured in plugin settings`, writing nothing — including when
the patch also carries otherwise valid fields. Values stored by older
per-device versions remain in `prefs.json` untouched but are ignored.

Pairing alerts intentionally ignore a device's pause setting; this security
exception ensures new-device approval requests are not hidden. Approval alerts
intentionally ignore a session mute; a muted conversation does not hide a
command approval. The event's gateway-wide and per-device event switches still
apply. Question alerts honor pause and the event switches, but ignore reply-only
background and session-mute filters. A question is dispatched only while its
gateway record is pending and unexpired.

### Push test

`barb.push.test` sends an alert regardless of pause, event switches, and session
mutes, using the configured `rich` or `private` mode. An invalid content mode
fails with `UNAVAILABLE` and the exact message `unsupported content mode`.
`{kind: "activity"}` fails with `INVALID_REQUEST` and the exact message
`live activities unsupported by this plugin version`. A successful test
returns the relay/APNs result (including `ok`, `apnsStatus`, and a safe APNs
`reason` when present); normal result classification still updates an invalid
device token.

## Push data

Every notification has a `data` object with `v: 1`, a `type`, and `rid`, the
client registration ID of the registration that received it:

| Type | Additional routing fields |
| --- | --- |
| `reply` | `sessionKey`, `agentId` |
| `approval` | `sessionKey?`, `approvalId` |
| `pairing` | `requestId` |
| `question` | `sessionKey`, `questionId` |
| `test` | none |

Unknown types and protocol versions are ignored by Barb. Rich reply text may
contain an agent name, session label, and a reply preview; private mode uses
generic text. Question alerts use fixed generic text in both modes and never
include question text or answers — except a `secrets` tool credential request
(exactly one `isSecret` question with a `secretStore` binding of kind
`"secret"`), which gets a dedicated alert: rich mode titles it "Credential
needed" and names the entry (`An agent is requesting <NAME>`, sanitized and
capped at 60 graphemes); private mode says "Credential needed" without the
name. The name is entry metadata; values are never read and never forwarded.
A question push carries the current
registration ID plus session and question IDs so a tap can open that session;
the app's pending-question fetch supplies the panel state after connection.
Foreground suppression uses the existing same-registration and visible-session
rule. Approval and pairing alerts never include command text, working
directories, remote IP addresses, public keys, or scopes.

## OpenClaw evidence and deferred findings (§9)

Compatibility is pinned to OpenClaw 2026.12.1. Source inspection confirms
`agent_end` provides `runId?`, `messages`, `success`, and `error?`; its context
provides `runId?`, `sessionKey?`, `sessionId?`, and `trigger?`. Explicit
failure/abort runs are skipped. Without an explicit failure signal, a reply is
sent only when final assistant text exists and is not a meta reply. The hook
context has no session-kind field, so `trigger` is used when available and
otherwise the session-key pattern filter is used for background sessions.

The owner's live gateway was not available for observation. The actual hook
values, granted watcher scopes, and receipt of a pairing event remain unknown.
The watcher reports approvals and pairing separately; pairing is only `"live"`
after an actual pairing request event, not merely after subscription.

The inspected OpenClaw release does not provide a reliable pairing-removal
broadcast. `device.pair.resolved` reports a request decision, not unpairing.
Registrations are therefore reconciled only against a complete successful
`device.pair.list` response at connect and on a ten-minute poll; failed or
partial reads never revoke a local registration.

Live Activity start-signal selection (`before_agent_run` or session-change
observation), in-app install flow, Live Activity RPCs, and silent approval
resolution notifications are deferred to later phases. No such method or
behavior is advertised by protocol 1.
