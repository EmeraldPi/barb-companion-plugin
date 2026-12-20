# Barb Companion plugin privacy

Barb Companion runs on the OpenClaw gateway chosen by its owner. Notifications
are optional: a device must register with the gateway before it can receive
pushes.

## What the gateway stores

The plugin stores its state in the OpenClaw plugin state directory, or in
`~/.openclaw/barb-companion/` when the host does not provide one. The directory
is restricted to the gateway account (`0700`); state files are restricted to
that account (`0600`).

- `devices.json` contains registered device IDs, APNs device tokens,
  environment/topic, relay send keys, registration IDs, and registration
  timestamps.
- `prefs.json` contains per-device pause, event, and session-mute
  preferences. Records saved by older versions may also carry background and
  session-exclusion fields; they are preserved but ignored. Those filters now
  live in the gateway's plugin settings and apply to every device.
- `ledger.json` contains notification event IDs and send status to prevent
  duplicate notifications. Entries older than seven days are removed and the
  ledger is capped at 5,000 entries.

The plugin does not put tokens, send keys, or message content in gateway
configuration, status responses, CLI output, or logs.

## What a notification sends

For each eligible notification, the gateway sends the APNs device token, its
relay send key, notification text and routing data to the configured relay. In
the default **rich** mode, a reply can include an agent name, session label,
and up to 200 characters of the reply. **Private** mode uses generic text
instead. Approval and pairing notifications never include command text,
working directories, remote IP addresses, public keys, or scopes.

The relay forwards the request to Apple and does not persist notification
payloads, tokens, or send keys in its application code. It records bounded,
content-free delivery metrics. The hosted relay runs on Cloudflare; Cloudflare
can see request metadata such as the gateway's IP address. Provider-level
logging and retention settings are a separate launch check; see the relay's
[privacy information](https://github.com/EmeraldPi/barb-push-relay/blob/main/PRIVACY.md).
Apple delivers the notification as with other iOS push notifications.

## Turning notifications off and removing a device

`barb.push.unregister` or `openclaw barb-companion devices remove <deviceId>`
deletes the gateway's registration record and that device's preferences. If
pairing visibility is available, the plugin also checks registered devices
against the gateway's paired-device list. A failed or incomplete list does not
remove registrations.

Removal does **not** revoke the APNs device token at Apple or revoke a relay
send key already held elsewhere. Turning notifications off in iOS Settings
does not itself invalidate the token. A token may continue to be accepted by
APNs until Apple reports it as unregistered; deleting Barb is the documented
way to retire the app's token. The plugin cannot promise that a previously
copied token stops working immediately.

Pausing notifications does not suppress alerts about a new device asking to
pair. Muting a session's replies does not suppress approval requests from that
session. Gateway-wide and per-device event switches still apply.

## License

MIT — see [LICENSE](./LICENSE).
