# Task results: every task has a result
Status: done

Epic: hearsay-tools/squawk#4627 (E2 of [the task supervision track](2026-11-30-task-supervision-primitives.md), under
hearsay-tools/squawk#4589).
Slices: S1 hearsay-tools/squawk#4628, S2 hearsay-tools/squawk#4629, S3 hearsay-tools/squawk#4630,
S4 hearsay-tools/squawk#4631.
Builds on [ADR 0058](../../docs/adr/0058-task-workers.md),
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md),
[ADR 0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md),
[ADR 0075](../../docs/adr/0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md),
and [the orchestrator MCP server](2026-11-27-orchestrator-mcp-server.md).
Baseline: `681e5e5b7d986b5d26ad1a20ec1b89f648a49756` (`681e5e5b7`, 2026-12-01); verified against `origin/main` `54436f8cbab525a5c4992adb2482c72cb67e9d44` (`54436f8cb`, 2026-12-01).
Approved by the owner on 2026-12-01.
Paths are under `packages/cezar/src/` unless noted.

## Goal

Give every task a result that survives the removal of its worktree. A worker's result stops being a
worker-only feature stored on the parent run.

After E2:

- Every task has one result model: status, outcome, bounded last message summary, verified HEAD
  SHA, bounded diff snapshot, published artifacts and attachments, and a change report for `shared`
  workspaces.
- The task owns its result data under `runs/<runId>-results/` with a pointer on its own `RunRecord`.
  The supervisor's "I read revision N" acknowledgement lives in the optional top-level
  `workerAcknowledgements` array on the family root `RunRecord`.
- Squawk builds a task's result on request and before removing the task's worktree (automatic
  reclaim, manual reclaim, manual worktree removal, and worker destroy).
- `GET /api/v1/p/:projectId/runs/:id/result`, `hsq task result`, and MCP `task_result` expose the
  result with one shared contract shape and unchanged operator authority.
- The cockpit shows the stored diff snapshot when a task's worktree is gone.
- Saved worker results under `runs/<parentId>-worker-results/` and pre-E2 collected family records
  keep opening and reading unchanged (VISION principle 5).

## Out of scope

- **Private execution-ended proof for non-worker tasks:** E3 adds the universal execution-ended
  fact and server-held task waits. Until E3, non-worker tasks derive `settled` from run status and
  active-manager state while workers keep `store.workerExecutions`.
- **Unified workspace kinds and verified teardown/removal for non-worker tasks:** E4 moves
  `worktreeTeardown`, process containment, and verified removal to every task.
- **Moving `delegation/readiness.ts` or the completion gate into core:** E5 moves supervisor
  readiness and question routing. E2 only stops `readiness.ts` from treating any stored result as
  supervisor acknowledgement.
- **Unifying `hsq worker collect` onto `hsq task result` and unifying task credentials onto the
  task API:** E6 moves `feature:workers` onto the task API and decides whether `worker collect`
  stays as an alias. In E2, `worker collect` keeps its private loopback route and
  `WorkerCollectedResult` wire shape.
- **Moving user attachments onto `task-files/`:** tracked in hearsay-tools/squawk#4572. E2 must not
  run in parallel with hearsay-tools/squawk#4572 (see [Decision 7](#7-relation-to-hearsay-toolssquawk4572-user-attachments)).
- **Deleting or migrating existing `<parentId>-worker-results/` directories on disk:** saved files
  stay where they are and remain readable.
- **Multi-host forwarding of `task_result` or cross-host task supervision:** excluded by the master
  spec and the multi-host epic (hearsay-tools/squawk#4536).

## Done when

- **Outcome:** Every task (standalone, root, or worker) produces a result on request and keeps its
  diff snapshot after worktree reclaim or removal. `hsq task result` and MCP `task_result` return
  the same `TaskResult` shape. The cockpit Changes tab, split Changes pane, and review diff panel
  render the stored diff with a snapshot banner when the worktree is gone. Saved pre-E2 worker
  results and pre-E2 collected family records keep reading. `RUN_DATABASE_SCHEMA_VERSION` stays
  unchanged, and older binaries open `runs.db` and keep unknown top-level fields through
  `runs/raw-record.ts`.
- **Proof:** Unit and integration tests cover task result storage, legacy fallback reads,
  supervisor acknowledgement separation in `workerAcknowledgements`, `raw-record.ts` round-trip
  preservation, pre-removal capture on reclaim and `POST /runs/:id/remove-worktree`,
  `GET /runs/:id/result`, `hsq task result`, MCP `task_result`, and cockpit fallback rendering. A
  cockpit browser spec verifies a task's stored diff renders after worktree reclaim. `npm run lint`
  passes with zero new `layer-import.baseline.json` entries (count stays 47). The before-and-after
  Squeal rule-5 selection table is recorded in this spec and the roadmap.
- **Failure:** Requesting a result for an unknown run id fails with HTTP `404`, CLI exit `2`, and
  MCP `isError: true`. An unreadable `runs.db` row fails with HTTP `409` and never reads as empty.
  An operator calling `hsq task result` on a worker or a worktree reclaim snapshotting a worker
  does **not** satisfy the supervisor's completion gate (`uncollected` stays blocked until the
  supervisor calls `worker collect` or `worker destroy`). A corrupted, oversized (over 3 MiB), or
  symlinked snapshot file is rejected and never returned as valid evidence.

## Evidence

All file paths and line numbers below were checked at `681e5e5b7` and verified against `origin/main`
`54436f8cb` (2026-12-01). Between `681e5e5b7` and `54436f8cb`, hearsay-tools/squawk#4622 edited
`packages/web/src/api/client-runs.ts`, `queries-runs.ts`, and `query-keys.ts`, shifting the cockpit
API line numbers noted below; all service and contract files cited are identical at both commits.

### Current worker-only result system

- **Evidence builder (`delegation/results.ts:39-63`):** `collectWorkerEvidence` requires
  `run.delegation?.role === 'worker'` (line 40). It reads the previous result from
  `store.workerResults.readWorkerResult(delegation.parentRunId, run.id)` (line 42), reads events
  via `store.eventLog.readEventsAsync(run.id)` (line 44), builds a 4,000-character bounded summary
  from `finalWorkerMessage` (lines 17, 45, 80-98), reads private execution state via
  `workerObservation` (line 49), reads HEAD and diff through `workspaceKindOf(run)` (lines 50-51,
  108-143), reads shared-workspace changes (lines 52, 68-72), and lists up to 32 published
  artifacts and image attachments (lines 53, 146-165).
