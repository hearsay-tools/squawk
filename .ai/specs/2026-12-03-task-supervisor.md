# E5 — The supervisor relation on the record
Status: done

- **Epic:** E5 (hearsay-tools/squawk#4774), part of hearsay-tools/squawk#4589 (part E5 of [the task supervision primitives spec](2026-11-30-task-supervision-primitives.md)). Approved by the owner on 2026-12-03.
- **Builds on:** E2 ([task results](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-01-task-results.md), done); E3 ([task waits](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-02-task-waits.md), S1–S3 merged, S4 hearsay-tools/squawk#4706 open in PR hearsay-tools/squawk#4769); E4 ([task workspaces](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-03-task-workspaces.md), S1 hearsay-tools/squawk#4761 merged as `72b9d909a` / PR hearsay-tools/squawk#4771, S2–S6 hearsay-tools/squawk#4762 to hearsay-tools/squawk#4766 open). **E5 implementation starts after E4 S5 (hearsay-tools/squawk#4765) merges.**
- **Coordinates with:** cockpit epic hearsay-tools/squawk#4693 (slice 7b hearsay-tools/squawk#4711 merged; open slices: 4 hearsay-tools/squawk#4727 in PR hearsay-tools/squawk#4772, 5b hearsay-tools/squawk#4729, 6b hearsay-tools/squawk#4744, 8 hearsay-tools/squawk#4712, 9 hearsay-tools/squawk#4713, 10 hearsay-tools/squawk#4714).
- **ADRs:** [0046](../../docs/adr/0046-guard-local-http-and-websocket-authority.md), [0055](../../docs/adr/0055-grant-remote-settings-administration-from-the-host.md), [0058](../../docs/adr/0058-task-workers.md), [0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md), [0072](../../docs/adr/0072-add-a-launch-slot-and-load-bundled-feature-plugins.md).
- **Baseline:** `origin/main` at `72b9d909a0438bb9ac94d16a9e9038376bf0ad2a` (`72b9d909a`, 2026-12-03; after E4 S1 hearsay-tools/squawk#4761 merged as PR hearsay-tools/squawk#4771).
- Paths are under `packages/cezar/src/` unless noted.

## Goal

Every task records its supervisor in a top-level `supervisorRunId` field (absent means the human operator). Every supervision mechanism in core — pinned launch settings, session credentials, question routing, the done gate, and park/hold notices — reads that relation without importing `delegation/`. One sealed completion-obligation registry lets features (first: conversations' open requests) block `cezar_done` through the plugin API. E5 removes all remaining `delegation/` entries from `layer-import.baseline.json`.

## Out of scope

- Retiring `hsq worker` and `hsq message`, unifying task credentials on the main task API, and packaging `features/workers/` and `features/conversations/` (E6).
- Setting `supervisorRunId` from `hsq task start` called by an acting task (E6).
- Breaking saved runs that carry a `delegation` record: pre-E5 workers, roots, plain tasks, and in-flight routed questions keep opening and settling.
- Cross-project supervision or multi-level supervision hierarchies (flat family stays per ADR 0058).
- Cockpit Activity-tab navigation and nested task panels (hearsay-tools/squawk#4712, hearsay-tools/squawk#4713, hearsay-tools/squawk#4714).

## Done when

- **Outcome:**
  - `RunRecord` and `RunSummary` carry top-level optional `supervisorRunId` with `RUN_DATABASE_SCHEMA_VERSION` unchanged at `16`. Readers check `supervisorRunId` first and fall back to `delegation.supervisorRunId ?? delegation.parentRunId`.
  - Pinned launch settings (`effort`, `execution-identity`, `execution-settings`), session credentials, and the private loopback listener live in core; an extended launch-part contract replaces `RunManager.setDelegationProvisioner`.
  - A supervised task's question stays an ordinary pending ask on the asking task. Core sends an existing schema-16 `source: 'lifecycle'` inbox notice to `supervisorRunId` without writing to the conversation ledger. The supervisor answers via `POST /:workerId/answer` (`hsq worker answer`) through the shared core answer operation. The operator answers directly on the standard cockpit `AskCard` (with a `"Supervisor notified"` badge), while `AskCard` keeps a `readOnly` mode for embedded Activity views (hearsay-tools/squawk#4713). Pre-E5 saved routed asks keep working via `message reply` and direct operator answers.
  - The done gate reads `supervisorRunId`, E3 `isTaskExecutionEnded`, E2 `workerAcknowledgements`, and a sealed `CompletionObligationRegistry` (`SquawkPluginApi.registerCompletionObligation`).
  - Park and hold notices post directly to `supervisorRunId`'s inbox as `source: 'lifecycle'` inputs without writing to the conversation ledger.
  - Conversation reconciliation runs in `delegation/conversation-reconciler.ts` behind a per-project core `FamilyReconcileParticipant` registered from `DelegationController.attachProject` (with `store.lifecycle` clearing timers on `store.closed`), leaving `0` `delegation/` entries in `layer-import.baseline.json`.
- **Proof:**
  - `layer-import.baseline.json` holds `0` entries targeting `packages/cezar/src/delegation/` (`41 -> 17` total, `24 -> 0` `delegation/`, after E4 S2 removes `3` `scratch-cleanup.ts` entries).
  - Focused tests cover saved-run decode (worker, sub-worker, root, plain, invalid), pinned launch settings, credential revocation, question routing (root and sub-worker supervisors), fallback asks, pre-E5 routed asks, completion obligations + human Finish bypass, park/hold notices (task and request waits), cockpit `AskCard` (interactive + `readOnly`), and all three case tables.
  - `npm run prepr` passes on the final slice, and the after Squeal Rule-5 counts are recorded here and in [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md).
- **Failure:**
  - Any `delegation/` entry remains in `layer-import.baseline.json`, or E5 adds a new baseline entry (such as `core -> agent-config/models.ts`).
  - A saved pre-E5 run row fails `decodeRunRow`, or an E5 database breaks an older schema-16 reader.
  - A supervised task's question is unanswerable by both supervisor and operator, an operator answer to a pre-E5 routed ask leaves `cezar_done` permanently blocked, or a supervisor finishes while an active obligation blocks it.

---

## Evidence

Verified on `origin/main` at `72b9d909a` (after E4 S1 merged; Squeal Rule-5 counts below measured at `0f5e58dd5`).

### 1. Supervisor record, schema, and inbox wake rules

- `packages/cezar/src/runs/run-database-version.ts:6` — `RUN_DATABASE_SCHEMA_VERSION = 16`.
- `packages/contract/src/delegation.ts:263-302` — `delegationStateSchema` defines `role: 'root' | 'worker' | 'invalid'`; only `worker` carries `parentRunId` and optional `supervisorRunId`.
- `packages/cezar/src/runs/task-rights.ts:67-75` — `supervisorIdOf(run)` reads `delegation.supervisorRunId ?? delegation.parentRunId` for workers only; `supervisedByFamilyRecord(run)` checks `supervisorIdOf(run) === delegation.parentRunId`.
- `packages/cezar/src/runs/supervised.ts:14-37` — `familyWorkers`, `supervisedWorkers`, `completionWorkerIds`, and `holdsCompletionGate` require a `family` root record and `listWorkersOf(familyId)`.
- `packages/cezar/src/runs/run-queries.ts:334-346` — `listWorkersOf(parentId)` filters on `run.delegation?.role === 'worker' && run.delegation.parentRunId === parentId`.
- `packages/cezar/src/runs/owned-run-create.ts:178-187` — appends the receipt with optional `supervisorRunId` and stores `delegation: metadata` plus `workspace` (added by E4 S1 `72b9d909a`), with no top-level `supervisorRunId`.
- `packages/cezar/src/runs/run-row.ts:85-105` — `encodeRunRow` sets SQLite `parent_run_id` from `worker ? worker.parentRunId : null`; `runs_parent_run_id` indexes it.
- `packages/cezar/src/runs/run-decode.ts:41-85, 89-110` — salvages optional top-level fields (`result`, `executionRevision`, `executionStartSeq`, `executionEnded`, `workerAcknowledgements`, plus `workspace` and `workspaceRemoval` added by E4 S1 `72b9d909a`) with `.catch(undefined)`. Both `runRecordSchema` and `runSummarySchema` are non-strict, so older schema-16 binaries preserve unknown top-level fields on `RunRecord` via `raw-record.ts` and ignore them in `RunSummary`. **`agentInputs` is not salvaged per entry.**
- `packages/contract/src/agent-input.ts:17-42` — `agentInputSchema` is `.strict()` with `purpose: z.enum(['completion-refusal', 'undelivered-question']).optional()`. Adding a new `purpose` literal or property breaks `decodeRunRow` on older schema-16 binaries when a row holds that input.
- `packages/cezar/src/workflows/run/wake-ledger.ts:36-45, 70-89` — an unnamed `source: 'lifecycle'` `AgentInput` (no `conversation`, no `purpose`) counts as an owed wake (`isUnnamedLifecycleInput`), wakes a parked run without charging the automatic-wake budget, clears `waitDeliveryFailures` on delivery, and renders `input.text` directly (`packages/cezar/src/workflows/run/input-batch.ts:30-34`). When a run is parked on its own `via: 'native-ask'` human wait, `wake-ledger.ts:89` delivers only the answer and holds other wakes until that ask resolves.
- `packages/cezar/src/runs/transcript-facts-fold.ts:102-108` — older binaries ignore unknown transcript event types while retaining `projectionIds`.

### 2. Pinned launch settings, credentials, and private listener

- `packages/cezar/src/delegation/execution-identity.ts` — imported by `10` core files (`continuation-admission.ts`, `run.ts`, `compose.ts`, `continuation-acceptance.ts`, `continuation-session.ts`, `launch-context.ts`, `launch-read-resolver.ts`, `queued-revival.ts`, `step-session.ts`, `types.ts`).
- `packages/cezar/src/delegation/execution-settings.ts:1-70` — imported by `workflows/run.ts:34`. Line 7 imports `readAgentModelSettings` from `../agent-config/models.ts` (`feature:agent-config`).
- `packages/cezar/src/delegation/effort.ts:1-11` — imported by `launch-read-resolver.ts`; wraps `@open-mercato/cezar-contract/effort`.
- `packages/cezar/src/delegation/credentials.ts:27-81` — `CredentialRegistry` stores SHA-256 token hashes, brands `Caller` in a `WeakSet`, and supports `revoke(runId, generation)` and `revokeProject(projectId)`.
- `packages/cezar/src/delegation/transport.ts:10-20` — binds `127.0.0.1:0` for both cockpit (`hsq serve`) and headless (`hsq run`) sessions.
- `packages/cezar/src/delegation/routes.ts:32-84` — enforces ADR 0046 loopback `Host`/`Origin`/`Sec-Fetch-Site` checks, bearer auth, and `withProjectAdmission`.
- `packages/cezar/src/delegation/provision.ts:15, 20-21, 47-235` — `DelegationController` owns credentials + listener and calls `project.manager.setDelegationProvisioner(...)`. `provisionDelegationSession` needs the per-project transport URL and `CredentialRegistry`, `store.redaction.registerSessionSecret(token)` (line 177), `store.commitDelegation` for `rootDelegation()` before minting a token (line 109), `openCompletionRequests` (imported at line 15) + `receipts.length > 0` beside `allowWorkers`/`allowMessaging` to decide full token vs URL-only `DELEGATION_URL` with `restrictCrossSessionMessaging: true` (lines 94–107), and `delegation.workspace`, `maySpawn`, and `supervisedByFamilyRecord` for worker prompts (lines 47–55).
- `packages/cezar/src/core/launch-registry.ts:13-39, 95-99` — `LaunchPartContext` has `{ runId, dataDir, repoRoot, home, cockpit, env }`; `LaunchPartContribution` has `{ env?, prompt? }`. `resolveLaunchParts` is async and skips throwing parts with a warning.
- `packages/cezar/src/workflows/run/session-events.ts:92-110, 194-203, 234-263` — `launchPreamble` runs `provisionSession` then `launchParts`, revokes `delegation` on `launchStale` or `toolsError`, and installs the revoker on `state.liveSession` for mid-launch cancellation (`run-cancel.ts:64`) and terminal status transitions (`family-reconciler.ts:61`).

### 3. Question routing, done gate, notices, and cockpit

- `packages/cezar/src/workflows/question-routing.ts:19-43` — rejects worker-supervised tasks (`SUPERVISOR_IS_WORKER`, line 27) and checks ledger/inbox capacity (`activeLedgerHasRoom`, `inboxSlotsUsed`, `openRequestsFull`).
- `packages/cezar/src/workflows/run/worker-questions.ts:65-193, 203-291, 343-493` — `routeWorkerQuestion` writes a `kind: 'request'` `ConversationMessage` to `root.delegation.conversation` and appends `worker-question-routed`; `answeredElsewhere` blocks human answers; `noticeParkedWorker` and `noticeHeldWorker` write `kind: 'progress'` messages to `root.delegation.conversation`; `parkNoticeTarget` (lines 250–260) deduplicates via `conversations.findMessage`; `closeRoutedQuestions` (lines 392–394, called from `family-reconciler.ts:282, 291` and `run-recovery.ts:264, 270`) gates on `role === 'root'`; `askParentForWorker` raises `Worker idle` fallback asks.
- `packages/cezar/src/workflows/run/input-delivery.ts:381-460, 941-948` — `deliverConversationInput` returns early when `!run?.delegation` (line 384); `pendingRoutedAnswer` (line 415) gates on `role === 'worker'`; `answerRoutedQuestion` delivers replies via `wire.sendMessage` or `continueRun`; `authorizeHumanMessage` logs `ROUTED_QUESTION_REFUSAL` (`constants.ts:5`); `continuation-admission.ts:343-347` also blocks human Continue.
- `packages/cezar/src/delegation/service.ts:508-516` — parent answers routed questions via `POST /reply` (`kind: 'reply'`). `packages/contract/src/delegation.ts:14` defines `workerOperationSchema` without `'answer'`, and `delegation/policy.ts:60-62` blocks `'steer'` and `'wait'` when `finishing(parent)` is true.
- `packages/web/src/routes/task-thread/ask-card.tsx:170-177, 224-296` — renders read-only `RoutedAsk` on `ask.routedToParent`; lines 238–239 note that E5 replaces `RoutedAsk` with the answer card. `decision-zone.tsx:170` skips side-pane folding when `routedToParent === true`. `thread-fold-reducers.ts:535-552` sets `routedToParent`.
- `packages/cezar/src/server/run-relationships.ts:19-51`, `workspace-run-feed.ts:84-98`, `packages/web/src/routes/task-thread/run-relationships.tsx` — build and consume `RunRelationships` (`packages/contract/src/delegation.ts:586-596`, where `supervisorRunId` is set only when distinct from `parentRunId`, and `titles` lists `[parent, supervisor, ...listed]`).
- `packages/cezar/src/workflows/run/completion-gate.ts:25-109`, `workflows/completion-policy.ts:74-86`, `delegation/readiness.ts:31-51`, `delegation/results.ts:20-21`, `workflows/run/run-finish.ts:311`, `workflows/run/turn-settler.ts:257, 269, 369-373, 417-420` — evaluate worker questions, `parentReadiness`, and `openCompletionRequests`. Four core sites beyond `rootCompletionRefusal` read `openCompletionRequests` or request waits: `run-finish.ts:311`, `turn-settler.ts:257, 269, 371` (`sentRequestRefused`), `turn-settler.ts:418-419` (`carryOutNoWaitNudge`), and `completion-gate.ts:65` (`monitorsLiveWorkers`). `holdsCompletionGate` (`runs/supervised.ts:35-37`), `delegationFinishBlockedReason` (`completion-gate.ts:73`), and `parentCompletionBlockers` (`completion-gate.ts:38`) require a `delegation` family record.
- `packages/cezar/src/boot.ts:58-115` — seals `13` registries at boot.
- `packages/cezar/src/workflows/worker-park-notice.test.ts:105-132, 145, 169-184` — pins multi-step hold notices, post-compaction notice suppression, and park notices on `request` waits.
- `packages/cezar/src/workflows/run/family-reconciler.ts:14, 65-67, 84-95, 104, 147-176, 256` — imports `reconcileConversationState`, `projectConversationEvents`, `rootsAwaitingPeer`, and `settledRunFamilies` from `delegation/conversations.ts`, and runs `reconcileConversations(family)` synchronously before `reconcileWorkerEntries(parent)`.
- `packages/cezar/src/runs/lifecycle-registry.ts:15` and `runs/lifecycle.ts:36-72` — process-global `registerRunLifecycleListener` passes event payloads with no `store` or `RunManager` reference, and `run.deleted` (line 69) passes `{ runId }` only after the row is gone.

### 4. Master-spec corrections found in code at `72b9d909a`

| Master spec assumption | Actual code at `72b9d909a` | Impact on E5 |
| --- | --- | --- |
| 70 total / 53 `delegation/`+`worker-scope/` baseline entries | `44` total (`27` `delegation/`, `0` `worker-scope/`). E4 S2 removes `3` (`scratch-cleanup.ts`), leaving `41` total and `24` `delegation/`. | E5 removes all `24` remaining `delegation/` entries (`41 -> 17` total, `24 -> 0` `delegation/`). |
| "the rest of `conversations.ts`" (unspecified count) | `4` entries: `completion-policy.ts`, `question-routing.ts`, `worker-questions.ts`, `family-reconciler.ts`. | S4–S7 remove all `4`; S7 moves conversation reconciliation behind a per-project core `FamilyReconcileParticipant` (P6, amended 2026-12-04). |
| Questions reach every supervisor today | `question-routing.ts:27` refuses worker-supervised tasks (`SUPERVISOR_IS_WORKER`). | Relation-based routing removes the root-ledger requirement and enables sub-worker questions (P1). |
| `execution-settings.ts` moves straight to core | `delegation/execution-settings.ts:7` imports `../agent-config/models.ts` (`feature:agent-config`). | S2 injects `readAgentModelSettings` from `launch-read-resolver.ts` and `delegation/service.ts` so core adds no feature import. |
| Session credential becomes an ADR 0072 launch part directly | `LaunchPartContext` lacks `runner`, per-project session handle, and run snapshot; `LaunchPartContribution` lacks `revoke()` and `restrictCrossSessionMessaging`. | S3 extends the launch-part contract and passes a per-project session handle (P5). |
| Top-level fields alone guarantee schema-16 safety | `agentInputSchema` is `.strict()` and `run-decode.ts` does not salvage `agentInputs`. | S5 and S6 use existing `source: 'lifecycle'` fields with no new `purpose` literal (P4). |

### 5. Baseline Squeal Rule-5 selection counts

Measured at `0f5e58dd5` via `squeal status <path> --json` (`.selection.testFiles.length`, split by `project === 'e2e'` vs non-e2e, and `.selection.complete`).

| File | Total | Non-e2e | E2E | Complete |
| --- | ---: | ---: | ---: | --- |
| `packages/contract/src/runs.ts` | 1242 | 1124 | 118 | true |
| `packages/contract/src/delegation.ts` | 1335 | 1287 | 48 | false |
| `packages/contract/src/agent-input.ts` | 1348 | 1300 | 48 | false |
| `packages/cezar/src/runs/task-rights.ts` | 784 | 784 | 0 | false |
| `packages/cezar/src/runs/supervised.ts` | 846 | 728 | 118 | true |
| `packages/cezar/src/runs/run-decode.ts` | 868 | 750 | 118 | true |
| `packages/cezar/src/delegation/execution-identity.ts` | 875 | 757 | 118 | true |
| `packages/cezar/src/delegation/execution-settings.ts` | 608 | 490 | 118 | true |
| `packages/cezar/src/delegation/effort.ts` | 758 | 640 | 118 | true |
| `packages/cezar/src/delegation/provision.ts` | 239 | 121 | 118 | true |
| `packages/cezar/src/delegation/credentials.ts` | 579 | 461 | 118 | true |
| `packages/cezar/src/delegation/transport.ts` | 100 | 100 | 0 | false |
| `packages/cezar/src/delegation/readiness.ts` | 602 | 484 | 118 | true |
| `packages/cezar/src/delegation/questions.ts` | 753 | 635 | 118 | true |
| `packages/cezar/src/delegation/park-notice.ts` | 553 | 435 | 118 | true |
| `packages/cezar/src/delegation/conversations.ts` | 751 | 633 | 118 | true |
| `packages/cezar/src/workflows/question-routing.ts` | 556 | 438 | 118 | true |
| `packages/cezar/src/workflows/completion-policy.ts` | 604 | 486 | 118 | true |
| `packages/cezar/src/workflows/run/worker-questions.ts` | 555 | 437 | 118 | true |
| `packages/cezar/src/workflows/run/completion-gate.ts` | 599 | 481 | 118 | true |
| `packages/cezar/src/workflows/run/family-reconciler.ts` | 546 | 428 | 118 | true |
| `packages/cezar/src/workflows/run/input-delivery.ts` | 593 | 475 | 118 | true |
| `packages/cezar/src/workflows/run/session-events.ts` | 549 | 431 | 118 | true |
| `packages/cezar/src/workflows/run/compose.ts` | 543 | 425 | 118 | true |
| `packages/cezar/src/server/run-relationships.ts` | 297 | 179 | 118 | true |
| `packages/web/src/routes/task-thread/ask-card.tsx` | 170 | 52 | 118 | true |
| `packages/web/src/routes/task-thread/run-relationships.tsx` | 166 | 48 | 118 | true |

### 6. After Squeal Rule-5 selection counts (E5 close-out)

Measured on S7 code commit `9d6c17e0d` (based on `main` `816a47c54`, after S1–S6 merged; S7 close-out adds only docs and comments) via `squeal status <path> --json` (`.selection.testFiles.length`, split by `project === 'e2e'` vs non-e2e, and `.selection.complete`; all 30 rows `complete: true`; each after total includes `121` browser E2E specs vs `118` at `0f5e58dd5`). S7 itself drops `delegation/conversations.ts` by `−51` (`852 -> 801` total, `731 -> 680` non-e2e, measured on `816a47c54` vs `9d6c17e0d`). Across E5 as a whole, non-e2e counts grew mainly because new tests landed across E4/E5 and core launch/credential/readiness modules moved from `delegation/` into the core runtime graph.

| File (`0f5e58dd5` -> `9d6c17e0d`) | Baseline total (`0f5e58dd5`) | Baseline non-e2e | After total (`9d6c17e0d`) | After non-e2e | Non-e2e delta | Complete |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `packages/contract/src/runs.ts` | 1242 | 1124 | 1302 | 1181 | +57 | true |
| `packages/contract/src/delegation.ts` | 1335 | 1287 | 1498 | 1377 | +90 | true |
| `packages/contract/src/agent-input.ts` | 1348 | 1300 | 1510 | 1389 | +89 | true |
| `packages/cezar/src/runs/task-rights.ts` | 784 | 784 | 978 | 857 | +73 | true |
| `packages/cezar/src/runs/supervised.ts` | 846 | 728 | 939 | 818 | +90 | true |
| `packages/cezar/src/runs/run-decode.ts` | 868 | 750 | 892 | 771 | +21 | true |
| `packages/cezar/src/delegation/execution-identity.ts` -> `packages/cezar/src/core/execution-identity.ts` (S2) | 875 | 757 | 893 | 772 | +15 | true |
| `packages/cezar/src/delegation/execution-settings.ts` -> `packages/cezar/src/workflows/run/execution-settings.ts` (S2) | 608 | 490 | 623 | 502 | +12 | true |
| `packages/cezar/src/delegation/effort.ts` -> `packages/cezar/src/core/effort.ts` (S2) | 758 | 640 | 810 | 689 | +49 | true |
| `packages/cezar/src/delegation/provision.ts` | 239 | 121 | 565 | 444 | +323 | true |
| `packages/cezar/src/delegation/credentials.ts` -> `packages/cezar/src/core/session-credentials.ts` (S3) | 579 | 461 | 655 | 534 | +73 | true |
| `packages/cezar/src/delegation/transport.ts` -> `packages/cezar/src/core/session-transport.ts` (S3) | 100 | 100 | 650 | 529 | +429 | true |
| `packages/cezar/src/delegation/readiness.ts` -> `packages/cezar/src/workflows/run/supervisor-readiness.ts` (S4) | 602 | 484 | 802 | 681 | +197 | true |
| `packages/cezar/src/delegation/questions.ts` | 753 | 635 | 802 | 681 | +46 | true |
| `packages/cezar/src/delegation/park-notice.ts` -> `packages/cezar/src/workflows/run/supervisor-notices.ts` (S6) | 553 | 435 | 605 | 484 | +49 | true |
| `packages/cezar/src/delegation/conversations.ts` | 751 | 633 | 801 | 680 | +47 (S7: −51) | true |
| `packages/cezar/src/workflows/question-routing.ts` | 556 | 438 | 611 | 490 | +52 | true |
| `packages/cezar/src/workflows/completion-policy.ts` | 604 | 486 | 615 | 494 | +8 | true |
| `packages/cezar/src/workflows/run/worker-questions.ts` | 555 | 437 | 610 | 489 | +52 | true |
| `packages/cezar/src/workflows/run/completion-gate.ts` | 599 | 481 | 616 | 495 | +14 | true |
| `packages/cezar/src/workflows/run/family-reconciler.ts` | 546 | 428 | 562 | 441 | +13 | true |
| `packages/cezar/src/workflows/run/input-delivery.ts` | 593 | 475 | 610 | 489 | +14 | true |
| `packages/cezar/src/workflows/run/session-events.ts` | 549 | 431 | 565 | 444 | +13 | true |
| `packages/cezar/src/workflows/run/compose.ts` | 543 | 425 | 559 | 438 | +13 | true |
| `packages/cezar/src/server/run-relationships.ts` | 297 | 179 | 304 | 183 | +4 | true |
| `packages/web/src/routes/task-thread/ask-card.tsx` | 170 | 52 | 178 | 57 | +5 | true |
| `packages/web/src/routes/task-thread/run-relationships.tsx` | 166 | 48 | 175 | 54 | +6 | true |
| `packages/cezar/src/core/completion-obligation-registry.ts` | — | — | 872 | 751 | new (S4) | true |
| `packages/cezar/src/delegation/completion-obligations.ts` | — | — | 777 | 656 | new (S4) | true |
| `packages/cezar/src/delegation/conversation-reconciler.ts` | — | — | 553 | 432 | new (S7) | true |

---

## Decisions

### 1. The supervisor relation on `RunRecord`

1. **Field:** Add optional `supervisorRunId: z.uuid().optional()` to `runRecordSchema` and `runSummarySchema` (`packages/contract/src/runs.ts`), salvaged with `.catch(undefined)` in `runs/run-decode.ts`. Absent means the human operator supervises the task.
2. **Where set:** `runs/owned-run-create.ts` writes `supervisorRunId: metadata.supervisorRunId ?? parentId` on every worker created in E5 (beside `delegation` and `workspace`). In E6, `hsq task start` called by an acting task sets `supervisorRunId: caller.runId`.
3. **Saved-run reads (`supervisorIdOf` in `runs/task-rights.ts`):**
   - `delegation?.role === 'invalid'` -> `undefined`.
   - `run.supervisorRunId !== undefined` -> `run.supervisorRunId`.
   - Pre-E5 worker (`delegation.role === 'worker'`) -> `delegation.supervisorRunId ?? delegation.parentRunId`.
   - Pre-E5 root (`delegation.role === 'root'`) or plain task (`delegation === undefined`) -> `undefined` (operator).
4. **Queries and flat family (ADR 0058):**
   - `encodeRunRow` (`runs/run-row.ts:85-105`) keeps `parent_run_id = worker ? worker.parentRunId : null` in E5. E5 writes top-level `supervisorRunId` only as a mirror on workers, so flat-family root queries (`listWorkersOf`, `listFamilyRunIds`, `run_claims.family`) and root-list/recovery predicates stay unchanged. Indexing non-`delegation` supervised rows on `parent_run_id` and defining their root/family semantics across store, claims, recovery, and listings move to E6 (when `hsq task start` first writes non-`delegation` supervised rows).
   - `runs/supervised.ts` adds `supervisedRunsOf(store, supervisorId)` reading the family root's workers (`listWorkersOf`) and filtering by `supervisorIdOf(candidate) === supervisorId`, covering both root and worker supervisors under the flat family. E6 extends `supervisedRunsOf` with non-`delegation` supervised rows alongside the `parent_run_id` index and root/family semantics.
   - `server/run-relationships.ts` and `server/workspace-run-feed.ts` (`relationshipsDigest`) read `supervisorIdOf(run)`. Because `run-relationships.ts:22, 40-47` sets `RunRelationships.supervisorRunId` only when distinct from `parentRunId` (`delegation.ts:588-589`) and builds `titles` from `[parent, supervisor, ...listed]`, S1 deduplicates `titles` and keeps `RunRelationships.supervisorRunId` semantics and `listsWorkers` aligned with cockpit callers (hearsay-tools/squawk#4693, hearsay-tools/squawk#4713).
5. **No `RUN_DATABASE_SCHEMA_VERSION` bump:** Schema stays `16`. Both `runRecordSchema` and `runSummarySchema` are non-strict, so older schema-16 binaries preserve unknown top-level `supervisorRunId` on `RunRecord` via `raw-record.ts` and ignore it in `RunSummary`. Older binaries also parse unnamed `source: 'lifecycle'` `AgentInput` entries cleanly and ignore unknown transcript event types while retaining `projectionIds` (`transcript-facts-fold.ts:102-108`). E5 adds no new `agentInputSchema.purpose` literals or strict fields (P4).

### 2. Pinned launch settings and session credential in core

1. **Pinned launch settings:**
   - Move `delegation/effort.ts` -> `core/effort.ts` (`-1` baseline), `delegation/execution-identity.ts` -> `core/execution-identity.ts` (`-10`), and `delegation/execution-settings.ts` -> `workflows/run/execution-settings.ts` (`-1`).
   - Inject `readModelSettings` into `selectDelegationExecutionSettings` from `launch-read-resolver.ts` (which already holds the `agent-config/models.ts` baseline entry) and from `delegation/service.ts` so core adds zero new `feature:agent-config` imports. Delete the old `delegation/` files with no aliases.
2. **Core session credential and private listener:**
   - Move `delegation/credentials.ts` -> `core/session-credentials.ts` and `delegation/transport.ts` -> `core/session-transport.ts`. Core owns the `127.0.0.1:0` listener (ADR 0046) so headless `hsq run` sessions keep a local listener without a cockpit server. E5 mounts `/api/v1/delegation` on it; E6 mounts the unified task API on it.
3. **Extended launch-part contract replacing `RunManager.setDelegationProvisioner` (ADR 0072, P5):**
   - `LaunchPartDefinition` is process-global while `CredentialRegistry`, the loopback listener URL, and `RunStore` are per-project. Extend `LaunchPartContext` with:
     - optional `runner` and `projectId`,
     - an optional per-project session handle (`url`, `issueCredential(projectId, runId, generation)`, `revokeCredential(runId, generation)`, `registerSessionSecret(token)` — covering `delegation/provision.ts:177`),
     - a read-only `run` snapshot (`id`, `supervisorRunId`, `runner`, `allowWorkers`, `allowMessaging`, `hasSupervisedTasks`, `delegationRole`, plus the delegation prompt/gating facts needed until E6: `hasOpenCompletionRequests`, `hasReceipts`, `workspace`, `maySpawn`, `supervisedByFamilyRecord` — covering `delegation/provision.ts:47-55, 94-107`), and
     - a narrow optional `ensureRootDelegation()` callback for legacy `rootDelegation()` commit before token issuance (`delegation/provision.ts:109`) until E6 removes it.
   - Extend `LaunchPartContribution` with optional `revoke?: () => void` and `restrictCrossSessionMessaging?: boolean`. `ResolvedLaunchParts` exposes `restrictCrossSessionMessaging: boolean` and `revokeAll(): void`.
   - Register core launch part `core:session-credential` (`order: 1`, chosen below `10` to keep the shipped prompt order of ADR 0072 parts) in `built-in-launch-parts.ts`: when credentials are needed (worker, `allowWorkers`, `allowMessaging`, `hasOpenCompletionRequests`, or `hasReceipts`), commit legacy root delegation if present, issue and redact the session token, set `DELEGATION_URL` + `DELEGATION_TOKEN` env entries, set `restrictCrossSessionMessaging: true`, and return `revoke`; otherwise set URL-only `DELEGATION_URL` with `restrictCrossSessionMessaging: true`.
   - Convert `delegation/provision.ts` to feature launch part `delegation:instructions` (`order: 5`, chosen below `10` to keep the shipped prompt order of ADR 0072 parts) for worker and root instructions while mounting `/api/v1/delegation` on the core listener.
   - Because `resolveLaunchParts` (`launch-registry.ts:95-99`) is async, resolves parts in order and skips throwing parts, a part can issue a token while a later part is still pending. Today `launch-context.ts` installs the delegation revoker synchronously, before `session-events.ts` awaits the launch parts. Keep that early registration: before it awaits any part, `session-events.ts` installs a mutable launch cleanup owner on `state.liveSession`, and `resolveLaunchParts` registers each `revoke` with that owner as soon as its part returns. Mid-launch cancellation (`run-cancel.ts:64`), `launchStale`, `toolsError`, terminal status transitions (`family-reconciler.ts:61`) and session close all call the owner, which revokes every token issued so far. A `revoke` registered after the owner has run is called at once. `ResolvedLaunchParts.revokeAll` calls the same owner. A test stops the task while a later launch part is still pending and proves that the earlier token is revoked. Remove `setDelegationProvisioner` (`-4` baseline).

### 3. Question routing on the supervisor relation (P1–P4)

Per P1 (Option A), P2 (Option 1), P3 (Option 1), and P4 (Option 1):

1. **Raise:** Asking task records `ask.requested` + `HumanWaitEntry` and parks. `workflows/question-routing.ts` (zero `delegation/` imports) checks `supervisorId = supervisorIdOf(task)` and removes `SUPERVISOR_IS_WORKER` so worker-supervised sub-workers can ask their supervisor:
   - Asking task stopped or stopping -> close ask (`worker-stopped`).
   - Supervisor unreadable -> queue `undelivered-question` answer on asking task (existing `purpose: 'undelivered-question'`).
   - Supervisor missing, terminal, stopping, finishing, destroyed, or history deletion pending -> close ask (`parent-stopped`).
   - Supervisor inbox full (`undelivered >= 32`) -> queue `undelivered-question` answer (or close if fallback ask or budget spent).
   - Otherwise -> enqueue an existing schema-16 `source: 'lifecycle'` `AgentInput` on `supervisorId` with deterministic `id = uuidFrom('supervisor-question:' + taskId + ':' + askSeq)`, `parentRunId: supervisorId`, no `conversation`, and no new `purpose`. Its text names the asking task ID, `askSeq`, questions/options, and `hsq worker answer <worker-id> --ask <askSeq> '<answer>'`. Append `supervisor-question-notified:<askSeq>` projection and wake `supervisorId` via `deliverInboxInput` (dropping the `!run?.delegation` gate at `input-delivery.ts:384`).
   - If the supervisor is parked on its own `via: 'native-ask'` human wait, `wake-ledger.ts:89` holds incoming `source: 'lifecycle'` notices until that ask resolves.
2. **Answer:** Core `RunManager.answerPendingQuestion(taskId, { text, source, askSeq?, answerInputId? })` serves all callers. The answer binds to one question: when `askSeq` is given and the task's open `pendingAsk.seq` differs (the question was answered, closed or superseded, and a new one may be open), the operation refuses with `stale_question` and delivers nothing. A retry with the same `answerInputId` stays tied to the same `askSeq`. The supervisor route always sends `askSeq`; the operator paths send the `askSeq` of the card they answered.
   - Human operator via `POST /runs/:id/messages` and `POST /runs/:id/continue` (P2 Option 1; removes `ROUTED_QUESTION_REFUSAL` and `continuation-admission.ts:343-347` refusal).
   - Task supervisor in E5 via private-listener `POST /:workerId/answer` / `hsq worker answer` (P3 Option 1). The route mounts on `delegation/routes.ts` (loopback `Host`/`Origin`/`Sec-Fetch-Site`, 43-char Bearer token via `CredentialRegistry`, `withProjectAdmission`), but uses its own supervisor-relation check (`supervisorIdOf(target) === caller.runId`, active supervisor, not `historyDeleting`) instead of `authorizeWorker(..., 'steer')` (`delegation/policy.ts:60-62`). It stays allowed during Finish pending, requires no `allowMessaging`, and needs no new entry in `workerOperationSchema` (`packages/contract/src/delegation.ts:14`). The request body requires `askSeq` (`hsq worker answer <worker-id> --ask <askSeq> '<answer>'`), so a late supervisor answer to question N never answers question N+1 (replaces the request-ID binding of `delegation/questions.ts` `answersQuestion`).
   - Task supervisor in E6 via `POST /runs/:id/messages` / `hsq task send`.
   - Delivery uses `wire.sendMessage` (live session) or scheduler `continueRun` (sessionless), records `human-input-delivered` with `source: 'parent' | 'user' | 'cezar'`, resolves `HumanWaitEntry`, and retires the supervisor's unread notice by deterministic ID.
3. **Lifecycle cleanup and fallback asks:**
   - Generalize `closeRoutedQuestions` (`worker-questions.ts:392-394`, called from `family-reconciler.ts:282, 291` and `run-recovery.ts:264, 270`) and `pendingRoutedAnswer` (`input-delivery.ts:415`) from `role === 'root'` / `role === 'worker'` to any supervisor/supervised task (`supervisorIdOf`).
   - Because `store.lifecycle` `run.deleted` (`runs/lifecycle.ts:69`) fires `{ runId }` after the row is gone, retire a deleted asker's unread supervisor notice by reading `supervisorIdOf(task)` and `pendingAsk.seq` before deletion (or tracking active notice IDs in memory).
   - `askParentForWorker` opens the same pending ask + supervisor notice; supervisor steering, answer, human Continue, or clean close supersedes it, retiring the unread notice by ID and closing the ask (`superseded`).
   - Leave zero `projectConversationEvents` calls inside `worker-questions.ts` (`closeRoutedQuestions`, `supersedeWorkerFallback`) so S6 can remove `worker-questions.ts -> delegation/conversations.ts`.
4. **Saved pre-E5 routed asks:**
   - Tasks whose transcript already holds `worker-question-routed` (`ask.routedMessageId !== undefined`) keep accepting legacy `message reply --request-id <routedMessageId>` (delegated to `answerPendingQuestion` while recording legacy `RequestOutcome`).
   - If a pre-E5 `message reply` was already queued in `worker.agentInputs` before upgrade, `pendingAnswer` keeps matching `input.conversation?.kind === 'reply' && input.conversation.requestId === ask.routedMessageId` (contract fields only, zero `delegation/` imports) so recovery delivers it through the answer seam, including `via: 'native-ask'` (`wake-ledger.ts:89`).
   - If an operator answers a pre-E5 routed ask directly (P2 Option 1), `delegation/` closes the matching legacy `RequestOutcome` in `root.delegation.conversation` (and `conversations:open-requests` ignores any legacy `question` request whose asking task no longer has that open `pendingAsk`) so `cezar_done` is never left blocked.
5. **Cockpit (`ask-card.tsx` and `decision-zone.tsx`):**
   - Remove `RoutedAsk` from `ask-card.tsx` and remove the `routedToParent` fold carve-out in `decision-zone.tsx:170`.
   - Render the standard interactive `AskCard` on the supervised task's own page (and in the triage drawer for hearsay-tools/squawk#4714) with a `"Supervisor notified"` badge when supervised.
   - Add a `readOnly?: boolean` mode on `AskCard` that renders the ask without answer controls so open cockpit slice hearsay-tools/squawk#4713 keeps embedded supervised-task transcripts read-only inside the supervisor's Activity tab. `run-relationships.tsx` and `activity-tab.tsx` stay untouched.

### 4. Done gate and `CompletionObligationRegistry`

1. Move `delegation/readiness.ts` and `workerRevision` (`delegation/results.ts:20-21`, updated to prefer top-level `run.executionRevision` over `delegation.executionRevision`, falling back to `0`) to core `workflows/run/supervisor-readiness.ts` (`-1` baseline).
2. Generalize `holdsCompletionGate` (`runs/supervised.ts:35-37`), `delegationFinishBlockedReason` (`completion-gate.ts:73`, which checks `receiptsOf(parent).length === 0`), and `parentCompletionBlockers` (`completion-gate.ts:38`, which requires `family`) so they admit any task with `supervisedRunsOf(store, runId).length > 0`. Core done gate checks: (a) open `pendingAsk` on any live task in `supervisedRunsOf(store, runId)`, (b) live supervised tasks (`!isTerminalStatus` or `!isTaskExecutionEnded`), and (c) settled supervised tasks whose latest `executionRevision` is absent from `workerAcknowledgements` (E2) and legacy `delegation.results`.
3. Add `core/completion-obligation-registry.ts` (register-then-seal, **14th** registry sealed in `boot.ts`, exposed on `SquawkPluginApi.registerCompletionObligation`), covering all five core reader sites (`completion-policy.ts`, `completion-gate.ts:65`, `run-finish.ts:311`, `turn-settler.ts:257, 269, 371`, and `turn-settler.ts:418-419`):
   ```ts
   export interface CompletionObligationContext {
     readonly runId: string;
     readonly run: RunRecord;
     readonly store: RunStore;
     readonly humanFinish: boolean;
     readonly incomingRefused: boolean;
     readonly sentRefused: boolean;
   }
   export interface CompletionObligationBlocker {
     readonly code: DoneErrorCode;
     readonly message: string;
     readonly oncePerCycle?: boolean;
     readonly registerAutoWait?: () => void;
   }
   export interface CompletionObligationDefinition {
     readonly id: string;
     readonly bypassOnHumanFinish?: boolean;
     evaluate(ctx: CompletionObligationContext): CompletionObligationBlocker | undefined;
     hasFinishablePending?(store: RunStore, runId: string): boolean;
     noWaitNudge?(ctx: { readonly runId: string; readonly run: RunRecord; readonly store: RunStore }): string | undefined;
     monitorsLiveObligation?(run: RunRecord): boolean;
   }
   ```
4. `delegation/completion-obligations.ts` registers `conversations:open-requests` (`bypassOnHumanFinish: true`), moving `openCompletionRequests`, `sentRequestInstructions`, and `incomingRequestInstructions` out of `workflows/completion-policy.ts` (`-1` baseline) and updating `delegation/provision.ts:15` to import `openCompletionRequests` from `delegation/completion-obligations.ts`.

### 5. Park and hold notices on the relation

1. Move `delegation/park-notice.ts` -> `workflows/run/supervisor-notices.ts` (`-1` baseline).
2. Enqueue existing schema-16 `source: 'lifecycle'` `AgentInput` entries directly on `supervisorIdOf(task)` using deterministic `parkNoticeId(taskId, waitId)` and `holdNoticeId(taskId, waitId)` (no conversation ledger writes, no new `purpose`, P4). Check `undelivered < 32` (`INBOX_LIMIT`); record `park-notice-sent:<waitId>`, `hold-notice-sent:<waitId>`, and `park-notice-skipped:<waitId>` projections on the supervised task.
3. Deduplicate notices without `delegation/conversations.ts` (replacing `parkNoticeTarget`'s `conversations.findMessage` check at `worker-questions.ts:250-260`): check `eventLog.hasProjection` AND inspect `supervisor.agentInputs` for the deterministic `parkNoticeId` / `holdNoticeId` (covering a crash between inbox enqueue and projection append).
4. Add optional `awaitsTask?(wait: Wait, taskId: string, store: RunLookup): boolean` on `WaitKindRegistration` (`workflows/run/wait-kind-registry.ts`) so `delegation/request-wait-kind.ts` supports request-wait park notices (`worker-park-notice.test.ts:169`) without core importing `delegation/`.
5. Emit a lightweight `supervisor-contact` event when `delegation/service.ts` sends a message from a supervised task to its supervisor so core suppresses duplicate park notices without reading `delegation/conversations.ts` (survives compaction per `worker-park-notice.test.ts:145`).

### 6. Baseline removals and conversation reconciliation (P6)

At `72b9d909a` (after E4 S1 merged), `layer-import.baseline.json` has `44` entries (`27` `delegation/`, `0` `worker-scope/`). E4 S2 removes `3` (`scratch-cleanup.ts`), leaving `41` total and `24` `delegation/` entries for E5:

| Target in `packages/cezar/src/delegation/` | Count | Importing core files | Slice |
| --- | ---: | --- | --- |
| `execution-identity.ts` | 10 | `continuation-admission.ts`, `run.ts`, `compose.ts`, `continuation-acceptance.ts`, `continuation-session.ts`, `launch-context.ts`, `launch-read-resolver.ts`, `queued-revival.ts`, `step-session.ts`, `types.ts` | S2 |
| `execution-settings.ts` | 1 | `run.ts` | S2 |
| `effort.ts` | 1 | `launch-read-resolver.ts` | S2 |
| `provision.ts` | 4 | `run.ts`, `compose.ts`, `launch-context.ts`, `types.ts` | S3 |
| `readiness.ts` | 1 | `completion-gate.ts` | S4 |
| `questions.ts` | 2 | `question-routing.ts`, `worker-questions.ts` | S5 |
| `park-notice.ts` | 1 | `worker-questions.ts` | S6 |
| `conversations.ts` | 4 | `completion-policy.ts` (S4), `question-routing.ts` (S5), `worker-questions.ts` (S6), `family-reconciler.ts` (S7) | S4–S7 |
| **Total E5 removals** | **24** | `41 -> 17` total; `24 -> 0` `delegation/` | **S2–S7** |

In S7 (P6, amended 2026-12-04), core defines one per-project `FamilyReconcileParticipant` on `RunManager` / `FamilyReconciler` (core types only, zero `delegation/` imports; a second attach throws; `unregister` is idempotent) with two methods: `beforeFamilyPass(family, ctx)` — invoked inside `reconcileFamilyPass` inside `withReadCache` after the recovery filter and before `retireSettledQuestions` and `reconcileWorkerEntries` — and `familiesAwaiting(runId)` — invoked by `FamilyReconciler`'s existing `onDelegationRun`, `onExecutionEnded`, and `onRunDeleted` paths with every guard (`recoveringRun`, `delegation-destroy-progress` skip, and `onExecutionEnded` `reconciled` dedupe) intact. With no participant attached, `beforeFamilyPass` is a no-op and `familiesAwaiting` returns `[]`. `delegation/conversation-reconciler.ts` implements the participant (`reconcileConversationState`, `commitConversation`, `projectConversationEvents`, per-root request-deadline timers with `.unref?.()` and bounded 1 s checkpoint retry, and `familiesAwaiting = rootsAwaitingPeer`), attaches from `DelegationController.attachProject`, removes `'request-deadline'` from core `LIVENESS_BOUNDS`, and subscribes to `store.lifecycle` only to clear timers on `store.closed` (in addition to `detach`). This removes the final `delegation/` baseline entry (`18 -> 17` total, `1 -> 0` `delegation/`). E6 S5 moves `conversation-reconciler.ts` into `features/conversations/` and registers it through a `SquawkPluginApi` seam.

*Amendment (2026-12-04, planner-approved):* Replaced the pure `store.lifecycle` subscriber design with one core `FamilyReconcileParticipant` (Amended Option 1) because: (1) conversation reconciliation must run synchronously inside `reconcileFamilyPass`'s `withReadCache` boundary before `retireSettledQuestions` and `reconcileWorkerEntries` so conversation outcomes commit before `request`-wait evaluation; (2) a pure `store.lifecycle` subscriber cannot see `recoveringRun`, would bypass the `delegation-destroy-progress` skip, and would break the `onExecutionEnded` `reconciled` dedupe (reconciling a live peer root twice instead of letting failed checkpoints retry on their timer); and (3) `onRunDeleted` and restart recovery of unprojected messages and overdue deadlines need the participant wired directly into `FamilyReconciler` while degrading to a no-op when detached.

### 7. Reversibility and Squeal Rule-5 reporting

Every E5 slice is **Internal** or **Extends** (`RUN_DATABASE_SCHEMA_VERSION` stays `16`; no one-way door under P4 Option 1):

| Slice | Size | Tier | Breaking | Rollback |
| --- | --- | --- | --- | --- |
| S1 (`supervisorRunId` record & readers) | Small-medium | **Extends** | No | `git revert`; schema stays `16`, older binaries preserve unknown top-level field via `raw-record.ts`. |
| S2 (Core launch settings) | Small-medium | **Internal** | No | `git revert`; pure module moves + DI. |
| S3 (Core credentials + launch part) | Medium | **Extends** | No | `git revert`; additive optional launch-part fields, no disk format change. |
| S4 (Done gate + obligation registry) | Medium | **Extends** | No | `git revert`; additive 14th sealed registry, no disk format change. |
| S5 (Relation question routing + card) | Large | **Extends** | **Yes** (`!`) | `git revert`; in-flight `source: 'lifecycle'` notices remain valid schema-16 inputs (P4). |
| S6 (Relation park/hold notices) | Small-medium | **Extends** | No | `git revert`; uses existing schema-16 `source: 'lifecycle'` fields (P4). |
| S7 (Conversation reconciler participant & close-out) | Small-medium | **Internal** | No | `git revert`; removes final `delegation/` baseline entry. |

Each slice PR reports before/after Squeal Rule-5 selection counts against Evidence §5, and S7 records the final delta table here and in [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md):

```bash
squeal status <path> --json | node -e '
const fs = require("node:fs");
const j = JSON.parse(fs.readFileSync(0, "utf8"));
const list = j.selection?.testFiles ?? [];
const e2e = list.filter((x) => x.project === "e2e").length;
console.log({ total: list.length, non_e2e: list.length - e2e, e2e, complete: j.selection?.complete });
'
```

---

## Product decisions

Recorded on 2026-12-03:

- **P1 — Question routing without the ledger vs ledger in core (2026-12-03): Option A.** Keep supervised task questions as ordinary pending asks on the asking task and send `source: 'lifecycle'` inbox notices to `supervisorRunId` with no conversation ledger writes.
  *Reason:* Unblocks moving `features/conversations/` out of core in E6, fixes sub-worker questions (`SUPERVISOR_IS_WORKER`), and matches cockpit hearsay-tools/squawk#4693.
  *Why not Option B (keep conversation ledger in core):* Keeps ledger compaction, archive, and dual-state reconciliation in core permanently and leaves sub-worker questions broken unless the ledger moves off the family root.
- **P2 — Operator answering a supervised task's pending ask in the cockpit (2026-12-03): Option 1.** Render the standard answer card on the task's own page so the operator can answer directly (retiring the unread supervisor notice), with a `"Supervisor notified"` badge, and keep a `readOnly` mode on `AskCard` for embedded supervised-task transcripts in Activity (hearsay-tools/squawk#4713).
  *Reason:* Matches `ask-card.tsx:238-239` (hearsay-tools/squawk#4711) and eliminates stranded asks when a supervisor stalls.
  *Why not Option 2 (read-only card by default with an "Answer as operator" unlock):* Adds an extra unlock step when the operator already owns every task and acts directly on its page.
  *Why not Option 3 (keep blocking human answers while the supervisor is live):* Leaves asks stranded when a supervisor hangs and keeps the `RoutedAsk` dual UX indefinitely.
- **P3 — How a task supervisor answers during E5 before E6 (2026-12-03): Option 1.** Add private-listener `POST /:workerId/answer` (`hsq worker answer`) calling core `answerPendingQuestion` with its own supervisor-relation auth check, and keep `message reply` for pre-E5 saved routed asks.
  *Reason:* Keeps question answers distinct from steering without pulling E6 task-API credential unification into E5.
  *Why not Option 2 (overload `worker steer` to answer open asks):* Conflates steering with question answers and conflicts with Finish pending, where steering is refused while answering stays required.
  *Why not Option 3 (mount `POST /runs/:id/messages` on the private listener early in E5):* Pulls E6 task-API authentication and scope changes into E5.
- **P4 — `agentInputs` notice encoding on schema 16 (2026-12-03): Option 1.** Use existing schema-16 `source: 'lifecycle'` fields with deterministic UUIDv5 IDs and transcript projections, adding no new `purpose` literal.
  *Reason:* `wake-ledger.ts:77` already wakes on unnamed lifecycle inputs without charging the automatic-wake budget, keeping schema 16 downgrade-safe.
  *Why not Option 2 (new `purpose` literals with per-entry salvage or a schema bump to 17):* Turns S5 into a one-way door because `.strict()` `agentInputSchema` on older schema-16 binaries would evict rows carrying an unknown `purpose`.
- **P5 — Extending `LaunchPartContribution` vs a separate core credential helper (2026-12-03): Option 1.** Extend `LaunchPartContext` and `LaunchPartContribution` (`revoke`, `restrictCrossSessionMessaging`) so `core:session-credential` runs as a launch part (`order: 10`).
  *Reason:* Matches master Decision 3 (session credential as an ADR 0072 launch part) and unifies session setup and revocation in one mechanism.
  *Why not Option 2 (keep `LaunchPartContribution` to `{ env?, prompt? }` and issue credentials directly in `session-events.ts`):* Leaves a parallel core credential path outside ADR 0072 and splits launch revocation across two mechanisms.
- **P6 — Decoupling `family-reconciler.ts -> delegation/conversations.ts` in E5 vs E6 (2026-12-03, amended 2026-12-04): Option 1 (amended).** Move conversation reconciliation and per-root request-deadline timers into `delegation/conversation-reconciler.ts` behind a per-project core `FamilyReconcileParticipant` on `RunManager` / `FamilyReconciler` (attached in `DelegationController.attachProject`, with `store.lifecycle` clearing timers on `store.closed`) in S7, leaving `0` `delegation/` baseline entries. E6 S5 owns moving `conversation-reconciler.ts` into `features/conversations/` and registering it through a `SquawkPluginApi` seam.
  *Reason:* Completes the master plan's removal of `conversations.ts` from core in E5 and hands E6 a zero-`delegation/` core while preserving `reconcileFamilyPass` ordering, `recoveringRun` / `delegation-destroy-progress` guards, and `onExecutionEnded` dedupe (see Decisions §6 amendment, 2026-12-04).
  *Why not Option 2 (leave that one baseline entry for E6):* Leaves E5 short of zero `delegation/` core imports and defers reconciliation decoupling work into E6.

---

## Case tables

### 1. Both ends (questions, notices, and supervision across every state)

#### 1a. Asking task state (while supervisor is a live task)

| Asking task state | Question & pending ask | Supervisor notice & answer | Park / hold notice |
| --- | --- | --- | --- |
| **queued** | No new ask. Recovered ask routes to `supervisorRunId` during recovery. | Answer to recovered ask attaches to pending continuation. | None (`parkedByTurn` false). |
| **running** | Native ask or `cezar_ask` records `ask.requested` + `HumanWaitEntry`, parks task (`waiting`), and notifies `supervisorRunId` once. | `answerPendingQuestion` delivers via `wire.sendMessage`, appends `human-input-delivered`, resolves wait, resumes task. | None. |
| **waiting** | Parked on ask (live or idle-closed). Second idle turn without wait/done raises fallback ask (`Worker idle`). | Deterministic ID + projection prevents duplicate notice. Sessionless answer reopens via scheduler `continueRun`. Steering/Continue supersedes fallback ask. | Parked without ask + matching supervisor wait: one `parkNoticeId`. Usage-limit/provider hold: one `holdNoticeId`. |
| **Finish pending** | Family root has `finishRequestedAt`: `executionBlockedByRootFinish` blocks new turns on the asking task; open ask closes (`parent-stopped`) when finishing supervisor settles. | Supervisor cannot steer; `POST /:workerId/answer` stays allowed and answering open ask is still required before Finish passes done gate. | Suppressed. |
| **stopping** | Closes ask (`worker-stopped`), withdraws Squawk human waits, retires unread notice/answer. | `answerPendingQuestion` refuses (`incompatible_state`). | Suppressed. |
| **review** | Terminal; open ask closes (`worker-stopped`). | `answerPendingQuestion` refuses; supervisor must resume for new work. | None. |
| **done** | Terminal; open ask closes (`worker-stopped`). | `answerPendingQuestion` refuses. | None. |
| **failed** | Terminal; open ask closes (`worker-stopped`). (Usage-limit hold is `waiting`, not `failed`.) | `answerPendingQuestion` refuses. | None. |
| **cancelled** | Terminal; open ask closes (`worker-stopped`). | `answerPendingQuestion` refuses. | None. |
| **deleted** | Row gone; pre-delete cleanup (or in-memory notice index) retires unread supervisor notice (`run.deleted` carries `{ runId }` only); `onRunDeleted` reconciles waits. | `answerPendingQuestion` returns not found / denied. Done gate clears deleted worker only if retained result has `settled && cleanup === 'complete'`. | None. |
| **history deletion pending** | Blocks turns/wakes/routing; open ask closes (`worker-stopped`). | `answerPendingQuestion` refuses (`incompatible_state`). | Suppressed. |
| **restart** | Recovery runs `routeSupervisorQuestions`, wait reconcile, then `noticeParkedTasks`. Lost notices post once; pre-E5 `worker-question-routed` asks still accept `message reply` and pre-upgrade queued replies. | Accepted pre-crash answers still deliver on recovery (including `via: 'native-ask'`). | Lost park/hold notice posts once; committed notice does not duplicate (projection + `supervisor.agentInputs` dedup). |
| **other process owns it** | `store.claims.writeRefusal(taskId)` blocks routing, close, and mutation. | Refused with `RunWriteRefusedError` (`409`). | Not sent. |
| **unreadable record** | `isUnreadable(taskId)` skipped safely during recovery. | Refused; done gate treats unreadable supervised task as `outstanding`. | None. |

#### 1b. Supervisor state (while asking task is live with an open ask, or parked)

| Supervisor state | Question routing & inbox notice | Done gate | Park / hold notice |
| --- | --- | --- | --- |
| **queued** | Enqueues `source: 'lifecycle'` notice if undelivered `< 32`; delivered when session opens. | Not at `cezar_done`. | Enqueued if matching wait exists. |
| **running** | Enqueues notice and wakes/steers via `deliverInboxInput`. | `cezar_done` refuses (`worker_questions`) while any supervised ask is open. | Enqueued and delivered; closes no wait. |
| **waiting** | Enqueues notice and wakes parked supervisor (live or scheduler continuation) without closing waits or charging budget; if supervisor is parked on its own `via: 'native-ask'` human wait, notice waits until that ask is answered (`wake-ledger.ts:89`). | Human Finish blocked while any supervised ask is open. | Enqueued and wakes if matching wait exists; closes no wait. |
| **Finish pending** | New ask closes (`parent-stopped`); existing open ask keeps blocking `delegationFinishBlockedReason` and remains answerable via `POST /:workerId/answer`. | Human Finish keeps core worker/ask guarantees; bypasses `bypassOnHumanFinish` feature obligations. | Suppressed. |
| **stopping** | Closes asking task's ask (`parent-stopped`) and retires unread notices. | Supervisor stopping; no gate. | Suppressed. |
| **review** | Closes asking task's ask (`parent-stopped`). | Settled. | Suppressed. |
| **done** | Closes asking task's ask (`parent-stopped`). | Settled. | Suppressed. |
| **failed** | Closes asking task's ask (`parent-stopped`). Root-supervised workers keep running non-ask work (hearsay-tools/squawk#3337); worker-supervised sub-workers cancel (`run-recovery.ts:257-259`). | Settled. | Suppressed. |
| **cancelled** | Closes asking task's ask (`parent-stopped`). | Settled. | Suppressed. |
| **deleted** | Missing (not unreadable): closes asking task's ask (`parent-stopped`). | N/A. | Suppressed. |
| **history deletion pending** | Closes asking task's ask (`parent-stopped`). | Execution blocked. | Suppressed. |
| **restart** | Recovery replays awaiting-read notices, re-arms `owesWake`, and closes asks whose supervisor settled pre-crash. | Recovery re-evaluates done gate before settling. | Posts lost notice once without duplicating. |
| **other process owns it** | `writeRefusal(supervisorId)` refuses write; ask stays un-notified for owner/retry (never falsely closed). | Checked by owner only. | Not sent. |
| **unreadable record** | Queues `undelivered-question` answer on asking task (charged once; closes `undeliverable` if fallback ask or budget spent). | N/A. | Suppressed. |
| **the operator (`supervisorRunId` absent)** | No supervisor notice. Pending ask surfaces directly in cockpit Question tab / `AskCard` (`Needs you`). Operator answers or stops task. | Human Finish blocked only by task's own pending ask if it has supervised tasks (`completion-gate.ts:74`). | None; cockpit shows waiting/hold state to operator. |

### 2. Transitions out (`RUN_STATES` / `RUN_EXITS`)

| From | Exit | To | Trigger & E5 supervisor interaction |
| --- | --- | --- | --- |
| `queued` | `start` | `running` | Launch parts issue core session credential (`core:session-credential`) and instructions (`delegation:instructions`). |
| `queued` | `park-for-wake` | `waiting` | Owed wake with no live session prepares scheduler continuation (`run-exits.ts:179`). |
| `queued` | `cancel` / `stop-worker` | `cancelled` | Human Stop, supervisor stop/destroy, or settled worker-supervisor cascade. Closes recovered asks (`worker-stopped`); revokes credentials. |
| `queued` | `fail-start` / `fail-crash` | `failed` | Setup, worktree, removed runner, or unrecoverable workflow failure. Closes recovered asks (`worker-stopped`). |
| `running` | `park` / `park-release` | `waiting` | Turn ends on waits, pending ask (`routeSupervisorQuestion`), non-ask park (`noticeParkedTask`), or user-held completion refusal. |
| `running` | `park-closing-wakes` | `waiting` | Session closed holding owed wakes/refusal (`parkReason: 'closing-wakes'`, no park notice). |
| `running` | `hold-failure` | `waiting` | Usage-limit or provider-error hold (`parkReason: 'hold'`, `run-exits.ts:183`); sends one `holdNoticeId` notice to waiting supervisor. |
| `running` | `requeue` | `queued` | Multi-step remainder queued, or continuation held for root Finish. |
| `running` | `succeed-review` / `succeed` | `review` / `done` | Passes core done gate + all registered `CompletionObligationDefinition`s (human Finish skips `bypassOnHumanFinish`). Revokes credential; closes supervised asks (`parent-stopped`). |
| `running` | `fail` / `fail-interrupted` / `cancel` / `stop-worker` | `failed` / `cancelled` | Fault, tool error, wake cap, or Stop/destroy. Retires queued `completion-refusal`, revokes credential, closes own (`worker-stopped`) and supervised (`parent-stopped`) asks. |
| `waiting` | `resume` | `running` | Human answer, supervisor answer (`answerPendingQuestion`), admitted wake, or runner activity. Answering retires unread supervisor notice. |
| `waiting` | `park-for-wake` / `hold-failure` | `waiting` | Sessionless wake prepares continuation, or continuation hits usage-limit/provider-error hold (sends `holdNoticeId`). |
| `waiting` | `continue-now` / `continue-line` | `running` / `queued` | Human Continue (resets automatic-wake budget), supervisor `worker resume`, or scheduler wake/answer continuation. |
| `waiting` | `succeed-review` / `succeed` / `succeed-root-review` / `succeed-root` | `review` / `done` | Human Finish on waiting task (core guarantees kept; `bypassOnHumanFinish` skipped) or deferred done passing gate. |
| `waiting` | `fail` / `withdraw-hold` / `cancel` / `cancel-root` / `stop-worker` | `failed` / `cancelled` | Unrecoverable continuation, withdrawn hold, wake cap, Stop/destroy, or settled worker-supervisor cascade. |
| `review` / `done` / `failed` / `cancelled` | `continue-now` / `continue-line` | `running` / `queued` | Human Continue or supervisor `worker resume` (bumps `executionRevision`, invalidating prior `workerAcknowledgements`). |
| `review` | `accept-review` / `draft-pr` | `done` | Human Finish / Accept at review gate or draft PR publication (human-only). |

**Human-only rules preserved:** review acceptance (`review -> done`), bypassing `bypassOnHumanFinish` obligations on Finish, and resetting `automaticWakes` (`40`) remain human-only.

### 3. Resume cases

| Case | State before resume | Expected E5 behavior |
| --- | --- | --- |
| **1. Queued continuation across restart** | `status: 'queued'`, pending synthetic continuation step, `continuationMessage` checkpointed (with `supervisorRunId`, pinned identity, or `answerInputId`). | `queued-revival.ts` reads core `execution-identity.ts`, marks `restarted: true`, revives with pinned runner/account/model/effort, issues fresh `core:session-credential`, and delivers opening input once. |
| **2. Continuation with no session** | Asking task parked/settled/idle-closed with no live session, or failed before first `sessionId`. | `answerPendingQuestion` (or Continue / `worker resume`) queues fresh-session `continueRun` with handoff/context prefix, commits `human-input-delivered`, and resolves `HumanWaitEntry`. |
| **3. Mixed-runner workflow step** | Step 1 uses runner A, step 2 uses runner B with per-step pinned identity. | Core `execution-identity.ts` / `execution-settings.ts` resolve per-step bindings; `core:session-credential` receives step `runner` so `nativeSubagents` and restrictions match; hold notices report held step settings (`worker-park-notice.test.ts:105-132`). |
| **4. Multi-step workflow resumed mid-way** | Paused at step 1 of N on a pending ask or incomplete step. | `answerPendingQuestion` resumes step 1 without skipping steps 2..N; step 1 `cezar_done` queues step 2 (`workflowCursor: start`) and settles only after step N. |
| **5. Human Continue racing an automatic one** | Scheduler wake/answer continuation or usage-limit auto-resume races human Continue/answer. | First synchronous `ContinuationAcceptance` commit wins; loser sees changed status or cleared `pendingAsk` and refuses cleanly without double session or duplicate delivery. Direct operator answer retires unread supervisor notice idempotently (and closes legacy `RequestOutcome` for pre-E5 routed asks). |
| **6. Crash between ask and notice/answer** | Crash after `ask.requested` before `supervisor.agentInputs` commit, or after answer commit before read. | Recovery posts missing `questionNoticeId` once, replays awaiting-read inputs, and reopens sessionless asking task to deliver accepted pre-crash answer (including pre-upgrade `message reply` entries). |

---

## Plan

**Start gate:** E5 implementation starts after **E4 S5** (hearsay-tools/squawk#4765) merges.

Seven sequential slices. Readers land before writers (S1 lands the `supervisorRunId` readers alongside the additive worker mirror before S3–S6 rely on them; schema-16 `source: 'lifecycle'` input readers already exist on `main` before S5–S6 write notices). Every slice lands alone, keeps `main` usable at shipped defaults, and shrinks `layer-import.baseline.json` (`41 -> 17` total; `24 -> 0` `delegation/`).

### S1 (hearsay-tools/squawk#4775) — Top-level `supervisorRunId` on `RunRecord`, `RunSummary`, and readers

- **Size:** Small-medium.
- **Reversibility tier:** **Extends** (schema stays `16`; additive optional field).
- **Breaking:** No.
- **What:** Implement Decisions §1. Add optional `supervisorRunId: z.uuid().optional()` to `runRecordSchema` and `runSummarySchema`, salvaged with `.catch(undefined)` in `runs/run-decode.ts`. Update `supervisorIdOf` to prefer top-level `supervisorRunId` over `delegation`. Add `supervisedRunsOf(store, supervisorId)` reading flat-family workers (`listWorkersOf`) filtered by `supervisorIdOf(candidate) === supervisorId` (covering root and worker supervisors; non-`delegation` `parent_run_id` indexing and root/family semantics move to E6, so `encodeRunRow` keeps `parent_run_id = worker ? worker.parentRunId : null` in E5). Mirror `supervisorRunId` on new workers in `runs/owned-run-create.ts`. Update `server/run-relationships.ts` and `relationshipsDigest` to read `supervisorIdOf`, deduplicate `titles`, and preserve `RunRelationships.supervisorRunId` and `listsWorkers` for cockpit callers.
- **Files:** `packages/contract/src/runs.ts`; `runs/{run-decode.ts,task-rights.ts,supervised.ts,owned-run-create.ts}`; `server/{run-relationships.ts,workspace-run-feed.ts}`.
- **Tests:** Saved-run decode (pre-E5 worker, sub-worker, root, plain, invalid, new `supervisorRunId`, malformed `supervisorRunId`); schema-16 round-trip; `supervisedRunsOf` (root and worker supervisors); `run-relationships.test.ts` (including title deduplication); `workspace-run-feed.test.ts`.
- **Acceptance check:**

```bash
npm run typecheck
git grep -n "supervisorRunId" -- packages/contract/src/runs.ts packages/cezar/src/runs/
```

### S2 (hearsay-tools/squawk#4776) — Core pinned launch settings (`effort`, `execution-identity`, `execution-settings`)

- **Size:** Small-medium.
- **Reversibility tier:** **Internal**.
- **Breaking:** No.
- **Baseline removals:** `12` (`execution-identity.ts` 10, `execution-settings.ts` 1, `effort.ts` 1; `41 -> 29` total, `24 -> 12` `delegation/`).
- **What:** Move `delegation/effort.ts` -> `core/effort.ts`, `delegation/execution-identity.ts` -> `core/execution-identity.ts`, and `delegation/execution-settings.ts` -> `workflows/run/execution-settings.ts`. Inject `readModelSettings` into `selectDelegationExecutionSettings` from `launch-read-resolver.ts` and `delegation/service.ts` so core adds no `feature:agent-config` import. Update the `10` workflow callers and `delegation/` callers, delete the old files with no aliases, and remove `12` entries from `layer-import.baseline.json`.
- **Files:** `core/{effort.ts,execution-identity.ts}`; `workflows/run/execution-settings.ts`; the `10` importing workflow files; `delegation/` callers; `lint/layer-import.baseline.json`.
- **Tests:** Existing identity, execution-settings, continuation-acceptance, and mixed-runner workflow tests.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
node -e '
const b = require("./packages/cezar/src/lint/layer-import.baseline.json");
const left = b.entries.filter((e) => /delegation\/(execution-identity|execution-settings|effort)\.ts$/.test(e.target));
console.log("remaining_s2:", left.length);
if (left.length !== 0) process.exit(1);
'
```

### S3 (hearsay-tools/squawk#4777) — Core session credentials, private listener, and launch part

- **Size:** Medium.
- **Reversibility tier:** **Extends** (additive optional launch-part fields; no disk format change).
- **Breaking:** No.
- **Baseline removals:** `4` (`delegation/provision.ts`; `29 -> 25` total, `12 -> 8` `delegation/`).
- **What:** Implement Decisions §2.2–§2.3. Move `delegation/credentials.ts` -> `core/session-credentials.ts` and `delegation/transport.ts` -> `core/session-transport.ts`. Extend `LaunchPartContext` (runner, project ID, per-project session handle for URL/credentials/`registerSessionSecret`, read-only run snapshot with prompt/gating facts, optional `ensureRootDelegation`) and `LaunchPartContribution` (`revoke`, `restrictCrossSessionMessaging`). Register `core:session-credential` (`order: 1`) and convert `delegation/provision.ts` to `delegation:instructions` (`order: 5`) (both below `10` to keep the shipped prompt order of ADR 0072 parts) mounting `/api/v1/delegation` on the core listener. Install `launchParts.revokeAll` on `state.liveSession` in `session-events.ts` for `launchStale`, `toolsError`, mid-launch cancel (`run-cancel.ts:64`), terminal transitions (`family-reconciler.ts:61`), and session close. Remove `setDelegationProvisioner` and `4` baseline entries.
- **Files:** `core/{session-credentials.ts,session-transport.ts,launch-registry.ts}`; `built-in-launch-parts.ts`; `delegation/provision.ts`; `workflows/run/{launch-context.ts,session-events.ts,compose.ts,types.ts}` and `workflows/run.ts`; `lint/layer-import.baseline.json`.
- **Tests:** `launch-registry.test.ts`, `session-credentials.test.ts`, Stop while a later launch part is still pending (the earlier token is revoked), `delegation/provision.test.ts`, headless `hsq run` listener, mid-launch cancel, and stale-launch revocation tests.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
node -e '
const b = require("./packages/cezar/src/lint/layer-import.baseline.json");
const left = b.entries.filter((e) => e.target.endsWith("delegation/provision.ts"));
console.log("remaining_s3:", left.length);
if (left.length !== 0) process.exit(1);
'
```

### S4 (hearsay-tools/squawk#4778) — Core done gate and `CompletionObligationRegistry`

- **Size:** Medium.
- **Reversibility tier:** **Extends** (14th sealed registry; no disk format change).
- **Breaking:** No.
- **Baseline removals:** `2` (`delegation/readiness.ts`, `completion-policy.ts -> delegation/conversations.ts`; `25 -> 23` total, `8 -> 6` `delegation/`).
- **What:** Implement Decisions §4. Add `core/completion-obligation-registry.ts` (including `sentRefused`, `hasFinishablePending`, `noWaitNudge`, and `monitorsLiveObligation`), expose `registerCompletionObligation` on `plugin/api.ts` + `plugin/index.ts`, and seal it as the 14th registry in `boot.ts`. Move `delegation/readiness.ts` and `workerRevision` (preferring top-level `run.executionRevision`) to `workflows/run/supervisor-readiness.ts`. Generalize `holdsCompletionGate`, `delegationFinishBlockedReason`, and `parentCompletionBlockers` to admit `supervisedRunsOf(store, runId).length > 0`. Wire the registry into `completion-policy.ts`, `completion-gate.ts:65`, `run-finish.ts:311`, and `turn-settler.ts:257, 269, 371, 418-419`. Register `conversations:open-requests` in `delegation/completion-obligations.ts`, update `delegation/provision.ts:15`, and remove `2` baseline entries.
- **Files:** `core/completion-obligation-registry.ts`; `plugin/{api.ts,index.ts}`; `boot.ts`; `runs/supervised.ts`; `workflows/completion-policy.ts`; `workflows/run/{supervisor-readiness.ts,completion-gate.ts,run-finish.ts,turn-settler.ts}`; `delegation/{completion-obligations.ts,provision.ts,results.ts}`; `lint/layer-import.baseline.json`.
- **Tests:** `completion-obligation-registry.test.ts`, `supervisor-readiness.test.ts`, `cezar_done` completion-gate, `sentRefused` auto-wait, `noWaitNudge`, and human Finish bypass tests.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
node -e '
const b = require("./packages/cezar/src/lint/layer-import.baseline.json");
const left = b.entries.filter((e) => e.target.endsWith("delegation/readiness.ts") || (e.file.endsWith("completion-policy.ts") && e.target.endsWith("delegation/conversations.ts")));
console.log("remaining_s4:", left.length);
if (left.length !== 0) process.exit(1);
'
```

### S5 (hearsay-tools/squawk#4779) — Relation-based question routing, shared answer operation, `hsq worker answer`, and cockpit ask card

- **Size:** Large.
- **Reversibility tier:** **Extends** (uses existing schema-16 `source: 'lifecycle'` fields per P4; downgrade-safe).
- **Breaking:** **Yes** (`!` in PR title; add `CHANGELOG.md` entry). New supervised task questions no longer write `kind: 'request'` entries to the conversation ledger, supervisors answer new questions with `hsq worker answer` instead of `hsq message reply`, and operators can answer supervised asks directly in the cockpit (`ROUTED_QUESTION_REFUSAL` removed). Saved pre-E5 routed asks keep working via `message reply` and direct operator answers.
- **Baseline removals:** `3` (`question-routing.ts -> conversations.ts`, `question-routing.ts -> questions.ts`, `worker-questions.ts -> questions.ts`; `23 -> 20` total, `6 -> 3` `delegation/`).
- **What:**
  - Move `uuidFrom` and `INBOX_LIMIT` to `core/uuid-from.ts`.
  - Rewrite `workflows/question-routing.ts` on `supervisorIdOf` with zero `delegation/` imports (removing `SUPERVISOR_IS_WORKER`).
  - Update `workflows/run/worker-questions.ts`: send `source: 'lifecycle'` question notices (`supervisor-question-notified:<askSeq>`), generalize `closeRoutedQuestions` to any supervisor/supervised task, retire unread notices before asker deletion (because `run.deleted` carries `{ runId }` only), handle fallback supersession, and remove all `projectConversationEvents` calls from `worker-questions.ts`.
  - Add shared `answerPendingQuestion` in `workflows/run/input-delivery.ts` and `workflows/run.ts`, drop the `!run?.delegation` gate (`input-delivery.ts:384`), generalize `pendingRoutedAnswer` (`input-delivery.ts:415`), remove `ROUTED_QUESTION_REFUSAL` and `continuation-admission.ts:343-347`, keep matching pre-upgrade queued `message reply` entries on contract fields (including `via: 'native-ask'`), and close legacy `RequestOutcome` on direct operator answers to pre-E5 routed asks (via `delegation/` / `conversations:open-requests`, zero `delegation/` imports in core).
  - Add `POST /:workerId/answer` and `hsq worker answer` in `delegation/{routes,service,cli,provision}.ts` with its own supervisor-relation auth check (allowed during Finish pending, no `allowMessaging` required, `workerOperationSchema` unchanged) and a required `askSeq` that refuses a stale answer with `stale_question`, keeping `message reply` for pre-E5 saved routed asks.
  - Replace `RoutedAsk` in `packages/web/src/routes/task-thread/ask-card.tsx` with the standard interactive `AskCard` + `"Supervisor notified"` badge, add a `readOnly?: boolean` mode for hearsay-tools/squawk#4713, remove the `routedToParent` carve-out in `decision-zone.tsx:170`, and verify visually in the browser with screenshots.
  - Remove `3` baseline entries and add a `CHANGELOG.md` entry.
- **Files:** `core/uuid-from.ts`; `workflows/{question-routing.ts,continuation-admission.ts}`; `workflows/run/{worker-questions.ts,input-delivery.ts,constants.ts,family-reconciler.ts,run-recovery.ts}` and `workflows/run.ts`; `delegation/{routes.ts,service.ts,cli.ts,provision.ts,completion-obligations.ts}`; `packages/web/src/routes/task-thread/{ask-card.tsx,decision-zone.tsx}`; `lint/layer-import.baseline.json`; `CHANGELOG.md`.
- **Tests:** Both-ends question matrix (stale answer: operator answers question N, question N+1 opens, a late `hsq worker answer --ask N` is refused with `stale_question`; live, parked, supervisor on own `native-ask`, Finish pending, stopping, settled, deleted, unreadable, sub-worker, fallback supersession, pre-E5 `message reply` + pre-upgrade queued reply + operator direct answer closing legacy `RequestOutcome`, restart recovery, `ask-card` interactive + `readOnly` tests).
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
node -e '
const b = require("./packages/cezar/src/lint/layer-import.baseline.json");
const left = b.entries.filter((e) => e.target.endsWith("delegation/questions.ts") || e.file.endsWith("question-routing.ts"));
console.log("remaining_s5:", left.length);
if (left.length !== 0) process.exit(1);
'
```

### S6 (hearsay-tools/squawk#4780) — Relation-based park and hold notices

- **Size:** Small-medium.
- **Reversibility tier:** **Extends** (uses existing schema-16 `source: 'lifecycle'` fields per P4).
- **Breaking:** No (same inbox wake behavior and notice text; stops writing `kind: 'progress'` rows to the conversation ledger; add a `CHANGELOG.md` note).
- **Baseline removals:** `2` (`worker-questions.ts -> park-notice.ts`, `worker-questions.ts -> conversations.ts`; `20 -> 18` total, `3 -> 1` `delegation/`).
- **What:** Implement Decisions §5. Move `delegation/park-notice.ts` -> `workflows/run/supervisor-notices.ts`. Add optional `awaitsTask?` on `WaitKindRegistration` and implement it in `delegation/request-wait-kind.ts`. Update `worker-questions.ts` to post `source: 'lifecycle'` park/hold notices on `supervisorIdOf(task)`, deduplicating via `eventLog.hasProjection` + `supervisor.agentInputs` (no `delegation/conversations.ts` import). Emit `supervisor-contact` from `delegation/service.ts` to suppress duplicate notices across compaction. Remove `2` baseline entries and add a `CHANGELOG.md` note.
- **Files:** `workflows/run/{supervisor-notices.ts,wait-kind-registry.ts,worker-questions.ts}`; `delegation/{request-wait-kind.ts,service.ts}`; `lint/layer-import.baseline.json`; `CHANGELOG.md`.
- **Tests:** `worker-park-notice.test.ts` (crash recovery between enqueue and projection, multi-step hold notice, post-compaction suppression, request-wait park notice, full inbox, sub-worker park notice).
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
node -e '
const b = require("./packages/cezar/src/lint/layer-import.baseline.json");
const left = b.entries.filter((e) => e.file.endsWith("worker-questions.ts") || e.target.endsWith("delegation/park-notice.ts"));
console.log("remaining_s6:", left.length);
if (left.length !== 0) process.exit(1);
'
```

### S7 (hearsay-tools/squawk#4781) — Conversation reconciler participant and E5 close-out (zero `delegation/` baseline)

- **Size:** Small-medium.
- **Reversibility tier:** **Internal**.
- **Breaking:** No.
- **Baseline removals:** `1` (`family-reconciler.ts -> conversations.ts`; `18 -> 17` total, `1 -> 0` `delegation/`).
- **What:** Implement Decisions §6 (amended 2026-12-04). Add a per-project `FamilyReconcileParticipant` (core types only, zero `delegation/` imports; throws on duplicate attach; idempotent unregister) on `RunManager` (`setFamilyReconcileParticipant`), `ProjectRunManager`, `FakeRunManager`, and `FamilyReconciler` (`beforeFamilyPass` inside `withReadCache` before `retireSettledQuestions` and `reconcileWorkerEntries`, plus `familiesAwaiting` across `onDelegationRun`, `onExecutionEnded`, and `onRunDeleted` with all existing guards intact). Add `delegation/conversation-reconciler.ts` implementing the participant (`reconcileConversationState`, `commitConversation`, `projectConversationEvents`, per-root request-deadline timers with `.unref?.()` and bounded 1 s retry, `familiesAwaiting = rootsAwaitingPeer`, and `store.lifecycle` timer cleanup on `store.closed`), attached from `DelegationController.attachProject` and detached on project teardown. Remove `'request-deadline'` from core `LIVENESS_BOUNDS` (`workflows/run/liveness-timers.ts` and `workflows/run/run-memory.ts`), remove `liveness` from `FamilyReconciler` construction in `workflows/run/compose.ts`, and remove the final `delegation/` baseline entry. E6 S5 owns moving `conversation-reconciler.ts` into `features/conversations/` and registering it through a `SquawkPluginApi` seam. Update `2026-11-30-task-supervision-primitives.md`, record the after Squeal Rule-5 counts here and in `2026-11-18-plugin-core-roadmap.md`, update `CHANGELOG.md`, and set this spec's `Status: done`.
- **Files:** `delegation/{conversation-reconciler.ts,conversation-reconciler.test.ts,provision.ts}`; `workflows/run/{family-reconciler.ts,compose.ts,liveness-timers.ts,run-memory.ts}`; `workflows/run.ts`; `server/{project-context.ts,fake-run-manager.testkit.ts}`; `lint/layer-import.baseline.json`; `.ai/specs/{2026-12-03-task-supervisor.md,2026-11-30-task-supervision-primitives.md,2026-11-18-plugin-core-roadmap.md}`; `CHANGELOG.md`.
- **Tests:** `conversation-reconciler.test.ts` (participant registration/idempotent unregister, conversation outcomes committed before `request`-wait evaluation, restart recovery with unprojected messages and overdue/future deadlines, `onExecutionEnded` dedupe for live peer roots, `delegation-destroy-progress` skip, deleted-peer reconciliation, `store.closed` and `detach` timer disposal, and no-participant no-op), `delegation-reconcile.test.ts`, `family-reconcile-decodes.test.ts`, `delegation-transcript-reads.test.ts`, `run-memory.test.ts`.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
node .github/scripts/check-citations.cjs
node -e '
const b = require("./packages/cezar/src/lint/layer-import.baseline.json");
const del = b.entries.filter((e) => e.target.startsWith("packages/cezar/src/delegation/"));
console.log("total_baseline:", b.entries.length, "delegation_baseline:", del.length);
if (del.length !== 0) process.exit(1);
'
```

---

## Shared-file map

E5 starts after **E4 S5** (hearsay-tools/squawk#4765) merges, so all E4 S1–S5 code overlaps below are already landed on `main` before E5 S1 opens.

### Overlap across E5 slices

| File | E5 slices | Coordination |
| --- | --- | --- |
| `packages/cezar/src/lint/layer-import.baseline.json` | S2–S7 | Each slice removes only its own entries (`41 -> 29 -> 25 -> 23 -> 20 -> 18 -> 17`). |
| `packages/cezar/src/runs/supervised.ts` | S1, S4 | S1 adds `supervisedRunsOf`; S4 generalizes `holdsCompletionGate`. |
| `packages/cezar/src/workflows/run.ts` | S2, S3, S5, S7 | S2 imports; S3 removes `setDelegationProvisioner`; S5 adds `answerPendingQuestion`; S7 adds `setFamilyReconcileParticipant`. |
| `packages/cezar/src/workflows/run/compose.ts` | S2, S3, S7 | S2 imports; S3 removes `delegationProvisioner`; S7 drops `liveness` arg to `FamilyReconciler`. |
| `packages/cezar/src/workflows/run/family-reconciler.ts` | S5, S7 | S5 generalizes `closeRoutedQuestions`; S7 replaces `reconcileConversations` with `FamilyReconcileParticipant`. |
| `packages/cezar/src/workflows/run/liveness-timers.ts` | S7 | S7 removes `'request-deadline'` from `LIVENESS_BOUNDS` (matching `workflows/run/run-memory.ts`). |
| `packages/cezar/src/server/project-context.ts`, `server/fake-run-manager.testkit.ts` | S7 | S7 exposes `setFamilyReconcileParticipant` on `ProjectRunManager` and stubs it on `FakeRunManager`. |
| `packages/cezar/src/workflows/run/worker-questions.ts` | S5, S6 | S5 question notices + zero `projectConversationEvents`; S6 park/hold notices. Land S5 before S6. |
| `packages/cezar/src/delegation/service.ts` | S2, S5, S6 | S2 imports; S5 `answer` + legacy reply shim; S6 `supervisor-contact`. |
| `packages/cezar/src/delegation/provision.ts` | S3, S4, S5, S7 | S3 launch part; S4 `openCompletionRequests` import; S5 `worker answer` prompt; S7 `conversation-reconciler` attach. |
| `packages/cezar/src/delegation/completion-obligations.ts` | S4, S5 | S4 registers `conversations:open-requests`; S5 ignores pre-E5 `question` requests whose `pendingAsk` closed. |
| `CHANGELOG.md` | S5, S6, S7 | S5 breaking question-routing note; S6 notice note; S7 E5 summary. |

### Overlap with open E3, open E4, and open cockpit hearsay-tools/squawk#4693 slices

| File | E5 slice | External active work | Coordination rule |
| --- | --- | --- | --- |
| `packages/contract/src/runs.ts` | S1 | E4 S1 (hearsay-tools/squawk#4761, merged `72b9d909a`); E4 S3 (hearsay-tools/squawk#4763, open) | E5 starts after E4 S5; E4 S3 edits `deleteRunResponseSchema` only (disjoint from `supervisorRunId`). |
| `packages/cezar/src/runs/run-decode.ts`, `owned-run-create.ts` | S1 | E4 S1 (hearsay-tools/squawk#4761, merged `72b9d909a`) | Already merged on `origin/main`; add `supervisorRunId` beside `workspace`. |
| `packages/cezar/src/workflows/run/compose.ts`, `lint/layer-import.baseline.json` | S2–S7 | E4 S2 (hearsay-tools/squawk#4762, open) | E4 S2 merges before E5 starts (`44 -> 41` total, `27 -> 24` `delegation/`). |
| `packages/cezar/src/workflows/run/{launch-read-resolver,continuation-session,continuation-acceptance,step-session}.ts`, `workflows/run.ts` | S2, S3, S5 | E4 S4 (hearsay-tools/squawk#4764, open) and E4 S5 (hearsay-tools/squawk#4765, open) | E5 starts after E4 S5 merges, avoiding rebases across these five files. |
| `CHANGELOG.md`, `.ai/specs/2026-11-18-plugin-core-roadmap.md` | S5–S7 | E3 S4 (hearsay-tools/squawk#4706, open PR hearsay-tools/squawk#4769) and E4 S6 (hearsay-tools/squawk#4766, open) | Rebase `CHANGELOG.md` and roadmap rule-5 tables if E3 S4 or E4 S6 lands in parallel. |
| `packages/cezar/src/server/run-relationships.ts`, `workspace-run-feed.ts` | S1 | Cockpit hearsay-tools/squawk#4713 (open) | S1 keeps `RunRelationships.supervisorRunId` semantics and `listsWorkers` intact so hearsay-tools/squawk#4713 needs no contract change. |
| `packages/web/src/routes/task-thread/ask-card.tsx`, `decision-zone.tsx` | S5 | Cockpit hearsay-tools/squawk#4693 open slices: 4 (hearsay-tools/squawk#4727, PR hearsay-tools/squawk#4772 — no overlap), 5b (hearsay-tools/squawk#4729 — no overlap), 6b (hearsay-tools/squawk#4744 — no overlap), 8 (hearsay-tools/squawk#4712 — no overlap), 9 (hearsay-tools/squawk#4713 — read-only embedded supervised transcript), 10 (hearsay-tools/squawk#4714 — Question view in `ActivityTriageDrawer`) | Keep `run-relationships.tsx` and `activity-tab.tsx` untouched. Add `readOnly?: boolean` on `AskCard` for hearsay-tools/squawk#4713's embedded view, and keep `AskCard`'s interactive controls and badge compatible with hearsay-tools/squawk#4714's triage drawer. |
