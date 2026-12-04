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
