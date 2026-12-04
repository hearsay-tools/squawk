# Task waits: derived facts, one wait on tasks, and server-held client waits
Status: done

Epic: E3 (hearsay-tools/squawk#4702) of [the task supervision track](2026-11-30-task-supervision-primitives.md),
under hearsay-tools/squawk#4589. Approved by the owner on 2026-12-02.
Builds on E2 (hearsay-tools/squawk#4627, [task results spec](2026-12-01-task-results.md), slices
hearsay-tools/squawk#4628 to hearsay-tools/squawk#4631, merged),
[ADR 0058](../../docs/adr/0058-task-workers.md),
[ADR 0061](../../docs/adr/0061-one-wait-engine-executes-wait-kind-rows.md),
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md),
[ADR 0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md),
[ADR 0075](../../docs/adr/0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md),
and [the orchestrator MCP server](2026-11-27-orchestrator-mcp-server.md).
Baseline: `main` at `72fef02a77766f58a9050e39a73ce4b124909832` (`72fef02a7`, 2026-12-02; E2 merged).
Paths are under `packages/cezar/src/` unless noted.

## Goal

Publish two derived task facts once beside the run lifecycle, replace the `worker` and `peer` wait
kinds with one core `task` wait kind, and hold `hsq task wait` and MCP `task_wait` on the server
instead of polling from the client.

After E3:

- `runs/lifecycle.ts` publishes two derived facts once at the write boundary: `run.attention-changed`
  and `run.execution-ended`.
- One core wait kind (`kind: 'task'`) waits on 1 to 32 tasks with `ids`, `mode` (`one`, `any`,
  `all`), and `for` (a non-empty subset of `settled`, `attention`, `message`). It replaces both
  `worker` (worker targets) and `peer` waits in memory and on `cezar_wait` (no aliases).
- Request waits split out of `worker` into `kind: 'request'` owned by delegation/conversations.
- On disk, `runs.db` keeps schema version 16: the run store maps `kind: 'task'` and `kind: 'request'`
  to and from schema-16 `kind: 'worker'` and `kind: 'peer'` at its boundary and stores E3-only
  extras in one optional top-level `RunRecord` field (`taskWaitExtras`). Saved runs keep opening
  and resolving across upgrades and downgrades (VISION principle 5).
- `POST /api/v1/p/:projectId/runs/wait` holds client waits on the server via lifecycle
  subscriptions. `hsq task wait`, `hsq task start --wait`, and MCP `task_wait` call it, drop their
  1.5 s `GET /run-summaries` polling loop, and share one default mode (`any`, plus `one`).
- `features/webhooks/webhook.ts` subscribes to `run.attention-changed` instead of recomputing
  `deriveWebhookState` on every `run.updated`.
- `lint/layer-import.baseline.json` drops by 3 entries (from 47 to 44; `delegation/` targets from
  30 to 27).

## Out of scope

- **Universal process containers and `.execution.json` / `.scope.json` for non-worker tasks:** E4
  moves workspace kinds, `worktreeTeardown`, and one task-lifetime process container into core. In
  E3, `RunManager` publishes `run.execution-ended` for non-worker tasks when execution leaves
  active/queued state; E4 strengthens the backing proof behind the same event.
- **Supervisor field on `RunRecord`, question routing without the ledger, and completion-obligation
  registration:** E5 moves these onto the supervisor relation and removes the remaining 4
  `delegation/conversations.ts` baseline entries.
- **Retiring private `hsq worker wait` / `hsq message wait`, splitting `feature:workers`, and any
  on-disk wait-kind schema bump:** E6 owns private loopback CLI retirement, plugin splitting, and
  whether a later schema bump renames the stored `worker`/`peer` wait kinds on disk. In E3, private
  delegation routes keep their wire shapes (`WorkerWait`, `PeerWaitView`) backed by `kind: 'task'`
  and `kind: 'request'`.
- **Cockpit UI redesign:** E3 changes no cockpit layout, status dots, Activity rows, or live topics.
  `WaitingOn` keeps its `'workers'` and `'peers'` projections. Only
  `packages/web/src/routes/task-thread/run-waits.tsx` updates its `Wait` union branches from
  `worker`/`peer` to `task`/`request` with identical rendering.
- **Changing `hsq task log --follow`:** `readLog` (`task-cli/watch.ts:348-567`) already streams
  `/runs/:id/events` via SSE and does not poll `/run-summaries`.
- **Cross-host task waits:** excluded by the master spec and hearsay-tools/squawk#4536.
- **Redesigning E2 task results or `executionRevision`:** E3 reads E2's `store.taskResults` /
  `store.workerResults` and `RunRecord.executionRevision`.

## Done when

- **Outcome:** `run.attention-changed` and `run.execution-ended` fire once per change on
  `store.lifecycle`. Core `kind: 'task'` (using `for`) and delegation `kind: 'request'` replace
  `worker` and `peer` in memory and on `cezar_wait` (no aliases), while `RunStore` maps to and from
  schema-16 `worker`/`peer` + `taskWaitExtras` at its boundary with no schema bump. `TaskWebhook`
  runs on `run.attention-changed` with no `deriveWebhookState` call. `POST /runs/wait` holds client
  waits on the server; `hsq task wait` (default `--mode any`), `hsq task start --wait`, and MCP
  `task_wait` wake on lifecycle events with no 1.5 s polling loop.
- **Proof:** Tests cover both derived events (workers and all non-`#dropActive` non-worker exits),
  webhook delivery from `run.attention-changed`, `task`/`request` lifecycle and wake-charging,
  boundary codec round-trip and schema-16 downgrade via `taskWaitExtras` + `raw-record.ts`
  (including `waitRegistrations` replay), `POST /runs/wait` (immediate match, event wake, chunk
  timeout, abort, `store.closed`, foreign cold recheck, Host/Origin `403`), and CLI/MCP waits
  (default `any`, `one`, cancel, timeout, reconnect, `heartbeatMs` heartbeats). `npm run typecheck`,
  `npm run lint` (`layer-import.baseline.json` at 44 total, 27 `delegation/`), and
  `workflows/run-states.test.ts` pass. The Squeal rule-5 delta table is recorded in this spec and
  [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md).
- **Failure:** On a schema-16 binary, every E3 row stays readable (including `waitRegistrations`),
  `raw-record.ts` preserves `taskWaitExtras`, standard supervised (`for: ['settled']`), `request`,
  and peer (`for: ['message', 'settled']`, `mode: 'any'`) waits resolve normally, and E3-only waits
  degrade to schema-16 `worker`/`peer` behavior without dropping waits or failing decode. Supervised
  `for: ['settled']` never resolves on a message or before `run.execution-ended`. Peer `task` waits
  charge the automatic-wake budget (40) on substantive outcomes and cancel at the cap; supervised
  waits stay free. Unreadable `runs.db` rows never resolve as `deleted` or `missing`. Cross-origin
  `POST /runs/wait` fails with `403`; unauthorized MCP `task_wait` fails with `401`/`403`/`forbidden`.

## Evidence

Verified on `origin/main` at `72fef02a7` (2026-12-02, after E2 merged).

### Key code seams

- **Wait engine and kinds:** `workflows/run/wait-kind-registry.ts:141` (`builtInNames`),
  `workflows/wait-kind-ids.ts:8-20`, `built-in-wait-kinds.ts:7-13`, `workflows/run/wait-kinds.ts:549`,
  `workflows/run/wait-engine.ts:70-379` (`resolvePeerWaits` :290, budget gate :314,
  `resolveWorkerWait` :329), `wait-registry.ts:79-110, 165-190`, `wait-registration.ts:20-31`,
  `delegation/wait-kinds.ts:227-294`, `delegation/wait.ts:5-47`, `delegation/park-notice.ts:40-50`,
  `workflows/wait-scope.ts:22-104`.
- **Lifecycle and reconciliation:** `runs/lifecycle.ts:26-42, 96-106`,
  `runs/run-persistence.ts:144, 212, 391`, `runs/run-pins.ts:48` (`live-release`),
  `workflows/run.ts:263-271, 464-512` (`#activate`, `#dropActive`, `isActive`),
  `workflows/run/family-reconciler.ts:36-55, 92-93, 240-314`,
  `workflows/run/run-settlement.ts:336-366, 554-578`, `workflows/run/wake-admission.ts:73-101, 266-270, 380-387`,
  `workflows/run/input-delivery.ts:373`, `delegation/worker-executions.ts:173-175, 189-211`.
- **E2 results and revisions (merged):** `packages/contract/src/runs.ts:302-309` (`result`,
  `executionRevision`, `executionStartSeq`, `workerAcknowledgements`), `runs/run-decode.ts:49-57`,
  `runs/ports.ts:125-145` (`TaskResults`, `WorkerResults`), `runs/task-results.ts:147-239`,
  `runs/worker-results.ts:38-40` (`readDeletedWorkerResult`),
  `workflows/run/continuation-acceptance.ts:69, 171-174` (`nonWorkerRevisionPatch`).
- **Persistence and contract schemas:** `packages/contract/src/runs.ts:225` (`waits`,
  `waitRegistrations`), `packages/contract/src/waits.ts:92-109, 194-263, 314-339`,
  `packages/contract/src/worker-outcome.ts:9-18`, `packages/contract/src/delegation.ts:632-650`,
  `runs/run-decode.ts:85-105, 120-126` (`parseRunRecords` salvages `waits`/`lastWaits`, not
  `waitRegistrations`; `collectRawExtras` at :125), `runs/raw-record.ts:48-139`,
  `runs/run-persistence.ts:260-266`, `runs/run-row.ts:84-104`, `runs/legacy-waits.ts:30-32, 168-173, 302-304`,
  `packages/contract/src/attention.ts:152-255, 326-340`, `packages/contract/src/waiting-on.ts:62-135`,
  `activity/wait.ts:25-106`, `packages/web/src/routes/task-thread/run-waits.tsx:16-33, 53-55, 95-100`.
- **Webhooks, CLI, MCP, HTTP:** `features/webhooks/webhook.ts:172-181, 211-219, 269`,
  `task-cli/watch.ts:21, 66-70, 168-222`, `task-cli/cli.ts:71-72, 138, 404, 506, 533-543`,
  `task-cli/http.ts:11, 95-96` (`REQUEST_TIMEOUT_MS = 45_000`),
  `features/mcp/tools.ts:34-36, 165, 442-489, 585-593`, `features/mcp/tools.test.ts:114`
  (`heartbeatMs: 40`), `features/mcp/http.integration.test.ts:156` (`heartbeatMs: 1_000`),
  `features/mcp/http.ts:23, 200, 214`, `server/server.ts:345-415`, `server/start-server.ts:117`
  (Node defaults: `requestTimeout = 300_000` ms, `headersTimeout = 60_000` ms; gateway non-GET
  header limit 630 s).

### Baseline Squeal rule-5 selection counts

Measured on `72fef02a7` (2026-12-02) with `squeal status <path> --json` (`complete: true` on all
14 rows). Squeal at `72fef02a7` includes 116 `e2e` files in `.selection.testFiles.length`; both
total and non-e2e (unit) counts are listed so S4's before/after delta is exact:

| Path at `72fef02a7` | Total selected | Unit (non-e2e) | `complete` |
| --- | ---: | ---: | --- |
| `packages/cezar/src/runs/lifecycle.ts` | 863 | 747 | `true` |
| `packages/cezar/src/workflows/run/wait-engine.ts` | 585 | 469 | `true` |
| `packages/cezar/src/workflows/run/wait-kinds.ts` | 850 | 734 | `true` |
| `packages/cezar/src/workflows/run/wait-registry.ts` | 587 | 471 | `true` |
| `packages/cezar/src/workflows/wait-scope.ts` | 815 | 699 | `true` |
| `packages/cezar/src/workflows/run/family-reconciler.ts` | 542 | 426 | `true` |
| `packages/cezar/src/delegation/wait.ts` | 540 | 424 | `true` |
| `packages/cezar/src/delegation/wait-kinds.ts` | 752 | 636 | `true` |
| `packages/cezar/src/delegation/conversations.ts` | 745 | 629 | `true` |
| `packages/cezar/src/features/webhooks/webhook.ts` | 159 | 43 | `true` |
| `packages/cezar/src/task-cli/watch.ts` | 233 | 117 | `true` |
| `packages/cezar/src/task-cli/operations.ts` | 225 | 109 | `true` |
| `packages/cezar/src/features/mcp/tools.ts` | 151 | 35 | `true` |
| `packages/cezar/src/server/runs-routes.ts` | 293 | 177 | `true` |

### After Squeal rule-5 selection counts (E3 S1–S4)

Measured on S4 commit `f20d6e1bd` (based on `main` `fadfdfa81`, 2026-12-03) with
`squeal status <path> --json` (stdout `.selection.testFiles.length` and `.selection.complete`;
`complete: true` on all 15 surviving/new rows). Squeal at `f20d6e1bd` includes 117 `e2e` files
(vs 116 at `72fef02a7`), so both total and non-e2e (unit) counts and unit deltas are recorded:

| Path | Baseline total (`72fef02a7`) | Baseline unit | After total (`f20d6e1bd`) | After unit (non-e2e) | Unit delta | `complete` |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `packages/cezar/src/runs/lifecycle.ts` | 863 | 747 | 835 | 718 | −29 | `true` |
| `packages/cezar/src/workflows/run/wait-engine.ts` | 585 | 469 | 589 | 472 | +3 | `true` |
| `packages/cezar/src/workflows/run/wait-kinds.ts` | 850 | 734 | 858 | 741 | +7 | `true` |
| `packages/cezar/src/workflows/run/wait-registry.ts` | 587 | 471 | 591 | 474 | +3 | `true` |
| `packages/cezar/src/workflows/wait-scope.ts` | 815 | 699 | 857 | 740 | +41 | `true` |
| `packages/cezar/src/workflows/run/family-reconciler.ts` | 542 | 426 | 545 | 428 | +2 | `true` |
| `packages/cezar/src/delegation/wait.ts` | 540 | 424 | removed in S2 | — | — | — |
| `packages/cezar/src/delegation/wait-kinds.ts` | 752 | 636 | removed in S2 | — | — | — |
| `packages/cezar/src/delegation/conversations.ts` | 745 | 629 | 750 | 633 | +4 | `true` |
| `packages/cezar/src/features/webhooks/webhook.ts` | 159 | 43 | 160 | 43 | 0 | `true` |
| `packages/cezar/src/task-cli/watch.ts` | 233 | 117 | 234 | 117 | 0 | `true` |
| `packages/cezar/src/task-cli/operations.ts` | 225 | 109 | 226 | 109 | 0 | `true` |
| `packages/cezar/src/features/mcp/tools.ts` | 151 | 35 | 152 | 35 | 0 | `true` |
| `packages/cezar/src/server/runs-routes.ts` | 293 | 177 | 295 | 178 | +1 | `true` |
| `packages/cezar/src/workflows/run/task-wait-kind.ts` | — | — | 852 | 735 | new | `true` |
| `packages/cezar/src/workflows/run/task-wait-reconcile.ts` | — | — | 852 | 735 | new | `true` |
| `packages/cezar/src/server/task-wait.ts` | — | — | 294 | 177 | new | `true` |

## Decisions

These decisions specify Decision 6 of
[the master spec](2026-11-30-task-supervision-primitives.md#6-events-one-wait-on-tasks-and-deliveries)
and apply the owner decisions recorded in [Product decisions](#product-decisions).

### 1. Two derived facts beside the ADR 0068 lifecycle

Extend `RunLifecycleEvents` (`runs/lifecycle.ts:26-42`) with two derived events delivered
synchronously in subscription order under ADR 0068 rules (no replay, throws logged and contained,
`store.lifecycle` stays the single event source):

```ts
export interface AttentionSnapshot {
  attention: Attention;
  waitingOnKind: WaitingOn['kind'] | undefined;
  webhookState: WebhookTrigger | undefined;
  asksQuestion: boolean;
}

// Added to RunLifecycleEvents:
'run.attention-changed': {
  run: RunRecord;
  before: Readonly<RunRecord>;
  previous: AttentionSnapshot;
  current: AttentionSnapshot;
  source?: RunUpdateSource;
};
'run.execution-ended': {
  runId: string;
  run: RunRecord | undefined;
  revision: number;
  status: RunStatus | undefined;
  /** True when execution ended and run.status is review, done, failed, or cancelled. */
  settled: boolean;
  generation?: string | undefined;
};
```

**Derivation and publication rules:**

1. **`run.attention-changed`:**
   - Derived once inside `publishRunWrite` (`runs/lifecycle.ts:96-106`), right after `run.updated`
     and `run.status-changed`, using `deriveAttention`, `deriveWebhookState`, `resolveWaitingOn`,
     and `asksQuestion`.
   - Fires only on updates (`before !== undefined`), never on `run.created`. Subscribers that need
     initial state read `store.getRun(id)` at subscribe time.
   - Fires iff `previous.attention.rung !== current.attention.rung || previous.webhookState !== current.webhookState || previous.asksQuestion !== current.asksQuestion`.
     Including `webhookState` and `asksQuestion` detects same-rung transitions (`waiting-workers` vs
     `waiting-other` under `waiting-on-workers`, `waiting-timer` vs `waiting-other` under
     `monitoring`, and `task.status` vs `task.question` under `needs-you`).
   - `source: 'live-release'` (`runs/run-pins.ts:48`) calls `published.publish('run.updated', ...)`
     directly with `before = snapshotRun(run)`, so `run.attention-changed` never fires on
     `live-release`.
2. **`run.execution-ended` (D4):**
   - Exposed via one narrow method `publishExecutionEnded` on `RunStore` and `WorkerExecutionsState`
     (`runs/worker-executions-registry.ts:19-27`, which already holds `readonly published`). No
     second emitter is added (`runs/emitter-guard.test.ts` stays green).
   - **Workers (`delegation?.role === 'worker'`):** Published inside
     `WorkerExecutionsTopic.commitWorkerExecutionComplete` (`delegation/worker-executions.ts:189-211`)
     after `runs/<id>.execution.json` commits `phase: 'complete'`, replacing the synthetic
     `run.updated` publish at :208. `revision` is `run.delegation.executionRevision ?? 0`.
     `settled` is `true` iff `run.status` is `review`, `done`, `failed`, or `cancelled`.
   - **Non-worker tasks (E3 before E4):** `RunManager` publishes `run.execution-ended` when
     execution leaves active/queued state (`!isActive(runId)`). In E3, `!isActive(runId)` proves
     that the runner `AgentSession` closed, final autosave ran, and `RunManager` cleared `#active`,
     starting, and queued state. It does **not** detect detached `hsq job` supervisors (which
     deliberately outlive the task), other detached child processes, or orphaned runner CLI
     processes after a crash (plain tasks have no `.scope.json` or `.processes.json` until E4).
     Every non-worker exit path must publish `run.execution-ended`:
     1. End of `#dropActive(runId)` (`workflows/run.ts:472-490`), after final autosave, status
        commit, and `#active.delete(runId)`, when `!this.isActive(runId)` and
        `!this.#modules.recovery.recoveringRun(runId)`.
     2. Non-worker terminal paths that bypass `#dropActive` (either at each exit site or uniformly
        via a `run.status-changed` listener when a non-worker enters a terminal status with
        `!this.isActive(runId)` and `!recoveringRun(runId)`):
        - Queued and no-session cancellations (`cancelQueuedRun`, `cancelRunWithoutSession` in
          `workflows/run/run-cancel.ts:87-110`).
        - Sessionless Finish (`workflows/run/run-finish.ts:167, 214` → `settleSuccess`).
        - Usage-limit and provider-error hold withdrawals (`withdraw-hold` in
          `workflows/run-states.ts:219-222`: `hold.withdrawn`, `hold.cancel`, `hold.stop` via
          `run-cancel.ts:104, 124`, `hold.archive`).
        - Pre-`#activate` start, continue, and revival failures (`workflows/run.ts:712`,
          `run-start.ts:145`, `continuation-acceptance.ts:310`,
          `continuation-session.ts:135, 145, 172, 323, 349`, `queued-revival.ts:82, 133, 169`).
     3. End of recovery (`RunRecovery.recover`, `workflows/run/run-recovery.ts:74-209`) for any
        recovered non-worker settled into a terminal status with `!isActive(id)`. A `running` run
        that recovery marks `fail-interrupted` and immediately re-queues still has
        `isActive(id) === true` and does **not** emit `settled: true`.
   - **Shared predicate (`isTaskExecutionEnded`):**
     - Worker: `store.workerExecutions.readWorkerExecution(run.id)?.phase === 'complete'`.
     - Non-worker: the run's persisted `executionEnded` marker matches its current
       `executionRevision`. The process that owns the run writes the optional top-level field
       `executionEnded: { revision, at }` after the final autosave, in the same write that leads to
       `run.execution-ended`, so every process reads the same proof. `!isActive(run.id)` alone is
       not proof: it reads only this process's registries, so a task that another cockpit owns
       looks ended there while its final autosave still runs (`continuation-session.ts:578` settles
       the status, then `:587-617` autosave before `#dropActive`). A terminal run whose marker is
       missing or older than its `executionRevision` counts as ended only when
       `!isActive(run.id)` and `store.claims.runOwnership(id)` proves that no other live process
       holds the run: `'held'` (this process), `'free'` or `'orphaned'` (its owner is dead), or
       `undefined` with no run database. Every other value (`'foreign'`, `'fallback'`,
       `'quarantined'`) keeps it pending, because another process may still run its final autosave.
       This is an allow-list, so a new ownership value stays pending until it is added. This covers a run saved before E3, a run that an older binary
       continued after E3 (Continue raised `executionRevision` and kept the old marker), and a crash
       between the terminal status and the new marker. While another process may hold the run, a
       lagging marker stays pending until that process writes it or the wait times out. An older binary ignores the field and `runs/raw-record.ts` keeps it.
     - E4 replaces the non-worker backing proof with the unified process container without changing
       `run.execution-ended` or any consumer.

### 2. One core wait kind on tasks (`kind: 'task'`) and separate `kind: 'request'`

Define two in-memory wait entry schemas in `packages/contract/src/waits.ts` (using `for`, not
`until`, per D1 so `cezar_wait` and the wait entry share one name):

```ts
export const taskWaitForSchema = z.enum(['settled', 'attention', 'message']);
export const taskWaitRelationSchema = z.enum(['supervised', 'peer']);

export const taskWaitOutcomeSchema = z.object({
  taskId: z.uuid(),
  revision: z.number().int().nonnegative(),
  reason: z.enum(['settled', 'attention', 'message', 'deleted']),
  relation: taskWaitRelationSchema,
  status: runStatusSchema.optional(),
  attention: attentionBucketSchema.optional(),
  messageId: z.uuid().optional(),
  observedAt: z.iso.datetime(),
  summary: z.string().max(4_000).optional(),
}).strict();

export const taskWaitEntrySchema = z.object({
  ...waitBaseShape,
  kind: z.literal('task'),
  // Omitted only on source: 'cezar', via: 'completion' (Squawk's completion wait).
  deadline: z.iso.datetime().optional(),
  timeoutSeconds: z.number().int().min(1).max(PEER_WAIT_MAX_SECONDS).optional(),
  ids: workerIdsSchema, // 1..32 unique UUIDs
  mode: workerWaitModeSchema, // 'one' | 'any' | 'all'
  /** Sorted unique non-empty subset: ['settled'], ['message', 'settled'], ['attention', 'settled']. */
  for: z.array(taskWaitForSchema).min(1).max(3),
  /** Caller-to-target relation checked at registration (governs wake charging and WaitingOn). */
  relation: taskWaitRelationSchema,
  revisions: z.array(z.object({ taskId: z.uuid(), revision: z.number().int().nonnegative() }).strict()).max(32),
  outcomes: z.array(taskWaitOutcomeSchema).max(32),
  result: z.object({ reason: z.enum(['outcome', 'timeout']) }).strict().optional(),
  wakeInputId: z.uuid().optional(),
}).strict();
```

Split request waits out of `workerWaitEntrySchema` into `requestWaitEntrySchema` (`kind: 'request'`,
holding `requestIds`, `requestOutcomes`, `mode`, optional `deadline`/`timeoutSeconds` for
`source: 'cezar'` completion request waits, `result`, `wakeInputId`), owned by
`delegation/request-wait-kind.ts` (moving to `features/conversations/` in E6).

**Mapping every behavioral difference onto `kind: 'task'` and `kind: 'request'`:**

| Difference today | Code today | In E3 (`kind: 'task'` + `kind: 'request'`) |
| --- | --- | --- |
| A message never resolves a `worker` wait | `delegation/wait.ts:25-33`, `family-reconciler.ts:273` | `for: ['settled']` (omits `'message'`). Only `for` containing `'message'` inspects undelivered messages from `ids`. |
| "Settled" for a worker is execution proof, not status alone | `family-reconciler.ts:242-245`, `runs/delegation-state.ts:7-11` | `run.execution-ended` + `isTaskExecutionEnded(run, store, isActive)` for every task. `'settled'` requires both terminal status and `isTaskExecutionEnded`. |
| A wait follows a resumed worker's revision | `workflows/wait-scope.ts:44-47`, `family-reconciler.ts:289-298` | `task` wait stores each target's `executionRevision` (`RunRecord.executionRevision ?? delegation.executionRevision ?? 0`) in `revisions`. While open, if a supervised task continues to a newer revision, `reconcileTaskWait` updates `revisions` and drops stale unproved outcomes. |
| A `worker` wait reads a deleted worker's retained result | `family-reconciler.ts:248-257`, `runs/task-results.ts:229-239` | Reads retained results via `store.workerResults.readDeletedWorkerResult` (which checks E2's task-owned `<workerId>-results/` first, then legacy `<parentId>-worker-results/`). A deleted target with no retained result resolves as `reason: 'deleted'` unless `store.isUnreadable(id)` is true. |
| `worker` also serves `request` waits | `delegation/wait-kinds.ts:248`, `packages/contract/src/waits.ts:194-234` | `kind: 'request'` is its own wait kind in `delegation/request-wait-kind.ts`. `kind: 'task'` never holds `requestIds`. |
| Squawk's completion wait has no deadline | `delegation/wait-kinds.ts:34-38`, `packages/contract/src/waits.ts:197-216` | `taskWaitEntrySchema` and `requestWaitEntrySchema` allow `deadline: undefined` and `timeoutSeconds: undefined` iff `source === 'cezar'` and `via === 'completion'`. |
| A `worker` wake is free; a `peer` wake is charged | `delegation/wait-kinds.ts:254, 287`, `workflows/waits.ts:52-64` | `TASK_WAIT_ROW.chargesWake` returns `false` when `relation === 'supervised'` or `result?.reason === 'timeout'`, and `true` when `relation === 'peer'` and `result?.reason === 'outcome'`. |
| Destroying all selected workers mid-turn cancels the wait | `family-reconciler.ts:280-286, 300-301` | Preserved in core `workflows/run/task-wait-reconcile.ts` for `relation === 'supervised'` when `isExecutingWaitTurn(waiterId)` is true and every target has `destroy.phase === 'complete'` (or deleted with `cleanup === 'complete'`). |
| Opening a supervised wait triggers parked-worker notices | `delegation/wait-kinds.ts:201`, `delegation/park-notice.ts:40-50` | `task` wait `open` hook calls `noticeParkedWorkers` when `relation === 'supervised'`; `parkNoticeWait` selects open supervised `task` and `request` waits. |
| Cockpit/Activity dot shape differs for workers vs peers | `packages/contract/src/waiting-on.ts:62-91`, `attention.ts:158-182`, `activity/wait.ts:32-37` | `computeWaitingOn` projects open supervised `task` and `request` waits as `{ kind: 'workers', ... }` (`shape: 'workers'`) and peer `task` waits as `{ kind: 'peers', count }` (`shape: 'ring'`). `owesWorkerWake` matches resolved supervised `task` and `request` waits. |

**Registration scope and authorization (`workflows/wait-scope.ts`):**

- `relation === 'supervised'`: every id in `ids` must pass `mayOperate(caller, target, 'wait')`
  (`runs/task-rights.ts:151-156`). `for` allows `'settled'` and/or `'attention'` (never `'message'`);
  default when omitted is `['settled']`.
- `relation === 'peer'`: every id in `ids` must pass `messageRelation(caller, target, getRun) === 'peer'`
  (`runs/task-rights.ts:187-194`) and `messagingAllowed(caller)` from
  `@open-mercato/cezar-contract/task-options` (throwing `MessagingOffError` from
  `core/delegation-error.ts`; core cannot import `requireMessagingAllowed` from
  `delegation/policy.ts:30-32`). `for` defaults to `['message', 'settled']` and also allows
  `['settled']` or `['attention', 'settled']`.
- Mixed `supervised` and `peer` targets in one registration fail with `denied_scope`, keeping
  `relation` unambiguous for `WaitingOn`, park notices, and wake-budget accounting.
- Message precedence when `for` contains `'message'`: an undelivered, unclaimed peer message from a
  named id is checked **before** `settled`/`deleted` (preserving `workflows/wait-scope.ts:86-92`).

**Agent tool (`cezar_wait`, D1) and private loopback CLI:**

- **`cezar_wait` (breaking in S2; PR title takes `!`, add `CHANGELOG.md` line):**
  Switch `packages/contract/src/wait-tools.ts` and `workflows/run/wait-input-descriptors.ts` to
  `kind: 'task'` (`ids`, `mode` default `'any'`, `for` optional array of
  `'settled' | 'attention' | 'message'`, `timeout_seconds` default 600, max 7,200) and
  `kind: 'request'` (`request_ids`, `mode` default `'any'`, `timeout_seconds` default 600, max
  7,200). Remove `kind: 'worker'` and `kind: 'peer'` from `cezar_wait` with no aliases.
  Naming the condition field `for` avoids colliding with `kind: 'pr'`'s `until` in
  `flatWaitInputSchema()` (`ci-wait/tool-catalog.ts:13-22`).
  Update every surface that names `worker`/`peer` on `cezar_wait`:
  `workflows/run/wait-kind-registry.ts:141`, `workflows/wait-kind-ids.ts:8-20`,
  `workflows/run/wait-registration.ts:20` (sort `ids`, `request_ids`, and `for`),
  `workflows/run/wait-input-defaults.fixture.json`, `delegation/provision.ts:77, 149`,
  `workflows/turn-end.ts:74-75` (`NO_WAIT_NUDGE`), `ci-wait/tool-catalog.ts:24, 62`,
  `ci-wait/errors.ts:73, 196-214`, `lint/owner-policies.ts:244-256`, `docs/waits.md:63-64`,
  `docs/areas/workflows.md:21`, and `docs/areas/cli.md:209-216`.
- **One match function for every wait on tasks (owner, 2026-12-02):** core
  `workflows/run/task-wait-match.ts` holds the only rule that says whether a task matches a
  condition. `matchTaskWait(input, for)` returns `matched` (with the reason), `pending`, `missing`
  or `unreadable`. `input` is the run (or its absence and `store.isUnreadable(id)`), its
  `isTaskExecutionEnded` value, and, for `'message'`, whether an undelivered peer message from it
  exists. `combineTaskWaitMode(results, mode)` applies `one`, `any` and `all`. The rules:
  - `settled`: terminal status and `isTaskExecutionEnded`.
  - `attention`: `ATTENTION_RANK[bucket] <= ATTENTION_RANK.waiting` (`needs-permission`, `failed`,
    `needs-you`, `needs-review`). A settled task also matches `attention`, because a settled task
    never needs attention later.
  - `message`: an undelivered, unclaimed peer message from the task; checked before `settled`.
  - A missing row (no row and not unreadable) matches as `deleted`; an unreadable row stays
    `pending`.
  `task-wait-reconcile.ts` (`cezar_wait`) and `server/task-wait.ts` (`POST /runs/wait`, `hsq task
  wait`, MCP `task_wait`) both call it and hold no copy of these rules. Only the delivery differs:
  a `cezar_wait` parks the task and Squawk wakes it; `POST /runs/wait` holds the call for a bounded
  time. A parity test runs every case of [Case tables](#case-tables) through both deliveries and
  expects the same match.
- **Private loopback CLI (`delegation/routes.ts:61-65`, `delegation/service.ts:700-715, 884-908`):**
  `hsq worker wait`, `hsq message wait --peer`, `hsq message wait --request`, and `cancel-wait`
  keep their wire shapes (`WorkerWait`, `PeerWaitView`) until E6, projecting from `kind: 'task'`
  and `kind: 'request'`.

### 3. `hsq task wait` and MCP `task_wait` held by the server (D3, D5)

Add one project-scoped HTTP route in `packages/cezar/src/server/runs-routes.ts` (mounted at
`/api/v1/p/:projectId/runs/wait` and mirrored at `/api/v1/runs/wait`), backed by
`packages/cezar/src/server/task-wait.ts`.

**Contract (`packages/contract/src/task-wait.ts`):**
`POST /runs/wait`, MCP `task_wait` and `hsq task wait` / `hsq task start --wait` /
`hsq task log --follow` name the condition `for`, the same field and values as `cezar_wait`
(owner, 2026-12-02). They take a non-empty subset of `'settled' | 'attention'`, default
`['attention']`. `'message'` is refused there with `400`, because a caller outside a task has no
inbox. The CLI flag is `--for` (repeatable or comma-separated); `--until` is removed with no alias.

```ts
export const taskWaitHttpRequestSchema = z.object({
  ids: z.array(z.string().trim().min(1)).min(1).max(32),
  mode: z.enum(['one', 'any', 'all']).default('any'),
  for: z.array(z.enum(['attention', 'settled'])).min(1).max(2).default(['attention']),
  timeoutSeconds: z.number().int().min(1).max(1_800).default(120),
  /** Per-request hold window for proxy-safe bounded long-poll (default 25 s). */
  holdSeconds: z.number().int().min(1).max(60).default(25),
}).strict().superRefine((req, ctx) => {
  if (req.mode === 'one' && req.ids.length !== 1) {
    ctx.addIssue({ code: 'custom', message: 'one mode requires exactly one id', path: ['mode'] });
  }
});

export const taskWaitHttpEntrySchema = z.object({
  id: z.string().min(1),
  status: z.union([runStatusSchema, z.enum(['missing', 'unreadable', 'unknown'])]),
  attention: attentionBucketSchema.optional(),
  attentionLabel: z.string().optional(),
  /** Whether this task matched `for` (from `matchTaskWait`), and why. */
  matched: z.boolean(),
  reason: z.enum(['settled', 'attention', 'deleted']).optional(),
}).strict();

export const taskWaitHttpResponseSchema = z.object({
  done: z.boolean(),
  timedOut: z.boolean(),
  for: z.array(z.enum(['attention', 'settled'])),
  mode: z.enum(['one', 'any', 'all']),
  runs: z.array(taskWaitHttpEntrySchema),
}).strict();
```

**Server hold mechanics (`server/task-wait.ts`):**

1. **Initial evaluation (synchronous, zero wait if already satisfied):**
   - For each id, read `store.getRun(id)` and `store.isUnreadable(id)` and call `matchTaskWait`
     (Decision 2). An unreadable row reports `{ id, status: 'unreadable' }` and stays pending; a
     missing row reports `{ id, status: 'missing' }` and matches. A parked
     `waiting:human`/`waiting:permission` task matches `attention` at once, even with
     `isActive === true`.
   - `combineTaskWaitMode(results, mode)` decides the whole wait.
   - If satisfied, return HTTP `200 { done: true, timedOut: false, for, mode, runs }` immediately.
2. **Server-held subscription (zero polling for local tasks):**
   - Subscribe to `store.lifecycle`:
     - `'run.attention-changed'`: if `idSet.has(run.id)` and `for` includes `'attention'`, re-evaluate.
     - `'run.execution-ended'`: if `idSet.has(runId)`, re-evaluate.
     - `'run.deleted'`: if `idSet.has(runId)`, re-evaluate (`'missing'`).
     - `'store.closed'`: unsubscribe and return HTTP `503 { error: 'project store closed' }`.
   - **Foreign-owned targets:** Only when at least one requested id has
     `store.claims.runOwnership(id) === 'foreign'`, arm one 5 s cold-recheck timer (matching
     `docs/areas/realtime-events.md:19`). Local tasks arm zero poll timers.
   - **Bounded long-poll chunk timer (D3):** Arm one timer for
     `holdMs = Math.min(timeoutSeconds, holdSeconds) * 1000`. If it fires without a match, return
     `{ done: false, timedOut: holdMs >= timeoutSeconds * 1000, for, mode, runs }`.
   - **Cancellation:** `c.req.raw.signal` abort unsubscribes and clears timers immediately.
   - **Authority:** Behind `/api/*` Host/Origin middleware (`server/server.ts:345-415`, ADR 0046) and
     hosted auth (ADR 0055). MCP `task_wait` runs behind stdio or `/api/v1/mcp` bearer auth +
     `assertAllowedProject` (`features/mcp/tools.ts:165`), calling `POST /runs/wait` in-process via
     `context.fetchApp` (`features/mcp/http.ts:200`).

**Client loop (`task-cli/watch.ts`, `task-cli/cli.ts`, `features/mcp/tools.ts`):**

- `waitForRuns` calls `POST /runs/wait` in bounded long-poll chunks instead of polling
  `GET /run-summaries` every 1.5 s:
  - `holdSeconds = Math.min(chunkSeconds, remainingSeconds)` with `chunkSeconds = 15` when
    `onHeartbeat` is set (MCP `task_wait`) and `25` for CLI (`hsq task wait`,
    `hsq task start --wait`).
  - Per-request HTTP timeout is `holdSeconds * 1000 + 10_000` (overriding `REQUEST_TIMEOUT_MS = 45_000`
    in `task-cli/http.ts:95-96`).
  - **`heartbeatMs` preservation (D3):** `waitForRuns` keeps its `setInterval(..., options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS)`
    timer and refreshes `entries = response.runs` from each chunk response. Because `holdSeconds` is
    an integer `min(1)`, keeping the timer preserves sub-second/custom `heartbeatMs` overrides
    (`features/mcp/tools.test.ts:114` uses `40`; `features/mcp/http.integration.test.ts:156` uses
    `1_000`) while still feeding fresh statuses into MCP `notifications/progress`.
  - `{ done: true }` returns `WaitResult`. The exit code reads only entries with
    `matched: true`, not every status: under `any`, a `done` task that has not ended execution and
    a `failed` task that has must give exit `1`, because only the failure matched (`exitCode` `0`
    or `1`); `{ done: false, timedOut: true }`
    or deadline reached returns `{ exitCode: 3, for, runs, timedOut: true }`.
  - `options.signal` aborts the in-flight `fetch` and throws
    `TaskCliError(2, { code: 'cancelled', error: 'wait cancelled' })`.
  - Transient transport errors (`503`, connection reset, `ECONNREFUSED`) retry with backoff
    `500 ms → 1_000 ms → 2_000 ms` (max 3 consecutive failures, bounded by remaining deadline);
    persistent unavailability exits `2` (`unavailable`).
- **Mode defaults and breaking CLI change:** See [D5](#product-decisions) (`any` default across CLI,
  MCP, HTTP, and `cezar_wait`; `one` supported everywhere).
- **Output shapes keep their fields, with `until` renamed to `for`:** `hsq task wait`
  (`{ for, runs, timedOut }`, exit codes `0`/`1`/`2`/`3`/`64`), `hsq task start --wait`
  (`{ ...started, ...final, for, timedOut }`), MCP `task_wait` (`{ project, for, mode, timedOut, runs }`).

### 4. Saved data: schema-16 on-disk compatibility via boundary mapping (D2)

No `RUN_DATABASE_SCHEMA_VERSION` bump (stays `16`; no new migration in
`runs/run-database-migrations.ts`).

**Why boundary mapping is required (`packages/contract/src/runs.ts:225`):**
`parseRunRecords` (`runs/run-decode.ts:85-105`) salvages `waits` and `lastWaits` per entry, but it
does **not** salvage `waitRegistrations` (`packages/contract/src/runs.ts:225`, where
`waitRegistrationReceiptSchema.wait` uses `waitSchema` at `packages/contract/src/waits.ts:337`).
Writing `kind: 'task'` or `kind: 'request'` directly to disk without a schema bump would cause a
schema-16 binary to fail `runRecordSchema.safeParse` on any row with a receipt, making the whole
row unreadable.

**On-disk storage format and optional top-level `RunRecord` field (`taskWaitExtras`):**
Keep `storedWorkerWaitEntrySchema` (`kind: 'worker'`) and `storedPeerWaitEntrySchema`
(`kind: 'peer'`) in `packages/contract/src/waits.ts` for the store boundary codec
(`runs/task-wait-codec.ts`). Add one optional top-level `RunRecord` field in
`packages/contract/src/runs.ts`, salvaged per entry in `runs/run-decode.ts` (same pattern as E2's
`workerAcknowledgements`):

```ts
// One entry per on-disk wait entry. Its key names exactly one entry: the live wait by `waitId`
// (it is in `waits` or `lastWaits`, never both), and each receipt by its `operationId`, because
// several receipts can snapshot one wait at different times. Two entries never share a key, even
// when their on-disk bytes are equal. `basis` only detects a stale extra.
export const taskWaitExtraSchema = z.object({
  waitId: z.uuid(),
  location: z.enum(['wait', 'receipt']),
  /** Required when `location` is `receipt`: the receipt's `operationId` (`waitRegistrations[].operationId`). */
  operationId: z.string().min(1).optional(),
  /** SHA-256 of the canonical JSON of the on-disk worker/peer entry this extra was written with. */
  basis: z.string().regex(/^[0-9a-f]{64}$/),
  for: z.array(taskWaitForSchema).min(1).max(3).optional(),
  mode: workerWaitModeSchema.optional(),
  revisions: z.array(z.object({ taskId: z.uuid(), revision: z.number().int().nonnegative() }).strict()).max(32).optional(),
  outcomes: z.array(taskWaitOutcomeSchema).max(32).optional(),
  wakeInputId: z.uuid().optional(),
}).strict();

// Added to runRecordSchema (packages/contract/src/runs.ts):
// No count limit: `waitRegistrations` has none and keeps every receipt (registeredReceiptRecord
// appends each new operationId), and each receipt that needs an extra keeps one. Pruning (below)
// keeps the list no longer than the waits and receipts on the row.
taskWaitExtras: z.array(taskWaitExtraSchema).optional(),
```

Every `waitViaSchema` value stays within schema 16 (`'cezar_wait'`, `'cez-worker-wait'`,
`'cez-message-wait'`, `'completion'`); no new `via` literal is added.

**Boundary mapping (`runs/task-wait-codec.ts`) across `waits`, `lastWaits`, and `waitRegistrations[].wait`:**

| In-memory entry | On-disk schema-16 entry | Stored in `taskWaitExtras` (omitted when empty) |
| --- | --- | --- |
| `kind: 'task'`, `relation: 'supervised'` | `kind: 'worker'` with `workerIds: ids`, `mode`, `revisions` mapped `{ workerId: taskId, revision }`, `outcomes` containing terminal-status `settled` outcomes (`workerOutcomeSchema` strictly requires terminal `status`), `result`, `wakeInputId`, optional `deadline`/`timeoutSeconds` (for completion waits). | `for` when not `['settled']`; full `outcomes` when any outcome has `reason !== 'settled'` (`'attention'` or `'deleted'`) or non-terminal status. Standard supervised waits (`for: ['settled']`, terminal outcomes) write **no** `taskWaitExtras` entry. |
| `kind: 'task'`, `relation: 'peer'` | `kind: 'peer'` with `peerIds: ids`, `deadline`, `timeoutSeconds`, and `result` when resolved/delivered (`refinePeerWaitResult` requires `result`): `{ reason: 'timeout' }` on timeout, `{ reason: 'message', peerRunId, messageId }` when the first outcome is `'message'`, else `{ reason: 'settled', peerRunId }` for `'settled'`/`'attention'`/`'deleted'`. | `for` when not `['message', 'settled']`; `mode` when not `'any'`; `revisions` when any target has `revision > 0`; `outcomes` when partial (`mode: 'all'`), multiple, or carrying `'attention'`/`'deleted'`/`status`/`attention`/`summary`; `wakeInputId` if set. Standard peer waits (`for: ['message', 'settled']`, `mode: 'any'`) write **no** `taskWaitExtras` entry. |
| `kind: 'request'` | `kind: 'worker'` with `requestIds`, `requestOutcomes`, `mode`, optional `deadline`/`timeoutSeconds`, `result`, `wakeInputId`. | None (100% lossless in schema-16 `workerWaitEntrySchema`). |

**Read, write, `raw-record.ts`, and `waitRegistrations` replay mechanics:**

1. **Read (`parseRunRecords` in `runs/run-decode.ts:85-105`):**
   - Runs after `upgradeLegacyRunRow` (so legacy schema-6/7 `delegation.wait` entries first become
     `worker` entries, then map cleanly to `task`/`request` in the same pass).
   - Salvages `row.taskWaitExtras` per entry into a map keyed by the entry key (`wait` + `waitId`, or `receipt` +
     `operationId`), maps every
     on-disk `worker`/`peer` entry in `waits`, `lastWaits`, and `waitRegistrations[].wait` in place
     to `task`/`request` (leaving already-`task`/`request` entries intact), and deletes
     `row.taskWaitExtras` from the decoded in-memory object so `waits`/`lastWaits`/`waitRegistrations`
     are the sole source of truth in memory.
   - Because mutation happens inside `parseRunRecords` before `collectRawExtras(withKeptFields(raw), run)`
     runs at `runs/run-decode.ts:125`, `raw-record.ts` collects zero false extras from the mapped
     wait keys.
2. **Write (`runs/run-persistence.ts:260-266` and `runs/run-row.ts:84`):**
   - `encodeStoredRunRecord(run)` maps `waits`, `lastWaits`, and `waitRegistrations[].wait` back to
     on-disk `worker`/`peer` shapes and attaches derived `taskWaitExtras`: one entry for each on-disk entry
     that needs one, keyed by the entry key, with `basis` set to the hash of that entry. The
     live wait (`location: 'wait'`, keyed by `waitId`) and each receipt (`location: 'receipt'`,
     keyed by its `operationId`) get separate entries, even when their on-disk bytes are equal or
     several receipts snapshot the same wait. Entries whose key matches no on-disk entry are pruned; the field is omitted when empty before
     `encodeRawRecord(stored, extras)` writes `data`.
   - `toRunSummary(run)` in `encodeRunRow` runs on the in-memory `run`, producing the exact
     schema-16 `RunSummary` (`waitingOn.kind` stays `'workers'` / `'peers'`).
3. **`waitRegistrations` replay (`workflows/run/wait-registration.ts:26-31`):**
   - On disk, every `waitRegistrations[].wait` is a strict schema-16 `worker` or `peer` entry, so
     schema-16 binaries parse `waitRegistrations` with zero row failures.
   - In memory, `waitRegistrations[].wait` is decoded through the same boundary mapper, so
     `replayRegistration` matches `receipt.requestHash` and `receipt.wait.id` against mapped
     `task`/`request` waits identically.
4. **Downgrade behavior on a schema-16 binary:**
   - `runRecordSchema` is not `.strict()`, so a schema-16 binary ignores `taskWaitExtras` on parse
     and preserves it verbatim across writes via `runs/raw-record.ts`.
   - Standard supervised (`for: ['settled']`), `request`, and peer (`for: ['message', 'settled']`,
     `mode: 'any'`) waits open, display, re-arm, and resolve normally on schema 16.
   - E3-only waits (`for` containing `'attention'`, peer `mode: 'all'`/`'one'`, or
     `'attention'`/`'deleted'` outcomes) degrade cleanly to the old `worker` (wait for settled) or
     `peer` (wait for any message/settled) behavior without dropping waits or corrupting rows.
   - **Stale extras.** A schema-16 binary can change an on-disk entry (resolve, deliver or cancel
     it) but leaves its `taskWaitExtras` entry as it was. On read, the codec hashes the on-disk entry
     and looks up the extra by the entry key. When its `basis` differs from that hash, it drops the extra and
     decodes the entry from the on-disk fields alone, with the default `for` and `mode` of its kind.
     The newer on-disk state wins, and a stale `outcomes` list never overrides a resolution the
     older binary wrote. S2 tests this case.
   - A later schema bump may rename the stored wait kinds to `task`/`request`; the epic decides
     that at E6.

### 5. Moving `features/webhooks/` onto `run.attention-changed`

Update `TaskWebhook` (`features/webhooks/webhook.ts:172-181, 211-219`):

- Subscribe to `'run.created'`, `'run.attention-changed'`, `'run.event'`, and `'store.closed'`.
  Remove `'run.updated'` and the `deriveWebhookState` calls from `TaskWebhook`.
- In `attentionChanged({ run, before, previous, current })`:
  1. Return if `!run.notify || this.disposed`.
  2. Read `state = current.webhookState`; return if `state === undefined || previous.webhookState === state`.
  3. Set `event = state === 'needs-you' && current.asksQuestion ? 'task.question' : 'task.status'`.
  4. Enqueue with `previousStatus: before.status` and `state`, preserving `TaskWebhookPayload`,
     trigger filtering, retry queues, dry-run log, and `seq` numbering.
- `features/webhooks/webhook.ts` drops the `deriveWebhookState` import (it keeps `asksQuestion` at
  line 269 for hydrating `question` on `task.subscribed` / `task.question` payloads, plus
  `DEFAULT_WEBHOOK_TRIGGERS`).

### 6. Baseline entries removed (`lint/layer-import.baseline.json`)

Verified at `72fef02a7`: `lint/layer-import.baseline.json` holds **47** entries (**30** targeting
`delegation/`: 6 targeting `delegation/conversations.ts`, 1 targeting `delegation/wait.ts`). E3
removes **3** entries (`47 → 44`; `delegation/` `30 → 27`) and adds **0**:

| Removed baseline entry | Slice | Replacement |
| --- | --- | --- |
| `workflows/run/run-settlement.ts` → `delegation/conversations.ts` (`settledRunFamilies`) | S1 | `FamilyReconciler` subscribes to `run.execution-ended`; `run-settlement.ts` drops `reconcileSettledFamilies`. |
| `workflows/run/wake-admission.ts` → `delegation/conversations.ts` (`rootsAwaitingPeer`) | S1 | `FamilyReconciler` subscribes to `run.deleted`; `wake-admission.ts` drops peer/request reconciliation from `onRunDeleted`. |
| `workflows/run/family-reconciler.ts` → `delegation/wait.ts` (`reconcileWorkerEntry`) | S2 | Core `workflows/run/task-wait-reconcile.ts` reconciles `kind: 'task'`; `delegation/request-wait-kind.ts` reconciles `kind: 'request'`; `delegation/wait.ts` is deleted. |

Four `delegation/conversations.ts` entries remain for E5/E6 (`family-reconciler.ts`,
`completion-policy.ts`, `question-routing.ts`, `worker-questions.ts`).

### 7. Automatic-wake budget charge rule

`TASK_WAIT_ROW.chargesWake` (`workflows/run/task-wait-kind.ts`), called via `chargesBudget(wait)`
in `WaitEngine.resolveWait` (`workflows/run/wait-engine.ts:314`):

- `kind: 'task'` with `relation === 'supervised'`: `false` (free).
- `kind: 'task'` with `relation === 'peer'`: `wait.result?.reason !== 'timeout'` (free on empty
  deadline timeout; charges 1 wake against `MAX_AUTO_CONTINUES = 40` on `message`, `settled`,
  `attention`, or `deleted`).
- `kind: 'request'`: `false` (free; incoming peer messages still charge via `chargesBudgetMessage`).
- Because `relation` is stored on `TaskWaitEntry`, `chargesBudget(wait)` stays pure and works even
  after a peer task is deleted.

### 8. Squeal rule-5 reporting

After S4 merges to `main`, measure `.selection.testFiles.length` (total and non-e2e) and
`.selection.complete` (`true`) on all 14 baseline paths plus the new core wait files
(`workflows/run/task-wait-kind.ts`, `workflows/run/task-wait-reconcile.ts`, `server/task-wait.ts`),
and record the delta in this spec and [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md):

```sh
squeal status <path> --json
```

### 9. Reversibility tier and rollback plan

| Slice | Tier | Reason |
| --- | --- | --- |
| S1 | **Extends** | Adds in-process lifecycle events (`run.attention-changed`, `run.execution-ended`) and updates webhook and reconciler subscriptions. No saved-data change. |
| S2 | **Extends** | Keeps `RUN_DATABASE_SCHEMA_VERSION = 16`, stores waits as schema-16 `worker`/`peer` entries with E3-only extras in optional top-level `taskWaitExtras`. Revertible cleanly. |
| S3 | **Extends** | Adds `POST /api/v1/p/:projectId/runs/wait` with no saved-data change. |
| S4 | **Extends** | Switches `task-cli` and MCP `task_wait` onto `POST /runs/wait`. |

**Rollback plan for S2 (Extends):**
Revert the S2 merge commit and restart the previous schema-16 binary. Every `runs.db` row stays
readable (including `waitRegistrations`). `runs/raw-record.ts` preserves unknown top-level
`taskWaitExtras` across writes. Standard supervised (`for: ['settled']`), `request`, and peer
(`for: ['message', 'settled']`, `mode: 'any'`) waits keep resolving normally; E3-only waits degrade
to the old `worker`/`peer` meaning until E3 is redeployed.

## Product decisions

Recorded on 2026-12-02:

- **D1 — `cezar_wait` surface in E3 (2026-12-02): Option (a) with field name `for`.** Switch
  `cezar_wait` to `kind: 'task'` and `kind: 'request'` with no aliases for `worker` or `peer`,
  naming the condition field `for` on both `cezar_wait` and `taskWaitEntrySchema` because
  `kind: 'pr'` owns `until` in the flat tool schema (`ci-wait/tool-catalog.ts:13-22`).
  Follow-up decision (2026-12-02): `POST /runs/wait`, MCP `task_wait` and the `hsq task` CLI use
  `for` too (S3 and S4), and one match function serves every surface (Decision 2).
  *Reason:* Follows `AGENTS.md`'s no-alias rule, avoids the flat schema collision, and lets agents
  wait on `for: ['attention']` in E3.
  *Why not (b) (keep `worker`/`peer` on `cezar_wait` until E6):* Defers agent access to
  `for: ['attention']` and carries temporary aliases that `AGENTS.md` forbids.
- **D2 — Saved-data storage for `task` and `request` waits (2026-12-02): Option (4) (boundary
  mapping, no schema bump).** Keep `RUN_DATABASE_SCHEMA_VERSION = 16`, persist `kind: 'worker'`
  and `kind: 'peer'` on disk (including `waitRegistrations`), map to and from `kind: 'task'` /
  `kind: 'request'` at the run-store boundary, and store E3-only extras in one optional top-level
  `RunRecord` field (`taskWaitExtras`).
  *Reason:* Keeps S2 an Extends slice (reversible with zero data loss or unreadable rows) while
  exposing the clean `task`/`request` model everywhere in memory.
  *Why not (1) (bump `RUN_DATABASE_SCHEMA_VERSION`):* Makes S2 irreversible before E6 settles final storage.
  *Why not (2) (write `task`/`request` without a bump):* `waitRegistrations` is not salvaged by
  `parseRunRecords`, so schema-16 binaries would reject entire run rows.
  *Why not (3) (wrap in `kind: 'plugin'`):* Degrades standard supervised and peer waits to
  human-only `waiting:plugin` on schema 16 instead of keeping them working.
- **D3 — HTTP transport for `POST /runs/wait` (2026-12-02): Option (a) (bounded JSON long-poll).**
  Hold each request up to `holdSeconds` (default 25 s; 15 s with `onHeartbeat`; max 60 s), wake
  immediately on lifecycle events, and keep `waitForRuns`'s `heartbeatMs` timer refreshing entries
  from each chunk.
  *Reason:* Works through SSE-buffering proxies, stays typed in Hono `AppType`, and preserves custom
  `heartbeatMs` test overrides.
  *Why not (b) (SSE stream):* Adds proxy-buffering fragility and custom framing without improving
  wake latency.
- **D4 — Non-worker `run.execution-ended` proof in E3 (2026-12-02): Option (a) (`RunManager`
  `!isActive`).** Publish `run.execution-ended` for non-worker tasks from `RunManager` across
  `#dropActive`, every sessionless/bypass terminal path, and recovery, accepting the weaker
  session-close proof until E4 moves process containers into core.
  *Reason:* Delivers the final event contract now without duplicating E4's workspace/scope work.
  *Why not (b) (write `.execution.json` for non-workers in E3):* Couples E3 to `worker-scope/`
  before E4 extracts it into core.
- **D5 — Default `mode` across wait surfaces (2026-12-02): `any` everywhere, plus `one`.** Change
  `hsq task wait` default `--mode` from `all` to `any` so `hsq task wait`, MCP `task_wait`,
  `POST /runs/wait`, and `cezar_wait` share default `any`, and add `one` (requires exactly one id)
  to all four. Breaking change in S4: PR title takes `!`, S4 adds a `CHANGELOG.md` entry, and S4
  updates `docs/areas/cli.md` and `hsq task wait --help` (`task-cli/cli.ts:138`) to document the
  new default.
  *Reason:* One default across every wait surface removes a quiet mismatch between CLI and MCP.
  *Why not keeping `--mode all` on CLI:* Leaves `hsq task wait` disagreeing with MCP `task_wait`,
  `POST /runs/wait`, and `cezar_wait`.

## Case tables

### Both ends

Every state at the waiter end (agent registering/holding `kind: 'task'` or operator holding
`POST /runs/wait`) and the target end (awaited task's lifecycle).

| State | Waiter (register / hold) path behavior | Target (settlement / event) path behavior |
| --- | --- | --- |
| `queued` | **Agent:** refuses registration (`incompatible_state` in `workflows/run/task-wait-kind.ts` or `session_replaced` / `run_not_running` in `wait-registry.ts:122`). Open waits stay armed while a waiter queues a continuation. **Operator:** stateless HTTP caller. | Live, not settled, attention `none` (`queued`). Wait stays open. If cancelled while queued, `run.execution-ended` (`settled: true`) resolves the wait. |
| `running` | **Agent:** accepts registration (up to `WAIT_LIMIT`; identical target+mode+`for` deduplicates; changed deadline refuses `duplicate_deadline`). Parks at turn end (`waiting:workers` or `waiting:peer`). | Live, not settled, attention `running`. Stays open unless `for` includes `'message'` and target sends an undelivered peer message. |
| `waiting` | **Agent:** accepts registration while live session is open; refuses `incompatible_state` otherwise. Human or worker messages wake the waiter and keep the wait open. | **`for: ['settled']`:** stays open (even after 15 min idle close, because status is `waiting`). Supervised worker park posts a park notice without closing the wait. **`for` / `until` containing `'attention'`:** resolves immediately on `needs-you` or `needs-permission`; stays open on `waiting-on-workers`, `waiting-for-ci`, `waiting-for-merge`, `waiting-for-command`, `monitoring`, `usage-limit`, or `waiting-for-capacity`. |
| `Finish pending` | **Agent:** refuses registration with `root_finish_pending`. Open waits stay blocked from waking and cancel when Finish settles. | Stays `waiting` until Finish commits `done`/`review` and emits `run.execution-ended`, which resolves `settled` and `attention` waits. |
| `stopping` | **Agent:** refuses registration (`run_stopping` / `incompatible_state`). `cancelAll` cancels open waits on Stop; stopping waiter takes no self-wake. | Still active (`isTaskExecutionEnded` false) until session exits and `#dropActive` / `commitWorkerExecutionComplete` emits `run.execution-ended`. Never fires early on `stopping: true`. |
| `review` | **Agent:** refuses registration (`incompatible_state` / `run_not_running`). Stale open waits cancel. | Terminal (`review`, `needs-review`). **`attention`:** matches immediately on `run.attention-changed`. **`settled`:** matches once `run.execution-ended` fires. |
| `done` | **Agent:** refuses registration (`incompatible_state`). Stale open waits cancel. | Terminal (`done`). Matches `settled` and `attention` once `run.execution-ended` fires. |
| `failed` | **Agent:** refuses registration (`incompatible_state`). A failed waiter holding owed results keeps resolving open waits without waking until human Continue or Stop. | Terminal (`failed`, bucket `error`). **`attention`:** matches on `run.attention-changed` (`hold-failure` enters `waiting:usage-limit` and skips `failed`; `withdraw-hold` enters `failed` + `run.execution-ended`). **`settled`:** matches once `run.execution-ended` fires. |
| `cancelled` | **Agent:** refuses registration (`incompatible_state`). `cancelAll` cancels open waits. | Terminal (`cancelled`). Matches `settled` and `attention` once `run.execution-ended` fires. |
| `deleted` | **Agent:** `onRunDeleted` calls `waitEngine.forgetRun(waiterId)`, disarming timers and watches. | `run.deleted` fires. **Supervised:** reads retained result via `readDeletedWorkerResult` (E2 `TaskResults` first, then legacy); if waiter's executing turn destroyed all selected workers, cancels the wait. **Peer:** resolves `reason: 'deleted'` (after checking undelivered peer messages). **Operator:** target becomes `{ id, status: 'missing' }` and matches `settled` and `attention`. |
| `history deletion pending` | **Agent:** refuses registration (`incompatible_state`). Reconciler skips the waiter. | Row stays present until `run.deleted` commits; retained result already holds its settled outcome for supervised waits. |
| `restart` | **Agent:** `RunStore.open` maps on-disk `worker`/`peer` + `taskWaitExtras` to `task`/`request`; `RunRecovery.recover` re-arms open waits from stored deadlines (`waitEngine.rearm`). **Operator:** `503`/EOF triggers bounded client retry (500 ms, 1 s, 2 s) and resumes holding. | Recovery runs first (`settleOrphanWorkerGenerations`, `recoverLiveRun`). Interrupted `running` target that re-queues stays `isActive: true` and does not settle waits; targets left terminal emit `run.execution-ended` after recovery. |
| `other process owns it` | **Agent:** foreign run is read-only (`claims.writeRefusal`); this process never registers, mutates, or reconciles its waits. | Foreign writes do not emit on local `store.lifecycle`. **Agent:** foreign roots are skipped. **Operator (`POST /runs/wait`):** detects `runOwnership(id) === 'foreign'` and arms one 5 s cold-recheck timer. |
| `unreadable record` | **Agent:** unreadable waiter cannot load or register; left untouched in `runs.db`. | `getRun(id)` is `undefined` while `isUnreadable(id)` is `true`. **Never treated as deleted or missing:** agent `task` wait keeps target pending; `POST /runs/wait` reports `{ id, status: 'unreadable' }` and waits until readable or timeout. |

### Transitions out

Based on `RUN_EXITS` (`runs/run-exits.ts`) and `RUN_STATES` (`workflows/run-states.ts`). E3 adds no
`RunStatus` and no `RUN_EXITS` entry; it replaces `worker` and `peer` wait rows in `WAIT_KINDS`
with `task` and `request` while keeping `workflows/run-states.test.ts` green.

| State | Trigger | Who or what fires it | Behavior at shipped defaults |
| --- | --- | --- | --- |
| `queued` | Slot frees; launch fails; Stop; restart | `scheduler` / `engine` / `human` / `recovery` | Unchanged (`start` → `running`; `fail-start` → `failed` + `run.execution-ended`; `cancel` → `cancelled` + `run.execution-ended`). |
| `running` | Turn ends with open supervised `task` or `request` wait as top wait | `runner` | `park-release` → `waiting:workers`; slot freed; idle timer armed. |
| `running` | Turn ends with open peer `task` wait as top wait | `runner` | `park-release` → `waiting:peer`; slot freed; idle timer armed. |
| `running` | Second blocked `cezar_done` with live supervised tasks or open sent requests | `runner` | Opens deadline-less `source: 'cezar'`, `via: 'completion'` `task` or `request` wait; parks via `park-release` (`running.completion-wait`) or `park` (`running.requests-wait`, `workflows/run-states.ts:129-131`) → `waiting:workers` (or `waiting:human`/`waiting:plain` if full, or `budget` human wait if budget spent). |
| `running` | Other exits (done, review, fail, hold, ask, permission, PR/process/timer/subagent park, Stop) | `runner` / `engine` / `timer` / `human` | Unchanged. Terminal exits emit `run.execution-ended` after `#dropActive` or `commitWorkerExecutionComplete`. |
| `waiting:permission` | Human answers permission prompt | `human` | Human-only (authorization is the user's). `run.attention-changed` fires on entry and exit. |
| `waiting:human` | Human answers or sends Continue; parent replies to routed worker question; 15 min idle closes `no-wait` | `human` / `parent` / `timer` | Human-only (question is the user's gate). `run.attention-changed` fires on entry and exit. |
| `waiting:usage-limit` | `autoResumeAt` arrives; human Continue; per-task cancel; Archive; Stop with open waits/refusals or live workers; hold cap/missed window | `timer` / `human` / `engine` | Unchanged (`continue-line` → `queued`; `withdraw-hold` → `failed` + `run.execution-ended`; Stop with nothing open is refused, `workflows/run-states.ts:219-222`). |
| `waiting:workers` | Awaited supervised tasks emit `run.execution-ended` (terminal) or `run.attention-changed` (when `for` includes `'attention'`) or `run.deleted`, matching `mode`; OR `request` wait settles | `worker` / `watcher` | Resolves free (0 wakes); joins regular line → `resume` (`running`) or `continue-line` (`queued`) if session closed. |
| `waiting:workers` | Agent `task`/`request` wait deadline passes (1–7,200 s; completion wait has none) | `timer` | Resolves `timeout` (free); wakes as above. |
| `waiting:peer` | Named peer sends undelivered peer message (`for` includes `'message'`), or emits `run.execution-ended` / `run.attention-changed` (`for` includes `'attention'`) / `run.deleted` | `peer` / `watcher` | Resolves `outcome`; charges 1 wake; wakes via regular slot. |
| `waiting:peer` | Peer `task` wait resolves `outcome` at spent wake budget (40) | `peer` / `watcher` | Wait cancelled with cap note; `budget` human wait opens → `waiting:human` (`run.attention-changed` fires `needs-you`). |
| `waiting:peer` | Peer `task` wait deadline passes (1–7,200 s) | `timer` | Resolves `timeout` (free, even at spent budget); wakes via regular slot. |
| `waiting:subagents`, `:pr`, `:plugin`, `:process`, `:timer`, `:capacity` | Existing triggers | Existing actors | Unchanged (`waiting:capacity` 3rd failure emits `run.execution-ended`). |
| `waiting:plain` | Human Continue/message/Finish/Stop; or owned worker 15 min idle settles done | `human` / `timer` | Human-only for roots (no wait open, nothing owed). Sessionless Finish emits `run.execution-ended`. |
| `review` | Human accepts, sends back (Continue), opens draft PR, or stops | `human` | Human-only (review gate off at shipped defaults). `run.attention-changed` fires `needs-review` on entry. |

### Resume cases

Based on `parkReason` and `workflowCursor` (ADR 0064).

| Case | What resumes it, and the step, session and runner it resumes | Behavior at shipped defaults |
| --- | --- | --- |
| Queued continuation across restart | `RunRecovery.recover` (`reviveQueuedRun`) resumes `continuationMessage` on `continuesStepId` / `workflowCursor`, reusing `resumableSessionId` on the recorded runner. | Open `task` and `request` waits re-arm from stored deadlines. While queued (`isActive === true`), `run.execution-ended` does not fire. |
| Continuation with no session | `queueSessionlessWaitWake` or human Continue opens a fresh session on the recorded step and runner. | After 15 min idle close, `queueSessionlessWaitWake` moves (`park-for-wake` → `continue-line`) and opens a fresh session (`sessionlessPrompt` keeps `priority: 1` for supervised `task`/`request` and `priority: 3` for peer `task`), then delivers the resolved wait text at turn end. |
| Mixed-runner workflow step | `atContinue` / `continuationDefStep` resolves the resumed step's runner, account, model, and effort. | `withExecutionAccount` checks the resumed step's account before admitting a resolved `task` wait's wake. A held account keeps the wake queued without falsely firing `needs-you`. |
| Multi-step workflow resumed mid-way | `workflowCursor` resumes the incomplete/failed step, then `queueWorkflowRemainder` queues remaining steps. | Step-to-step `requeue` keeps `isActive === true`, so `run.execution-ended` never fires mid-workflow. `until: 'settled'` waits for the final step's `#dropActive`. |
| Human Continue racing automatic wake | Both enter `ContinuationAcceptance.admitContinuation` under `runPins.pin(runId, 'continue')`. | If human Continue wins on a waiter, `commitContinuation` resets `automaticWakes = 0`, clears `waitDeliveryFailures`, and delivers the owed wait result. If human Continue wins on a target while `POST /runs/wait` holds, target re-enters `running` and the hold stays open. |
| Open `task` wait across restart | `RunStore.open` decodes on-disk `worker`/`peer` + `taskWaitExtras` into `task`/`request`; `RunRecovery.recover` settles orphans, reconciles, and re-arms. | Overdue deadlines resolve at once; already-settled targets (or retained deleted-worker results) resolve and wake; running targets re-arm. `wakeInputId` prevents duplicate delivery. |
| Supervised task resumed while wait is open | `worker resume` or operator Continue bumps `executionRevision` (`continuation-acceptance.ts:171-174`). | `reconcileTaskWait` updates the open wait's `revisions` entry and drops stale unproved outcomes, following the new execution until `run.execution-ended`. |
| `task` wait resolving during usage-limit hold | `waitEngine.resolveWait` commits the resolved wait; `canQueueWaitWake` (`wake-admission.ts:266`) skips queueing while held. | Hold stays intact (`waiting:usage-limit`); `autoResumeAt` or human Continue delivers the resolved wait with the resumed turn. |
| Peer `task` wait resolving at spent budget (40) | `waitEngine.resolveWait` checks `chargesBudget(settled)` (`relation === 'peer' && reason !== 'timeout'`) and calls `wakeCapReached`. | Wait cancels with cap note, `budget` human wait opens (`waiting:human`), and `run.attention-changed` fires `needs-you`. Empty timeout (`reason: 'timeout'`) stays free. |

### Saved-data read and downgrade cases

| Saved record on disk (schema 16) | Reader / path | Result at shipped defaults |
| --- | --- | --- |
| Open `kind: 'worker'` with `workerIds` (agent or `source: 'cezar'` completion) | E3 `RunStore.open` → `parseRunRecords` → `RunRecovery.recover` | Decodes to `kind: 'task'` (`for: ['settled']`, `relation: 'supervised'`), re-arms, resolves on `run.execution-ended` or deadline. |
| Open `kind: 'worker'` with `requestIds` | E3 `RunStore.open` → `parseRunRecords` → `RunRecovery.recover` | Decodes to `kind: 'request'`, re-arms, resolves on request settlement or deadline. |
| Open `kind: 'peer'` wait | E3 `RunStore.open` → `parseRunRecords` → `RunRecovery.recover` | Decodes to `kind: 'task'` (`for: ['message', 'settled']`, `mode: 'any'`, `relation: 'peer'`), re-arms, resolves on peer message, settlement, deletion, or deadline. |
| E3 wait with `taskWaitExtras` (`for: ['attention', 'settled']` or peer `mode: 'all'`) | E3 `RunStore.open` → `parseRunRecords` | Decodes with full `for`, `mode`, `revisions`, `outcomes`, `wakeInputId` restored from `taskWaitExtras`. |
| E3 wait (standard or with `taskWaitExtras`) opened by a **schema-16 binary** | Schema-16 `RunStore.open` → `parseRunRecords` + `raw-record.ts` | Row stays readable (including `waitRegistrations`). `raw-record.ts` preserves `taskWaitExtras` across writes. Standard waits resolve normally; E3-only waits degrade to schema-16 `worker`/`peer` semantics. |
| `waitRegistrations[]` receipt for a `task` or `request` wait | E3 `parseRunRecords` + `replayRegistration` / Schema-16 `parseRunRecords` | Stored as strict schema-16 `worker`/`peer` + `taskWaitExtras`; schema-16 parses cleanly without dropping the row, and E3 replays through the same boundary mapper. |
| Fallback `.ai/cezar/` run with saved `worker` or `peer` waits | Cold/read-only `decodeRunRow` / `parseRunRecords` | Maps deterministically in memory on every read; zero writes to `.ai/cezar/`. |
| Corrupted wait entry in `waits` / `lastWaits` or invalid `taskWaitExtras` entry | `parseRunRecords` (`runs/run-decode.ts:85-105`) | Bad wait entry drops with `lastWaitsError = UNREADABLE_WAIT`; bad `taskWaitExtras` entry drops individually; sibling waits and the run record survive. |

## Plan

Four sequential slices. Every slice is **Extends**, lands on `main` alone, and keeps `main` usable
at shipped defaults. E2 (hearsay-tools/squawk#4628 to hearsay-tools/squawk#4631) is already merged
on `main`.

### Shared-file map across E3 slices

| File | Slices | Notes |
| --- | --- | --- |
| `packages/cezar/src/runs/lifecycle.ts`, `runs/store.ts`, `runs/ports.ts` | S1, S2 | S1 adds derived events and `publishExecutionEnded`; S2 wires wait/reconciler consumers. |
| `packages/cezar/src/workflows/run/family-reconciler.ts` | S1, S2 | S1 subscribes to `run.execution-ended` and `run.deleted`; S2 removes `delegation/wait.ts` and worker-wait reconciliation. |
| `packages/cezar/src/workflows/run/wait-engine.ts`, `wait-kinds.ts`, `wait-registry.ts` | S2 | Registers core `task` wait kind and delegation `request` wait kind. |
| `packages/contract/src/runs.ts`, `packages/contract/src/waits.ts` | S2 | Adds `taskWaitEntrySchema`, `requestWaitEntrySchema`, `taskWaitExtras`. |
| `packages/contract/src/index.ts`, `packages/cezar/src/server/runs-routes.ts` | S3 | Exports `task-wait.ts` and mounts `POST /runs/wait`. |
| `packages/cezar/src/task-cli/watch.ts`, `operations.ts`, `cli.ts`, `features/mcp/tools.ts` | S4 | Moves CLI/MCP waits onto `POST /runs/wait` and applies D5. |

---

### S1 (hearsay-tools/squawk#4703) — Derived lifecycle facts (`run.attention-changed`, `run.execution-ended`) and webhooks migration

- **What:**
  - Add `AttentionSnapshot`, `run.attention-changed`, and `run.execution-ended` to
    `RunLifecycleEvents` in `runs/lifecycle.ts`; derive `AttentionSnapshot` once in `publishRunWrite`.
  - Add `publishExecutionEnded` on `RunStore` and `WorkerExecutionsState`
    (`runs/worker-executions-registry.ts`, `runs/store.ts`, `runs/ports.ts`).
  - Replace the synthetic `run.updated` publish in `delegation/worker-executions.ts:208` with
    `publishExecutionEnded`.
  - Emit `run.execution-ended` for non-worker tasks from `RunManager` at `#dropActive`
    (`workflows/run.ts:472-490`), all sessionless/bypass terminal exits (`run-cancel.ts`,
    `run-finish.ts`, `withdraw-hold`, and pre-`#activate` start/continue/revival failures per
    Decision 1), and post-recovery settlement (`workflows/run/run-recovery.ts`), and export
    `isTaskExecutionEnded(run, store, isActive)`.
  - Write the optional top-level `executionEnded: { revision, at }` marker for non-worker tasks
    after the final autosave, before `run.execution-ended` (Decision 1); add it to
    `runRecordSchema` and salvage it in `runs/run-decode.ts`.
  - Subscribe `FamilyReconciler` (`workflows/run/family-reconciler.ts`, wired in
    `workflows/run.ts:263-271`) directly to `run.execution-ended` and `run.deleted`. Remove
    `reconcileSettledFamilies` from `workflows/run/run-settlement.ts` and `rootsAwaitingPeer` from
    `workflows/run/wake-admission.ts` (**removes 2 baseline entries**: 47 → 45).
  - Move `TaskWebhook` (`features/webhooks/webhook.ts`) off `run.updated` + `deriveWebhookState`
    onto `run.attention-changed` (keeping `asksQuestion` at line 269 for payload hydration).
- **Reversibility tier:** `Extends`.
- **Files and regions:**
  - `packages/cezar/src/runs/lifecycle.ts`, `runs/store.ts`, `runs/ports.ts`,
    `runs/worker-executions-registry.ts`.
  - `packages/cezar/src/delegation/worker-executions.ts` (`commitWorkerExecutionComplete`).
  - `packages/cezar/src/workflows/run.ts`, `run-cancel.ts`, `run-finish.ts`, `run-recovery.ts`,
    `run-settlement.ts`, `wake-admission.ts`, `family-reconciler.ts`, `compose.ts` (and
    `run-start.ts`, `continuation-acceptance.ts`, `continuation-session.ts`, `queued-revival.ts` if
    publishing at exit sites instead of one `run.status-changed` guard).
  - `packages/cezar/src/features/webhooks/webhook.ts`.
  - `packages/cezar/src/lint/layer-import.baseline.json` (remove 2 entries).
- **Tests:**
  - `packages/cezar/src/runs/lifecycle.test.ts` (`run.attention-changed` including same-rung
    webhook-state transitions and `live-release` silence; `run.execution-ended`).
  - `packages/cezar/src/features/webhooks/webhook.test.ts` (`task.status` and `task.question` solely
    from `run.attention-changed`, including `waiting-workers` ↔ `waiting-other`).
  - `packages/cezar/src/workflows/run/task-execution-ended.test.ts` (new): the marker matches the
    current revision only after the final autosave; a task that another cockpit owns is not ended
    while its marker lags, even though this process's `isActive` is false; a terminal pre-E3 run
    with no marker and no foreign owner counts as ended; a marker older than `executionRevision`
    (an older binary continued the task, or a crash before the new marker) counts as ended for
    ownership `held`, `free` and `orphaned`, and stays pending for `foreign`, `fallback` and
    `quarantined`.
  - `packages/cezar/src/workflows/run-settlement-engine.test.ts` (including non-`#dropActive`
    non-worker exit paths: queued cancel, sessionless Finish, hold withdrawal, pre-`#activate`
    failure, post-recovery settlement), `workflows/worker-wait-settlement.test.ts`,
    `workflows/peer-waits.test.ts`.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/runs/lifecycle.test.ts packages/cezar/src/features/webhooks/webhook.test.ts packages/cezar/src/workflows/run-settlement-engine.test.ts packages/cezar/src/workflows/worker-wait-settlement.test.ts packages/cezar/src/workflows/peer-waits.test.ts --wait 60000
npm run typecheck
npm run lint
```

---

### S2 (hearsay-tools/squawk#4704) — Core `task` wait kind, `request` wait kind, `cezar_wait` switch, and boundary codec (`!`)

PR title takes `!` and adds a `CHANGELOG.md` entry because `cezar_wait` removes `kind: 'worker'`
and `kind: 'peer'` with no aliases (D1).

- **What:**
  - Define `taskWaitEntrySchema` (`kind: 'task'`, condition field `for`), `requestWaitEntrySchema`
    (`kind: 'request'`), and `taskWaitExtraSchema` in `packages/contract/src/waits.ts`, keeping
    `storedWorkerWaitEntrySchema` and `storedPeerWaitEntrySchema` for the boundary codec. Add
    optional `taskWaitExtras` to `runRecordSchema` in `packages/contract/src/runs.ts`. Update
    `openWaitSchema`, `waitSchema`, `waiting-on.ts`, and `attention.ts`.
  - Switch `cezar_wait` (`packages/contract/src/wait-tools.ts`,
    `workflows/run/wait-input-descriptors.ts`, and every prompt/tool/registry/error/lint/doc surface
    listed in Decision 2) to `kind: 'task'` (`ids`, `mode`, `for`, `timeout_seconds`) and
    `kind: 'request'` (`request_ids`, `mode`, `timeout_seconds`) with no `worker`/`peer` aliases.
  - Add `runs/task-wait-codec.ts` to map on-disk schema-16 `worker`/`peer` + `taskWaitExtras` to
    and from in-memory `task`/`request` across `waits`, `lastWaits`, and `waitRegistrations[].wait`
    in `runs/run-decode.ts`, `runs/run-persistence.ts`, and `runs/run-row.ts`. Keep
    `RUN_DATABASE_SCHEMA_VERSION = 16`.
  - Add core `workflows/run/task-wait-match.ts` (`matchTaskWait`, `combineTaskWaitMode`; Decision 2).
    `task-wait-reconcile.ts` calls it for every match.
  - Add core `workflows/run/task-wait-kind.ts` and `workflows/run/task-wait-reconcile.ts`
    (registered in `registerCoreWaitKinds`), covering all rows of Decision 2 (`for` matching,
    `executionRevision` tracking, `readDeletedWorkerResult` reads, executing-turn destroy
    cancellation, parked-worker notices, and relation-based `chargesWake`).
  - Split `kind: 'request'` into `delegation/request-wait-kind.ts` (registered in
    `built-in-wait-kinds.ts`), delete `delegation/wait-kinds.ts` and `delegation/wait.ts`, and
    remove `workflows/run/family-reconciler.ts` → `delegation/wait.ts` from
    `lint/layer-import.baseline.json` (**45 → 44 total, 27 in `delegation/`**).
  - Update `workflows/wait-scope.ts`, `wait-engine.ts`, `wait-registry.ts`, `wait-registration.ts`,
    `run-cancel.ts`, `completion-gate.ts`, `wake-admission.ts`, `delegation/park-notice.ts`,
    `delegation/service.ts`, `activity/wait.ts`, `runs/wait-helpers.ts`, `workflows/run-states.ts`,
    and `packages/web/src/routes/task-thread/run-waits.tsx` (union branches only, no visual change).
- **Reversibility tier:** `Extends` (no schema bump; see [rollback plan](#9-reversibility-tier-and-rollback-plan)).
- **Files and regions:**
  - `packages/contract/src/waits.ts`, `runs.ts`, `wait-tools.ts`, `waiting-on.ts`, `attention.ts`.
  - `packages/cezar/src/runs/task-wait-codec.ts` (new), `runs/run-decode.ts`,
    `runs/run-persistence.ts`, `runs/run-row.ts`, `runs/legacy-waits.ts`, `runs/wait-helpers.ts`.
  - `packages/cezar/src/workflows/run/task-wait-kind.ts` (new), `task-wait-reconcile.ts` (new),
    `task-wait-match.ts` (new), `wait-kinds.ts`, `wait-kind-registry.ts`, `workflows/wait-kind-ids.ts`, `wait-engine.ts`,
    `wait-registry.ts`, `wait-input-descriptors.ts`, `wait-input-defaults.fixture.json`,
    `wait-registration.ts`, `workflows/wait-scope.ts`, `family-reconciler.ts`, `completion-gate.ts`,
    `run-cancel.ts`, `wake-admission.ts`, `workflows/run-states.ts`, `workflows/turn-end.ts`.
  - `packages/cezar/src/ci-wait/tool-catalog.ts`, `ci-wait/errors.ts`.
  - `packages/cezar/src/built-in-wait-kinds.ts`, `delegation/request-wait-kind.ts` (new),
    `delegation/wait-kinds.ts` (removed), `delegation/wait.ts` (removed),
    `delegation/park-notice.ts`, `delegation/service.ts`, `delegation/provision.ts`,
    `activity/wait.ts`, `lint/layer-import.baseline.json`, `lint/owner-policies.ts`.
  - `packages/web/src/routes/task-thread/run-waits.tsx`.
  - `docs/waits.md`, `docs/areas/workflows.md`, `docs/areas/cli.md`, `CHANGELOG.md`.
- **Tests:**
  - `packages/contract/src/waits.test.ts`, `packages/contract/src/attention.test.ts`.
  - `packages/cezar/src/workflows/run/task-wait-match.test.ts` (new: every `for` value and
    combination, settled-implies-attention, message before settled, missing vs unreadable, each
    `mode`).
  - `packages/cezar/src/workflows/run/task-wait-reconcile.test.ts` (new: `for` subsets, `mode`,
    revision tracking, deleted retained result, unreadable target, executing-turn destroy cancel,
    free supervised wake vs charged peer wake + spent-budget cancel).
  - `packages/cezar/src/runs/task-wait-codec.test.ts` (new): a live wait and its registration
    receipt with the same `waitId` keep separate extras and both decode in full after a restart,
    including an open peer `mode: 'all'` wait with partial outcomes whose on-disk bytes equal its
    receipt's, and two receipts of one wait taken before and after an outcome (deduplicated
    registration), each decoding to its own snapshot; a row with more than 256 receipts that need
    extras round-trips with every extra kept.
  - `packages/cezar/src/runs/task-wait-codec.test.ts` and
    `packages/cezar/src/runs/run-persistence-saved-runs.test.ts`: round-trip mapping for `waits`,
    `lastWaits`, `waitRegistrations`, and `taskWaitExtras`; schema-16 downgrade proof (every row
    stays readable, `raw-record.ts` preserves `taskWaitExtras`, standard waits resolve normally,
    E3-only waits degrade to `worker`/`peer` semantics); stale extras (a schema-16 binary resolves a
    wait that has a `taskWaitExtras` entry, then E3 reads it: the `basis` differs, the extra drops,
    and the on-disk resolution stands).
  - `packages/cezar/src/workflows/run-states.test.ts`, `workflows/worker-wait.test.ts`,
    `workflows/peer-waits.test.ts`, `workflows/worker-wait-conversations.test.ts`,
    `workflows/run/wait-engine.test.ts`, `activity/read-model.test.ts`,
    `packages/web/src/routes/task-thread/run-waits.test.tsx`,
    `packages/web/src/routes/task-thread/run-relationships.test.tsx`.
- **Acceptance check:**

```sh
squeal run tests packages/contract/src/waits.test.ts packages/cezar/src/runs/task-wait-codec.test.ts packages/cezar/src/runs/run-persistence-saved-runs.test.ts packages/cezar/src/workflows/run-states.test.ts packages/cezar/src/workflows/worker-wait.test.ts packages/cezar/src/workflows/peer-waits.test.ts packages/web/src/routes/task-thread/run-waits.test.tsx --wait 60000
npm run typecheck
npm run lint
```

---

### S3 (hearsay-tools/squawk#4705) — Server-held HTTP wait route (`POST /api/v1/p/:projectId/runs/wait`)

- **What:**
  - Add `taskWaitHttpRequestSchema`, `taskWaitHttpEntrySchema`, and `taskWaitHttpResponseSchema` in
    `packages/contract/src/task-wait.ts` and export from `packages/contract/src/index.ts`.
  - Implement `packages/cezar/src/server/task-wait.ts` (`holdTaskWait`), which matches only
    through `matchTaskWait` and `combineTaskWaitMode` (Decision 2): immediate snapshot check,
    `store.lifecycle` subscription (`run.attention-changed`, `run.execution-ended`, `run.deleted`,
    `store.closed`), `AbortSignal` cleanup, bounded `holdSeconds` chunk timer, and 5 s cold-recheck
    only when a requested id is foreign-owned.
  - Mount `POST /runs/wait` in `packages/cezar/src/server/runs-routes.ts` with `jsonZodValidator`
    and update `server/contract-parity.runs.test.ts`.
- **Reversibility tier:** `Extends`.
- **Files and regions:**
  - `packages/contract/src/task-wait.ts` (new), `packages/contract/src/index.ts`.
  - `packages/cezar/src/server/task-wait.ts` (new), `server/runs-routes.ts`,
    `server/contract-parity.runs.test.ts`, `workflows/run/task-wait-parity.test.ts` (new).
- **Tests:**
  - `packages/cezar/src/server/task-wait.test.ts` (new: per-entry `matched` and `reason`, with a
    `done` task still in execution and a settled `failed` task under `any`; immediate match, live `run.attention-changed`
    wake, live `run.execution-ended` wake — proving `for: ['settled']` waits for execution end —
    `run.deleted` → `missing`, unreadable row stays pending as `unreadable`, `mode: 'one' | 'any' | 'all'`,
    intermediate chunk `{ done: false, timedOut: false }`, final timeout `{ done: false, timedOut: true }`,
    client abort unsubscribes immediately, `store.closed` returns `503`, foreign-owned cold recheck,
    Host/Origin `403` guard, `for: ['message']` refused with `400`).
  - `packages/cezar/src/workflows/run/task-wait-parity.test.ts` (new): every case table row through
    a `cezar_wait` `kind: 'task'` wait and through `POST /runs/wait` gives the same match.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/server/task-wait.test.ts packages/cezar/src/workflows/run/task-wait-parity.test.ts packages/cezar/src/server/contract-parity.runs.test.ts --wait 60000
npm run typecheck
npm run lint
```

---

### S4 (hearsay-tools/squawk#4706) — Move `hsq task wait`, `hsq task start --wait`, and MCP `task_wait` onto server-held waits (`!`)

PR title takes `!` and adds a `CHANGELOG.md` entry per [D5](#product-decisions).

- **What:**
  - Rewrite `waitForRuns` (`packages/cezar/src/task-cli/watch.ts:176-222`) to call `POST /runs/wait`
    in bounded long-poll chunks instead of polling `GET /run-summaries` every 1.5 s.
  - Apply [D5](#product-decisions): default `mode: 'any'` across `hsq task wait`, MCP `task_wait`,
    and `POST /runs/wait`, add `mode: 'one'` to all of them, and update `hsq task wait --help`
    (`task-cli/cli.ts:138`), `docs/areas/cli.md`, and `CHANGELOG.md`.
  - Rename the condition `until` to `for` on `hsq task wait`, `hsq task start --wait`,
    `hsq task log --follow` (`--for`, repeatable or comma-separated; `--until` removed with no
    alias) and on MCP `task_wait` input and output (Decision 3). Update `--help`,
    `features/mcp/tools.ts` tool text, `docs/areas/cli.md` and `CHANGELOG.md`.
  - Preserve `waitForRuns`'s `heartbeatMs` timer (refreshing `entries` from each chunk response)
    for MCP 15 s progress notifications and sub-second test overrides; wire `AbortSignal` directly
    to in-flight requests; add bounded reconnect backoff (`500 ms → 1_000 ms → 2_000 ms`, max 3
    consecutive failures) on `503` / network drops.
  - Measure after Squeal rule-5 selection counts on `main`, record the before/after delta table in
    this spec and [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md), and mark this spec
    `Status: done`.
- **Reversibility tier:** `Extends`.
- **Files and regions:**
  - `packages/cezar/src/task-cli/watch.ts`, `task-cli/operations.ts`, `task-cli/cli.ts`.
  - `packages/cezar/src/features/mcp/tools.ts`.
  - `docs/areas/cli.md`, `CHANGELOG.md`, `.ai/specs/2026-12-02-task-waits.md`,
    `.ai/specs/2026-11-18-plugin-core-roadmap.md`.
- **Tests:**
  - `packages/cezar/src/task-cli/watch.test.ts` (update mocks to `POST /runs/wait`; exit code from `matched` entries only; add immediate
    wake, chunked long-poll timeout, `AbortSignal` cancel, transient `503` reconnect, persistent
    unavailability exit `2`, `mode: 'one'`, default `mode: 'any'`, `--for` parsing and the removed
    `--until`).
  - `packages/cezar/src/task-cli/cli-arguments-values.test.ts`, `task-cli/cli.test.ts`,
    `features/mcp/tools.test.ts`, `features/mcp/http.integration.test.ts`,
    `features/mcp/stdio.integration.test.ts`.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/task-cli/watch.test.ts packages/cezar/src/task-cli/cli-arguments-values.test.ts packages/cezar/src/task-cli/cli.test.ts packages/cezar/src/features/mcp/tools.test.ts packages/cezar/src/features/mcp/http.integration.test.ts packages/cezar/src/features/mcp/stdio.integration.test.ts --wait 60000
npm run typecheck
npm run lint
```
