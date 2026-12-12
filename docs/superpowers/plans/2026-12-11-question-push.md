# Question Push Implementation Plan

> **Goal:** Add privacy-safe pushes for pending OpenClaw `question.requested` events through a dedicated `operator.questions` watcher and existing v1 alert route.
>
> **Execution:** Test-first in the isolated `question-push` worktree. Preserve the already-present, previously approved Step 8 approval-runtime changes; do not reset or rewrite them. No Hades install/restart, push/deploy, approval action, or Barb app worktree change.

## Approved contract

- Create a third, independent gateway client requesting only `operator.questions`; keep approvals and pairing behavior and scopes separate. Do not request `operator.read` or an approval-runtime token. Do not list/replay questions on reconnect.
- Accept only `question.requested` records with a non-empty `id` and `sessionKey`, pending status, and a future `expiresAtMs`. Use the record ID as the stable event/dedup identity. Never forward question text or answers.
- Add `events.questions`, default `true` in global config and per-device preferences, including for saved preference objects that predate the field. Existing pause rules apply; reply-only background and session-mute rules do not.
- Send a generic v1 alert with `data: {v: 1, type: "question", rid, sessionKey, questionId}`; `rid` is the current `clientRegistrationId`. Use `sessionKey` for notification grouping and `questionId` for collapse/dedup. No relay schema or protocol-version change.
- Report questions watcher scope/connection state through `/barb status` and the status RPC. Barb's foreground suppression remains app-side: same registration plus the currently visible session.
- App-side router contract to report: accept v1 `type == "question"` with the current `rid`, non-empty `sessionKey`, and non-empty `questionId`, then open that session. No question text is required or sent.

## Steps

- [x] 1. Add and implement the dedicated question watcher with lifecycle/status tests.
- [x] 2. Add and implement the questions preference, gate, expiry, and v1 alert route with tests.
- [x] 3. Add questions status reporting and protocol documentation.
- [x] 4. Run full verification, complete independent review, and prepare the owner handoff.

## Interfaces and task boundaries

- Task 1 owns `QuestionPushEvent` in the `PushEvent` union and `WatcherStatus.questions`; Tasks 2 and 3 consume those contracts. Task 2 owns global `EventSwitches.questions`; Task 3 documents the resulting status and preference fields.
- Task 1 adds the third-client fixture to `test/startup.test.ts`; Task 3 extends that same fixture's `/barb status` expectation. These changes are sequential and intentional.
- No task changes the relay wire contract or the Barb app worktree.

## Review focus

1. Invalid, resolved, expired, or sessionless question events must not dispatch; question text/answers must not appear in notifications or logs.
2. The questions connection must request only `operator.questions`, receive events independently, report scope/lifecycle accurately, and stop/clear its own work without affecting approvals or pairing.
3. Old persisted preferences must default the new switch to `true`; explicit `false` must survive parsing, patching, and reload.
4. Global/device disable and pause must suppress questions; reply-only background and session-mute filters must not. Expiry must be enforced.
5. Generic alert fallback/size handling must preserve the app route fields (`rid`, `sessionKey`, `questionId`) for normal valid session keys; no relay wire changes should be needed.

## Task 1 — Dedicated question watcher (tests first)

**Files:** `test/watcher.test.ts`, `test/startup.test.ts`, `src/triggers/watcher.ts`, `src/types.ts`.

1. Extend the watcher test harness with a questions-client factory.
2. Add failing tests that prove: the new client is distinct and requests only `operator.questions`; only it consumes `question.requested`; a valid pending record dispatches only safe identifiers and expiry; malformed/non-pending/expired records are ignored; its scope and connection status are independent; stop releases all three clients and cancels question retry work.
3. Implement the question event type/parser and independent watcher lifecycle using the existing bounded retry/reconnect conventions. Do not add question-list replay.
4. Update the startup fixture for three watcher clients and verify existing approvals, pairing, and `agent_end` expectations remain unchanged.

**Expected:** The focused watcher/startup tests fail before implementation for the absent questions connection/event/status, then pass without changing approvals, pairing, or reply behavior. The task completion run is `npm test -- test/watcher.test.ts test/startup.test.ts`.

## Task 2 — Preferences, gate, and notification route (tests first)

**Files:** `test/config.test.ts`, `test/store-lock.test.ts`, `test/gate.test.ts`, `test/text.test.ts`, `src/config.ts`, `src/store.ts`, `src/gate.ts`, `src/text.ts`, `openclaw.plugin.json`.

1. Add failing tests for the global/manifest default, legacy saved per-device preferences, explicit disabled values, pause behavior, reply-only background/session-mute exclusions, and question expiry.
2. Add failing route tests for generic rich/private copy and exact v1 data (`type`, current `rid`, `sessionKey`, `questionId`), grouping/collapse IDs, and no question content. Ensure any payload-size fallback preserves valid question route data.
3. Implement the `questions` switch and routing behavior without changing relay wire files or protocol version.

**Expected:** Focused config/store/gate/text tests fail before implementation on missing defaults/gates/route data, then pass with question contents absent from payloads. The task completion run is `npm test -- test/config.test.ts test/store-lock.test.ts test/gate.test.ts test/text.test.ts`.

## Task 3 — Status and protocol documentation

**Files:** `test/command.test.ts`, `test/startup.test.ts`, `src/command.ts`, `PROTOCOL.md`.

1. Add failing status expectations for the questions watcher state.
2. Implement status output/RPC typing, preserving the existing approvals and pairing status semantics.
3. Document the question scope/event, preference, watcher status, v1 route fields, and app-side route contract. Keep the app worktree untouched.

**Expected:** Focused command/startup tests fail before implementation on missing questions status and then pass; documentation matches the implemented contract. The task completion run is `npm test -- test/command.test.ts test/startup.test.ts`.

## Task 4 — Verification and independent review

1. Run focused tests during each red/green step.
2. Run `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`, and `npm run check:wire` from the plugin worktree.
3. Request a read-only independent `claude-agent/sonnet` review of the final diff and verification evidence; address every Critical/Important finding and rerun affected checks (plus the full suite if production code changes).
4. Produce a portable patch and verify it applies/reverse-applies against the intended base. Do not commit, install, restart, deploy, or push.
5. Return patch stats, test/review evidence, the owner-run Hades install/retest procedure (question retest backgrounded, followed by approval and ordinary-reply regressions), and the exact app-router contract above.

**Expected:** `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`, and `npm run check:wire` all exit 0; the independent review has no unresolved Critical/Important findings; the portable patch reverse-applies cleanly to the intended base.
