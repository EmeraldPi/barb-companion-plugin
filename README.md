# Barb Companion

The `barb-companion` OpenClaw plugin sends reply, approval, and device-pairing
notifications to opted-in Barb devices through a push relay. It registers the
`barb.*` gateway methods and does not write OpenClaw configuration.

## Install

After the package is published, install from npm:

```sh
openclaw plugins install @emeraldpi/barb-companion-plugin
```

For local development, install the absolute path to this checkout:

```sh
cd /absolute/path/to/barb-companion-plugin
npm ci --include=dev
npm run build
openclaw plugins install /absolute/path/to/barb-companion-plugin
```

Approve the **conversation access (read)** capability review when prompted.
Restart the gateway if the installer asks you to. Confirm the plugin is
enabled with `openclaw plugins list`; Barb clients should advertise the
`barb.*` methods and `barb.status` should report protocol 1.

## Configure

The hosted relay URL must be set explicitly until the production relay URL is
configured in a published plugin. For staging or a self-hosted relay, set its
HTTPS URL using the gateway's normal configuration tools:

```sh
openclaw config set plugins.entries.barb-companion.config.push.relayUrl '<staging relay HTTPS URL>'
```

Rich notifications are enabled by default. To send generic private text:

```sh
openclaw config set plugins.entries.barb-companion.config.push.mode private
```

Gateway-wide event switches default to `true`. For example, disable reply
notifications while leaving approvals and pairing enabled:

```sh
openclaw config set plugins.entries.barb-companion.config.push.events.replies false
```

Per-device pause, event preferences, and reply mutes are managed through the
`barb.prefs.*` RPC methods. **Pairing alerts ignore notification pause, and
approval alerts ignore a session's reply mute.** The gateway-wide and
per-device event switches still apply to both.

Reply session filters live in the plugin settings and apply to every
registered device — there is no per-device copy. To also receive replies
from background sessions (cron, heartbeat, subagent):

```sh
openclaw config set plugins.entries.barb-companion.config.push.includeBackgroundSessions true
```

To suppress reply alerts for matching sessions, set full-key wildcard rules
(`*` matches any characters, including colons; every other character is
literal; at most 32 rules):

```sh
openclaw config set plugins.entries.barb-companion.config.push.excludeSessionPatterns '["agent:*:explicit:poller-*"]'
```

Approvals, pairing alerts, and questions are unaffected by these filters.
Internal model runs and hidden internal-effects sessions are always suppressed
and have no setting. If the filter settings are malformed (for example more than 32 rules, or a blank
rule), the gateway logs one startup warning and suppresses reply alerts
only — approvals, pairing, questions, and test pushes still work. Fix the
settings to restore reply alerts. For
compatibility, `barb.prefs.get` still reports `includeBackground` and
`excludeSessionPatterns` — now always the effective plugin-settings values —
while `barb.prefs.patch` rejects attempts to change them per device.

## Manage registered devices

List registered devices without exposing their raw tokens:

```sh
openclaw barb-companion devices list
```

Remove a device and its saved preferences from this gateway:

```sh
openclaw barb-companion devices remove DEVICE_ID
```

Replace `DEVICE_ID` with the id shown by `devices list`. Removal deletes the
gateway's local record; it does not revoke the APNs token or a send key already
held elsewhere. See [PRIVACY.md](./PRIVACY.md) for the limits of removal.

The authenticated `/barb` chat command is also available and can be discovered
by gateway clients through `commands.list`:

```text
/barb devices list
/barb devices remove DEVICE_ID
/barb status
```

Listing and status require `operator.read`, `operator.write`, or
`operator.admin`; removal requires `operator.admin`. A removal for an unknown
ID reports that no Barb Companion device was found. Removal deletes Barb's
registration and saved preferences only; it does not remove the device's
gateway pairing.

## Troubleshooting

- **Plugin absent or disabled:** check `openclaw plugins list`, approve the
  conversation-access review, and restart if requested.
- **Relay unavailable:** check the configured HTTPS relay URL and its `/health`
  response. `barb.status` reports relay reachability, v1 contract support, and
  a sanitized error; it does not expose credentials.
- **Approvals unavailable:** the gateway must grant the watcher the approvals
  scope and live-approval capability. Check `barb.status.watcher.approvals`.
- **Pairing says `subscribed`:** the watcher has the pairing scope, but has not
  yet received a real pairing request. It reports `live` only after receiving
  one; `unavailable` means the scope was not granted or the connection was
  refused. A pairing push is not verified merely by seeing `subscribed`.
- **No reply notification:** check the gateway event switch, device
  registration state, device preferences, content mode, and whether the
  session is hidden or muted.

## Privacy

The plugin stores registration and preference state on the gateway and sends
eligible notifications through the configured relay to Apple. It does not log
raw tokens, send keys, or notification content. Details, including what removal
does and does not revoke, are in [PRIVACY.md](./PRIVACY.md). Pairing alerts
ignore pause and approvals ignore session mutes, as described above.

## Development

Use Node.js 24 for development and linting; the plugin runtime supports
Node.js 22.12 and later.

```sh
npm ci
npm run lint
npm run typecheck
npm run check:wire
npm test
```

`check:wire` verifies the checked-out relay tag against the complete vendoring
manifest and local byte copies. Set `BARB_PUSH_RELAY_REPO` when the relay
checkout is not at the expected sibling path. See [PROTOCOL.md](./PROTOCOL.md)
for RPC, payload, and compatibility details.

## License

MIT — see [LICENSE](./LICENSE).
