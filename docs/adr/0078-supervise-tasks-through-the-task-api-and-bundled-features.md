# Supervise tasks through the task API and bundled features

Status: accepted. Amends [ADR 0058](0058-task-workers.md).

Approved design: [E6 — tasks as actors of the task API](../../.ai/specs/2026-12-03-task-actors.md)
(epic hearsay-tools/squawk#4804; owner product decisions P1–P6 of 2026-12-03) and the
[task supervision primitives](../../.ai/specs/2026-11-30-task-supervision-primitives.md) track
(epic hearsay-tools/squawk#4589, Track: task supervision of the
[plugin core roadmap](../../.ai/specs/2026-11-18-plugin-core-roadmap.md#track-task-supervision)).
Builds on [ADR 0046](0046-guard-local-http-and-websocket-authority.md),
[ADR 0055](0055-grant-remote-settings-administration-from-the-host.md),
[ADR 0058](0058-task-workers.md),
[ADR 0065](0065-define-the-core-by-a-layer-map.md),
[ADR 0068](0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md),
[ADR 0069](0069-adopt-register-then-seal-registries-for-extension-tables.md),
[ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md),
[ADR 0072](0072-add-a-launch-slot-and-load-bundled-feature-plugins.md),
[ADR 0073](0073-add-server-slots-and-load-automations-as-a-bundled-feature.md), and
[ADR 0075](0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md).

## Decision

"Worker" is no longer a separate concept owned by a private `/api/v1/delegation` stack. A worker
is a task supervised by another task. Core owns seven supervision primitives and one `/runs*` task
API shared by every actor; sessions and outside MCP clients share one `task_*` tool surface; all
nine `cezar_*` agent tools become `squawk_*`; and `src/features/workers/` and
`src/features/conversations/` load as two bundled feature plugins registered solely through
`SquawkPluginApi`. Paths below are under `packages/cezar/` unless noted.

### 1. Seven core primitives and the top-level supervisor relation

Every task uses the same core primitives built across E1–E6 (hearsay-tools/squawk#4589):

- **Task:** the run record, step loop, sessions, and pinned launch settings (`src/core/effort.ts`,
  `src/core/execution-identity.ts`, `src/workflows/run/execution-settings.ts`).
- **Workspace:** one `workspace.kind` (`owned`, `shared`, `project`) with ownership proof,
  task-lifetime process containment (`src/task-scope/`), and one verified removal path
  (`src/workspaces/task-removal.ts`, `src/workspaces/task-cleanup.ts`).
- **Actor and grants:** `TaskActor = { kind: 'operator' } | { kind: 'task'; projectId; runId; generation }`
  checked by one policy module (`src/core/task-actor-policy.ts`) over data-driven relations and
  grants (`src/runs/task-rights.ts`).
- **Supervisor:** top-level optional `supervisorRunId` on `RunRecord` and `RunSummary`
  (`packages/contract/src/runs.ts`; absent means the human operator). Task-started runs still write
  the flat-family `delegation` record and receipt beside `supervisorRunId` via `createOwnedRun`, so
  `parent_run_id` indexing and pre-E6 family readers stay intact with no schema bump
  (`RUN_DATABASE_SCHEMA_VERSION` stays `17`). Supervised task questions stay ordinary pending asks
  notifying the direct supervisor via `source: 'lifecycle'` inbox notices, and the core done gate
  reads `supervisorRunId` plus registered completion obligations.
- **Inbox:** typed, idempotent agent inputs (`packages/contract/src/agent-input.ts`,
  `src/core/agent-input-queue.ts`) with deterministic notice IDs for questions, park notices, and
  hold notices.
- **Events and waits:** `run.attention-changed` and `run.execution-ended` on `store.lifecycle`,
  one core `kind: 'task'` wait evaluated by `matchTaskWait`, and server-held `POST /runs/wait`.
- **Result:** per-task stored results under `runs/<runId>-results/` with pre-removal capture and
  separate `workerAcknowledgements` (`src/runs/task-results.ts`, `src/runs/task-result-commit.ts`).

### 2. One task API for operators, outside clients, and task actors

- **Core session controller, separate routers, and shared seam:** `CoreSessionController`
  (`src/core/session-controller.ts`) owns the private `127.0.0.1:0` loopback listener
  (`src/core/session-transport.ts`, never exposed to `HSQ_REMOTE=1`), `CredentialRegistry`
  (`src/core/session-credentials.ts`, 43-char `Bearer` tokens with WeakSet-branded `Caller`),
  `TaskCleanup`, and task-actor `/runs*` mounting (`src/server/session-runs-mount.ts` ->
  `src/server/task-actor-routes.ts`) for both cockpit (`hsq serve`) and headless (`hsq run`)
  sessions. Operator cockpit routes live in `src/server/runs-routes.ts` (`ProjectApiEnv`),
  while task-actor session routes live in `src/server/task-actor-routes.ts` (`TaskActorRouteEnv`);
  both share Hono-free task operations and run projections (`src/server/task-operations.ts`,
  `src/server/task-projections.ts`). Core launch part `core:session-credential` (`order: 1`)
  issues and revokes session tokens.
- **Default-deny allowlist and 1:1 router parity:** `src/core/task-actor-policy.ts` exports the
  canonical 22-route `TASK_ACTOR_ALLOWED_ROUTES` table (11 `GET`: `/runs`, `/run-summaries`,
  `/runs/:id`, `/runs/:id/resolve`, `/runs/:id/history`, `/runs/:id/history-context`,
  `/runs/:id/result`, `/runs/:id/summary`, `/runs/:id/diff`, `/runs/:id/changes`,
  `/runs/:id/brief`; 10 `POST`:
  `/runs`, `/runs/wait`, `/runs/cancel-wait`, `/runs/:id/cancel`, `/runs/:id/messages`,
  `/runs/:id/continue`, `/runs/:id/result/acknowledge`, `/runs/:id/cards/:cardId/submit`,
  `/runs/:id/cards/:cardId/dismiss`, `/discover`; 1 `DELETE`: `/runs/:id`) enforced as
  defense-in-depth by `CoreSessionController` and locked 1:1 to `createTaskActorRoutes` by a
  bidirectional parity test (`src/core/task-actor-policy.test.ts`). Every other route and every
  absent, wrong-project, unreadable, or unrelated target returns uniform `403 denied_scope`.
- **Own brief:** `GET /runs/:id/brief` is the one read a task may make of itself. It needs an active
  actor and no grant. For any other target it follows `inspect`, so a worker cannot read its parent's
  brief. A target whose receipt the actor holds answers `404` when it is deleted and
  `409 unavailable` when its record does not decode.
- **Server-derived supervision on start:** task-actor `POST /runs` requires a registered
  task-spawn gate (`hasTaskSpawnGate()`; absent returns `403 denied_scope`), rejects client-supplied
  `supervisorRunId`/`parentRunId`/`delegation` with `400 invalid_input`, always sets
  `supervisorRunId: caller.runId` and flat-family `parentRunId`, and enforces `allowWorkers`,
  `maySpawn`, capacity limits (32 outstanding, 1,024 creations), and `clientRequestId` replay.
- **S5 route admissions:**
  - `POST /runs/cancel-wait` (core): symmetric cancel for core `POST /runs/wait`, restricted to
    waits registered on `caller.runId` under the `wait` right (another run's wait ID returns
    `403 denied_scope`; peer waits stay gated on `conversationsAvailable`).
  - `POST /discover` (feature-gated): read-only host runner/model discovery with no run target and
    no credentials, token paths, or env values in its response, gated behind
    `authorizeTaskSpawnReplay` and `requireWorkersAllowed` so `src/features/workers/` absence returns
    `403 denied_scope`.
- **Read-only results and explicit acknowledgement:** `GET /runs/:id/result` stays strictly
  read-only; a direct supervisor calling `task_result`, `hsq task result`, or `hsq worker collect`
  on a settled target commits snapshot and `workerAcknowledgements` through task-actor-only
  `POST /runs/:id/result/acknowledge` (mounted only on the task-actor router; returns `404` on
  the operator cockpit, matching `POST /runs/cancel-wait` and `POST /discover`).
- **Unified removal (P5):** `DELETE /runs/:id` (`task_remove`, `hsq task remove`, cockpit Delete,
  `hsq worker destroy`) returns one `TaskRemoveResult` (`{ id, state, removedWorktree,
  removedHistory, deleted?, teardownWarning?, work?, remaining?, retryAt? }`). Operators default to
  `discardWork: true` and delete history (`removedHistory: true`); task actors default to
  `discardWork: false` (refusing unlanded work with `409` + `work`), write `workerAcknowledgements`,
  and retain results and history (`removedHistory: false`).
- **Inside-task `hsq task`:** whenever `HSQ_TASK_ID`/`CEZ_TASK_ID` or session env is set,
  `src/task-cli/cli.ts` binds strictly to the session endpoint and `Bearer` token, refuses
  `--url`/`--repo` (exit `64`), never calls cockpit discovery, fails closed without a token
  (exit `2`), and allows `hsq task send` (steer, `--ask-seq`, `--resume` with `--model`/`--effort`),
  `hsq task wait`, `hsq task result`, and `hsq task remove` as the task actor.

### 3. Shared `task_*` MCP surface, credential-decided `task_wait`, and `squawk_*` tools

- **One `task_*` catalog (`src/task-cli/task-tools.ts`, `task-tools-schemas.ts`):**
  - Outside MCP (`src/features/mcp/tools.ts`, served via `hsq mcp` and `POST /api/v1/mcp`) exposes
    `project_list` plus 12 `task_*` tools with explicit `project` as `{ kind: 'operator' }`.
  - Live Squawk sessions (`CiToolController`, `src/built-in-tools.ts`, `src/workflows/run/squawk-tools.ts`)
    expose the credential-bound subset (`task_wait`, `task_status`, `task_log`, `task_diff`,
    `task_result`, `task_send`, `task_stop`, `task_remove`, `task_list`, plus `task_start`
    registered only by `src/features/workers/`), omitting `project`, `project_list`, `task_finish`,
    and `task_archive`. Sessions without a task credential advertise no `task_*` tool.
    *Amended 2027-01-02 (hearsay-tools/squawk#6369):* in sessions, `task_history_search` and
    `task_history_read` replace `task_log`, over the task-actor routes `GET /runs/:id/conversation`
    and `/conversation/search`. Every session, with or without a credential, also gets
    `squawk_history_search` and `squawk_history_read` for its own task. Outside MCP keeps `task_log`.
  - `task_start`, `task_wait`, `task_result`, and `task_remove` share contract output shapes across
    both surfaces (outside MCP adds top-level `project`). Input schemas remain surface-specific
    (`src/task-cli/task-tools-schemas.ts`): session `task_start` accepts `workspace: 'owned' |
    'shared'`, `baseline`, and `context`, whereas outside MCP `task_start` requires `project` and
    accepts `workspace: 'owned' | 'project'`, `autonomous`, `worktree`, `allowWorkers`,
    `allowMessaging`, `archiveWhenDone`, and `autoMergePr`; session `task_wait` accepts `for`
    including `'message'` (for peer task actors) with `timeoutSeconds` `1`–`7,200` (default `600`),
    whereas outside MCP `task_wait` restricts `for` to `'attention'`/`'settled'` with
    `timeoutSeconds` `1`–`1,800`.
- **Credential-decided `task_wait` parking (P2):** `task_wait` takes no `park` input. Every call
  holds `POST /runs/wait` for one bounded hold (`<= 25 s`, `timeoutMs: 35_000` on the tool
  definition) and returns `{ done: true, timedOut: false, for, mode, runs }` on an inline match.
  When the hold ends unmatched, the server reads the actor from the credential:
  - A **task actor** parks in the same call (`via: 'task_wait'`, `timeoutSeconds` 1–7,200, default
    600, deduplicating identical open waits before holding) and receives
    `{ done: false, timedOut: false, parked: true, waitId, deadline, for, mode, runs, deduplicated? }`
    (`taskWaitHttpResponseSchema`) so the agent ends its turn and Squawk wakes it on match or
    deadline.
  - An **operator or outside MCP client** never parks: the server treats each `POST /runs/wait`
    hold as a separate request and returns `{ done: false, timedOut: false, ... }` when an
    unmatched hold ends with `holdSeconds < timeoutSeconds`, returning `timedOut: true` only when
    `holdSeconds >= timeoutSeconds` (`src/server/task-wait.ts`). Direct HTTP callers must therefore
    track the overall deadline and send the time left as `timeoutSeconds` on each hold (as outside
    `hsq task wait` does in `src/task-cli/watch.ts`); repeating the same `timeoutSeconds` on every
    hold never yields `timedOut: true`. The outside MCP `task_wait` wrapper uses a single hold
    (`singleHold: true`) and returns `{ done: false, timedOut: true, ... }` after the first
    unmatched hold.
- **`cezar_*` -> `squawk_*` rename and saved-run codec (P3):** all nine built-in agent tools take
  the `squawk_*` prefix (`squawk_wait`, `squawk_ask`, `squawk_cancel_wait`, `squawk_done`,
  `squawk_preview_serve`, `squawk_preview_stop`, `squawk_schedule_task`, `squawk_scheduled_tasks`,
  `squawk_automation`) with no runtime alias (calling `cezar_*` returns `404 unknown_tool` on IPC
  and `isError: true` `'Unknown tool'` on MCP). `squawk_wait` drops `kind: 'task'` and keeps `pr`,
  `timer`, `process`, plugin kinds, and `request` (only when `src/features/conversations/` loads). The
  session MCP server name is `squawk-session` / `squawk_<32hex>` (Antigravity keeps `squawk` and
  legacy `mcp_cezar_ci_<32hex>_` normalization). To keep saved runs and downgrade safety intact
  without a schema bump, `waitViaSchema` retains `'cezar_wait'`, `'cezar_wait_for_ci'`, and
  `'cezar_ask'` on read, `src/runs/task-wait-codec.ts` maps `'squawk_wait'`/`'task_wait'` ->
  `'cezar_wait'` and `'squawk_ask'` -> `'cezar_ask'` across every wait kind at the store boundary,
  and saved `.events.ndjson` transcripts stay readable unchanged.

### 4. Two bundled features (`src/features/workers/` and `src/features/conversations/`)

`src/delegation/` and `/api/v1/delegation` are deleted. Four new register-then-seal registries join
`src/boot.ts` (bringing it to 18 sealed registries, beside `taskFileKinds` sealed via
`sealBuiltInRunSlots`): `src/core/task-spawn-registry.ts` (`registerTaskSpawnGate`),
`src/core/activity-requests-registry.ts` (`registerActivityRequestReader`),
`src/core/session-route-registry.ts` (`registerSessionRoute`), and
`src/core/family-reconcile-registry.ts` (`registerFamilyReconcileParticipant`), alongside E5's
`src/core/completion-obligation-registry.ts` (`registerCompletionObligation`). Session routes
(`src/core/session-controller.ts`), Activity request readers (`src/features/activity/requests.ts`), and
family reconcile participants (`src/workflows/run/family-reconciler.ts`) run behind one
secret-redacting error boundary (`runPluginSeam` in `src/core/registry.ts`), while task-spawn
gates and completion obligations evaluate directly; both features share `prepareWorkerResume`
(`src/runs/worker-resume.ts`) in core.

- **`src/features/workers/` (`feature:workers`, P1 & P4):** registers solely through
  `SquawkPluginApi`: thin `hsq worker` CLI over `/runs*` (zero `DelegationService`),
  `workers:spawn` task-spawn gate (with workspace planner, context preparer, and launch port),
  session `task_start` agent tool, `workers` capability, and `workers` launch prompt part
  (`order: 20`, teaching `task_*` and `hsq task` first). When absent: `hsq worker` exits `1` with
  `unknown command: worker`, task `POST /runs` and `POST /discover` fail `403 denied_scope`,
  sessions omit `task_start`, and `/api/v1/health` omits `capabilities.workers`.
- **`src/features/conversations/` (`feature:conversations`, P4):** registers solely through
  `SquawkPluginApi`: `hsq message` CLI, `kind: 'request'` wait kind,
  `conversations:open-requests` completion obligation, `conversations:activity-requests` Activity
  reader, `conversations:routes` (`/api/v1/conversations/*` on `CoreSessionController`),
  `conversations:reconciler` family reconcile participant, `conversations` capability, and
  `conversations` launch prompt part (`order: 25`). When absent: `hsq message` exits `1` with
  `unknown command: message`, `squawk_wait` omits `kind: 'request'`, Activity returns
  `requests: []`, peer task waits fail `403 denied_scope`, and `/api/v1/health` omits
  `capabilities.conversations`.
- **Cockpit gating and "Workers" label (P6):** `packages/web/src/lib/capabilities.ts` exposes
  `workersAvailability` and `conversationsAvailability` (`unknown` / `available` / `absent`). New
  Task, the automation editor, and the task header menu render each switch only when `'available'`
  (leaving saved `allowWorkers` and `allowMessaging` grants untouched on disk) and keep the
  user-facing "Workers" label ("Allow Squawk workers").

## Consequences

- **Zero worker imports in core and zero outside feature imports:** `src/delegation/` is gone,
  `src/lint/layer-import.baseline.json` holds `17` non-worker entries (`0` `delegation/` or
  `worker-scope/`, down from `53` at the start of hearsay-tools/squawk#4589), and
  `cez/bundled-feature-import` passes with zero findings across production code, scripts, and
  shared testkits.
- **Lower Squeal blast radius for feature code:** moving conversation routes, service, ledger,
  request waits, and worker/message CLIs behind plugin seams cut Squeal unit-test selection by
  38%–80% across those modules (recorded in `.ai/specs/2026-12-03-task-actors.md` and
  `.ai/specs/2026-11-18-plugin-core-roadmap.md`).
- **One behavior across every surface:** a person, an outside MCP client, and a supervising task
  all run through the same `/runs*` routes, stored results, server-held waits, and verified
  removals; closing the `hsq task` inside-task credential gap ensures a task never reaches the
  cockpit as an operator.
- **Saved data preserved:** pre-E6 `runs.db` rows (`delegation`, `cezar_wait`/`cezar_ask` `via`
  values, `waitRegistrations`, `<parentId>-worker-results/`) and saved `.events.ndjson` transcripts
  keep opening without a schema bump.
- **Unchanged boundaries:** flat families, grants-as-data (`src/runs/task-rights.ts`), default-on
  per-task switches, worker survival across parent failure, shared workspaces, verified destroy,
  and cooperative supervision remain as decided in [ADR 0058](0058-task-workers.md). Cross-host
  supervision, an outside MCP supervisor identity, and moving cockpit views into plugins remain
  out of scope.

## Considered options

- **Retire `hsq worker` completely (P1 Option B):** Rejected. Keeping a thin `hsq worker` CLI in
  `src/features/workers/` over `/runs*` preserves shell-oriented skills and absent-feature CLI proof
  (`unknown command: worker`) while still deleting `DelegationService` and `/api/v1/delegation`.
- **Explicit `park: true` input or surface-dependent `park` default on `task_wait` (P2 drafts):**
  Rejected. An explicit flag forces every prompt to teach it and lets outside clients send a flag
  they cannot honor; a surface-dependent default would make identical inputs behave differently
  and burn turns on fast matches. Deciding parking from the server-verified credential eliminates
  both problems.
- **Write new `'squawk_*'`/`'task_wait'` `via` strings directly to SQLite (P3 Option B):**
  Rejected. `waitRegistrations` is not per-entry salvaged on decode, so direct writes would become
  a one-way door or require a schema bump. Mapping at `src/runs/task-wait-codec.ts` keeps saved
  runs readable across binaries that support the current database schema; a binary for an older
  schema still rejects a newer database schema before reading wait entries.
- **One combined `src/features/workers/` folder holding conversations too (P4 Option B):** Rejected.
  ADR 0058 already defines two independent switches (`allowWorkers` and `allowMessaging`), and
  splitting `src/features/workers/` and `src/features/conversations/` lets each load and degrade
  independently.
- **Delete run history for task-actor `task_remove` or keep history for operator `task_remove`
  (P5 Options B and C):** Rejected. Actor-specific defaults on one `DELETE /runs/:id` and one
  `TaskRemoveResult` preserve operator history deletion and ADR 0058's human-controlled worker
  history retention.
- **Rename cockpit "Workers" labels to "Supervised tasks" (P6 Option B):** Rejected. Keeping
  "Workers" aligns with `src/features/workers/`, ADR 0058, and `docs/workers.md`.

Implementation: [task-actor-policy.ts](../../packages/cezar/src/core/task-actor-policy.ts),
[session-controller.ts](../../packages/cezar/src/core/session-controller.ts),
[session-runs-mount.ts](../../packages/cezar/src/server/session-runs-mount.ts),
[task-actor-routes.ts](../../packages/cezar/src/server/task-actor-routes.ts),
[task-operations.ts](../../packages/cezar/src/server/task-operations.ts),
[task-projections.ts](../../packages/cezar/src/server/task-projections.ts),
[task-tools.ts](../../packages/cezar/src/task-cli/task-tools.ts),
[task-wait-codec.ts](../../packages/cezar/src/runs/task-wait-codec.ts),
[features/workers/index.ts](../../packages/cezar/src/features/workers/index.ts),
[features/conversations/index.ts](../../packages/cezar/src/features/conversations/index.ts),
[boot.ts](../../packages/cezar/src/boot.ts),
[capabilities.ts](../../packages/web/src/lib/capabilities.ts).

Coverage: [task-actor-policy.test.ts](../../packages/cezar/src/core/task-actor-policy.test.ts),
[task-tools.test.ts](../../packages/cezar/src/task-cli/task-tools.test.ts),
[absent-workers-conversations-features.test.ts](../../packages/cezar/src/workflows/absent-workers-conversations-features.test.ts),
[workers-conversations-absent.e2e.ts](../../packages/web/e2e/workers-conversations-absent.e2e.ts).