- **Storage topic (`runs/worker-results.ts:30-90`):** `WorkerResultsTopic` (`store.workerResults`,
  port `WorkerResults` in `runs/ports.ts:125-131`) stores each snapshot at
  `runs/<parentId>-worker-results/<workerId>.<snapshotId>.json` (lines 35-37,
  `runs/project-run-sources.ts:78-84`). Reads require `parent.delegation.role === 'root'`, a
  matching receipt, and a pointer in `parent.delegation.results` (lines 40-43). Reads open with
  `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, enforce `isFile()` and a 3,145,728-byte cap (lines 46-48),
  run `upgradeRemovedRunnerResult` (`runs/legacy-run-rows.ts:142-148`, line 49), rebind fallback
  paths via `bindWorkerResultPath` (`runs/project-run-sources.ts:64-70`, line 50), and check
  pointer equality (`parentRunId`, `workerId`, `ownerRunId`, `revision`, `observedAt`, `snapshotId`,
  lines 51-52).
- **Atomic commit (`runs/worker-result-commit.ts:44-162`):** `commitStoreWorkerResult` redacts the
  result and diff text, checks ownership and revision/status match (lines 51-54, 73-87), skips
  writes when `sameWorkerResult` matches the stored snapshot (lines 33-37, 57-58), rejects obsolete
  revisions or older `observedAt` (lines 59-61, 101-110), writes `<path>.<uuid>.tmp` with
  `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` mode `0o600` + `fsyncSync`, renames into place,
  commits the updated `parent.delegation.results` via `commitDelegation`, and removes stale
  snapshot files (lines 136-162).
- **Deleted-worker retention (`runs/worker-results.ts:79-89`, `runs/run-retention.ts:94-147`):**
  When a worker's history is deleted, `deleteDelegatedRun` writes `receipt.deletion` (`pending` ->
  `complete`), rewrites the retained result's artifacts to `unavailable` then `deleted`, removes
  the worker's history files (line 115), and keeps the retained snapshot under
  `<parentId>-worker-results/` so `readDeletedWorkerResult` serves `delegation/service.ts:828`,
  `workflows/run/completion-gate.ts:41`, `workflows/run/family-reconciler.ts:249`, and
  `runs/run-retention.ts:87`. Before worker history deletion is allowed, `workerDeletionResult`
  (`delegation/worker-executions.ts:222-235`, line 226) also reads
  `store.workerResults.readWorkerResult(parent.id, id)` and checks `result.settled`,
  `result.cleanup === 'complete'`, `result.status`, `result.revision`, and `result.workspace`
  (excluding `state`, including `ownerRunId` and `resourceId`) against `child.delegation.workspace`.
  Only deleting the root removes `<parentId>-worker-results/` (line 140).
- **Project migration (`project-migration/plan.ts:184-196`, `project-migration/journal.ts:37`):**
  `evidenceKind` recognizes `<parentId>-worker-results/*.json` as `worker-result` and rewrites
  `result.workspace.path`, `result.diff.path`, and `result.artifacts.items[].path`.
- **Worker-only revision and execution proof:** Only workers have `executionRevision` and
  `executionStartSeq`, bumped only in `store.commitWorkerContinuation` (`runs/store.ts:725-732`).
  Non-worker Continue has two commit paths in `workflows/run/continuation-acceptance.ts` —
  `commitUntouchedContinuation` (lines 171-193, calling `this.host.move` at line 190) and
  `checkpointContinuation` (lines 270-279, calling `this.context.store.move` at line 278) — and
  neither bumps a revision. `workerObservation` (`runs/delegation-state.ts:7-11`) returns
  `settled: false` for every non-worker run.

### Current gaps for non-worker tasks

- **Reclaim preparation skips non-workers:** `reclaimWorktree` (`runs/retention.ts:252-254, 266-268`)
  calls `prepareReclaim` (`runs/removal-slots.ts:139-142`) before invoking `remove`
  (`releaseThenRemoveWorktree` with `onlyClean: !opts.discardWork`).
  The single registered preparation, `workerEvidencePreparation` (`delegation/removal-slot.ts:7-21`,
  registered in `built-in-run-slots.ts:13`), returns immediately when
  `run.delegation?.role !== 'worker'` (line 8). This covers automatic reclaim
  (`workflows/run/run-settlement.ts:121`, `serve-boot.ts:45`, `server/project-context.ts:567`) and
  manual reclaim (`POST /worktrees/reclaim` and `POST /worktrees/:runId/reclaim` in
  `server/repo-routes.ts:108-148`).
- **Manual worktree removal skips `prepareReclaim`:** `POST /runs/:id/remove-worktree`
  (`server/runs-routes.ts:858-872`) calls `releaseThenRemoveWorktree` directly (line 868, without
  `onlyClean`, removing both worktree and `run.branch`) and clears `worktreePath` and `branch`
  (line 869) without saving any result snapshot.
- **Other worktree-touching or non-removing paths:**
  - `DELETE /runs/:id` (`server/runs-routes.ts:874-887`) removes a non-worker worktree and branch
    (line 884) before deleting the run record and history files via `store.retention.deleteRun(id)`
    (no result survives task deletion; workers skip line 884 because `canDeleteRun` requires
    `destroy.phase === 'complete'` first).
  - Worker destroy (`POST /:workerId/destroy` in `delegation/routes.ts:78` and human
    `POST /runs/:id/worker-destroy` in `server/runs-routes.ts:245-252`) both run through
    `delegation/worker-cleanup.ts:356-412`.
  - Archive (`POST /runs/:id/archive`, `POST /runs/archive-finished`, `store.archive.*`,
    `pruneOldRuns`) never removes a worktree (`runs/run-archive.ts:97`); archiving a settled root
    only makes its workers eligible for later `reclaimWorktrees` (`workerFamilyEnded`,
    `runs/retention.ts:31-35`).
  - Orphan cleanup (`delegation/family-end.ts:72-81` `reclaimOrphanDirectory` and
    `git-worktree.ts:775` `pruneOrphans`) removes only directories with no run in `runs.db`.
  - Neither `hsq task` (`task-cli/operations.ts`, `task-cli/cli.ts`) nor MCP
    (`features/mcp/tools.ts`) has a worktree-removal or task-delete operation.
- **No operator result surface:** `server/runs-routes.ts` has no `/runs/:id/result` route.
  `task-cli/operations.ts`, `task-cli/cli.ts`, and `features/mcp/tools.ts` have no `result` /
  `task_result` operation.
- **Diff and Changes fail when the worktree is gone:** `GET /runs/:id/diff`
  (`server/runs-routes.ts:640-647`) returns plain text
  `(no worktree — this task ran directly in the repo working tree)` when `worktreeOf(run)` is null
  (`server/run-checkout.ts:25-28`). `GET /runs/:id/changes` (`server/runs-routes.ts:649-661`)
  returns HTTP `409` with `NO_WORKTREE` (`server/run-checkout.ts:33,115-118`) when the working
  directory is missing (`--no-worktree` tasks return `repoRoot` and `200`; `shared` workers read
  their host directory and return `409` only when the host directory is gone).
- **Cockpit diff views have no stored fallback:**
  - `packages/web/src/routes/task-git/task-changes.tsx` (`ChangesView` lines 50-165, `ChangesPane`
    lines 175-243) reads `useRunChanges` (`GET /runs/:id/changes`). On `409`, `isChangesRefused`
    (lines 102, 246-248) sets `hasWorktree: false` for `gitActionPolicy` and renders "No changes to
    show" (lines 260-267). `TaskPreviewLayout` (`packages/web/src/routes/task-thread/preview/task-preview-layout.tsx:27,105`)
    mounts `ChangesPane` in the split workbench.
  - `packages/web/src/components/run-diff.tsx` (`RunDiff`, lines 28-82) reads `useRunDiff`
    (`GET /runs/:id/diff`) and parses unified text with `parseUnifiedDiff`
    (`packages/web/src/lib/unified-diff.ts:99-139`). It is mounted by
    `packages/web/src/routes/task-thread/task-thread.tsx:624` and
    `packages/web/src/routes/task-thread/review-panel.tsx:62`.
  - `packages/web/src/api/client-runs.ts:195-229` (`194-228` at `681e5e5b7`),
    `packages/web/src/api/queries-runs.ts:189-211` (`180-202` at `681e5e5b7`), and
    `packages/web/src/api/query-keys.ts:27-28` (`23-24` at `681e5e5b7`) hold the run diff and
    changes client/query hooks.

### Corrections to facts in the master spec and ADR 0068

Checking the code at `681e5e5b7` surfaced five updates relative to
[the master spec](2026-11-30-task-supervision-primitives.md) and
[ADR 0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md):

1. **Layer baseline count after E1:** The master spec cites 70 total entries (53 targeting
   `delegation/` or `worker-scope/`). Because E1 (hearsay-tools/squawk#4590) already merged,
   `lint/layer-import.baseline.json` at `681e5e5b7` holds **47** entries total (**30** targeting
   `delegation/`, **0** targeting `worker-scope/`). Still **0** entries target
   `delegation/results.ts` or `delegation/removal-slot.ts`, confirming E2 removes 0 entries.
2. **Supervisor acknowledgement does not exist on the receipt today:** The master spec says "The
   supervisor's 'I read revision N' is a fact of the relation, kept where the receipt is" (Decision
   5). In today's code, `workerCreationReceiptSchema` (`packages/contract/src/delegation.ts:130-139`)
   has no such field and is `.strict()`. `parentReadiness` (`delegation/readiness.ts:19-20`) checks
   `result?.settled` and `result.status === run.status` on the full `WorkerCollectedResult` snapshot
   that `workflows/run/completion-gate.ts:40-41` loads via `store.workerResults.readWorkerResult` /
   `readDeletedWorkerResult` (which resolves through `parent.delegation.results[]`), while
   `activity/read-model.ts:150-154` reads `root.delegation.results[]` directly and checks only
   `workerId` and `revision` (`workerResultReferenceSchema`,
   `packages/contract/src/delegation.ts:257-261`, carries no `settled` or `status` field). Once
   non-supervisor callers or reclaim build a task's result, E2 adds explicit supervisor
   acknowledgement in the optional top-level `workerAcknowledgements` array on the family root
   `RunRecord` (D1, option (b)), so an operator read or worktree reclaim never clears the
   supervisor's done gate and no database schema bump is needed.
3. **`POST /runs/:id/remove-worktree` does not call `prepareReclaim`:** Generalizing
   `workerEvidencePreparation` covers automatic and manual reclaim (`runs/retention.ts:266`), not
   `POST /runs/:id/remove-worktree` (`server/runs-routes.ts:868`). E2 must capture the result on
   both paths.
4. **ADR 0068 open seam closed:** ADR 0068 (lines 112-113) notes a `RunStore` cast in
   `delegation/removal-slot.ts` (hearsay-tools/squawk#4091). At `681e5e5b7`, `ReclaimStore`
   (`runs/removal-slots.ts:40-45`) already types the narrow ports and `delegation/removal-slot.ts`
   contains no cast.
5. **Multi-host cockpit contention cleared for diff views:** The master spec's Order table made
   E2's cockpit slice wait for hearsay-tools/squawk#4541 and hearsay-tools/squawk#4542. Per the
   multi-host coordinator at `main` `54436f8cb`, the task detail, task thread, and diff views of
   `packages/web` are now free (only `global-tasks*.tsx`, `command-palette.tsx`,
   `app-shell-container.tsx`, `use-workspace-signals.ts`, one line in `composer.tsx`, and
   `routes/new-task*` remain busy in S5c/S6a).

### Baseline Squeal rule-5 selection counts

Measured on `681e5e5b7` (2026-12-01) using `squeal status <path> --json` (`.selection.testFiles.length`
and `.selection.complete`; `selection.reason` was `not-current` at revision 0 before edits):

| Path at `681e5e5b7` | Selected test files | `complete` |
| --- | ---: | --- |
| `packages/cezar/src/delegation/results.ts` | 660 | `true` |
| `packages/cezar/src/delegation/removal-slot.ts` | 413 | `true` |
| `packages/cezar/src/runs/worker-results.ts` | 694 | `true` |
| `packages/cezar/src/runs/worker-result-commit.ts` | 693 | `true` |
| `packages/cezar/src/runs/retention.ts` | 565 | `true` |
| `packages/cezar/src/runs/run-retention.ts` | 693 | `true` |
| `packages/cezar/src/task-cli/operations.ts` | 109 | `true` |
| `packages/cezar/src/features/mcp/tools.ts` | 35 | `true` |
| `packages/cezar/src/server/runs-routes.ts` | 175 | `true` |

## Decisions

These decisions confirm and specify Decision 5 of
[the master spec](2026-11-30-task-supervision-primitives.md#5-every-task-has-a-result). The owner
approved all six product decisions on 2026-12-01 (see [Product decisions](#product-decisions)).

### 1. Storage location: task's own data, not a `task-files/` kind

A task's result is stored as the task's own data under `runs/<runId>-results/<snapshotId>.json`
(mode `0o700` directory, `0o600` file), referenced by an optional additive `result` pointer
(`taskResultReferenceSchema`) on `RunRecord` (`packages/contract/src/runs.ts`).

**Why a task result is NOT a kind of `task-files/`:**

1. **Wrong write model:** `task-files/store.ts` publishes an external source file path into a
   multi-file catalog (`<id>/{content,metadata.json}`) under `.publish.lock`
   (`task-files/store.ts:260-317`). A task result is a single latest in-memory generated snapshot
   (redacted JSON + optional diff text up to `DIFF_CAP = 400_000` chars / 3 MiB file cap) committed
   atomically with a fenced `runs.db` pointer update (`runs/worker-result-commit.ts:136-162`) and
   stale-snapshot pruning.
2. **Wrong deletion lifecycle:** `taskFilesRemovalCleanup` (`task-files/removal-slot.ts:6-15`)
   deletes every registered `TaskFileKind` directory inside `removeHistoryFiles(runId)`.
   `deleteDelegatedRun` calls `removeHistoryFiles(workerId)` (`runs/run-retention.ts:115`), yet a
   deleted worker's retained result must survive worker history deletion until the family root is
   deleted (`runs/worker-results.ts:79-89`).
3. **Store-coupled read invariants:** Result reads bind the file to the `runs.db` pointer
   (`revision`, `observedAt`, `snapshotId`), rebind `.ai/cezar/` fallback paths
   (`bindWorkerResultPath`), drop retired runner ids (`upgradeRemovedRunnerResult`), deduplicate
   unchanged evidence (`sameWorkerResult`), and reject obsolete revisions. None of those belong in
   `task-files/store.ts`.

Instead, `runs/task-results.ts` and `runs/task-result-commit.ts` generalize `runs/worker-results.ts`
and `runs/worker-result-commit.ts` as a `RunStore` topic behind a `TaskResults` port in
`runs/ports.ts`. Result collection **reads** published artifacts through `task-files/artifact-kind.ts`
and user attachments through `workflows/attachment-path.ts` (which hearsay-tools/squawk#4572 will
later move onto `task-files/`).

**Saved data and history deletion (VISION principle 5):**

- Existing snapshots under `runs/<parentId>-worker-results/<workerId>.<snapshotId>.json` (referenced
  by `parent.delegation.results[]`) stay untouched on disk.
- On read for any task `T`:
  1. Check `T`'s own `run.result` pointer and read `runs/<T>-results/<snapshotId>.json`.
  2. If `T` is a worker (or a deleted worker read via `parentId`) and no task-owned snapshot exists,
     fall back to `parent.delegation.results[]` and
     `runs/<parentId>-worker-results/<T>.<snapshotId>.json`.
  3. On fallback reads (`.ai/cezar/`), rebind recorded paths using the same rule as
     `bindWorkerResultPath` (`runs/project-run-sources.ts:64-70`) for both `-results` and
     `-worker-results`.
- On history deletion (`runs/run-retention.ts`):
  - Deleting a plain (non-worker) task removes `runs/<id>-results/` inside `removeHistoryFiles`.
  - Deleting a worker (`deleteDelegatedRun`, `runs/run-retention.ts:134-136`) deletes the worker's
    `RunRecord` row (`[id, null]`), so `worker.result` disappears. To keep the retained snapshot
    readable for `readDeletedWorkerResult` (`runs/worker-results.ts:79-89`, called by open `worker`
    waits in `workflows/run/family-reconciler.ts:249`, `workflows/run/completion-gate.ts:41`,
    `delegation/service.ts:828`, and root `canDeleteRun` in `runs/run-retention.ts:87`),
    deleted-worker result pointers stay in `parent.delegation.results[]` as today (no new field
    inside `.strict()` `receipt.deletion`). The retained snapshot stays under `<workerId>-results/`
    (or legacy `<parentId>-worker-results/`) with artifacts rewritten to `unavailable` then
    `deleted`, and internal stored worker snapshots retain `workspace.ownerRunId`,
    `workspace.resourceId`, and `workspace.path` so `workerDeletionResult`
    (`delegation/worker-executions.ts:222-235`) and `readDeletedWorkerResult`
    (`runs/worker-results.ts:88`) still match `child.delegation.workspace`.
  - Deleting the family root removes `<rootId>-results/`, legacy `<rootId>-worker-results/`, and
    any retained `<workerId>-results/` of its deleted workers.
- `project-migration/plan.ts:194` adds `-results` beside `-worker-results` so project migration
  rewrites paths in both layouts.

### 2. When the result is built

Every task's result is built at two moments:

1. **On request:**
   - `GET /api/v1/p/:projectId/runs/:id/result` (used by `hsq task result`, MCP `task_result`, and
     the cockpit) is **strictly read-only**: it never writes to disk or `runs.db`.
     - If the task's worktree is present, it builds live evidence in memory (using a private temp
       Git index, never touching the worktree's index or files) and returns `source: 'live'`. When
       `withPrivateIndex` cannot create a scratch index, the read refuses the real-index fallback
       through `beforeLiveIndex` and reports the diff as unavailable (S2). If a
       live Git read fails for a task whose revision already has a stored diff snapshot, it falls
       back to the stored diff snapshot (as `readWorkerDiff` does in `delegation/results.ts:135-141`).
     - If the worktree is gone (reclaimed, manually removed, or destroyed) and a stored snapshot
       exists, it returns the stored snapshot with revalidated artifact states and `source: 'stored'`.
     - Because `GET /runs/:id/result` performs no writes, it works on foreign-owned, orphaned,
       fallback (`.ai/cezar/`), and fenced runs without taking a `runs.db` claim or bypassing the
       `MUTATING_METHODS` Origin guard (`server/server.ts:369`).
   - `POST /:workerId/collect` on the private delegation listener (`delegation/service.ts:820-856`)
     continues to build, persist to `runs/<workerId>-results/`, and record the supervisor's
     acknowledgement in `family.workerAcknowledgements` when `caller.runId === supervisorIdOf(worker)`
     and the worker is settled.
2. **Before the workspace is removed (every task):**
   - **Automatic and manual reclaim (`runs/retention.ts:266`):** Core `taskResultPreparation`
     replaces `workerEvidencePreparation` (`delegation/removal-slot.ts`) in `built-in-run-slots.ts`.
     `ReclaimContext` (`runs/removal-slots.ts:48-52`) gains `discardWork`. Before
     `releaseThenRemoveWorktree` removes any task's worktree, `prepareReclaim` builds and commits
     the task's result (including an empty diff `""` when the tree matches base). On capture or
     commit failure, `reclaimWorktree` fails closed and keeps the worktree for retry, unless
     `discardWork: true` is set (see [D5](#product-decisions)).
   - **Manual worktree removal (`POST /runs/:id/remove-worktree`, `server/runs-routes.ts:858-872`):**
     Accepts no `discardWork` flag. Under the existing `claimForPublish` hold, captures and commits
     the task's result (failing closed on capture error) before calling `releaseThenRemoveWorktree`
     (without `onlyClean`, removing both the worktree and `run.branch`). After removal succeeds,
     updates the stored result so `workspace.state` and `head.state` become `'deleted'` while
     retaining `diffSnapshot` and historical `head.sha`.
   - **Worker destroy (`delegation/worker-cleanup.ts:361-409`):** Keeps its pre-removal
     (`ignoreCleanup: true`) and post-removal commits, targeting the core task-result store.

**Execution revision and settlement for non-worker tasks (pre-E3):**

- `RunRecord` gains optional additive `executionRevision` and `executionStartSeq` fields (defaulting
  to `0` and `-1` when absent). Non-worker Continue (`workflows/run/continuation-acceptance.ts:171-193`
  `commitUntouchedContinuation` and `lines 270-279` `checkpointContinuation`) increments
  `executionRevision` and records `executionStartSeq = transcriptFacts.lastSeq`, matching
  `commitWorkerContinuation` (`runs/store.ts:730-731`).
- Until E3 introduces private execution proof for every task, a non-worker task computes
  `settled = ['review', 'done', 'failed', 'cancelled'].includes(run.status) && !isActive` (with
  `isActive = false` in offline reclaim paths) and `partial = !settled || status === 'failed' || status === 'cancelled'`.
  Workers keep `workerObservation(run, execution)` unchanged.

### 3. Supervisor acknowledgement in top-level `workerAcknowledgements`

E2 separates two facts that today's code conflates:

- **Stored task result (owned by the task):** written under `runs/<runId>-results/<snapshotId>.json`
  with the `run.result` pointer by `reclaimWorktree`, `remove-worktree`, `worker destroy`, or
  `worker collect`. Existence of a stored result proves only that evidence was captured, never that
  a supervisor read it.
- **Supervisor acknowledgement (owned by the family root):** stored in the optional top-level
  `workerAcknowledgements` array on the family root `RunRecord` (`packages/contract/src/runs.ts`,
  salvaged in `runs/run-decode.ts`, using the same top-level pattern as `destroyRetry`). Each entry
  records `{ workerId, revision, status, observedAt }` when the worker's supervisor reads a settled
  result via `worker collect` or when `worker destroy` completes.

Implementation and upgrade rules:

- `workerCreationReceiptSchema` (`packages/contract/src/delegation.ts:130-139`), `receipt.deletion`
  (line 138), and `delegationStateSchema` (line 282) are `.strict()` inside `.catch({ role: 'invalid' })`
  (`runs/delegation-state.ts:14`). Keeping `workerAcknowledgements` as a top-level optional field on
  `RunRecord` (and keeping deleted-worker result pointers in `parent.delegation.results[]`) avoids
  modifying any strict `delegation` schema and requires **no `RUN_DATABASE_SCHEMA_VERSION` bump**.
  Older binaries strip unknown top-level keys on parse and preserve them across writes through
  `runs/raw-record.ts:48-62, 87-108` without quarantining root rows (D1, option (b)).
- On `worker collect` (`delegation/service.ts:820-856`), write the worker's entry to
  `family.workerAcknowledgements` only when `caller.runId === supervisorIdOf(worker)` and the worker
  is settled. A family root calling `worker collect` on a sub-supervisor's worker under
  `operateFamily: ['inspect']` (`runs/task-rights.ts:37`, `delegation/policy.ts:55-58, 120`) reads
  and persists the task result without writing `workerAcknowledgements`, so it never clears the
  sub-supervisor's done gate.
- On `worker destroy` (`delegation/worker-cleanup.ts:356-412`, including human
  `POST /runs/:id/worker-destroy` in `server/runs-routes.ts:245-252`), write the worker's entry to
  `family.workerAcknowledgements` once `cleanup === 'complete'`, preserving today's `parentReadiness`
  behavior.
- `parentReadiness` (`delegation/readiness.ts:10-23`) checks `family.workerAcknowledgements` first
  (`workerId === worker.id && revision === workerRevision(run) && status === run.status`), and
  `activity/read-model.ts:150-155` checks `root.workerAcknowledgements` first
  (`workerId === worker.id && revision === revision`).
- For saved pre-E2 roots that have no matching entry in `workerAcknowledgements`, `parentReadiness`
  falls back to reading the legacy `WorkerCollectedResult` snapshot resolved through
  `parent.delegation.results[]` (`workerResultReferenceSchema`,
  `packages/contract/src/delegation.ts:257-261`, carries no `settled` or `status` field itself) and
  checking `settled`, `revision`, and `status`, while `activity/read-model.ts:154` falls back to
  matching `(workerId, revision)` on `parent.delegation.results[]`, so already-collected pre-E2
  workers stay collected after upgrade.

### 4. `GET /runs/:id/result`, `hsq task result`, and MCP `task_result`

One contract schema (`taskResultSchema` in `packages/contract/src/task-result.ts`) defines the
response payload for the HTTP route, `hsq task result`, and MCP `task_result`.

**Inputs:**

| Surface | Invocation | Parameters |
| --- | --- | --- |
| HTTP | `GET /api/v1/p/:projectId/runs/:id/result` (mirrored at `/api/v1/runs/:id/result`) | `id` (path, non-empty run id); optional query `includeDiff=1`, `maxChars` (int `1..200000`, default `32000`) |
| CLI | `hsq task result <id> [--diff] [--max-chars <1-200000>]` | `<id>` (positional); `--diff` (boolean, default false); `--max-chars` (int `1..200000`, default `32000`; requires `--diff`); common `--url`, `--repo`, `--help` |
| MCP | `task_result` | `{ project: string, id: string, includeDiff?: boolean, maxChars?: integer 1..200000 }` (`.strict()`; `maxChars` defaults to `32000` when `includeDiff` is true) |

**Shared output shape (`TaskResult`):**

```ts
{
  taskId: string,                 // UUID of the task
  revision: number,               // execution revision (0 when never continued)
  observedAt: string,             // ISO-8601 UTC timestamp
  source: 'live' | 'stored',      // built live now vs loaded from stored snapshot
  status: RunStatus,
  outcome: 'running' | 'review-ready' | 'completed' | 'failed' | 'cancelled' | 'destroyed',
  lastExecutionOutcome: 'running' | 'review-ready' | 'completed' | 'failed' | 'cancelled',
  settled: boolean,
  partial: boolean,
  error?: string,                 // <= 2,000 chars
  runner?: Runner,
  model?: string,
  baselineSha?: string,           // 40/64-char hex commit SHA when known
  workspace: {
    kind: 'owned' | 'shared' | 'project',
    state: 'available' | 'unavailable' | 'deleted',
    branch?: string,
    baselineSha?: string,
    hostRunId?: string,           // present when kind === 'shared'
  },
  summary:
    | { state: 'available', text: string, source: 'assistant' | 'failure', seq: number, truncated: boolean, totalLines: number }
    | { state: 'unavailable', reason: 'no-assistant-output' | 'missing' | 'unreadable' | 'unverified' | 'unsupported', detail?: string }
    | { state: 'deleted', reason: 'missing' },
  head:
    | { state: 'available', sha: string }
    | { state: 'unavailable', reason: 'missing' | 'unreadable' | 'unverified' | 'unsupported', detail?: string, sha?: string }
    | { state: 'deleted', reason: 'missing', sha?: string },
  diff:
    | { state: 'available', truncated: boolean, bytes: number, patch?: string, patchTruncated?: boolean }
    | { state: 'unavailable', reason: 'missing' | 'unreadable' | 'unverified' | 'unsupported', detail?: string }
    | { state: 'deleted', reason: 'missing' },
  changes?: WorkerChangeReport,   // present for shared workspaces
  artifacts:
    | { state: 'available', items: Array<{ id: string, kind: 'published' | 'attachment', name?: string, state: 'available' | 'unavailable' | 'deleted', reason?: string, size?: number }>, truncated: boolean }
    | { state: 'unavailable', reason: string, detail?: string }
    | { state: 'deleted', reason: 'missing' },
  parentRunId?: string,           // present when the task is a worker
  cleanup?: 'retained' | 'requested' | 'terminating' | 'cleaning' | 'complete' | 'incomplete',
}
```

MCP `task_result` wraps this object with `project: cockpit.projectId` at the top level (the same
convention `task_status`, `task_diff`, and `task_log` use in `features/mcp/tools.ts:332,363,396`).
Host filesystem paths (`workspace.path`, `diff.path`, `artifacts.items[].path`) are omitted on this
operator/MCP wire shape (see [D3](#product-decisions)).

**Errors (one mapping across surfaces):**

| Condition | HTTP | `hsq task result` | MCP `task_result` |
| --- | --- | --- | --- |
| Invalid `id`, invalid `maxChars`, or `--max-chars` without `--diff` | `400 { error }` | exit `64`, `{ code: 'invalid_input', error }` | `isError: true`, `{ code: 'invalid_input', error }` |
| Unknown `project` (MCP) or token scoped to another project | `404` / `403` | — | `isError: true`, `{ code: 'unknown_project' | 'forbidden', error }` |
| Unknown task `id` | `404 { error: 'not found' }` | exit `2`, `{ code: 'refused', status: 404, error }` | `isError: true`, `{ code: 'refused', error }` |
| Unreadable `runs.db` row (`store.isUnreadable(id)`) | `409 { error }` | exit `2`, `{ code: 'refused', status: 409, error }` | `isError: true`, `{ code: 'refused', error }` |
| Wrong `Host` / unauthorized MCP token | `403` / `401` | exit `2`, `{ code: 'refused', ... }` | HTTP `401` / `403` before MCP dispatch |

**Who may call it (master Decision 3):**

Operator checks do not change:

- Cockpit and `hsq task result` pass through `/api/*` Host/Origin authority (`server/server.ts:348-410`,
  ADR 0046) and hosted deployment auth (ADR 0055).
- MCP `task_result` uses stdio transport or `/api/v1/mcp` bearer token auth (`features/mcp/http.ts:1-12,164`)
  with `assertAllowedProject` (`features/mcp/tools.ts:152-159`).
- A task credential calls `POST /:workerId/collect` on the private delegation listener (`delegation/routes.ts:75`),
  authorized by `authorizeWorker` / `authorizeRetainedResult` (`delegation/policy.ts:55-72,116-124`),
  unchanged until E6.

### 5. Cockpit stored diff when the worktree is gone (last slice)

When a task's worktree is gone (reclaimed or manually removed):

- `GET /runs/:id/changes` stays live-only and continues to return `409`, so `gitActionPolicy`
  (`packages/web/src/routes/task-git/task-changes.tsx:104-115`) still sees `hasWorktree: false` and
  disables Commit, Push, Draft PR, and Terminal accurately.
- When `isChangesRefused(changes)` is true in `ChangesPane` (and `ChangesView`), the component
  fetches `useRunResult(run.id, { includeDiff: true })` (`GET /runs/:id/result?includeDiff=1&maxChars=200000`).
- If `result.data?.diff.state === 'available'` and `patch` is present:
  - Split `patch` into per-file `DiffFileChange[]` (`path`, `oldPath`, `status`, `adds`, `dels`,
    `binary`, `patch`, matching `packages/web/src/components/diff/types.ts:15-32`) — note that
    `parseUnifiedDiff` (`packages/web/src/lib/unified-diff.ts:12-26, 99-130`) returns `DiffFile[]`
    (`additions`, `deletions`, `lines`) without `diff --git` / `---` / `+++` headers, so S4 needs a
    per-file patch splitter/adapter alongside `parseUnifiedDiff` — and build the file tree with
    `buildFileTree`.
  - Render a neutral snapshot banner (`data-slot="stored-diff-note"`) above the diff naming the
    snapshot timestamp, historical HEAD SHA (when present), and a truncation notice when
    `diff.truncated || diff.patchTruncated` is true.
  - Update `<ChangesLayout>` (`packages/web/src/routes/task-git/task-changes.tsx:281-368`, which
    currently hardcodes `loadFileText` and `imageSrc` inline on `<Diff>` at lines 358-359 and
    requires `onOpenInApp`) so stored-snapshot rendering omits `loadFileText`, `imageSrc`,
    `onOpenInApp`, and `onNote` on `<Diff>` and fires no dead `/files` requests.
  - If `patch` is empty (`""`), render a neutral empty state ("No changes recorded in stored
    snapshot").
- If no stored diff exists (e.g., a pre-E2 task whose worktree was reclaimed before E2, or a
  `shared` worker whose host directory is gone; `--no-worktree` tasks return `repoRoot` with `200`
  from `GET /runs/:id/changes` per `server/run-checkout.ts:29-32`), `ChangesPane` keeps today's
  "No changes to show" message.
- `RunDiff` (`packages/web/src/components/run-diff.tsx`) applies the same fallback when `GET /runs/:id/diff`
  fails or returns a non-diff missing-worktree message for a task whose worktree was removed.

**Files edited by the cockpit slice (S4):**

- `packages/api-client/src/contract/task-result.ts` (when `client-runs.ts` validates the response with `unwrapValidated`)
- `packages/web/src/api/client-runs.ts`
- `packages/web/src/api/query-keys.ts`
- `packages/web/src/api/queries-runs.ts`
- `packages/web/src/routes/task-git/task-changes.tsx` (and `task-changes.test.tsx`)
- `packages/web/src/components/run-diff.tsx` (and new `run-diff.test.tsx`)
- `packages/web/e2e/stored-diff.e2e.ts` (new browser spec)

**Multi-host coordination:** None of these files overlap the remaining busy multi-host slices at
`main` `54436f8cb` (S5c: `global-tasks*.tsx`, `command-palette.tsx`, `app-shell-container.tsx`,
`use-workspace-signals.ts`, error-clearing line in `composer.tsx`; S6a: `routes/new-task*`).
Therefore, S4 is still the **last slice of E2** (it depends on S3), and it **does not wait for
hearsay-tools/squawk#4541 or hearsay-tools/squawk#4542** unless implementation needs to edit one of
those busy files. If any edit touches a busy file, S4 waits for that multi-host PR to merge first.
Because `origin/main` `54436f8cb` (hearsay-tools/squawk#4622) already edited `client-runs.ts`,
`queries-runs.ts`, and `query-keys.ts`, base S4 on `54436f8cb` or later.

### 6. Core layer boundary and Squeal rule 5

- **Layer baseline (`lint/layer-import.baseline.json`):** At `681e5e5b7`, the baseline holds 47
  entries (30 in `delegation/`). E2 removes **0** entries and adds **0** entries. The new core
  result builder (`runs/task-result-builder.ts`) and core reclaim preparation
  (`runs/task-result-preparation.ts`) stay inside `runs/` (`core` layer) and must not import
  `delegation/`. Worker-specific workspace checks (`verifyOwnedWorkspace`, `readOwnedDiff`,
  `workspaceChangeReport`) are passed in via a narrow adapter or remain in `delegation/` until E4
  moves workspace kinds into core.
- **Squeal rule 5 reporting:** After S4 lands on `main`, run the command below on every file in the
  [baseline table](#baseline-squeal-rule-5-selection-counts) (and any new core result files), record
  `.selection.testFiles.length` and `.selection.complete` (requiring `complete: true` and no
  `unsynced` reason), and add the before/after delta table to this spec and to the roadmap:

```sh
squeal status <path> --json
```

### 7. Relation to hearsay-tools/squawk#4572 (user attachments)

E2 must **not** run in parallel with hearsay-tools/squawk#4572 (moving user attachments onto
`task-files/`). Both epics edit these five files:

| Shared file | What E2 changes | What hearsay-tools/squawk#4572 changes |
| --- | --- | --- |
| `packages/cezar/src/delegation/results.ts` | Extracts/delegates result collection to core `runs/task-result-builder.ts` | Replaces `workflows/attachment-path.ts` / `<runId>-images` reads (lines 10, 160, 181) with the attachment task-file kind |
| `packages/cezar/src/runs/run-retention.ts` | Adds `<runId>-results` deletion and deleted-worker result retention (lines 101-164) | Removes inline `rmSync(this.imagesDir(id))` (lines 162, 253-255) in favor of `taskFilesRemovalCleanup` |
| `packages/cezar/src/built-in-run-slots.ts` | Replaces `workerEvidencePreparation` with core `taskResultPreparation` (lines 6, 13) | Registers `attachmentKind` in `registerBuiltInRunSlots()` (line 24) |
| `packages/cezar/src/server/runs-routes.ts` | Adds `GET /runs/:id/result` and pre-removal capture in `POST /runs/:id/remove-worktree` (lines 858-872) | Updates `GET /runs/:id/images/:file` and queued attachment handling (lines 55, 616-638) |
| `packages/cezar/src/project-migration/plan.ts` | Adds `-results` beside `-worker-results` in `evidenceKind` (line 194) | Updates attachment path handling if attachment storage metadata changes |

Because task results are **not** a kind of `task-files/`, E2 does not touch `task-files/store.ts` or
`task-files/kind.ts`. Serialize E2 and hearsay-tools/squawk#4572 so one finishes before the other
starts.

### 8. Reversibility tier and undo plan

| Slice | Tier | Reason |
| --- | --- | --- |
| S1 | **Extends** | Adds optional top-level fields (`result`, `executionRevision`, `executionStartSeq`, `workerAcknowledgements`) on `RunRecord` and writes new snapshots under `runs/<runId>-results/`. Makes no `RUN_DATABASE_SCHEMA_VERSION` bump and no edits to strict `delegation` schemas. |
| S2, S3, S4 | **Extends** | Additive core builder, pre-removal capture, read-only HTTP route, CLI operation, MCP tool, and cockpit fallback view; revertible without data loss. |

**Undo plan for S1 (`Extends`):**

- **No stored file is moved or deleted during upgrade.** All pre-E2 files under
  `runs/<parentId>-worker-results/` and pointers in `parent.delegation.results[]` stay intact on
  disk.
- **To undo S1, revert the merge.** Older binaries open `runs.db` directly with no database
  downgrade. `runRecordSchema` strips unknown top-level fields (`result`, `executionRevision`,
  `executionStartSeq`, `workerAcknowledgements`) on parse, and `runs/raw-record.ts` preserves them
  on disk across subsequent writes without quarantining any row. Files under `runs/<runId>-results/`
  stay on disk, are ignored by the older binary, and remain readable if re-upgraded.

## Product decisions

Owner decisions recorded on 2026-12-01.

1. **D1 — Where to store the supervisor's "I read revision N" acknowledgement:** Chose **option (b)**
   on 2026-12-01. Store acknowledgements in an optional top-level `workerAcknowledgements` array on
   the family root `RunRecord` (like `destroyRetry`), with no `RUN_DATABASE_SCHEMA_VERSION` bump
   and no new fields inside strict `workerCreationReceiptSchema` or `receipt.deletion`. Keep
   deleted-worker result pointers in `parent.delegation.results[]`. This keeps S1 in the `Extends`
   reversibility tier.
2. **D2 — Inline diff default on `hsq task result` and MCP `task_result`:** Chose **option (a)** on
   2026-12-01. Omit `diff.patch` by default; include it only with `--diff` or `includeDiff: true`
   (bounded to `maxChars`, default `32_000`, max `200_000`). Matches `task_status` (`includeHandoff`)
   and `task_diff` (`DEFAULT_DIFF_MAX_CHARS = 32_000`).
3. **D3 — Host filesystem paths on the public `TaskResult` wire shape:** Chose **option (a)** on
   2026-12-01. Omit host filesystem paths (`workspace.path`, `diff.path`, `artifacts.items[].path`)
   on `GET /runs/:id/result`, `hsq task result`, and MCP `task_result` so all three share one
   host-path-free wire shape. Keep host paths only on internal stored snapshots and private-listener
   `worker collect` until E6.
4. **D4 — Live-only vs fallback behavior for `GET /runs/:id/diff` (`hsq task diff` / MCP `task_diff`):**
   Chose **option (a)** on 2026-12-01. Keep `GET /runs/:id/diff` and `GET /runs/:id/changes`
   strictly live-worktree-only so `409` continues to mean "no live worktree" for `gitActionPolicy`
   and CLI callers, while `GET /runs/:id/result` serves post-removal stored diffs.
5. **D5 — Failure handling when pre-removal result capture fails for a non-worker task:** Chose
   **option (a)** on 2026-12-01. Fail closed on automatic and normal manual reclaim (keep the
   worktree and retry later), and allow `discardWork: true` to bypass capture failure.
6. **D6 — Non-worker `summary` scope across continuations:** Chose **option (a)** on 2026-12-01.
   Scope to `seq > executionStartSeq` first, then fall back to the newest non-blank assistant
   message across the whole run if the latest continuation produced none. Workers keep strict
   current-execution scoping.

## Case tables

### Lock and ownership cases

Every path that reads, writes, or deletes a task result, in exact lock/claim acquisition order.

| Path | Locks or claims taken, in order | Owner check and result for a missing or unreadable record |
| --- | --- | --- |
| `GET /runs/:id/result` (`hsq task result`, MCP `task_result`, cockpit fallback) | None. Takes no `run_claims` family claim, no `MaintenanceClaims` hold, and no `withWorktreeMutation` lock. Live diff reads run in an isolated temp index (`withPrivateIndex` / `mkdtemp`). | Checks `store.getRun(id)` and `store.isUnreadable(id)`. Missing run → `404`. Unreadable `runs.db` row → `409` (`UNREADABLE_RUN_ERROR`), never treated as empty. Foreign, orphaned, or fallback (`.ai/cezar/`) runs stay readable. Corrupt, oversized (> 3 MiB), symlinked, or pointer-mismatched snapshot JSON → ignored on read (treated as missing snapshot). |
| `reclaimWorktree` (`runs/retention.ts:238-280`; manual single-run entry `POST /worktrees/:runId/reclaim` in `server/repo-routes.ts:124-148`) | 1. `MaintenanceClaims.claimWorktreeReclaim(runId)` → `runPins.pin(runId, 'maintenance')` + `reclaiming.add(runId)` (acquired inside `runCheckout` before `reclaimWorktree` on `POST /worktrees/:runId/reclaim`). 2. `runPins.pin(runId, 'cleanup')`. 3. `cleanupSafety` (`deletionRefusal('worktree')` + worker resource safety). 4. `prepareReclaim` → build result (read-only temp index) → commit snapshot (`O_EXCL \| O_NOFOLLOW` temp file + `fsyncSync` + `renameSync`) → fenced `runs.db` upsert claiming `familyKey(run)`. 5. `releaseThenRemoveWorktree` → `withWorktreeMutation` lock (`<git-common-dir>/cezar-worktree-mutations`). 6. Fenced `store.updateRun(worktreeReclaimedAt)` + post-removal result state update. | `familyKey(run)` (`parentRunId` for a worker, `run.id` otherwise) keys `run_claims`; `run.id` keys `runPins` and `reclaiming`. Fallback run → skipped (`readOnlyWorktree`). Foreign/orphaned/quarantined run → `claimWorktreeReclaim` / `pin` returns null/fails, worktree kept. Missing run or unreadable record → skipped, nothing deleted. Failed result capture → `prepareReclaim` rejects and reclaim stops before removal (unless `discardWork: true`). |
| `POST /runs/:id/remove-worktree` (`server/runs-routes.ts:218-219, 858-872`) | 1. `adoptFallbackControl` (copies fallback family if eligible). 2. `requireRunControl` (adopts orphaned run if needed; checks `store.claims.writeRefusal(id)`). 3. `protectFallbackRun('worktree')`. 4. `runCheckout('remove', { claim: 'publish', checksActive: true, deletion: 'worktree' })` → `MaintenanceClaims.claimForPublish(id)` (`runPins.pin(id, 'maintenance')` + `reclaiming.add(id)`). 5. Build + commit task result (fenced `runs.db` upsert on `familyKey(run)`). 6. `releaseThenRemoveWorktree` → `withWorktreeMutation` lock (no `onlyClean`; deletes worktree and `run.branch`). 7. Fenced `store.updateRun({ worktreePath: undefined, branch: undefined })` + post-removal result update (`workspace.state: 'deleted'`, `head.state: 'deleted'`). | Missing run → `404`. Unreadable row → `404` today in `runCheckout` (`server/run-checkout.ts:185-186` does not check `store.isUnreadable(id)`); E2 returns `409` if an explicit `isUnreadable` check is added. Active, held, worker, shared-workspace, foreign, or quarantined run → `409` before any claim or removal. Failed result capture → `409`, worktree untouched. |
| `worker destroy` (`delegation/worker-cleanup.ts:356-412`) | 1. Per-worker destroy serialization. 2. Build + commit task result (`ignoreCleanup: true`, fenced `runs.db` upsert on `familyKey(worker) = parentRunId`). 3. `claimWorkerCleanup(workerId)` (`reclaiming.add(workerId)`). 4. `kind.remove` → `withWorktreeMutation` lock (for `owned-isolated`). 5. Fenced commit of destroy phase + post-removal task result + `family.workerAcknowledgements` entry (when `cleanup === 'complete'`). | Rechecks `assertAttached()`, worker delegation, and `workerExecutions` generation/phase before each write and before removal. Missing, changed, or unreadable worker execution proof → throws `changedDuringCleanup`, leaves cleanup `incomplete` for retry. |
| `worker collect` (`delegation/service.ts:820-856`) | 1. Snapshot `worker` in memory (no lock during async I/O). 2. Recheck caller authority, `workerRevision`, `status`, and `delegation` after async I/O. 3. Write snapshot file (`O_EXCL \| O_NOFOLLOW` + `fsyncSync` + `renameSync`) → single fenced `runs.db` transaction updating task `result` pointer and, when `caller.runId === supervisorIdOf(worker)` and settled, `family.workerAcknowledgements` (keyed by `familyKey = parentRunId`). | Missing or unauthorized caller/target → `403 denied_scope`. Changed worker during collection → `409 incompatible_state`, nothing committed. Deleted worker → `authorizeRetainedResult` + `readDeletedWorkerResult`, missing/corrupt retained snapshot → `403` / `409`. |
| `deleteRun` (`runs/run-retention.ts:94-192`) | 1. `fallbackDeleteError(id)` (throws if fallback). 2. `canDeleteRun` (`deletionRefusal('history')` + worker/root checks). 3. `claimFamilies([familyKey(run)])` (skips quarantined). 4. Plain task: fenced delete row → `removeOwedHistory` deletes `runs/<id>-results/`. Worker: fenced `receipt.deletion = 'pending'` → keep retained result pointer in `parent.delegation.results[]` and rewrite retained result artifacts (`unavailable` → `deleted`) → `removeRunHistoryBytes` (keeping retained result) → fenced delete worker row + `receipt.deletion = 'complete'`. Root: fenced `historyDeletion = 'pending'` → `removeRunHistoryBytes`, `<rootId>-results/`, legacy `<rootId>-worker-results/`, and retained results of deleted child receipts → fenced delete root row. | Fallback run → throws refusal (`DELETE /runs/:id` returns `409` earlier via `protectFallbackRun('record')`). Foreign/orphaned/quarantined family → `claimFamilies` fails, returns `false`. Redirected `runs/` parent (`realpathSync(dir) !== resolve(dir)`): checked in `removeRunHistoryBytes` (`lines 149-155`) for worker/root only — caught inside `deleteDelegatedRun` (`line 146`), which returns `false` after committing the `pending` deletion checkpoint (retryable); plain-task `removeOwedHistory` (`lines 187-192`) calls `removeHistoryFiles` directly without that guard today. |

**Summary of shared-resource gates keyed by run id:**

- `run_claims` (`runs.db`): keyed by `familyKey(run)` (`parentRunId` for a worker, `run.id` otherwise).
- `MaintenanceClaims.reclaiming` and `store.runPins`: keyed by `run.id` (`blocksStart` also checks
  `directoryRunId(run)` for shared-workspace hosts).
- `withWorktreeMutation`: keyed by canonical `git-common-dir` (repository-wide, not run id).
- `runs/<runId>-results/`: keyed by `run.id`; legacy `runs/<parentId>-worker-results/`: keyed by
  `parentRunId` with filename `<workerId>.<snapshotId>.json`.

### Worktree cases

Result collection never writes, modifies, or deletes files inside a task's worktree. All Git diff
reads use an isolated temporary index (`withPrivateIndex` / `mkdtemp`), leaving `.git/index` and
working-tree files untouched.

| Case | Files written, kept or removed | Worktree state at the next step, Continue and restart |
| --- | --- | --- |
| Source has not loaded yet (queued task before worktree exists, or no artifacts/images folder yet) | Nothing written to worktree. On-request `GET /runs/:id/result` returns `workspace.state: 'unavailable'`, `head: { state: 'unavailable', reason: 'missing' }`, `diff: { state: 'unavailable', reason: 'missing' }`, `artifacts: { state: 'available', items: [], truncated: false }`. | Unchanged. When the task starts and creates its worktree, subsequent reads observe the live worktree cleanly. |
| Same name from two sources (e.g. a published artifact and a user attachment share a filename, or two snapshots for the same task) | Nothing written to worktree. Published artifacts carry id prefix `published:<uuid>` (`kind: 'published'`); attachments carry their attachment filename (`kind: 'attachment'`). Snapshot files use unique `<snapshotId>.json` UUIDs; `O_EXCL` refuses any collision. | Unchanged. Both items appear distinctly in `artifacts.items` (published newest first, then attachments, capped at 32). |
| Records written by an older Squawk version (pre-E2 worker result in `<parentId>-worker-results/`, pre-E2 plain task with no `result` pointer, retired/unregistered runner id, `.ai/cezar/` fallback run) | Nothing written to worktree; no legacy file is moved or deleted on read. Reader resolves `<parentId>-worker-results/` via fallback, runs `upgradeRemovedRunnerResult`, and rebinds `.ai/cezar/` paths via `bindWorkerResultPath`. | Unchanged across Continue and restart. A new commit writes to `runs/<runId>-results/` and updates `run.result`; legacy files remain readable until parent history deletion. |
| Crash between two writes (after `.tmp` write before rename; after snapshot rename before `runs.db` commit; after `runs.db` commit before pruning old snapshot; after result commit before `removeWorktree` finishes) | Nothing written to worktree. Orphan `.tmp` or unreferenced `<snapshotId>.json` stays inert because reads follow only the committed `runs.db` pointer; the next commit prunes stale snapshots. If crash happened after result commit and before `removeWorktree`, both the worktree and the committed snapshot survive. | On restart, `runs.db` still points to the last committed snapshot (previous or new, never half-written). A worktree whose removal did not finish has no `worktreeReclaimedAt` and is retried on the next retention pass or usable on Continue. |
| Source removes the item (worktree removed externally, artifact/attachment deleted, or branch deleted) | Nothing written to worktree. On-request read returns stored diff snapshot if one exists for the current revision, else `diff: { state: 'unavailable', reason: 'unverified' }` (or `'deleted'` when marked reclaimed/removed/destroyed). Missing artifacts report `state: 'deleted', reason: 'missing'`. | Continue on a reclaimed non-worker worktree still rematerializes from the surviving branch (`rematerializeReclaimedWorktree`, `runs/retention.ts:128-143`); if the branch is also gone, Continue reports the existing worktree error and the stored diff stays readable. |
| FIFO, socket, symlink, or other non-regular file in place of an entry (in the worktree, or inside `runs/<runId>-results/` / `runs/<parentId>-worker-results/`) | Nothing written to worktree. Snapshot writes check `realpathSync(dir) === resolve(dir)` and `lstatSync(dir).isDirectory()`, and open temp files with `O_NOFOLLOW \| O_EXCL`. Snapshot reads open with `O_RDONLY \| O_NOFOLLOW \| O_NONBLOCK` and require `fstatSync(fd).isFile()` and `size <= 3_145_728`; any FIFO, socket, or symlink is rejected and never blocks the event loop. Non-regular files in the worktree are handled by Git's own diff rules (symlinks diff as mode `120000` link text; FIFOs/sockets are ignored or fail Git diff, degrading `diff` to `unavailable`). | Worktree is untouched. Rejected result files never corrupt `runs.db` and never wedge the cockpit. |
| Agent write, delete, `chmod`, or file-type change on a worktree path while a result read or reclaim runs | Nothing written to worktree. Live diff copies the worktree's index into a private temp file and runs `git add -N .` + `git diff` against that temp index only. During `reclaimWorktree` / `remove-worktree`, the task is already held off Continue by `claimWorktreeReclaim` / `claimForPublish`; on `reclaimWorktree` (`runs/retention.ts:254`), if an external process dirties the worktree between snapshot capture and `removeWorktree`, `onlyClean: !opts.discardWork` refuses deletion and keeps the directory intact. `POST /runs/:id/remove-worktree` (`server/runs-routes.ts:868`) passes no `onlyClean` option and removes the directory and branch even if dirty. | Agent's index and working tree are unaffected by live result reads. Reclaim never deletes uncommitted edits unless `discardWork: true`; explicit operator `remove-worktree` removes the worktree and branch. |
| Two different trees sharing one identity (a worktree path replaced by another checkout, or `.ai/cezar/` vs `.ai/squawk/`) | Nothing written to worktree. For owned worker workspaces, `verifyOwnedWorkspace` checks the Git common-dir receipt and `cezar-owned-resource` marker (`delegation/workspace.ts:75-84`); mismatch fails closed (`unverified`). For non-worker tasks (until E4 adds ownership receipts), `runCheckout` / `worktreeDiff` reads the recorded `worktreePath` and `reclaimWorktree` verifies Git worktree registration (`inspectWorktreeReclaimBlocker`). Fallback `.ai/cezar/` paths are read-only and bound strictly to the fallback data directory. | Owned worker refuses mismatch on Continue and reclaim. Non-worker invalid/unregistered directory is refused by reclaim (`reclaimCheckoutError`, `server/run-checkout.ts:215-217`) unless `discardWork: true`. |

### Saved-data read cases

| Saved record on disk | Read path | Result at shipped defaults |
| --- | --- | --- |
| Pre-E2 worker result in `runs/<parentId>-worker-results/<workerId>.<snapshotId>.json`, no `run.result` on worker and no `workerAcknowledgements` entry on family root | `GET /runs/:workerId/result`, `worker collect`, `parentReadiness` | Reads legacy snapshot via `parent.delegation.results[]`. Returns `source: 'stored'` when worktree is gone. `parentReadiness` treats matching settled legacy entry as supervisor-acknowledged. |
| Pre-E2 deleted worker (worker row gone, `receipt.deletion.phase === 'complete'`, snapshot in `<parentId>-worker-results/`) | `readDeletedWorkerResult`, `worker collect`, `family-reconciler` | Reads legacy snapshot unchanged; survives until root history deletion. |
| Pre-E2 worker result naming a retired runner (`cursor`) or unregistered runner | `runs/task-results.ts` | `upgradeRemovedRunnerResult` (`runs/legacy-run-rows.ts:142-148`) drops retired `backend` (`cursor`) before schema parse; an unregistered runner id is left untouched and parses directly because `workerBackendSchema` (`runnerSchema`, `packages/contract/src/runner.ts:10`) accepts any non-empty string. Snapshot still opens. |
| Fallback run in `.ai/cezar/` with saved result in `.ai/cezar/runs/<parentId>-worker-results/` or `<runId>-results/` | `GET /runs/:id/result` | `sourceDataDir` resolves fallback directory; `bindWorkerResultPath` accepts exact fallback path and rebinds on read; zero writes performed. |
| Pre-E2 plain task whose worktree was reclaimed before E2 (no stored snapshot) | `GET /runs/:id/result`, cockpit Changes tab | `GET /runs/:id/result` returns `source: 'live'` (no snapshot), `workspace.state: 'deleted'`, `head: { state: 'deleted', reason: 'missing' }`, `diff: { state: 'deleted', reason: 'missing' }`. Cockpit shows "No changes to show". |
| Pre-E2 plain task with active worktree (no `executionRevision`, no `result` pointer) | `GET /runs/:id/result`, `reclaimWorktree`, `remove-worktree` | Reads `revision: 0`; builds live result on request; captures and commits durable snapshot under `runs/<id>-results/` before worktree removal. |
| Corrupted JSON, truncated file, file > 3 MiB, or pointer mismatch (`snapshotId` / `revision` / `observedAt`) | `runs/task-results.ts` | Read returns `undefined` (never throws 500, never returns unvalidated bytes). On-request read degrades to live read (if worktree present) or `diff: { state: 'deleted' | 'unavailable' }`. |

## Plan

Four sequential slices. Every slice lands on `main` alone and keeps `main` usable at shipped
defaults. The cockpit slice is last.

### Shared-file map across slices

| File | Slices |
| --- | --- |
| `packages/contract/src/task-result.ts` | S1 (creates), S3 (route query/response schemas if separated) |
| `packages/cezar/src/runs/task-results.ts`, `packages/cezar/src/runs/ports.ts`, `packages/cezar/src/runs/store.ts` | S1 (creates/wires topic), S2 (reclaim preparation + non-worker continuation revision), S3 (route reads) |
| `packages/cezar/src/delegation/results.ts` | S1 (uses generalized store + `workerAcknowledgements`), S2 (delegates to core builder) |
| `packages/cezar/src/server/runs-routes.ts` | S2 (`POST /runs/:id/remove-worktree`), S3 (`GET /runs/:id/result`) |

Because these files overlap across S1 → S2 → S3, land S1, S2, S3, and S4 in order. S4 touches only
`packages/web/` (and `packages/api-client/` if adding a contract re-export) and can start as soon
as S3 merges.

---

### S1 (hearsay-tools/squawk#4628) — Core task result schema, storage topic, supervisor acknowledgement, and legacy read

- **What:**
  - Define `taskResultSchema`, `taskResultReferenceSchema`, `taskResultFileSchema`, and
    `workerAcknowledgementSchema` in `packages/contract/src/task-result.ts` and export types from
    `packages/contract/src/index.ts`.
  - Add optional top-level `result`, `executionRevision`, `executionStartSeq`, and
    `workerAcknowledgements` to `runRecordSchema` (`packages/contract/src/runs.ts` and
    `runs/run-decode.ts` with `.catch(undefined)` / per-entry salvage). Make no
    `RUN_DATABASE_SCHEMA_VERSION` bump and no edits to strict `workerCreationReceiptSchema` or
    `receipt.deletion`.
  - Implement `runs/task-results.ts` and `runs/task-result-commit.ts` behind `TaskResults` in
    `runs/ports.ts` (`store.taskResults`, keeping `store.workerResults` wired to it or migrating all
    callers cleanly in S1). Writes go to `runs/<runId>-results/<snapshotId>.json` + `run.result`;
    reads check `runs/<runId>-results/` first and fall back to legacy `parent.delegation.results[]`
    + `runs/<parentId>-worker-results/`. Internal stored worker snapshots keep `workspace.ownerRunId`,
    `workspace.resourceId`, and `workspace.path` so `workerDeletionResult` and
    `readDeletedWorkerResult` still match `child.delegation.workspace`.
  - Update `runs/run-retention.ts` (plain task deletion removes `<id>-results/`; worker deletion
    keeps the deleted worker's result pointer in `parent.delegation.results[]` and keeps the
    retained snapshot under `<workerId>-results/` until root deletion; root deletion removes
    `<rootId>-results/`, legacy `<rootId>-worker-results/`, and deleted-child retained results),
    `runs/project-run-sources.ts`, `runs/legacy-run-rows.ts`, `project-migration/plan.ts`, and
    `project-migration/journal.ts`.
  - Update `delegation/service.ts` (`collect`, writing `family.workerAcknowledgements` only when
    `caller.runId === supervisorIdOf(worker)` and settled), `delegation/worker-cleanup.ts`
    (`destroy`, writing `family.workerAcknowledgements` when `cleanup === 'complete'`),
    `delegation/readiness.ts`, and `activity/read-model.ts` so supervisor acknowledgement is tracked
    in `workerAcknowledgements` (with legacy fallback for pre-E2 `parent.delegation.results[]`).
- **Files and regions:**
  - `packages/contract/src/task-result.ts` (new), `packages/contract/src/index.ts`,
    `packages/contract/src/runs.ts` (`runRecordSchema`).
  - `packages/cezar/src/runs/task-results.ts` (new), `packages/cezar/src/runs/task-result-commit.ts`
    (new), `packages/cezar/src/runs/worker-results.ts`, `packages/cezar/src/runs/worker-result-commit.ts`,
    `packages/cezar/src/runs/ports.ts`, `packages/cezar/src/runs/store.ts`,
    `packages/cezar/src/runs/run-decode.ts`, `packages/cezar/src/runs/run-retention.ts`,
    `packages/cezar/src/runs/project-run-sources.ts`, `packages/cezar/src/runs/legacy-run-rows.ts`.
  - `packages/cezar/src/delegation/service.ts` (`collect`), `packages/cezar/src/delegation/worker-cleanup.ts`
    (`cleanWorkspace`), `packages/cezar/src/delegation/readiness.ts`,
    `packages/cezar/src/delegation/results.ts`, `packages/cezar/src/delegation/worker-executions.ts`
    (`workerDeletionResult`), `packages/cezar/src/workflows/run/completion-gate.ts`,
    `packages/cezar/src/workflows/run/family-reconciler.ts`,
    `packages/cezar/src/activity/read-model.ts`, `packages/cezar/src/project-migration/plan.ts`,
    `packages/cezar/src/project-migration/journal.ts`.
- **Tests:**
  - `packages/cezar/src/runs/task-results.test.ts` (new: write/read/dedup/obsolete/corruption/3 MiB
    cap/symlink/FIFO rejection/fallback `.ai/cezar/` rebind/legacy `<parentId>-worker-results/` read,
    deleted-worker survival via `parent.delegation.results[]`, and `raw-record.ts` round-trip
    preservation of `result` and `workerAcknowledgements`).
  - `packages/cezar/src/delegation/readiness.test.ts` (new: proves a stored task result without a
    `workerAcknowledgements` entry leaves `parentReadiness` returning `uncollected`, a root
    `collect` of a sub-supervisor's worker does not write `workerAcknowledgements`, while a pre-E2
    `parent.delegation.results[]` entry still passes).
  - Existing `runs/run-persistence-saved-runs.test.ts`, `runs/removed-runner-saved-data.test.ts`,
    `project-migration/` tests, and `delegation/destruction-results.test.ts`.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/runs/task-results.test.ts packages/cezar/src/delegation/results.test.ts packages/cezar/src/delegation/destruction-results.test.ts packages/cezar/src/runs/run-persistence-saved-runs.test.ts --wait 60000
npm run typecheck
npm run lint
```

---

### S2 (hearsay-tools/squawk#4629) — Core task evidence builder and pre-removal capture for every task

- **What:**
  - Add core `packages/cezar/src/runs/task-result-builder.ts` that builds a `TaskResult` (and
    optional `diffSnapshot`) for any task:
    - Non-worker owned worktree (`worktreePath` present): reads HEAD via `git rev-parse --verify HEAD^{commit}`,
      diff via a structured helper over `withPrivateIndex` (bounded to `DIFF_CAP = 400_000` and
      returning `{ diff, truncated }` rather than `worktreeDiff`'s plain string with sentinel text
      in `git-worktree.ts:625-641`). The helper anchors the diff the way `docs/areas/git-worktree.md`
      requires for a task-diff surface: `resolveTaskDiffAnchor` with the run's `branch` and
      `startedAt`, then `diffFromMergeBase` (or `resolveTaskDiffBase` for a two-step read). Calling
      `diffFromMergeBase` alone against the base branch is not allowed: it drops the freshest-base
      and checked-out-branch attribution. The helper passes a `beforeLiveIndex` refusal to
      `withPrivateIndex` (`git-private-index.ts:60-95`) on every read-only path (`GET /runs/:id/result`).
      When no scratch index can be created, the read returns
      `diff: { state: 'unavailable', reason: 'unreadable', detail: 'no private index' }` (an existing reason of the contract) and never falls back to the
      worktree's real index, because `git add -N` on the real index would mutate it. Summary from
      `eventLog.readEventsAsync`, published artifacts from `task-files/artifact-kind.ts`, and
      attachments from `workflows/attachment-path.ts`.
    - Non-worker `--no-worktree` (`worktree === false`): `workspace.kind: 'project'`,
      `diff: { state: 'unavailable', reason: 'unsupported' }`, summary + artifacts + HEAD of repo.
    - Worker (`delegation.role === 'worker'`): delegates worker-specific workspace checks
      (`verifyOwnedWorkspace`, `readOwnedDiff`, `workspaceChangeReport`) through an injected/registered
      workspace-evidence helper so `runs/` imports nothing from `delegation/` (zero new layer
      baseline entries).
  - Refactor `delegation/results.ts` to build on `runs/task-result-builder.ts` and preserve
    `WorkerCollectedResult` compatibility for `worker collect`.
  - Replace `delegation/removal-slot.ts` (`workerEvidencePreparation`) with core
    `runs/task-result-preparation.ts` (`taskResultPreparation`) registered in `built-in-run-slots.ts`.
    Update `runs/retention.ts` (`reclaimWorktree`) so `prepareReclaim` snapshots every task before
    worktree removal (honoring `discardWork: true` bypass per [D5](#product-decisions))
    and updates the stored result's `workspace.state` / `head.state` to `'deleted'` after removal.
  - Update `POST /runs/:id/remove-worktree` (`server/runs-routes.ts:858-872`) to build and commit
    the task's result before `releaseThenRemoveWorktree` and mark `workspace.state` / `head.state`
    as `'deleted'` after removal while keeping `diffSnapshot`.
  - Increment `executionRevision` and `executionStartSeq` on both non-worker Continue paths
    (`workflows/run/continuation-acceptance.ts:171-193` `commitUntouchedContinuation` and
    `lines 270-279` `checkpointContinuation`, plus `runs/store.ts`).
- **Files and regions:**
  - `packages/cezar/src/runs/task-result-builder.ts` (new), `packages/cezar/src/runs/task-result-preparation.ts`
    (new), `packages/cezar/src/runs/removal-slots.ts` (`ReclaimStore` / `ReclaimContext`),
    `packages/cezar/src/runs/retention.ts` (`reclaimWorktree`), `packages/cezar/src/runs/store.ts`.
  - `packages/cezar/src/built-in-run-slots.ts`, `packages/cezar/src/delegation/removal-slot.ts`
    (removed or reduced to worker workspace evidence adapter), `packages/cezar/src/delegation/results.ts`.
  - `packages/cezar/src/workflows/run/continuation-acceptance.ts` (`commitUntouchedContinuation`,
    `checkpointContinuation`), `packages/cezar/src/server/runs-routes.ts` (`POST /runs/:id/remove-worktree`).
- **Tests:**
  - `packages/cezar/src/runs/task-result-builder.test.ts` (new: standalone worktree task,
    `--no-worktree` task, queued task, failed task, continued task revision bump, worker tasks;
    no writable scratch location leaves the real index byte-identical and reports the diff
    unavailable; a worktree that checked out another branch is anchored at that branch as the run
    found it).
  - `packages/cezar/src/runs/task-result-preparation.test.ts` (new: reclaim saves non-worker diff
    before removing directory; failed capture keeps worktree; `discardWork: true` proceeds;
    worker reclaim still saves evidence without writing `workerAcknowledgements`).
  - Server route test for `POST /runs/:id/remove-worktree` verifying stored diff survives worktree
    removal and `workspace.state === 'deleted'`.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/runs/task-result-builder.test.ts packages/cezar/src/runs/task-result-preparation.test.ts packages/cezar/src/delegation/collect-removal-case.test.ts --wait 60000
npm run typecheck
npm run lint
```

---

### S3 (hearsay-tools/squawk#4630) — HTTP `GET /runs/:id/result`, `hsq task result`, and MCP `task_result`

- **What:**
  - Add `GET /runs/:id/result` (query `taskResultQuerySchema`: `includeDiff?: '1'`, `maxChars?: 1..200000`)
    to `packages/cezar/src/server/runs-routes.ts`. Read-only: never writes to disk or `runs.db`;
    handles live, stored, foreign, orphaned, and fallback runs; returns `404` on missing run and
    `409` on unreadable row; matches `contract-parity.runs.test.ts`.
  - Add `getTaskResult` to `packages/cezar/src/task-cli/operations.ts` validating against
    `taskResultSchema`.
  - Add `result` operation (`hsq task result <id> [--diff] [--max-chars <n>]`) to
    `packages/cezar/src/task-cli/cli.ts` and update help text.
  - Add `task_result` tool to `packages/cezar/src/features/mcp/tools.ts` using `getTaskResult`,
    enforcing `assertAllowedProject` and returning `{ project, ...result }`.
- **Files and regions:**
  - `packages/contract/src/task-result.ts` (query schema), `packages/cezar/src/server/runs-routes.ts`
    (new `GET /runs/:id/result` route), `packages/cezar/src/server/contract-parity.runs.test.ts`.
  - `packages/cezar/src/task-cli/operations.ts` (`getTaskResult`), `packages/cezar/src/task-cli/cli.ts`
    (`OPERATIONS.result`, `validateFlags`, `execute`).
  - `packages/cezar/src/features/mcp/tools.ts` (`taskResultInputSchema`, `TOOLS` entry).
- **Tests:**
  - Server route test covering live task, reclaimed task (stored diff), manually removed worktree,
    `includeDiff=1` + `maxChars` truncation, unknown id (`404`), unreadable row (`409`), fallback
    run (read-only, zero writes), and Host/Origin authority.
  - CLI tests in `packages/cezar/src/task-cli/cli.test.ts` (flag validation, `--diff`, `--max-chars`,
    exit codes `0`, `2`, `64`).
  - MCP tests in `packages/cezar/src/features/mcp/tools.test.ts` (`task_result` live + stored +
    `allowedProject` refusal + `unknown_project` + shape parity with `hsq task result`).
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/server/contract-parity.runs.test.ts packages/cezar/src/task-cli/cli.test.ts packages/cezar/src/features/mcp/tools.test.ts --wait 60000
npm run typecheck
npm run lint
```

---

### S4 (hearsay-tools/squawk#4631) — Cockpit stored diff when the worktree is gone (LAST slice)

- **What:**
  - Add `getRunResult` (`packages/web/src/api/client-runs.ts`), `queryKeys.runs.result`
    (`packages/web/src/api/query-keys.ts`), and `useRunResult` (`packages/web/src/api/queries-runs.ts`).
  - Update `ChangesView` and `ChangesPane` (`packages/web/src/routes/task-git/task-changes.tsx`):
    when `GET /runs/:id/changes` returns `409` (worktree gone), query `useRunResult(run.id, { includeDiff: true })`.
    When a stored diff snapshot is available, split it into per-file `DiffFileChange[]` (with full
    per-file unified `patch` headers for `<Diff>`, alongside `parseUnifiedDiff` in
    `packages/web/src/lib/unified-diff.ts`), show a clear snapshot banner
    (`data-slot="stored-diff-note"` with observed time, historical HEAD SHA, and truncation badge
    when cut), update `ChangesLayout` so stored mode omits live-worktree callbacks (`loadFileText`,
    `imageSrc`, `onOpenInApp`, `onNote`) on `<Diff>`, and keep `gitActionPolicy` `hasWorktree: false`
    so Commit/Push/PR/Terminal stay disabled.
  - Update `RunDiff` (`packages/web/src/components/run-diff.tsx`) with the same stored-diff fallback
    when the live diff route reports the worktree is missing.
  - Measure after Squeal rule-5 selection counts on `main`, record the before/after table in this
    spec and in [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md), and mark this spec
    `Status: done`.
- **Files and regions:**
  - `packages/api-client/src/contract/task-result.ts` (when `client-runs.ts` validates with `unwrapValidated`)
  - `packages/web/src/api/client-runs.ts`
  - `packages/web/src/api/query-keys.ts`
  - `packages/web/src/api/queries-runs.ts`
  - `packages/web/src/routes/task-git/task-changes.tsx`
  - `packages/web/src/components/run-diff.tsx`
  - `packages/web/e2e/stored-diff.e2e.ts` (new)
  - `.ai/specs/2026-12-01-task-results.md` and `.ai/specs/2026-11-18-plugin-core-roadmap.md`
- **Multi-host note:** Touches none of the remaining busy multi-host files (`global-tasks*.tsx`,
  `command-palette.tsx`, `app-shell-container.tsx`, `use-workspace-signals.ts`, `composer.tsx`,
  `routes/new-task*`), so S4 does not wait on hearsay-tools/squawk#4541 or hearsay-tools/squawk#4542
  unless it must edit one of those files. Base S4 on `54436f8cb` or later (after hearsay-tools/squawk#4622).
- **Tests:**
  - `packages/web/src/routes/task-git/task-changes.test.tsx` (stored diff renders on 409, banner
    shows timestamp/SHA/truncation, live actions stay disabled, empty snapshot state, missing
    snapshot falls back to "No changes to show").
  - `packages/web/src/components/run-diff.test.tsx` (new: stored diff fallback and snapshot banner).
  - `packages/web/e2e/stored-diff.e2e.ts` (browser spec verifying a task's stored diff renders in
    the Changes tab and split workbench after worktree reclaim, with visual screenshot check).
- **Acceptance check:**

```sh
squeal run tests packages/web/src/routes/task-git/task-changes.test.tsx --wait 60000
squeal run browser packages/web/e2e/stored-diff.e2e.ts --wait 60000
npm run typecheck
npm run lint
```

## Implementation record

Done on 2026-12-02 across four slices:

- S1 (hearsay-tools/squawk#4628, PR hearsay-tools/squawk#4646): core task result schema, `runs/<runId>-results/` storage topic, top-level `workerAcknowledgements` on family roots, and legacy `<parentId>-worker-results/` read fallback.
- S2 (hearsay-tools/squawk#4629, PR hearsay-tools/squawk#4648): core `runs/task-result-builder.ts` and `runs/task-result-preparation.ts`, pre-removal capture on reclaim and `POST /runs/:id/remove-worktree`, and non-worker Continue revision tracking.
- S3 (hearsay-tools/squawk#4630, PR hearsay-tools/squawk#4650): read-only `GET /runs/:id/result`, `hsq task result`, and MCP `task_result`.
- S4 (hearsay-tools/squawk#4631): cockpit stored diff fallback in `ChangesView`, `ChangesPane` (including the split workbench), and `RunDiff`, with neutral `StoredDiffBanner` (`data-slot="stored-diff-note"`) and browser spec `packages/web/e2e/stored-diff.e2e.ts`.

Exit invariants:

- `packages/cezar/src/lint/layer-import.baseline.json`: **47** entries total (**30** targeting `delegation/`, **0** targeting `worker-scope/`), unchanged from baseline (0 added, 0 removed).
- `RUN_DATABASE_SCHEMA_VERSION`: **16** (unchanged; no schema migration added).

### Squeal rule-5 selection counts (before / after)

Measured on S4 branch head `946447aa1` (based on `main` `45fd4e3e3`; S4 changes no service file, so these counts equal `main` plus S4's 1 new browser spec `packages/web/e2e/stored-diff.e2e.ts`) using `squeal status <path> --json` (`.selection.testFiles | length` and `.selection.complete`; all `complete: true`, no `unsynced` reason). Each after count includes 116 browser E2E spec files, whereas the `681e5e5b7` baseline excluded the manual browser group; the non-browser column (`total − 116`) isolates the unit-suite delta.

| Path | Baseline (`681e5e5b7`, non-browser) | After (`946447aa1`, total) | `complete` | Non-browser (`total − 116`) | Non-browser delta |
| --- | ---: | ---: | --- | ---: | ---: |
| `packages/cezar/src/delegation/results.ts` | 660 | 747 | `true` | 631 | −29 |
| `packages/cezar/src/delegation/removal-slot.ts` | 413 | 776 | `true` | 660 | +247 |
| `packages/cezar/src/runs/worker-results.ts` | 694 | 815 | `true` | 699 | +5 |
| `packages/cezar/src/runs/worker-result-commit.ts` | 693 | 815 | `true` | 699 | +6 |
| `packages/cezar/src/runs/retention.ts` | 565 | 685 | `true` | 569 | +4 |
| `packages/cezar/src/runs/run-retention.ts` | 693 | 815 | `true` | 699 | +6 |
| `packages/cezar/src/task-cli/operations.ts` | 109 | 225 | `true` | 109 | 0 |
| `packages/cezar/src/features/mcp/tools.ts` | 35 | 151 | `true` | 35 | 0 |
| `packages/cezar/src/server/runs-routes.ts` | 175 | 293 | `true` | 177 | +2 |
| `packages/cezar/src/runs/task-results.ts` | — | 816 | `true` | 700 | new |
| `packages/cezar/src/runs/task-result-commit.ts` | — | 815 | `true` | 699 | new |
| `packages/cezar/src/runs/task-result-builder.ts` | — | 795 | `true` | 679 | new |
| `packages/cezar/src/runs/task-result-preparation.ts` | — | 742 | `true` | 626 | new |
