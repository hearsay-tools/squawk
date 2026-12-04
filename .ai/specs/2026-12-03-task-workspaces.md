# Task workspaces: workspace kinds, one verified removal, and one process container
Status: done

Epic: E4 (hearsay-tools/squawk#4760) of [the task supervision track](2026-11-30-task-supervision-primitives.md), under
hearsay-tools/squawk#4589. Approved by the owner on 2026-12-03.
Builds on E1 (hearsay-tools/squawk#4590, done), E2 (hearsay-tools/squawk#4627,
[task results spec](2026-12-01-task-results.md), done), E3 (hearsay-tools/squawk#4702,
[task waits spec](2026-12-02-task-waits.md), S1–S3 merged including `649cba394` with
`taskWaitHttpEntrySchema`, S4 hearsay-tools/squawk#4706 open),
[ADR 0003](../../docs/adr/0003-isolate-git-metadata-mutations.md),
[ADR 0004](../../docs/adr/0004-isolate-and-probe-task-scratch.md),
[ADR 0006](../../docs/adr/0006-fence-run-family-ownership.md),
[ADR 0032](../../docs/adr/0032-prove-process-and-workspace-ownership-before-cleanup.md),
[ADR 0058](../../docs/adr/0058-task-workers.md),
[ADR 0062](../../docs/adr/0062-one-module-decides-run-checkout-access.md),
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md),
[ADR 0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md),
and [ADR 0076](../../docs/adr/0076-hold-worktree-mutation-claims-without-a-keeper.md).
Baseline: `main` at `fadfdfa815a064f741397c319326028c1bdaed02` (`fadfdfa81`, 2026-12-03; after E3 S1
`35fa1f387`, E3 S2 `c5714ef3f`, and E3 S3 `649cba394`).
Implementation record: S1 hearsay-tools/squawk#4761 (PR hearsay-tools/squawk#4771, `72b9d909a`),
S2 hearsay-tools/squawk#4762 (PR hearsay-tools/squawk#4787, `6c36ddb74`), S3 hearsay-tools/squawk#4763
(PR hearsay-tools/squawk#4792, `b517e7710`), S4 hearsay-tools/squawk#4764 (PR hearsay-tools/squawk#4820,
`0b796e1e7`), S5 hearsay-tools/squawk#4765 (PR hearsay-tools/squawk#4826, `503f01659`), S6
hearsay-tools/squawk#4766 (this close-out). `lint/layer-import.baseline.json` holds **41** entries
(**24** in `delegation/`, **0** in `worker-scope/`), and `RUN_DATABASE_SCHEMA_VERSION` stays **16**.
Paths are under `packages/cezar/src/` unless noted.

## Goal

Give every task the workspace model, ownership proof, verified removal, and task-lifetime process
container that only workers have today.

After E4:

- Every task carries a workspace kind (`owned`, `shared`, or `project`) in an additive top-level
  `workspace` field on `RunRecord`. Saved runs without `workspace` decode cleanly with no
  `RUN_DATABASE_SCHEMA_VERSION` bump.
- Every new `owned` workspace writes an ownership receipt under
  `<git-common-dir>/cezar-owned-workspaces/` and `<gitDir>/cezar-owned-resource`. Pre-E4 plain tasks
  continue and delete through a bounded legacy fallback without forging retroactive receipts.
- One core verified removal (`workspaces/task-removal.ts`) serves `worker destroy`,
  `DELETE /runs/:id`, `POST /runs/:id/remove-worktree`, and directory-only `reclaimWorktree`.
  Removing `shared` or `project` deletes no directory or branch and stops only task processes.
- One core task-lifetime process container (`task-scope/`, persisted in `runs/<id>.scope.json`)
  wraps every task across `worktreeSetup`, runner sessions, `check` steps, preview servers, and
  Continue, keeping nested session abnormal-exit reaping and `hsq job` escape.
- Every task writes private execution proof (`runs/<id>.execution.json`, `runs/<id>.processes.json`),
  strengthening E3's `run.execution-ended` and `isTaskExecutionEnded` after a cockpit crash.
- `lint/layer-import.baseline.json` drops by 3 entries (`44 → 41` total; `delegation/` `27 → 24`,
  all 3 targeting `delegation/scratch-cleanup.ts`), and `worker-scope/` leaves `feature:workers`.

## Out of scope

- **Supervisor field, pinned launch settings, credentials, question routing, completion obligations:**
  E5. `delegation/execution-identity.ts` (`runs/<id>.identity.json`) and
  `delegation/worker-deletion-proof.ts` stay in `delegation/` until E5.
- **New `hsq task` or MCP delete/remove commands:** E6 ([D6](#product-decisions)). Neither
  `hsq task` (`task-cli/cli.ts:77-189`) nor MCP (`features/mcp/tools.ts`) exposes delete or
  worktree removal today.
- **Redesigning E2 results or E3 waits:** E4 calls E2 `captureTaskResultBeforeRemoval` and
  `markTaskResultWorktreeDeleted` unchanged, and keeps E3's `run.execution-ended`,
  `isTaskExecutionEnded`, and `taskWaitHttpEntrySchema` contracts.
- **Dropping saved `delegation` records:** Saved runs with `delegation.workspace` keep opening
  unchanged (VISION principle 5).
- **New `config.json` keys or `worktreeSetup` changes:** `worktreeTeardown` exists (`config.ts:133`,
  `server/project-settings-routes.ts:177-198`). E4 updates only its Settings copy and docs.
- **Multi-host layout or cross-host supervision:** Excluded by the master spec and
  hearsay-tools/squawk#4536.

## Done when

- **Outcome:** Every new task records `workspace.kind` (`owned`, `shared`, or `project`). New
  `owned` tasks carry receipts and `cezar-owned-resource` markers. `DELETE /runs/:id` and
  `POST /runs/:id/remove-worktree` run `worktreeTeardown` (`owned`) and prove the task container
  stopped before removing the worktree or deleting history, while allowing operators to discard
  unlanded work. On `DELETE /runs/:id`, a failed teardown returns optional `teardownWarning`, and
  `packages/web/src/routes/task-thread/run-header.tsx` shows it as a danger toast. Every task runs
  inside `TaskScopes` (`runs/<id>.scope.json`) with `.execution.json` and `.processes.json`,
  `hsq job` outlives its session (ending on Windows cockpit exit per D4), and `run.execution-ended`
  waits for crashed plain-task processes. `RUN_DATABASE_SCHEMA_VERSION` stays `16`.
- **Proof:** Tests cover `workspace` decode/legacy inference, plain `owned` receipts, pre-E4 legacy
  removal, `TaskScopes` (nested `squawk-session-*` reaping and `hsq job` escape), plain-task orphan
  settlement, unified removal across all four callers, cockpit `teardownWarning` toast
  (`run-header.test.tsx`), core `TaskScratchCleanup`, and Settings copy. `npm run typecheck`,
  `npm run lint` (`layer-import.baseline.json` at `41` total / `24` `delegation/`; `worker-scope/`
  out of `feature:workers`), `workspaces/identity-store-entries.test.ts`, and
  `git-worktree-release.test.ts` pass. The Squeal rule-5 delta table is recorded here and in
  [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md).
- **Failure:** If a task container cannot be proven stopped, a live foreign controller owns
  `.processes.json`, or a receipt or marker is tampered or symlinked, `DELETE /runs/:id` and
  `POST /runs/:id/remove-worktree` return `409` naming the blocker and keep the worktree and run
  record intact. `worker destroy` refuses unlanded work with `work` unless `--discard-work` is
  passed. A crashed plain task with a live runner CLI never satisfies `isTaskExecutionEnded` or
  fires `run.execution-ended` until that process exits.

## Evidence

Verified on `origin/main` at `fadfdfa81` (2026-12-03; after E3 S3 `649cba394`, which exported
`taskWaitHttpEntrySchema` in `packages/contract/src/task-wait.ts` and added `POST /runs/wait` in
`server/runs-routes.ts`).

### Workspace and removal split today

- **Plain tasks (`packages/contract/src/runs.ts:375-385`, `runs/store.ts:441`,
  `workflows/run/launch-read-resolver.ts:559`, `workflows/run/step-loop.ts:117-177`,
  `workflows/run/run-workspace.ts:84-98`):** No workspace kind. Store `worktree: false`
  (`--no-worktree`) or omit `worktree`, plus `worktreePath`, `branch`, `baseBranch`, and
  `worktreeReclaimedAt`. Non-Git projects omit `worktree`. Creation calls bare `createWorktree`
  with no receipt, marker, or `resourceId`.
- **Workers (`packages/contract/src/delegation.ts:28-65`, `delegation/workspace-kinds.ts:78-178`,
  `delegation/workspace.ts:52-72`, `delegation/workspace-record.ts:19-61`):** Store strict
  `delegation.workspace` (`owned-isolated` or `shared`) with `ownerRunId`, `resourceId`, `path`,
  `baselineSha`, and `branch`/`hostRunId`. Write `<gitDir>/cezar-owned-resource` and
  `<git-common-dir>/cezar-owned-workspaces/<resourceId>.json` via `IdentityFileStore` (Windows ACLs
  guarded by `delegation/identity-store-entries.test.ts:14-86`).
- **Generic guard (`git-worktree.ts:340-406, 585-608`):** `ownedCleanupProtection` parses
  `cezar-owned-workspaces/*.json` against `ownedWorkspaceSchema` (`kind: 'owned-isolated'`, line
  356) and scans `worktrees/*/cezar-owned-resource` (lines 372-387). Any invalid file sets
  `uncertain: true`, blocking all generic `removeWorktree` calls on that repo (line 590).
- **`worker destroy` (`delegation/worker-cleanup.ts:241-466`, `delegation/workspace-removal.ts:85-344`,
  `delegation/worktree-teardown.ts:21-34`, `delegation/owned-workspace-release.ts:7-18`):** Runs
  `workspaceWork`, `destroySupervised`, `requested` → `terminating`, `requestWorkerStop`,
  `runWorktreeTeardown`, `awaitRunTermination` (30 s), `foreignControl`, `scopes.stop` (30 s), E2
  commits, `releaseThenRemoveOwnedWorkspace` (`withWorktreeMutation`, preview release,
  `headLeftTaskBranch`, `verifyBranch`, CAS `update-ref`), and `destroyRetry`. Mounted at
  `POST /:workerId/destroy` and `POST /runs/:id/worker-destroy` (`server/runs-routes.ts:261-268`,
  `delegation/service.ts:914-929`).
- **`POST /runs/:id/remove-worktree` (`server/runs-routes.ts:898-933`):** Runs `runCheckout`
  (`server/run-checkout.ts:170-198`), `captureTaskResultBeforeRemoval`, and
  `releaseThenRemoveWorktree` (line 920), then clears `worktreePath` and `branch` (line 924). Skips
  teardown, scope stop, and ownership checks.
- **`DELETE /runs/:id` (`server/runs-routes.ts:935-948`, `runs/run-retention.ts:71-91, 137-146, 170-187`):**
  Runs `runCheckout`, bare `releaseThenRemoveWorktree` (line 945), and `store.retention.deleteRun`
  (line 946; `role === 'root'` uses `deleteDelegatedRun`). `canDeleteRun` (lines 77-78) refuses any
  non-worker in `workerEvidenceRunIds` (`runs/worker-execution.ts:26-44`:
  `<uuid>.(identity|execution|processes).json`, also read by `workflows/run/run-settlement.ts:77, 597`
  and `runs/agent-tmpdir.ts:757-759`). Cockpit `packages/web/src/routes/task-thread/run-header.tsx:597-605`
  calls `deleteRun` and ignores the `200` body.
- **`reclaimWorktree` (`runs/retention.ts:189-198, 239-284`, `server/repo-routes.ts:108-149`,
  `workflows/run/run-settlement.ts:116-124`, `server/project-context.ts:567`, `serve-boot.ts:45`):**
  Directory-only reclaim (`reclaimCheckoutError` at `server/run-checkout.ts:201-219`). Checks
  `scopes.empty` for workers only; runs no teardown; none of its 5 callers passes teardown config.
  Startup `pruneOrphans` (`git-worktree.ts:756-791`) skips `ownedCleanupProtection` paths.
  `delegation/family-end.ts:78` is the fourth caller of `releaseThenRemoveWorktree`.
- **Settings and docs (`packages/web/src/routes/settings/worktree-commands-field.tsx:48-58`,
  `docs/configuration.md:17,116`):** Describe `worktreeTeardown` as worker-only.

### Process containment and execution proof today

- **Worker-only scope (`worker-scope/worker-scopes.ts:60-246`, `scope.ts:8-31`, `cgroup.ts:25-33`,
  `job.ts:15-17`, `groups.ts:8-41`):** `store.workerExecutions.spawnScope(id)`
  (`delegation/worker-executions.ts:172-174`) returns `undefined` for non-workers at `worktreeSetup`
  (`workflows/run/step-loop.ts:240`), runner sessions (`step-session.ts:224`,
  `continuation-session.ts:564`), `check` steps (`step-loop.ts:548`), and previews (`preview/host.ts:227`).
- **Nested per-session containment (`core/session-containment.ts:42-273`,
  `core/session-process.ts:296-396`, `core/os-cgroup.ts:43-175`, `core/os-win-job.ts:27-91`,
  `packages/cezar/scripts/windows-worker-job.cs:61-128`):** When `options.scope` is set, `prepareSpawn`
  nests `squawk-session-<uuid>` inside `parentCgroup` / `parentJob`. Normal exit (S30) evacuates
  daemons up to the parent container; abnormal exit (S27/S28/S31) reaps only the session container.
- **`hsq job` escape (`features/jobs/job.ts:200-214, 238-282, 320-353`, `job.test.ts:339-408`,
  `removal-slot.ts:20-41`):** Linux climbs out of `squawk-session-*` into the parent cgroup. Windows
  breaks out of `Local\squawk-session-*` (`BREAKAWAY_OK`) while staying inside any outer Job Object
  (`KILL_ON_JOB_CLOSE`). `groups` falls back to `startOwnedGroup` (`detached: true`, `setsid` on
  POSIX, `detached-process.ts:40-42, 66-79`). `jobsDeletionGate` holds `scratch` and `archive-tmp`.
- **Execution proof and scratch (`workflows/run/worker-executions.ts:21-165`, `worker-orphans.ts:24-202`,
  `task-execution-ended.ts:30-46`, `delegation/scratch-cleanup.ts:14-129`, `run-settlement.ts:71-85, 590-599`):**
  Only workers write `.execution.json`/`.processes.json`, run orphan settlement, and defer scratch
  removal until `scopes.empty(id)`.

### Confirmations against the master spec

1. `lint/layer-import.baseline.json` has **44** entries (**27** in `delegation/`, **0** in
   `worker-scope/`). Exactly **3** target `delegation/scratch-cleanup.ts` (`compose.ts:66`,
   `run-recovery.ts:9`, `run-settlement.ts:8`), all removed in S2 (`44 → 41`; `delegation/` `27 → 24`).
2. Per-session containment nests inside the outer task container rather than being deleted.
3. Keeping `KILL_ON_JOB_CLOSE` on the outer Windows Job Object ends plain-task `hsq job`s on Windows
   cockpit exit ([D4](#product-decisions)).
4. No `hsq task` or MCP delete/remove verb exists today ([D6](#product-decisions)).
5. Pre-E4 `ownedCleanupProtection` and `workerEvidenceRunIds` make S4 and S5 one-way doors
   ([D7](#product-decisions), [Decision 7](#7-reversibility-tier-and-rollback-plan)).

### Baseline Squeal rule-5 selection counts

Measured at `1b1d18cc3` (2026-12-03) with `squeal status <path> --json` (all 19 rows:
`complete: true`, unit tests only, `0` `/e2e/` files). E3 S3 (`649cba394`) later added
`server/task-wait.ts` and `server/task-wait.test.ts`, so `server/runs-routes.ts` may select slightly
more tests on `fadfdfa81`.

| Path at `1b1d18cc3` | Unit selected | `complete` |
| --- | ---: | --- |
| `packages/cezar/src/core/session-containment.ts` | 941 | `true` |
| `packages/cezar/src/core/session-process.ts` | 959 | `true` |
| `packages/cezar/src/worker-scope/worker-scopes.ts` | 729 | `true` |
| `packages/cezar/src/worker-scope/scope.ts` | 729 | `true` |
| `packages/cezar/src/delegation/workspace.ts` | 707 | `true` |
| `packages/cezar/src/delegation/workspace-kinds.ts` | 678 | `true` |
| `packages/cezar/src/delegation/workspace-record.ts` | 707 | `true` |
| `packages/cezar/src/delegation/workspace-removal.ts` | 694 | `true` |
| `packages/cezar/src/delegation/worktree-teardown.ts` | 674 | `true` |
| `packages/cezar/src/delegation/worker-cleanup.ts` | 66 | `true` |
| `packages/cezar/src/delegation/worker-executions.ts` | 704 | `true` |
| `packages/cezar/src/delegation/scratch-cleanup.ts` | 425 | `true` |
| `packages/cezar/src/git-worktree.ts` | 731 | `true` |
| `packages/cezar/src/git-worktree-release.ts` | 572 | `true` |
| `packages/cezar/src/runs/retention.ts` | 571 | `true` |
| `packages/cezar/src/runs/run-retention.ts` | 703 | `true` |
| `packages/cezar/src/workflows/run/task-execution-ended.ts` | 733 | `true` |
| `packages/cezar/src/server/runs-routes.ts` | 177 | `true` |
| `packages/cezar/src/server/run-checkout.ts` | 178 | `true` |

## Decisions

These decisions implement Decision 4 of
[the master spec](2026-11-30-task-supervision-primitives.md#4-one-workspace-model-and-one-verified-removal).
Approved choices are recorded in [Product decisions](#product-decisions).

### 1. Workspace kind on `RunRecord` and saved-run decoding (no schema bump)

Add `packages/contract/src/task-workspace.ts` (exported by `packages/contract/src/index.ts`, with no
collision against `task-wait.ts`'s `taskWaitHttpEntrySchema`) and add optional top-level
`workspace` and `workspaceRemoval` fields to `runRecordSchema` (`packages/contract/src/runs.ts`),
salvaged with `.catch(undefined)` in `runs/run-decode.ts`:

```ts
export const taskWorkspaceKindSchema = z.enum(['owned', 'shared', 'project']);
export type TaskWorkspaceKind = z.infer<typeof taskWorkspaceKindSchema>;

export const ownedTaskWorkspaceSchema = z.object({
  kind: z.literal('owned'),
  resourceId: z.uuid(),
  path: z.string().min(1),
  branch: z.string().min(1),
  baselineSha: commitShaSchema.optional(),
}).strict();

export const sharedTaskWorkspaceSchema = z.object({
  kind: z.literal('shared'),
  resourceId: z.uuid(),
  path: z.string().min(1),
  hostRunId: z.uuid(),
  baselineSha: commitShaSchema,
}).strict();

export const projectTaskWorkspaceSchema = z.object({
  kind: z.literal('project'),
  path: z.string().min(1).optional(),
  baselineSha: commitShaSchema.optional(),
}).strict();

export const taskWorkspaceSchema = z.discriminatedUnion('kind', [
  ownedTaskWorkspaceSchema,
  sharedTaskWorkspaceSchema,
  projectTaskWorkspaceSchema,
]);
```

`RUN_DATABASE_SCHEMA_VERSION` stays `16` (`runs/run-database-version.ts:6`): `runRecordSchema` is
non-strict, older schema-16 binaries preserve unknown top-level fields via `runs/raw-record.ts:48-108`,
strict `delegation.workspace` stays untouched on disk, and legacy columns (`worktree`, `worktreePath`,
`branch`, `baseBranch`) and `isLiveRecord` (`runs/run-row.ts:17-29`) stay unchanged.

**Where `workspace` is written:**

- **Workers (S1, `runs/owned-run-create.ts:166-190`):** Mirror top-level `workspace` (`owned` or
  `shared`) beside `delegation.workspace` in `publishOwnedRun`.
- **Plain tasks (S4, `runs/store.ts:419-464`, `workflows/run/launch-read-resolver.ts:534-559`):**
  - `worktree === false` (`--no-worktree`): set `workspace: { kind: 'project' }` in `buildRun`,
    populating canonical `path` and optional `baselineSha` in `StepLoop.prepareExecutionWorktree`.
  - Default: mint `resourceId = randomUUID()` in `buildRun` and set
    `workspace: { kind: 'owned', resourceId, path: worktreePathFor(root, id), branch: branchFor(id) }`.
    In `prepareExecutionWorktree`, resolve `baselineSha` for Git repos, or replace `workspace` with
    `{ kind: 'project', path: canonicalRoot }` for non-Git directories.

**Saved runs without `workspace` (`taskWorkspaceOf(run)` in `runs/task-workspace.ts`):**

| Saved run shape (no `run.workspace`) | Derived kind | Ownership proof | Notes |
| --- | --- | --- | --- |
| Worker `delegation.workspace.kind === 'owned-isolated'` | `owned` | Receipt + marker (`resourceId`) | Mirrors `delegation.workspace`. |
| Worker `delegation.workspace.kind === 'shared'` | `shared` | `resourceId` (no owned dir) | Mirrors `delegation.workspace`. |
| Plain task with `worktree === false` | `project` | None | Uses `repoRoot`. |
| Plain task with `worktreePath`, `branch`, or `worktreeReclaimedAt` | `owned` (legacy) | None | Uses legacy fallback (Decision 2). |
| Queued plain task with `worktree` and `worktreePath` absent | `owned` (pending) | Minted on launch | Resolves to `owned` or `project`. |
| Started/terminal plain task with `worktree`, `worktreePath`, `branch`, `worktreeReclaimedAt` absent | `owned` (no live worktree) | None | Preserves removed pre-E4 worktrees (`server/runs-routes.ts:924`) and pre-E4 non-Git tasks without routing to `repoRoot`. |

**No routing removed pre-E4 worktrees to `repoRoot`:** `workingDirectoryOf`
(`server/run-checkout.ts:29-32`) returns `repoRoot` only when `run.worktree === false` or
`run.workspace?.kind === 'project'` (else `null` / `409 NO_WORKTREE`). `runs/task-result-builder.ts:648, 667-701`
treats absent-`worktree` runs without `workspace.kind === 'project'` as `owned` (`unavailable` /
stored snapshot via `isManuallyRemovedOwnedSnapshot`). S1 and S3 keep this invariant.

### 2. Ownership proof for every `owned` workspace (and pre-E4 tasks)

Move 15 workspace modules from `delegation/` to core `workspaces/` (`lint/layers.json`, S1):
`workspace-record.ts`, `workspace-git.ts`, `workspace.ts`, `workspace-removal.ts`,
`workspace-work.ts`, `worktree-teardown.ts`, `owned-workspace-release.ts`,
`shared-workspace-core.ts`, `workspace-state.ts`, `identity-file-store.ts`,
`posix-workspace-identity.ts`, `windows-identity-store.ts`, `windows-workspace-identity.ts`,
`receipt-cache.ts`, and `entry-exists.ts`. Keep `delegation/context.ts` in `delegation/` and keep
`workspaces/identity-store-entries.test.ts` (ADR 0032).

**S1 layer-import and path fixes:**

- Replace `PreviewHostLike` in `owned-workspace-release.ts:3` (`feature:preview`) with structural
  `{ release(runId: string): Promise<void> }` (matching `runs/retention.ts:172`).
- Move `workerDataDirectory` and `writeWorkerDataFile` out of `delegation/context.ts` (`feature:workers`,
  imported by `workspace-state.ts:11`) into core `workspaces/workspace-data.ts`.
- Update `project-migration/containment.ts:3`, `project-migration/plan.ts:169` (add
  `['workspace', 'path']`), `installWindowsIdentityStore` imports (`index.ts:13`,
  `.ai/scripts/probe-questions.ts:27`, `packages/cezar/scripts/benchmark-*.ts`),
  `git-worktree-release.test.ts:9, 27, 87, 89`, `lint/test-unpinned-clock-date.baseline.json:44-49`,
  and `test-wait-discipline.baseline.json:149`.
- Any new Git-state proof follows `docs/areas/git-worktree.md`: plumbing only, `--no-replace-objects`,
  and `--ignore-submodules=none`, with real-repo tests for `merge=ours`, `diff.ignoreSubmodules=all`,
  and `refs/replace`.

**Every new `owned` task (workers in S1; plain tasks enabled in S4):**

1. Materializes via `createOwnedWorkspace` (`workspaces/workspace.ts`): validates canonical
   `<dataDir>/worktrees/<runId>`, branch `cez/<id8>`, and pinned `baselineSha`; creates worktree
   under `withWorktreeMutation` (`freshOnly: true`); writes `<gitDir>/cezar-owned-resource` and
   `<git-common-dir>/cezar-owned-workspaces/<resourceId>.json` (`0o600` / Windows protected ACL).
2. Writes `workspace.kind: 'owned-isolated'` on disk (accepting `'owned' | 'owned-isolated'` on read)
   so pre-E4 `ownedCleanupProtection` (`git-worktree.ts:356`) never trips `uncertain: true`.
3. Live `owned` tasks with a receipt check `verifyOwnedWorkspace` on Continue (S4). For reclaimed
   plain `owned` tasks, `rematerializeReclaimedWorktree` (`runs/retention.ts:129-144`) reattaches
   the branch, writes `<gitDir>/cezar-owned-resource`, and atomically replaces `receipt.gitDir`
   and clears `reclaimedAt` while keeping `branchIdentity` (see
   [Reclaim is reversible](#reclaim-is-reversible)). Workers never rematerialize on Continue.
4. `runs/task-result-builder.ts` reads `workspaces/` directly; S1 retires
   `runs/worker-workspace-evidence-registry.ts` and `delegation/removal-slot.ts`.

**Pre-E4 plain tasks (no `resourceId`, no receipt):** Never forge a retroactive receipt. Continue
and publish stay unchanged. Removal (S3) runs `worktreeTeardown` only after bounded legacy proof
(`realpath(worktreePath) === worktreePath`; path equals
`<runDataDir(projectPaths(root).write, runId)>/worktrees/<runId>` (`legacy-runs.ts:95`), which is
`.ai/cezar/worktrees/<runId>` for a task that a project move left in `.ai/cezar/` and
`<writeDataDir>/worktrees/<runId>` otherwise; never `repoRoot` or a data directory itself;
`isWorktreeRoot`; registered in `git worktree list`; unclaimed in `ownedCleanupProtection`).
Test case (S3): in a moved project, a kept legacy task is deleted, has its worktree removed and is
reclaimed, with every other ownership check in place. Then stops `.scope.json`, captures E2 result (on `remove-worktree` and
`reclaimWorktree`), and calls `releaseThenRemoveWorktree`.

### 3. One verified removal for every `owned` workspace

Add core `workspaces/task-removal.ts` (S3) with seven phases:

1. **Serialize & pre-check:** Serialize on `task-remove:<projectId>:<runId>`. Refuse fallback runs
   (`fallbackDeleteError`) and live `shared` hosts (`SHARED_HOST_REFUSAL`). When `!discardWork`,
   check work before mutating state. What counts as work follows `removeBranch`: with
   `removeBranch: true`, `workspaceWork` refuses uncommitted files and unlanded commits; with
   `removeBranch: false` (directory-only reclaim), it refuses uncommitted files only, because the
   kept branch still holds the commits. This keeps today's reclaim of clean checkouts
   (`runs/retention.ts`), which keeps their branches and does not require landed commits.
   - **Pre-removal vs final history check:** `removalRefusal` (`server/run-checkout.ts:170-180`) runs
     before `workspaces/task-removal.ts`. Non-worker pre-removal admission refuses structural
     blockers (fallback, `deletionRefusal`, worker requiring prior destroy, invalid delegation,
     root with children, orphan `<uuid>.identity.json`) but allows populated plain-task scopes so
     step 5 can call `scopes.stop`. Final `deleteRun(id)` (`canDeleteRun`) still requires readable
     `.execution.json` (`phase === 'complete'`, or absent) and `scopes.empty(id)`.
2. **Persist intent (`requested`):** Workers write `delegation.destroy`; plain tasks write
   top-level `workspaceRemoval` (blocking new spawns in `TaskScopes.spawnScope`) with a `mode`:
   `remove` (delete, remove worktree, destroy) or `reclaim` (directory-only reclaim). Only
   `remove` is terminal. See [Reclaim is reversible](#reclaim-is-reversible).
3. **Stop live execution (`terminating`):** When `stopActive: true`, request stop and wait up to
   30 s for `proveRunTermination`. When `stopActive: false`, `runCheckout` already refused active
   runs (`409`); `proveRunTermination` confirms no dead controller left a `starting` generation.
4. **Run `worktreeTeardown` (`owned` only):** Load `worktreeTeardown` fresh (`loadConfig`), run
   commands in order inside the proven-owned (or legacy-proven) worktree, re-proving ownership at
   real path before each command. Record failures (`worktree teardown failed: <error>` event if
   record survives; server warning + optional `teardownWarning` on `DELETE` per [D3](#product-decisions))
   and continue.
5. **Foreign-control check & stop container:** Check `foreignControl(store, runId)`; unreadable or
   live foreign controller returns `incomplete` without signalling. Call
   `store.taskExecutions.scopes.stop(runId, 30_000)`. If not proven stopped, return `incomplete`
   and retain worktree, branch, and run record.
6. **Pre-removal E2 result & checked Git removal (`cleaning`):**
   - `shared`, `project`, and unmaterialized queued `owned` tasks (`baselineSha: undefined` with no
     worktree/receipt; handled before `removeOwnedWorkspace` / `validateIntent` at
     `workspace-removal.ts:111`, `workspace-record.ts:38, 49-50`) skip result capture and Git
     removal (`state: 'complete'`).
   - Materialized `owned`: when `captureResult`, call `captureTaskResultBeforeRemoval`. Under
     `withWorktreeMutation`, re-verify receipt, marker, reflog, `assertCurrent`, and `assertUnheld`,
     release preview host, remove worktree, and (when `removeBranch`) CAS-delete `cez/<id8>`.
   - When `allowHeadOffTaskBranch: true` ([D1](#product-decisions)), skip `headLeftTaskBranch`;
     never delete another branch, and CAS-delete `cez/<id8>` only when not checked out elsewhere.
7. **Post-removal state update:** Call `markTaskResultWorktreeDeleted` when the record survives. On
   `DELETE /runs/:id`, call `store.retention.deleteRun(id)` only after `state: 'complete'`.

#### Reclaim is reversible

A reclaim removes the directory and keeps the branch, and Continue may recreate the checkout. So a
reclaim never writes terminal removal state:

- Phase 2 writes `workspaceRemoval: { mode: 'reclaim', ... }`. Phase 7 clears `workspaceRemoval`
  in the same record write that sets `worktreeReclaimedAt`. `TaskScopes.spawnScope` is blocked
  only while the field exists.
- A reclaim writes no destroy checkpoint into the receipt (no `complete` or `worktree-removed`
  state, no tip or reflog snapshot). The receipt keeps `branchIdentity` and gains `reclaimedAt`.
- Crash recovery at startup: a leftover `mode: 'reclaim'` intent whose worktree is still
  registered is cleared, and the next retention pass retries; one whose worktree is gone finishes
  phase 7.
- Rematerialization (S4) refuses while any `workspaceRemoval` exists. In one atomic receipt write
  it replaces `receipt.gitDir`, writes the new marker and clears `reclaimedAt`.
- A later `remove` captures its own checkpoint (tip, reflog, `gitDir`) at the start of phase 6,
  after phase 3 stopped execution (including the final autosave of `settleExecution`), phase 4 ran
  teardown and phase 5 proved the container empty. This keeps today's order in
  `delegation/worker-cleanup.ts:442-461`: no writer runs after the snapshot, so the tip and reflog
  checks cannot block cleanup. It validates the current receipt. The terminal checks of `delegation/workspace-removal.ts:125-130,
  174-183, 202-204` (receipt `gitDir` mismatch, recreated checkout after `complete`, advanced tip
  against an old checkpoint) apply only to a `remove` checkpoint, never to a reclaim.

Tests (S3 and S4): reclaim, then Continue rematerializes, then delete succeeds; a crash between
reclaim phases 2 and 7 recovers in both directions; a reclaim with unlanded commits on a clean
checkout succeeds and keeps the branch.

**Callers and options (all moved in S3):**

| Caller | Kinds | `stopActive` | `teardown` | `scopes.stop` | `discardWork` | `allowHeadOffTaskBranch` | `removeBranch` | `captureResult` | Retries |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `worker destroy` | `owned`, `shared` | `true` | `owned` | `true` | `false` (`true` w/ `--discard-work`) | `false` | `true` (`owned`) | `true` | Auto `DESTROY_BACKOFF` |
| `POST /runs/:id/remove-worktree` | `owned` (`409` `shared`; no-op `project`) | `false` (`409` active) | `owned` | `true` | `true` (D1) | `true` (D1) | `true` | `true` (fail closed) | User retry on `409` (D2) |
| `DELETE /runs/:id` | `owned`, `shared`, `project` (workers require prior destroy) | `false` (`409` active) | `owned` | `true` (all) | `true` (D1) | `true` (D1) | `true` (`owned`) | `false` | User retry on `409` (D2) |
| `reclaimWorktree` | `owned` (dir only) | `false` (skip active) | `owned` after `scopes.empty` (D5) | `false` (skip if non-empty) | `false` auto; opt `true` manual | `false` auto; `true` manual `discardWork` | `false` | `true` | Next retention pass |

- **Caller sweep (S3):** Audit all 4 `releaseThenRemoveWorktree` callers (`server/runs-routes.ts:920, 945`,
  `runs/retention.ts:254`, `delegation/family-end.ts:78`). Pass teardown config (`home`) from all 5
  `reclaimWorktree`/`reclaimWorktrees` callers (`server/repo-routes.ts:111, 138`,
  `workflows/run/run-settlement.ts:119`, `server/project-context.ts:567`, `serve-boot.ts:45`). Add a
  non-empty-scope case to `reclaimCheckoutError` (`server/run-checkout.ts:201-219`).
  `runs/run-archive.ts` touches no worktrees (`runs/run-retention.ts:249` removes only `archive-tmp`).
- **Cockpit `teardownWarning` (S3, D3):** Add optional `teardownWarning: z.string().min(1).optional()`
  to `deleteRunResponseSchema` (`packages/contract/src/runs.ts`). In
  `packages/web/src/routes/task-thread/run-header.tsx:597-605`, `deleteMutation.onSuccess` calls
  `toast(result.teardownWarning, { tone: 'danger' })` before `void navigate('/')` (root `<Toaster />`
  keeps it visible; tested in `run-header.test.tsx`). `worktrees-panel.tsx:281, 291` calls reclaim;
  `client-runs.ts:652` exports `removeRunWorktree` with no UI caller.

### 4. One process container for the life of a task (and strong `run.execution-ended` proof)

Move `worker-scope/` to core `task-scope/` (`TaskScopes`), extract `.execution.json`,
`.processes.json`, and `.scope.json` storage to core `runs/task-executions.ts`
(`store.taskExecutions`), and move `delegation/scratch-cleanup.ts` to core `runs/scratch-cleanup.ts`
in **S2** (keeping worker-only runtime admission until **S5**). Leave `.identity.json` and
`workerDeletionEvidence` in `delegation/worker-executions.ts` until E5.

**S2 extraction fixes:**

- Make `resourceId` optional in `workerExecutionSchema.shape.scratchCleanup` (`runs/worker-execution.ts:16`)
  and `taskResourceAuthorized` (from `delegation/worker-resource-holders.ts:14-25`) so `project` and
  legacy `owned` tasks work.
- Inject `autosaveCleanupIds` into `runs/scratch-cleanup.ts` (avoiding `delegation/scratch-cleanup.ts:1`
  importing `../autosave-cleanup.ts` from `feature:autosave`), removing all **3** baseline entries
  and adding **0**. Update `lint/layers.json`, `lint/owner-policies.ts:187`, and
  `test-wait-discipline.baseline.json:203-221`.
- Update `runs/run-retention.ts:71-91, 137-146, 170-199`: narrow `workerEvidenceRunIds` refusal in
  `canDeleteRun` to orphan `<uuid>.identity.json` on non-workers, require readable `.execution.json`
  (`phase === 'complete'`, or absent) and `scopes.empty(id)` on final `deleteRun` when plain-task
  sidecars exist, and delete `.execution.json`, `.processes.json`, and `.scope.json` in both
  `deleteDelegatedRun` (`role === 'root'`) and plain `deleteRun`/`removeOwedHistory`.

**Two-tier containment and `hsq job` per host (enabled in S5):**

- **Outer task container (`TaskScopes`, `runs/<id>.scope.json`):** `store.taskExecutions.spawnScope(id)`
  returns a `SpawnScope` for every task across `worktreeSetup` (`step-loop.ts:240`), runner sessions
  (`step-session.ts:224`, `continuation-session.ts:564`), `check` (`step-loop.ts:548`), and previews
  (`preview/host.ts:227`). Keeps `.scope.json` key `workerId` and Windows job name
  `Local\squawk-worker-<uuid>` while accepting `Local\squawk-task-<uuid>` on read.
- **Inner session container (`core/session-containment.ts`):** `prepareSpawn`
  (`core/session-process.ts:318-340`) nests `squawk-session-<uuid>` under `parentCgroup`/`parentJob`.
  Normal exit (S30) evacuates daemons up to the task container; abnormal exit (S27/S28/S31) reaps
  only the session container.
- **Linux (`cgroup`):** `escapeSessionCgroup()` (`features/jobs/job.ts:203-214`) enters the outer
  task cgroup. Survives session exit, `SIGKILL`, Continue, and clean restart; stopped by
  `scopes.stop` on removal (and by `stopCrashedGeneration` on mid-turn crash Continue/revival).
- **Windows (`job`):** `CREATE_BREAKAWAY_FROM_JOB` leaves `Local\squawk-session-*` while staying in
  the outer task Job Object (`KILL_ON_JOB_CLOSE`, `windows-worker-job.cs:71-75`, [D4](#product-decisions)).
  Survives session exit, crash, and Continue; ends on Windows cockpit exit or `scopes.stop`.
- **macOS, non-delegated Linux, Windows without Job Objects (`groups`):** `startOwnedGroup`
  (`detached: true`, `setsid` on POSIX) survives sessions, restarts, and `scopes.stop`; stopped by
  `hsq job stop` or `worktreeTeardown`.

**Cockpit restart and strong `run.execution-ended` proof (S5):**

- `workflows/run/task-executions.ts` and `task-orphans.ts` write `.execution.json` and
  `.processes.json` for every task.
- On restart (`workflows/run/run-recovery.ts:169-184`), `collectOrphanGenerations` scans
  `listRuns()` and `runs/*.execution.json` (not only `listWorkerIds()`). Dead recorded processes
  settle immediately (`phase: 'complete', interrupted: true`) and publish `run.execution-ended`.
  Live processes keep `isTaskExecutionEnded === false` and arm `ORPHAN_BACKOFF`. Recovery/Continue
  calls `stopCrashedGeneration` (SIGKILL scope, 2 s wait) before starting a new generation.
- `isTaskExecutionEnded` (`workflows/run/task-execution-ended.ts:30-46`) reads `.execution.json`
  tri-state (`present | absent | unknown`, instead of collapsing `'absent'`/`'unknown'` as
  `readWorkerExecution` at `delegation/worker-executions.ts:68-73` did):
  - `'unknown'` fails closed (`false`).
  - `'present'` requires `phase === 'complete'`, keeps `!isActive && !run.stopping && status !==
    'queued' && status !== 'running'`, and checks revision agreement with `executionEnded` and
    `runOwnership` so a stale `phase: 'complete'` never fails open after a pre-E4 binary Continues
    the run (`runOwnership === 'foreign'` or lagging `executionEnded.revision`).
  - `'absent'` falls back to E3's `executionEnded` + `runOwnership`.
  E4 keeps writing `RunRecord.executionEnded` on completion for E3 downgrade safety.
- `runs/scratch-cleanup.ts` (`TaskScratchCleanup`) retains terminal scratch for every task until
  `scopes.empty(id)` and `jobsDeletionGate` clear.

### 5. Two behavior changes at shipped defaults

Per `CODE_REVIEW.md § Changing working behavior`, both keep zero-config defaults working.

#### Behavior change A: `worktreeTeardown` and process stop before delete and worktree removal (S3)

Old guarantee: `DELETE /runs/:id` and `POST /runs/:id/remove-worktree` removed worktrees and history
with no teardown and no process stop.
New default: Both run `worktreeTeardown` (`owned`), prove execution ended, and stop the task
container with proof before removing the worktree or deleting history (`DELETE` stops `shared` and
`project` scopes too).

| Scenario | Before E4 | After E4 (shipped defaults) | What the operator sees |
| --- | --- | --- | --- |
| No `worktreeTeardown`, no live processes | Immediate removal. | Teardown no-op; `scopes.stop` confirms empty; checked removal. | Same `200 { deleted: true }` / `{ removed: true }`. |
| `worktreeTeardown` configured and succeeds | Skipped; services leak. | Teardown runs in proven-owned worktree, then `scopes.stop`, then removal. | Waits up to `timeoutSeconds`, then `200`; services stopped. |
| `worktreeTeardown` fails or times out | Skipped. | Logs failure (`worktree teardown failed:` event on remove-worktree; warning + `teardownWarning` + danger toast in `run-header.tsx` on `DELETE`, D3), then proceeds. | Removal completes if scope stops; failure is visible. |
| Task process or `hsq job` still runs | Survives deleted directory. | `scopes.stop` kills container and proves empty before removal. | `200`; lingering processes and Linux/Windows `hsq job`s stop. |
| Process refuses to stop (30 s) or foreign controller owns it | Deleted under live process. | Fails closed before deleting worktree or history. | `409 { error }` naming blocker; worktree and record kept (D2). |
| `owned` task has dirty files or unlanded commits | Deleted (operator right). | Still deleted (`discardWork: true`, D1). | Same `200`. |
| `DELETE` on `project` or `shared` task | Deleted history; leaked processes. | No teardown or Git mutation; stops scope first, then deletes history. | `200` once stopped; `409` if stuck. |

#### Behavior change B: One task-lifetime process container for every task (S5)

Old guarantee: Plain tasks used un-parented per-session containment; daemons, `worktreeSetup`,
`check`, preview servers, and `hsq job` escaped untracked; crashed plain tasks had no
`.execution.json` or `.processes.json`.
New default: Every task runs inside `TaskScopes` wrapping nested per-session containers, with
`.execution.json` and `.processes.json`.

| Scenario | Before E4 | After E4 (shipped defaults) | What the operator sees |
| --- | --- | --- | --- |
| Normal session exit with detached daemon | Evacuated to controller base. | Evacuated to task container; lives across Continue; stopped on delete/remove. | Same during work; no leaks after delete. |
| Abnormal session exit (Stop/`SIGKILL`) with MCP server + `hsq job` | MCP reaped; `hsq job` in controller base. | MCP reaped in session container; `hsq job` stays in outer task container. | Same during work; `hsq job` stops on Linux/Windows delete. |
| Windows plain-task `hsq job` when the cockpit exits | Escaped `Local\squawk-session-*` (`BREAKAWAY_OK`) and survived cockpit exit. | Outer task Job Object keeps `KILL_ON_JOB_CLOSE` (D4); plain-task `hsq job` ends on cockpit exit. | Survives sessions and Continue; stops when the Windows cockpit exits. |
| Cockpit crashes mid-turn; plain-task CLI still runs | `isTaskExecutionEnded` could settle early. | `TaskOrphans` sees `starting` + live PID; `run.execution-ended` waits; Continue/recovery kills crashed scope first. | No duplicate CLIs; `task wait --for settled` waits for exit. |
| Finished plain task has live service when retention runs | Auto-reclaim removed directory under service. | `cleanupSafety` checks `scopes.empty(id)` and skips reclaim. | Service stays intact; explicit remove/delete stops it first. |
| Finished plain task has live daemon (scratch) | Scratch deleted immediately. | `TaskScratchCleanup` keeps scratch until `scopes.empty` and `jobsDeletionGate` clear. | Live daemon keeps `$TMPDIR` until exit. |

### 6. Baseline entries removed and layer map update

At `fadfdfa81`, `lint/layer-import.baseline.json` has **44** entries (**27** in `delegation/`,
**0** in `worker-scope/`). E4 removes **3** (`44 → 41` total; `delegation/` `27 → 24`) and adds **0**:

| Removed baseline entry | Slice | Replacement |
| --- | --- | --- |
| `workflows/run/compose.ts` → `delegation/scratch-cleanup.ts` | S2 | Core `runs/scratch-cleanup.ts` (`TaskScratchCleanup`). |
| `workflows/run/run-recovery.ts` → `delegation/scratch-cleanup.ts` | S2 | Core `runs/scratch-cleanup.ts` (`TaskScratchCleanup`). |
| `workflows/run/run-settlement.ts` → `delegation/scratch-cleanup.ts` | S2 | Core `runs/scratch-cleanup.ts` (`TaskScratchCleanup`). |

`lint/layers.json`: add `"workspaces/"` (S1) and `"task-scope/"` (S2) to `"core"`; remove
`"worker-scope/"` from `"feature:workers"` in S2.

### 7. Reversibility tier and rollback plan

| Slice | Tier | Reason |
| --- | --- | --- |
| S1 | **Extends** | Additive `workspace`/`workspaceRemoval`, `taskWorkspaceOf`, core `workspaces/`; workers mirror `workspace`; writes no plain-task receipts. |
| S2 | **Extends** | Core `task-scope/`, `runs/task-executions.ts`, `runs/scratch-cleanup.ts` (`44 → 41`), `runs/run-retention.ts` prep; writes no plain-task sidecars. |
| S3 | **Extends** | Unified `workspaces/task-removal.ts`, cockpit `teardownWarning` toast, universal `reclaimWorktree`; writes no plain-task receipts or sidecars. |
| S4 | **One-way door** | Keeps schema `16`, but writes receipts (`kind: 'owned-isolated'`) and markers on new plain `owned` tasks. On downgrade, pre-E4 `ownedCleanupProtection` (`git-worktree.ts:590-592`) keeps `uncertain: false` (`reclaimWorktree` works; `pruneOrphans` skips them), but `remove-worktree` returns `409` and pre-E4 `DELETE` (`server/runs-routes.ts:945-946`, without S5 sidecars) deletes the DB row while leaving worktree, branch, and receipt behind. |
| S5 | **One-way door** | Keeps schema `16`, but writes `runs/<id>.{execution,processes,scope}.json` for plain tasks. On downgrade, pre-E4 `workerEvidenceRunIds` (`runs/worker-execution.ts:26-44`) causes `canDeleteRun` (`runs/run-retention.ts:77-78`) to block `DELETE`, `remove-worktree`, and scratch reap/sweep on those plain tasks. |
| S6 | **Extends** | Settings UI copy, docs, changelog, and Squeal rule-5 record. |

**Rollback plan for S4 and S5 (`One-way door`, accepted in D7):**

1. **Pre-E4 runs stay untouched on upgrade.** Existing runs remain readable and deletable on a
   pre-E4 binary, and `runs/raw-record.ts` preserves additive top-level fields. Writing
   `kind: 'owned-isolated'` prevents pre-E4 `ownedCleanupProtection` from tripping `uncertain: true`.
2. **Before downgrading:** Delete (or remove worktrees of) E4-created plain tasks while on E4.
3. **If already downgraded with E4-created plain tasks on disk:**
   - Confirm no process for those tasks runs (check `runs/<id>.processes.json` and `.scope.json`).
   - For non-worker IDs only (never touch `delegation.role === 'worker'`), remove
     `runs/<id>.{execution,processes,scope}.json` to unblock pre-E4 `canDeleteRun`.
   - For their `owned` worktrees, remove `<gitDir>/cezar-owned-resource` and the matching
     `<git-common-dir>/cezar-owned-workspaces/<resourceId>.json` (and `.cleanup.json`), or remove
     with `git worktree remove` and `git branch -D`.
   - Re-upgrading to E4 restores full verified removal with no manual steps.

### 8. Squeal rule-5 reporting

Measured on `main` after E4 S5 at `503f01659` (`squeal status <path> --json`, stdout
`.selection.testFiles | length` and `.selection.complete`; all 22 rows `complete: true`; each
after total includes `121` `/e2e/` browser specs vs `0` at the `1b1d18cc3` baseline). S6 changes
only cockpit Settings copy, docs, changelog, and spec/roadmap files, so these counts match S6 on
`main`. `runs/scratch-cleanup.ts` is the moved home of `delegation/scratch-cleanup.ts` (S2); the
other three new core files appear at the bottom of the table:

| File (`1b1d18cc3` → `503f01659`) | Baseline unit (`1b1d18cc3`) | After total (`503f01659`) | After unit (non-e2e) | Unit delta | `complete` |
| --- | ---: | ---: | ---: | ---: | --- |
| `packages/cezar/src/core/session-containment.ts` | 941 | 1,088 | 967 | +26 | `true` |
| `packages/cezar/src/core/session-process.ts` | 959 | 1,104 | 983 | +24 | `true` |
| `packages/cezar/src/worker-scope/worker-scopes.ts` → `packages/cezar/src/task-scope/task-scopes.ts` (S2) | 729 | 842 | 721 | −8 | `true` |
| `packages/cezar/src/worker-scope/scope.ts` → `packages/cezar/src/task-scope/scope.ts` (S2) | 729 | 842 | 721 | −8 | `true` |
| `packages/cezar/src/delegation/workspace.ts` → `packages/cezar/src/workspaces/workspace.ts` (S1) | 707 | 841 | 720 | +13 | `true` |
| `packages/cezar/src/delegation/workspace-kinds.ts` | 678 | 702 | 581 | −97 | `true` |
| `packages/cezar/src/delegation/workspace-record.ts` → `packages/cezar/src/workspaces/workspace-record.ts` (S1) | 707 | 846 | 725 | +18 | `true` |
| `packages/cezar/src/delegation/workspace-removal.ts` → `packages/cezar/src/workspaces/workspace-removal.ts` (S1) | 694 | 841 | 720 | +26 | `true` |
| `packages/cezar/src/delegation/worktree-teardown.ts` → `packages/cezar/src/workspaces/worktree-teardown.ts` (S1) | 674 | 736 | 615 | −59 | `true` |
| `packages/cezar/src/delegation/worker-cleanup.ts` | 66 | 190 | 69 | +3 | `true` |
| `packages/cezar/src/delegation/worker-executions.ts` | 704 | 835 | 714 | +10 | `true` |
| `packages/cezar/src/delegation/scratch-cleanup.ts` → `packages/cezar/src/runs/scratch-cleanup.ts` (S2) | 425 | 546 | 425 | 0 | `true` |
| `packages/cezar/src/git-worktree.ts` | 731 | 863 | 742 | +11 | `true` |
| `packages/cezar/src/git-worktree-release.ts` | 572 | 722 | 601 | +29 | `true` |
| `packages/cezar/src/runs/retention.ts` | 571 | 701 | 580 | +9 | `true` |
| `packages/cezar/src/runs/run-retention.ts` | 703 | 835 | 714 | +11 | `true` |
| `packages/cezar/src/workflows/run/task-execution-ended.ts` | 733 | 865 | 744 | +11 | `true` |
| `packages/cezar/src/server/runs-routes.ts` | 177 | 303 | 182 | +5 | `true` |
| `packages/cezar/src/server/run-checkout.ts` | 178 | 304 | 183 | +5 | `true` |
| `packages/cezar/src/workspaces/task-removal.ts` | — | 715 | 594 | new (S3) | `true` |
| `packages/cezar/src/runs/task-workspace.ts` | — | 849 | 728 | new (S1) | `true` |
| `packages/cezar/src/runs/task-executions.ts` | — | 835 | 714 | new (S2) | `true` |

Recorded here and in [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md#track-task-supervision).

## Product decisions

Recorded on 2026-12-03:

- **D1 — Operator delete/remove-worktree with unlanded work or off-branch `HEAD` (2026-12-03):
  Option (a).** Pass `discardWork: true` and `allowHeadOffTaskBranch: true` on `DELETE /runs/:id`
  and `POST /runs/:id/remove-worktree` (never deleting another branch; still CAS-checking
  `cez/<id8>`); keep refusal, `--discard-work`, and `headLeftTaskBranch` on `worker destroy`.
  *Reason:* Matches the master spec and avoids breaking cockpit Delete/Remove or stranding tasks
  whose agent switched branches.
  *Why not (b) (refuse unlanded work until a new confirmation passes `discardWork: true`):* Breaks
  existing Delete/Remove expectations and adds a new confirmation flow.
  *Why not (c) (allow `discardWork: true` but refuse off-branch `HEAD`):* Strands operator tasks
  when an agent leaves `HEAD` detached or on another branch.
- **D2 — Blocked operator `DELETE /runs/:id` or `POST /runs/:id/remove-worktree` (2026-12-03):
  Option (a).** Return `409 { error }` naming the blocker, keep worktree and record intact, and
  require explicit retry; keep background `destroyRetry` on `worker destroy`.
  *Reason:* Fails closed with clear diagnostics without adding plain-task pending-delete UI.
  *Why not (b) (add background `destroyRetry` timers and pending-delete UI for plain tasks):* Adds
  background retry state and new UI for a case explicit retry handles cleanly.
- **D3 — Failed `worktreeTeardown` during `DELETE /runs/:id` (2026-12-03): Option (a).** Log a
  server warning, return optional `teardownWarning?: string` on `200 { deleted: true, teardownWarning? }`,
  proceed with `scopes.stop` and deletion, and wire `packages/web/src/routes/task-thread/run-header.tsx`
  in **S3** (`deleteMutation.onSuccess`, tested in `run-header.test.tsx`) to show `teardownWarning`
  as a danger toast after delete.
  *Reason:* Matches ADR 0032 (teardown failure never blocks removal) while keeping the failure
  visible in the cockpit after the run's event log is deleted.
  *Why not (b) (fail `DELETE` with `409` on teardown failure):* Lets a broken teardown script block
  deleting a finished task, violating ADR 0032.
  *Why not (c) (log only to stderr and return `{ deleted: true }`):* Hides teardown failures from
  cockpit operators who do not read server logs.
- **D4 — Windows outer Job Object `KILL_ON_JOB_CLOSE` and `hsq job` on cockpit exit (2026-12-03):
  Option (a).** Keep `KILL_ON_JOB_CLOSE` on the outer task Job Object for every task on Windows. A
  plain-task `hsq job` on Windows ends when the cockpit exits (recorded in Behavior change B and
  documented in S6 docs and `CHANGELOG.md`).
  *Reason:* Preserves ADR 0032's `contained` guarantee with one Job Object policy across all tasks.
  *Why not (b) (set `BREAKAWAY_OK` on the outer Job Object):* Weakens Windows containment for any
  child calling `CREATE_BREAKAWAY_FROM_JOB`.
- **D5 — Running `worktreeTeardown` during directory-only `reclaimWorktree` (2026-12-03):
  Option (a).** Check `scopes.empty(id)` for every task first (skipping reclaim if processes
  remain), then run `worktreeTeardown` before directory removal.
  *Reason:* Stops external services mounting the worktree before retention deletes the directory,
  and Continue already re-runs `worktreeSetup` on rematerialization.
  *Why not (b) (check `scopes.empty(id)` only and skip teardown):* Leaves external services bound
  to a deleted directory when retention reclaims a worktree.
- **D6 — Adding `hsq task` / MCP delete or remove-worktree verbs in E4 vs E6 (2026-12-03):
  Option (a).** Defer new CLI and MCP removal verbs to E6; keep E4 on existing HTTP and worker
  callers.
  *Reason:* Avoids overlap with open E3 S4 (`hearsay-tools/squawk#4706`) and keeps E6's
  one-vocabulary boundary.
  *Why not (b) (add CLI and MCP removal verbs in an extra E4 slice):* Widens E4 and couples it to
  E3 S4 and E6's command vocabulary.
- **D7 — Downgrade reversibility for plain-task receipts and sidecars (2026-12-03): Option (a).**
  Keep plain-task receipts (S4) and execution/process/scope sidecars (S5) as one-way doors with
  the existing file layout and the manual rollback steps of
  [Decision 7](#7-reversibility-tier-and-rollback-plan).
  *Reason:* Uses one receipt format and one sidecar layout across workers and plain tasks while
  stopping pre-E4 binaries from blindly deleting receipted worktrees or active task scratch.
  *Why not (b) (separate plain-task receipt and sidecar file layout):* Weakens pre-E4 deletion
  protection and leaves two parallel on-disk layouts to maintain and migrate later.

## Case tables

### Lock and ownership cases

| Path | Locks or claims taken, in order | Owner check and missing/unreadable record handling |
| --- | --- | --- |
| `createOwnedWorkspace` (`workspaces/workspace.ts`) | 1. `runPins.pin(runId, 'active')`. 2. `withWorktreeMutation` (ADR 0076) in `createWorktree(..., { freshOnly: true })`. 3. Exclusive `writeIdentityFile` for `<gitDir>/cezar-owned-resource`, then `cezar-owned-workspaces/<resourceId>.json`. | `familyKey(run)` keys `run_claims`; `runId` keys `runPins`. Validates canonical path, `cez/<id8>`, pinned `baselineSha`. Missing/unreadable row fails before mutation; existing receipt/path/branch fails closed. |
| `rematerializeReclaimedWorktree` (`runs/retention.ts`) | 1. `claimForPublish(runId)` or `runPins.pin(runId, 'continue')`. 2. `withWorktreeMutation` in `createWorktree`. 3. Refuse while `workspaceRemoval` exists; write marker + atomic `replaceIdentityFile` for `receipt.gitDir` that also clears `reclaimedAt`. 4. Fenced `updateRun(worktreeReclaimedAt: undefined)`. | Missing/unreadable run or worker/invalid role → `false`. Missing receipt with `workspace.resourceId` → fails closed. Pre-E4 task without `resourceId` → reattaches without receipt. |
| `worker destroy` (`delegation/worker-cleanup.ts` → `workspaces/task-removal.ts`) | 1. `task-remove:<projectId>:<workerId>` (retry: `destroy-retries:<projectId>`). 2. `destroySupervised`. 3. Fenced `commitDelegation` (`requested` → `terminating`). 4. `runWorktreeTeardown`. 5. `proveRunTermination` + `foreignControl` + `scopes.stop`. 6. E2 pre-removal commit. 7. `claimWorkerCleanup`. 8. `withWorktreeMutation` → `assertCurrent`/`assertUnheld` → preview release → remove + CAS branch delete. 9. Fenced `complete`/`incomplete` + post-removal result + `workerAcknowledgements`. | Unauthorized/missing → `403 denied_scope`. Unreadable sidecar, receipt, or `.cleanup.json` → `incomplete`, retries later. Live foreign controller → refuses without signalling. Mid-cleanup change → `changedDuringCleanup`. |
| `POST /runs/:id/remove-worktree` (`server/runs-routes.ts` → `workspaces/task-removal.ts`) | 1. `adoptFallbackControl` → `requireRunControl` → `protectFallbackRun('worktree')`. 2. `runCheckout('remove', { claim: 'publish', checksActive: true, deletion: 'worktree' })` (allows populated plain-task scope). 3. `task-remove:<projectId>:<id>`. 4. `runWorktreeTeardown` (`owned`). 5. `proveRunTermination` + `foreignControl` + `scopes.stop`. 6. E2 `captureTaskResultBeforeRemoval`. 7. `withWorktreeMutation` → checked or legacy removal. 8. Fenced `updateRun` + `markTaskResultWorktreeDeleted`. | Missing → `404`. Unreadable row → `409 UNREADABLE_RUN_ERROR`. Active, held, worker, `shared`, live-shared-host, fallback, foreign, orphan `.identity.json`, or quarantined → `409`. Unreadable sidecar/receipt or stuck scope → `409`, retains worktree and record. |
| `DELETE /runs/:id` (`server/runs-routes.ts` → `workspaces/task-removal.ts` → `deleteRun`) | 1. `requireRunControl` → `protectFallbackRun('record')`. 2. `runCheckout('remove', { claim: 'publish', checksActive: true, deletion: 'record' })` (allows populated plain-task scope). 3. `task-remove:<projectId>:<id>`. 4. Non-workers: `runWorktreeTeardown` (`owned`) → `proveRunTermination` + `foreignControl` + `scopes.stop` → checked/legacy removal (`owned`). 5. `deleteRun(id)`: `canDeleteRun` (`complete` + `scopes.empty`) → `claimFamilies([familyKey(run)])` → delete row, sidecars, scratch, history. | Missing → `404`. Unreadable row → `409 UNREADABLE_RUN_ERROR`. Active, held, live-shared-host, fallback, foreign, orphan `.identity.json`, quarantined, or root with children → `409`. Workers require prior `destroy.phase === 'complete'` + `workerDeletionEvidence`. Unreadable sidecar/receipt or stuck scope → `409`, nothing deleted. |
| `reclaimWorktree` (`runs/retention.ts`) | 1. `claimWorktreeReclaim(runId)`. 2. `runPins.pin(runId, 'cleanup')`. 3. `cleanupSafety` (`deletionRefusal('worktree')` + `taskResourcesSafe` + `scopes.empty`); refuse uncommitted files only (the branch is kept). 3b. Write `workspaceRemoval: { mode: 'reclaim' }`. 4. `runWorktreeTeardown` (D5). 5. E2 `prepareReclaim`. 6. `withWorktreeMutation` → directory-only removal. 7. Fenced `updateRun({ worktreeReclaimedAt, workspaceRemoval: undefined })` + `markTaskResultWorktreeDeleted`. | Missing/unreadable → skipped (`null`). Fallback, foreign, orphaned, quarantined, or live-shared-host → skipped / `409`. Non-empty scope or unreadable sidecar → fails closed (`reclaimCheckoutError` names non-empty scope). |
| `TaskScratchCleanup` (`runs/scratch-cleanup.ts`) | 1. Sync admission (`assertRunSlotsSealed`, `!busy(id)`, no `writeRefusal(id)`). 2. Sync read of `.execution.json`, `.processes.json`, `.scope.json`, scratch marker, and `deletionRefusal(id, 'scratch')` with no `await` before `removeAgentTmpDir`. | Missing/unreadable sidecar or marker → keeps scratch, backs off (`SCRATCH_BACKOFF`). Foreign claim or running `hsq job` (`jobsDeletionGate`) → keeps scratch. |
| `releaseEndedWorkerBranches` (`delegation/family-end.ts`) | 1. `assertRunSlotsSealed()`. 2. `claimWorktreeReclaim(runId)`. 3. `cleanupSafety` + `scopes.empty`. 4. `withWorktreeMutation` → CAS branch delete. | Unavailable store → `[]`. Unreadable receipt → skipped. Plain task receipt with live/existing row or `cleaned === true` → skipped. |

**Shared-resource gates:** `run_claims` keys on `familyKey(run)` (`parentRunId` for workers, `run.id`
else). `MaintenanceClaims.reclaiming` (`blocksStart` at `maintenance-claims.ts:26-31` also checks
`directoryRunId(run)` for `shared` hosts), `runPins`, `task-remove:<projectId>:<runId>`, sidecars,
and `runs/<runId>-results/` key on `run.id`. `withWorktreeMutation` keys on canonical
`git-common-dir`; receipts key on `workspace.resourceId`.

### Process exits

| Case | What stops it | Behavior at shipped defaults |
| --- | --- | --- |
| Normal session exit (S30: exit 0 or graceful `SIGTERM`) | `releaseSessionContainer` (`core/session-containment.ts:217-224`) removes empty `squawk-session-*`. | Surviving daemons evacuate into outer `TaskScopes` and live across Continue until removal. |
| Abnormal session exit (S27, S28, S31, startup failure) | `reapSessionContainer` (`core/session-containment.ts:247-273`) sends `SIGTERM` then `cgroup.kill` / `TerminateJobObject` to `squawk-session-*`. | Crashed session's MCP servers die; `hsq job` and earlier daemons in outer task container survive. |
| Start interrupted by `SIGINT`/`SIGKILL` **before** start | OS ends wrapper; `discardSessionContainer` removes empty session container. | Linux enters cgroup before `exec`; Windows aborts if job is absent; `groups` `SIGKILL`s if `started(pid)` fails (`session-process.ts:366-370`). |
| Start interrupted by `SIGINT`/`SIGKILL` **after** start (controller crash) | Restart: `TaskOrphans` sees `starting` + dead controller. Linux/`groups`: `stopCrashedGeneration` or `scopes.stop` `SIGKILL`s scope. Windows (D4): keeper EOF triggers `KILL_ON_JOB_CLOSE`. | `run.execution-ended` waits while crashed CLI lives (`ORPHAN_BACKOFF`). On exit, `settleOrphanedExecution` commits `complete` (`interrupted: true`) and publishes `run.execution-ended`. Recovery/Continue kills crashed scope before new session. |
| Stop handle **deleted** (sidecars, cgroup dir, Job Object) | `readTaskScope` / `readTaskProcesses` returns `'absent'`. | Missing `.scope.json` falls back to `.processes.json`. Missing `.execution.json` on active/owned task fails closed in `taskResourceHolders`. Absent cgroup/Job Object counts as empty. |
| Stop handle **forged** (symlink, mode, bad JSON, wrong ID, foreign PID) | `readPrivateRecord` (`O_NOFOLLOW`, `0o077 === 0`, size cap, strict Zod) returns `'unknown'`. | Fails closed (`409` / `incomplete`) without signalling unverified PIDs or deleting files. |
| Process name or resource ownership | **`hsq job`:** `node:sqlite` `BEGIN IMMEDIATE` in `<name>.job.db` (`features/jobs/job.ts:176-195`) + OS PID/`startToken` + `readExit`. **Task container:** `run_claims` + controller `startToken`. | Duplicate `hsq job start <name>` refuses with live PID. Two controllers never both manage or stop one container (`recordedProcessLive`). |
| `hsq job` lifetime across session exit, `SIGKILL`, Continue, restart | Linux `escapeSessionCgroup()` enters outer cgroup; Windows `CREATE_BREAKAWAY_FROM_JOB` enters outer job; `groups` uses `startOwnedGroup` (`detached: true`). Ended by `hsq job stop` or `scopes.stop` (and Linux mid-turn crash `stopCrashedGeneration`). | Survives session exit, `SIGKILL`, and Continue everywhere. Survives clean restart on Linux/`groups`; ends on Windows cockpit exit (D4). `jobsDeletionGate` protects scratch. |
| Leader exits first, `SIGTERM`-ignoring member, zombies, reused PID | `task-scope/` (`cgroup.kill`, `TerminateJobObject`, `groupsStillStopping`, `killGroups`) and `core/session-process.ts`. | `cgroup.kill`/`TerminateJobObject` kill all descendants; zombies ignored; leaderless macOS/prior-boot groups refused; reused PIDs fail `startToken`. |

### Worktree cases

| Case | Files written, kept or removed | State at next step, Continue and restart |
| --- | --- | --- |
| Source not loaded yet (queued task, non-Git repo, absent/invalid `worktreeTeardown`) | Queued `owned` task writes `workspace` intent to `runs.db` (`baselineSha` absent). Non-Git sets `workspace: { kind: 'project' }`. Absent teardown is a no-op; invalid config logs error and continues. | First launch creates worktree + receipt. Deleting queued `owned` task completes with no Git removal (`task-removal.ts` handles absent `baselineSha` before `validateIntent`). |
| Same name from two sources (`cez/<id8>` collision, legacy beside owned, plain beside worker) | `createWorktree(..., { freshOnly: true })` refuses existing branch/non-empty path; unique UUID `resourceId` with `O_EXCL` receipt. | Colliding task fails start (`fail-start`) without overwriting existing checkout or branch. |
| Older Squawk records (pre-E4 plain worktree, pre-E4 worker, `.ai/cezar/` fallback) | No migration on read. `taskWorkspaceOf` derives kind (never routing removed pre-E4 worktrees to `repoRoot`). Pre-E4 plain task gets legacy teardown + scope stop + `releaseThenRemoveWorktree`. `.ai/cezar/` is read-only. | Pre-E4 plain tasks continue, rematerialize, and delete cleanly without forging receipts. Pre-E4 workers work identically. |
| Crash between two writes (post-create/pre-marker, post-marker/pre-receipt, post-remove/pre-CAS, post-remove/pre-DB) | Pre-receipt crash leaves unowned directory (`completeWithoutReceipt` refuses non-empty/registered path). Post-remove keeps `.cleanup.json` for CAS branch delete retry; post-remove DB crash converges via `inspectCompletedCleanup`. | Fails closed on partial creation. Checkpointed removals converge idempotently across retries and restarts. |
| Source removes item (worktree/branch deleted externally; teardown removed) | Missing worktree skips teardown; `prepareMissingWorktree` checks admin dir gone and CAS-deletes branch (refusing unlanded commits unless `discardWork`). Missing branch completes bookkeeping. | Reclaimed plain `owned` task rematerializes on Continue and refreshes `receipt.gitDir` + marker. Externally deleted un-reclaimed `owned` task fails closed on Continue (`verifyOwnedWorkspace`). |
| FIFO, socket, symlink, or non-regular file in place of entry | `validateIntent` checks every prefix with `realpath`; `IdentityFileStore`, `readPrivateRecord`, and `branchLog` open with `O_NOFOLLOW \| O_NONBLOCK`, checking `isFile()` and mode `0o077 === 0` (Windows ACLs). | Never runs commands in or deletes a redirected path. Returns `409` / `incomplete`. |
| Agent write, delete, `chmod`, or file-type change during staging/removal | `runWorktreeTeardown` re-proves `ownedWorktreePresent` and `realpath` before each command. Under `withWorktreeMutation`, `removeOwnedWorkspace` re-checks `assertCurrent`, `assertUnheld`, reflog, and (when `!discardWork`) dirty files. Operator removal passes `discardWork` + `allowHeadOffTaskBranch` (D1) after scope stop. | Tampering halts remaining teardown commands. `worker destroy` without `--discard-work` refuses dirty edits. Stopped operator task removes dirty/off-branch worktree without deleting another branch. |
| Two trees sharing one identity (replaced checkout, reused admin dir, `.ai/cezar/` vs `.ai/squawk/`) | `<gitDir>/cezar-owned-resource` dies with old admin dir; replacement mismatches `receipt.gitDir` or `resourceId`. `project-migration` updates `workspace.path` while keeping admin dir, marker, and `branchIdentity`. | `verifyOwnedWorkspace`, `runWorktreeTeardown`, and `removeOwnedWorkspace` fail closed (`Owned workspace Git identity changed`). |

## Plan

Six sequential slices. Each lands on `main` alone and keeps `main` usable at shipped defaults:

1. **S1** and **S2** extract core `workspaces/`, `task-scope/`, `runs/task-executions.ts`, and
   `runs/scratch-cleanup.ts` without emitting plain-task receipts or sidecars yet.
2. **S3** lands unified verified removal (`workspaces/task-removal.ts`) across all four callers plus
   cockpit `teardownWarning` before any plain-task writer turns on.
3. **S4** enables plain-task `workspace` and ownership receipts (which S3 already removes cleanly).
4. **S5** enables universal `TaskScopes`, execution proof, and `TaskScratchCleanup` (which S3
   already stops and cleans cleanly).
5. **S6** updates Settings copy, docs, changelog, and Squeal rule-5 counts.

### Shared-file map across E4 slices and open E3 S4

E3 S3 (`hearsay-tools/squawk#4705`, `649cba394`) is merged, so S1–S5 have no overlap with open E3
work. Only E3 S4 (`hearsay-tools/squawk#4706`) remains open.

| File | E4 slices | Overlap with open E3 S4 (`hearsay-tools/squawk#4706`) |
| --- | --- | --- |
| `packages/contract/src/index.ts` | S1 (`task-workspace.ts`) | None (E3 S3 merged). |
| `packages/contract/src/runs.ts`, `runs/run-decode.ts` | S1 (`workspace`, `workspaceRemoval`), S3 (`teardownWarning`) | None. |
| `lint/layers.json`, `test-wait-discipline.baseline.json` | S1 (`workspaces/`), S2 (`task-scope/`, remove `worker-scope/`) | None. |
| `runs/store.ts`, `runs/ports.ts` | S1 (retire evidence slot), S2 (`taskExecutions`), S4 (plain `workspace`) | None. |
| `runs/retention.ts`, `runs/run-retention.ts` | S2 (sidecar rules), S3 (`reclaimWorktree` + teardown), S4 (rematerialize receipt) | None. |
| `workspaces/task-removal.ts`, `delegation/worker-cleanup.ts` | S3 | None. |
| `server/{runs-routes,run-checkout,repo-routes,project-context}.ts`, `serve-boot.ts` | S3 | None (E3 S3 merged). |
| `packages/web/src/routes/task-thread/run-header.tsx` | S3 (`teardownWarning` toast) | None. |
| `workflows/run/{step-loop,continuation-session}.ts` | S4 (receipts + verify), S5 (`spawnScope`) | None. |
| `workflows/run/run-settlement.ts` | S2 (`TaskScratchCleanup`), S3 (reclaim config), S5 (execution proof) | None. |
| `CHANGELOG.md`, `.ai/specs/2026-11-18-plugin-core-roadmap.md` | S6 | **E3 S4.** Start E4 S6 after E3 S4 merges. |

No E4 slice edits `task-cli/*` or `features/mcp/tools.ts` ([D6](#product-decisions)).

---

### S1 (hearsay-tools/squawk#4761) — Workspace kind contract and core `workspaces/` extraction

- **Reversibility tier:** **Extends** (no plain-task receipts written; workers mirror additive
  `workspace`; `RUN_DATABASE_SCHEMA_VERSION` stays `16`).
- **Size:** Medium (mechanical moves + additive contract and decoder).
- **Breaking:** No.
- **What:** Add `packages/contract/src/task-workspace.ts`, optional `workspace`/`workspaceRemoval`
  on `runRecordSchema`, and `runs/task-workspace.ts` (preserving removed pre-E4 worktrees as
  `owned`). Mirror `workspace` on workers (`runs/owned-run-create.ts`). Move the 15 workspace modules
  from `delegation/` into core `workspaces/` (`lint/layers.json`), fix the two layer imports
  (structural preview release in `owned-workspace-release.ts`; core `workspaces/workspace-data.ts`
  for `workerDataDirectory`/`writeWorkerDataFile`), retire `runs/worker-workspace-evidence-registry.ts`
  and `delegation/removal-slot.ts`, and update `project-migration`, `installWindowsIdentityStore`
  entries, and moved test baselines. Plain tasks do not emit receipts yet.
- **Files and regions:**
  - `packages/contract/src/{task-workspace.ts,runs.ts,index.ts}`.
  - `workspaces/*` (moved from `delegation/workspace*.ts`, `worktree-teardown.ts`,
    `owned-workspace-release.ts`, `identity-file-store.ts`, `posix-workspace-identity.ts`,
    `windows-identity-store.ts`, `windows-workspace-identity.ts`, `receipt-cache.ts`,
    `entry-exists.ts`, core split of `shared-workspace.ts`, plus `workspaces/workspace-data.ts`).
  - `runs/{task-workspace.ts,run-decode.ts,owned-run-create.ts,task-result-builder.ts}`, remove
    `runs/worker-workspace-evidence-registry.ts` and `delegation/removal-slot.ts`, update
    `built-in-run-slots.ts`.
  - `delegation/{workspace-kinds.ts,family-end.ts,results.ts,context.ts,shared-workspace.ts}`.
  - `project-migration/{containment.ts,plan.ts,steps.ts}`, `index.ts`,
    `.ai/scripts/probe-questions.ts`, `packages/cezar/scripts/benchmark-*.ts`,
    `git-worktree-release.test.ts`, `lint/{layers.json,test-unpinned-clock-date.baseline.json}`,
    `test-wait-discipline.baseline.json`.
- **Tests:** `runs/task-workspace.test.ts` (new), `workspaces/workspace.test.ts`,
  `workspaces/workspace-destruction-identity.test.ts`,
  `workspaces/workspace-destruction-refs.test.ts`, `workspaces/identity-store-entries.test.ts`,
  `runs/task-result-builder.test.ts`, `git-worktree-release.test.ts`,
  `runs/run-persistence-saved-runs.test.ts`.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/runs/task-workspace.test.ts packages/cezar/src/workspaces/workspace.test.ts packages/cezar/src/workspaces/identity-store-entries.test.ts packages/cezar/src/runs/task-result-builder.test.ts packages/cezar/src/git-worktree-release.test.ts --wait 60000
npm run typecheck
npm run lint
```

---

### S2 (hearsay-tools/squawk#4762) — Core `task-scope/`, `runs/task-executions.ts`, and `runs/scratch-cleanup.ts` extraction

- **Reversibility tier:** **Extends** (runtime still writes sidecars for workers only; plain tasks
  write no sidecars yet).
- **Size:** Medium (mechanical moves, store port extraction, and 3 baseline removals).
- **Breaking:** No.
- **What:** Move `worker-scope/` to core `task-scope/` (`lint/layers.json`, removing `worker-scope/`
  from `feature:workers`, accepting `Local\squawk-task-<uuid>` and `Local\squawk-worker-<uuid>` on
  read). Extract core `runs/task-executions.ts` (`store.taskExecutions`), make `resourceId` optional
  in `scratchCleanup` and `runs/task-resource-holders.ts`, and move `delegation/scratch-cleanup.ts`
  to core `runs/scratch-cleanup.ts` (injecting `autosaveCleanupIds`, removing all **3**
  `layer-import.baseline.json` entries `44 → 41`). Rename
  `workflows/run/{worker-executions,worker-orphans}.ts` to `task-{executions,orphans}.ts` (worker-only
  admission until S5). Update `runs/run-retention.ts` per Decision 4.
- **Files and regions:**
  - `task-scope/*` (moved from `worker-scope/*`).
  - `runs/{task-executions.ts,private-record-file.ts,task-resource-holders.ts,scratch-cleanup.ts,store.ts,ports.ts,run-retention.ts,worker-execution.ts}`.
  - `workflows/run/{task-executions.ts,task-orphans.ts,compose.ts,run-recovery.ts,run-settlement.ts,worktree-autosave.ts}`.
  - `delegation/worker-executions.ts`,
    `lint/{layers.json,layer-import.baseline.json,owner-policies.ts}`,
    `test-wait-discipline.baseline.json`.
- **Tests:** `task-scope/{task-scopes,cgroup,job,groups-macos,groups-zombie,group-running}.test.ts`,
  `runs/scratch-cleanup.test.ts`, `delegation/worker-sidecars-compat.test.ts`,
  `runs/run-retention` tests.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/task-scope/task-scopes.test.ts packages/cezar/src/runs/scratch-cleanup.test.ts packages/cezar/src/delegation/worker-sidecars-compat.test.ts --wait 60000
npm run typecheck
npm run lint
```

---

### S3 (hearsay-tools/squawk#4763) — Unified verified removal (`workspaces/task-removal.ts`) and cockpit `teardownWarning`

- **Reversibility tier:** **Extends** (ships Behavior change A and optional `teardownWarning`; writes
  no plain-task receipts or sidecars).
- **Size:** Medium-large (one core removal module, four caller migrations, and one cockpit toast).
- **Breaking:** No.
- **What:** Implement Decision 3 and Behavior change A: add core `workspaces/task-removal.ts`
  handling receipted `owned`, pre-E4 legacy `owned`, queued `owned` without `baselineSha`, `shared`,
  and `project`. Delegate `delegation/worker-cleanup.ts` onto it. Move `POST /runs/:id/remove-worktree`
  and `DELETE /runs/:id` (`server/runs-routes.ts:898-948`) onto it per D1–D3 (updating
  `removalRefusal` in `server/run-checkout.ts:170-180` so pre-removal admission allows populated
  plain-task scopes before `scopes.stop` runs, keeping `409 UNREADABLE_RUN_ERROR`, and never routing
  removed pre-E4 worktrees to `repoRoot`). Add optional `teardownWarning` to `deleteRunResponseSchema`
  and wire `packages/web/src/routes/task-thread/run-header.tsx:597-605` to show a danger toast after
  delete (verify visually in browser). Update `reclaimWorktree`, its 5 callers, and
  `reclaimCheckoutError` per D5.
- **Files and regions:**
  - `workspaces/{task-removal.ts,workspace-removal.ts,worktree-teardown.ts}`.
  - `delegation/worker-cleanup.ts`, `runs/retention.ts`, `packages/contract/src/runs.ts`.
  - `server/{runs-routes.ts,run-checkout.ts,repo-routes.ts,project-context.ts,contract-parity.runs.test.ts}`,
    `serve-boot.ts`, `workflows/run/run-settlement.ts`.
  - `packages/web/src/routes/task-thread/{run-header.tsx,run-header.test.tsx}`.
- **Tests:** `workspaces/task-removal.test.ts` (new), `server/worktrees-api.test.ts`, `DELETE` and
  `remove-worktree` route tests, `runs/retention.test.ts`, `delegation/service-destroy-*.test.ts`,
  `server/contract-parity.runs.test.ts`, `packages/web/src/routes/task-thread/run-header.test.tsx`.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/workspaces/task-removal.test.ts packages/cezar/src/server/worktrees-api.test.ts packages/cezar/src/server/contract-parity.runs.test.ts packages/cezar/src/delegation/service-destroy-work.test.ts packages/cezar/src/delegation/service-destroy-holder.test.ts packages/web/src/routes/task-thread/run-header.test.tsx --wait 60000
npm run typecheck
npm run lint
```

---

### S4 (hearsay-tools/squawk#4764) — Emit `workspace` and ownership receipts on new plain tasks

- **Reversibility tier:** **One-way door** (writes receipts with `kind: 'owned-isolated'` and
  `<gitDir>/cezar-owned-resource` markers on new plain `owned` tasks; schema stays `16`; see
  [rollback plan](#7-reversibility-tier-and-rollback-plan) and D7).
- **Size:** Small-medium (switches plain-task creation, Continue, and rematerialization onto core
  `workspaces/`, which S3 already removes cleanly).
- **Breaking:** No.
- **What:** Set top-level `workspace` for new plain tasks in `runs/store.ts` (`buildRun`) and
  `workflows/run/launch-read-resolver.ts`. Materialize new plain `owned` worktrees via
  `createOwnedWorkspace` (`step-loop.ts`, `run-workspace.ts`). Check `verifyOwnedWorkspace` on
  Continue (`continuation-session.ts`). Update `rematerializeReclaimedWorktree` (`runs/retention.ts`)
  to refuse while `workspaceRemoval` exists, write the marker, and atomically replace `receipt.gitDir` and clear `reclaimedAt` ([Reclaim is reversible](#reclaim-is-reversible)). Guard `delegation/family-end.ts` so
  orphan cleanup skips plain-task receipts with a live/existing row or `cleaned === true`.
- **Files and regions:**
  - `runs/{store.ts,retention.ts}`.
  - `workflows/run/{launch-read-resolver.ts,step-loop.ts,run-workspace.ts,continuation-session.ts}`.
  - `delegation/family-end.ts`.
- **Tests:** `workspaces/workspace.test.ts`, `runs/retention.test.ts`,
  `workspaces/task-removal.test.ts` (create + remove/delete/reclaim/rematerialize for plain `owned`
  and `project` tasks), `delegation/family-end` tests.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/workspaces/workspace.test.ts packages/cezar/src/workspaces/task-removal.test.ts packages/cezar/src/runs/retention.test.ts --wait 60000
npm run typecheck
npm run lint
```

---

### S5 (hearsay-tools/squawk#4765) — Enable universal task-lifetime scopes, execution proof, and scratch cleanup

- **Reversibility tier:** **One-way door** (writes `runs/<id>.{execution,processes,scope}.json` for
  plain tasks; schema stays `16`; see [rollback plan](#7-reversibility-tier-and-rollback-plan) and D7).
- **Size:** Medium (enables universal `TaskScopes`, execution proof, orphan recovery, and scratch
  cleanup across all four spawn sites; S3 already stops scopes and cleans sidecars).
- **Breaking:** No.
- **What:** Implement Behavior change B: return `SpawnScope` from `store.taskExecutions.spawnScope`
  for every task across `worktreeSetup`, runner sessions, `check`, and preview servers, keeping
  nested `squawk-session-*` reaping and `hsq job` escape (Windows `KILL_ON_JOB_CLOSE`, D4). Write
  `.execution.json` and `.processes.json` for every task in `workflows/run/task-executions.ts`. Scan
  `listRuns()` and `runs/*.execution.json` in `task-orphans.ts` and `run-recovery.ts:169-184`.
  Upgrade `task-execution-ended.ts:30-46` to tri-state `.execution.json` with revision agreement.
  Enable deferred `TaskScratchCleanup` for every task.
- **Files and regions:**
  - `runs/{task-executions.ts,scratch-cleanup.ts}`.
  - `workflows/run/{task-executions.ts,task-orphans.ts,task-execution-ended.ts,run.ts,run-start.ts,run-recovery.ts,run-settlement.ts,continuation-acceptance.ts,step-loop.ts,step-session.ts,continuation-session.ts,run-cancel.ts}`.
  - `core/{session-process.ts,session-containment.ts}`, `preview/host.ts`.
- **Tests:** `task-scope/task-scopes.test.ts`, `workflows/run/task-execution-ended.test.ts`,
  `features/jobs/job.test.ts`, `runs/scratch-cleanup.test.ts`,
  `workspaces/task-removal.test.ts` (live daemon/`hsq job` stopped on `DELETE`/`remove-worktree`,
  skipped on `reclaimWorktree`), `workflows/run/run-recovery` tests.
- **Acceptance check:**

```sh
squeal run tests packages/cezar/src/task-scope/task-scopes.test.ts packages/cezar/src/workflows/run/task-execution-ended.test.ts packages/cezar/src/features/jobs/job.test.ts packages/cezar/src/runs/scratch-cleanup.test.ts packages/cezar/src/workspaces/task-removal.test.ts --wait 60000
npm run typecheck
npm run lint
```

---

### S6 (hearsay-tools/squawk#4766) — Settings copy, docs, changelog, and Squeal rule-5 close-out

- **Reversibility tier:** **Extends**.
- **Size:** Small (Settings copy, docs, changelog, and rule-5 table).
- **Breaking:** No.
- **Merge order:** Start after **E3 S4** (`hearsay-tools/squawk#4706`) merges.
- **What:** Update `packages/web/src/routes/settings/worktree-commands-field.tsx:48-58` and its test
  so `worktreeTeardown` describes every task worktree, and verify Settings → Worktrees visually in
  the cockpit browser with screenshots. Update `docs/configuration.md`, `docs/areas/git-worktree.md`,
  `docs/areas/runs-store.md`, `docs/workers.md`, and `CHANGELOG.md` (covering Behavior changes A and
  B and stating that a plain-task `hsq job` on Windows ends when the cockpit exits per D4). Record
  the after Squeal rule-5 counts here and in
  [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md), and set `Status: done`.
- **Files and regions:**
  - `packages/web/src/routes/settings/{worktree-commands-field.tsx,worktrees-section.test.tsx}`.
  - `docs/{configuration.md,workers.md}`, `docs/areas/{git-worktree.md,runs-store.md}`,
    `CHANGELOG.md`.
  - `.ai/specs/2026-12-03-task-workspaces.md`, `.ai/specs/2026-11-18-plugin-core-roadmap.md`.
- **Tests:** `packages/web/src/routes/settings/worktrees-section.test.tsx`.
- **Acceptance check:**

```sh
squeal run tests packages/web/src/routes/settings/worktrees-section.test.tsx --wait 60000
node .github/scripts/check-citations.cjs
npm run typecheck
npm run lint
```
