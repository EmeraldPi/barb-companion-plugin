# Barb Companion plugin protocol

This document describes the plugin ↔ Barb payload contract. The relay ↔
plugin contract is vendored unchanged from
`relay-v1.0.0-rc.1` (commit
`8de485c42c2b50b7fe4a7f66350274f51058f09d`). The exact source files are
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
text before emitting a reply event.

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

**Live owner-gateway observation:** not performed; no authorized owner gateway
endpoint/session was available. Observed gateway version and sanitized live
field names: none. The owner's actual hook values, granted watcher scope/cap,
and receipt of a live pairing request remain unknown; the source evidence above
is not presented as live observation.

`openclaw plugins validate` loads the manifest, then requires a runtime entry
with tool/feature authoring metadata. This hook-only package has no Task 7
entry yet, so the validator stops at the missing `src/index.ts`; pointing it at
`src/config.ts` stops because that module does not expose tool/feature metadata.
This command validates tool/feature authoring and is not a generic hook-plugin
validator. No startup entry was added to Task 2; complete startup validation
remains in Task 7.

## Configuration

The plugin manifest declares startup activation and read-only conversation
access. `push.mode` defaults to `rich`; `private` sends generic alert text.
The gateway-wide `push.events.replies`, `approvals`, `pairing`, and
`liveActivity` switches default to `true`.

Until the hosted relay URL is selected, the manifest and config parser use
`<HOSTED_RELAY_URL>`. Configure an HTTPS staging URL explicitly for testing.
HTTP is accepted only for loopback relay development. Invalid relay URLs are
disabled, and an unknown content mode is `invalid`; it must never fall back
to rich content. When reporting relay configuration, use the parser's
sanitized `displayUrl` and `reason`; never expose or log the raw `relayUrl`.
`push.relaySecret` is a sensitive, advanced setting for self-hosted relays
only.

## Push data

Every notification has a `data` object with `v: 1`, a `type`, and `rid`, the
client registration id for the registration that received it:

| Type | Additional routing fields |
| --- | --- |
| `reply` | `sessionKey`, `agentId` |
| `approval` | `sessionKey?`, `approvalId` |
| `pairing` | `requestId` |
| `test` | none |

Unknown types and protocol versions are ignored by Barb. Rich reply text may
contain an agent name, session label, and a reply preview; private mode uses
generic text. Approval and pairing alerts never include command text,
working directories, remote IP addresses, public keys, or scopes.

Pairing alerts ignore the device's pause setting. Approval alerts ignore a
session mute. These are intentional security/attention exceptions.

This initial protocol file records the shared payload and configuration
contracts. The `barb.*` RPC shapes are documented alongside their wiring.
