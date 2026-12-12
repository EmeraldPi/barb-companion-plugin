# Question push design

## Goal

Send a privacy-safe Barb alert when OpenClaw emits a pending `question.requested`
event, without changing reply, approval, or pairing delivery.

## Approaches

1. **Dedicated `operator.questions` watcher connection (chosen).** Keep the
   existing approvals and pairing connections unchanged, and add a third
   least-privilege connection that requests only `operator.questions`. The
   gateway's per-session visibility policy still filters recipients; no
   approval-runtime token or broad `operator.read` scope is needed.
2. Add question scope to the approvals or pairing connection. Rejected: the
   approvals connection is created by the trusted approval-runtime helper, and
   widening either connection couples otherwise independent lifecycle and
   authorization rules.
3. Treat a question as an `agent_end` reply. Rejected: `ask_user` can suspend a
   run before its final reply, and the gateway exposes a dedicated question
   event with its own pending/expiry lifecycle.

## Event and notification contract

- Consume only `question.requested` records with a non-empty question ID and
  session key, `status == pending`, and a future `expiresAtMs`.
- Keep question text and answers out of plugin logs and APNs data. Use a generic
  alert body. Use the record ID for deduplication and notification collapse.
- Send through the existing v1 `alert` target with `data.type == "question"`;
  include the registration ID, session key, and question ID. The record expiry
  is used to reject stale work. The relay's v1 `PushData.type` is an open string
  and permits additional fields, so neither a relay change nor a protocol
  version bump is required.
- Add `events.questions`, defaulting to enabled both in global config and in
  per-device preferences. Old saved preference objects that omit this key keep
  the default. Existing pause behavior applies; reply-only background and
  session-mute filters do not apply to questions.
- Deliver live events only. Do not list or replay questions from the plugin on
  reconnect; Barb itself fetches the pending list from the gateway.

## Gateway visibility

OpenClaw 2026.12.4 broadcasts question events to WebSocket clients with
`operator.questions`, then applies the question's session-recipient filter.
This is not an approval-runtime visibility path. A local client with no device
identity and no `operator.sessions.read` is admitted by the default session
sharing policy; deployments with named operator-role enforcement may require a
matching role identity and can deny it. The watcher status must therefore
report whether the questions scope is live.

## Barb routing and presentation

Barb already updates its pending-question model from `question.requested` /
`question.resolved`, fetches `question.list` on gateway connection, and renders
the question panel for the selected session. A cold-start push route can be
queued until connection, then open that session; the subsequent connection
fetch supplies the panel state. The app's push router must accept the new
`type == "question"` discriminator and route it to the session. Its current
uncommitted push-router worktree does not yet do so and is intentionally left
untouched by this plugin change.

Foreground suppression is an app concern. Assumption: retain the existing
same-registration plus visible-session rule; after the question WebSocket event
updates pending state, the matching session displays the question panel. Exact
question-ID-aware suppression would require a separate app-router change to
check the visible pending question, especially to cover an event-order race.
