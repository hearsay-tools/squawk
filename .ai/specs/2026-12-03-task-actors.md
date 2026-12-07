# E6 — Tasks as actors of the task API, bundled workers and conversations features, and ADR 0078
Status: done

- **Epic:** E6 (hearsay-tools/squawk#4804) of [the task supervision track](2026-11-30-task-supervision-primitives.md), under hearsay-tools/squawk#4589. Approved by the owner on 2026-12-03 (P1, P3 to P6 as proposed; P2 revised: the credential decides whether `task_wait` parks). Completed across S1–S7 (S1 PR hearsay-tools/squawk#4925, S2 PR hearsay-tools/squawk#4942, S3 PR hearsay-tools/squawk#4949, S4 PR hearsay-tools/squawk#4955, S5 PR hearsay-tools/squawk#4972, S6 PR hearsay-tools/squawk#4982, and S7 PR hearsay-tools/squawk#4993 for issue hearsay-tools/squawk#4811). Note on schema version: E5 and E6 added zero schema bump (keeping P3 Option A); `RUN_DATABASE_SCHEMA_VERSION` is `17` on `main` solely due to unrelated hearsay-tools/squawk#4879 (confirmed as a binding constraint for S7).
- **Builds on:** E1 (hearsay-tools/squawk#4590, done); E2 ([task results](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-01-task-results.md), hearsay-tools/squawk#4627, done); E3 ([task waits](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-02-task-waits.md), hearsay-tools/squawk#4702, done); E4 ([task workspaces](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-03-task-workspaces.md), hearsay-tools/squawk#4760, done); E5 ([task supervisor](2026-12-03-task-supervisor.md), hearsay-tools/squawk#4774, done).
- **Coordinates with:** multi-host epic hearsay-tools/squawk#4536 (S1–S6 merged on `main`; E6 cockpit work no longer waits on it) and cockpit epic hearsay-tools/squawk#4693 (open slices: hearsay-tools/squawk#4712, hearsay-tools/squawk#4713, hearsay-tools/squawk#4714, hearsay-tools/squawk#4729 in PR hearsay-tools/squawk#4788, hearsay-tools/squawk#4744).
- **ADRs:** [0046](../../docs/adr/0046-guard-local-http-and-websocket-authority.md), [0055](../../docs/adr/0055-grant-remote-settings-administration-from-the-host.md), [0058](../../docs/adr/0058-task-workers.md), [0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md), [0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md), [0069](../../docs/adr/0069-adopt-register-then-seal-registries-for-extension-tables.md), [0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md), [0072](../../docs/adr/0072-add-a-launch-slot-and-load-bundled-feature-plugins.md), [0073](../../docs/adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md), [0075](../../docs/adr/0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md), and [0078](../../docs/adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md) (amending ADR 0058).
- **Baseline:** verified on `origin/main` at `6c36ddb74` (2026-12-03, after E4 S2 PR hearsay-tools/squawk#4787 merged; initial sweep and Rule-5 counts measured at `5cd550ed1`).
- Paths are under `packages/cezar/src/` unless noted.

## Goal

Make a running task an actor of the one task API. Share one `task_*` MCP tool surface across Squawk sessions and outside MCP clients. Rename the `cezar_*` agent tools to `squawk_*`. Package `features/workers/` and `features/conversations/` as two bundled feature plugins with zero outside imports. Record the completed supervision model in ADR 0078 and amend ADR 0058.

After E6:

- One task API (`/runs*` behind `task-cli/operations.ts`) serves every actor: a person in the cockpit, an outside client via `hsq task` or MCP, and a live task via its E5 core session credential on the private loopback listener.
- One policy module (`core/task-actor-policy.ts` over `runs/task-rights.ts`) enforces every task-actor call on every transport. A task calling `POST /runs`, `hsq task start`, or `task_start` always sets `supervisorRunId: caller.runId` on the server and never reaches the cockpit as an operator.
- Sessions inside Squawk and outside MCP clients share one `task_*` tool surface (`task_start`, `task_wait`, `task_status`, `task_log`, `task_diff`, `task_result`, `task_send`, `task_stop`, `task_remove`, `task_list`, plus operator-only `project_list`, `task_finish`, `task_archive`). `task_wait` always returns within a bound and can park a Squawk task.
- All nine `cezar_*` agent tools take the name `squawk_*` with no runtime alias. `squawk_wait` keeps only non-task waits (`pr`, `timer`, `process`, plus `request` when `features/conversations/` loads and host-plugin wait kinds).
- `delegation/` is gone. `features/workers/` and `features/conversations/` load as two bundled feature plugins registering only through `SquawkPluginApi`, with zero `cez/bundled-feature-import` findings and zero `delegation/` or `worker-scope/` entries in `lint/layer-import.baseline.json`.
- ADR 0078 records the supervisor relation and amends ADR 0058, closing hearsay-tools/squawk#4589.

## Out of scope

- **Cross-host supervision or a `--host` flag on `hsq task` / MCP `task_*`:** excluded by [the master spec](2026-11-30-task-supervision-primitives.md) and hearsay-tools/squawk#4536.
- **Full recursive delegation:** the flat family of ADR 0058 stays.
- **An outside MCP client supervisor identity:** deferred until a feature needs one ([master spec Open decisions](2026-11-30-task-supervision-primitives.md#open-decisions)).
- **Moving cockpit views into plugins:** step 6 of [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots). E6 gates existing cockpit toggles on `capabilities.workers` and `capabilities.conversations` only.
- **Removing the 17 non-worker entries in `lint/layer-import.baseline.json`:** those belong to `preview` (5), `autosave` (4), `activity` (2), `agent-config` (2), `runner-install` (2), and `server-install` (2).
- **Redesigning E2 results, E3 waits, E4 workspaces/scopes, or E5 supervisor fields/question routing/completion obligations:** E6 builds on those shipped contracts.
- **Breaking saved runs or saved transcripts (VISION principle 5):** pre-E6 `runs.db` rows (`delegation`, `via: 'cezar_wait'` / `'cezar_ask'` / `'cezar_wait_for_ci'`, `waitRegistrations`, `<parentId>-worker-results/`) and saved `.events.ndjson` transcripts (`cezar_*` tool items) must keep opening.

## Done when

- **Outcome:**
  - A live task uses the one task API through its core session credential (`task_*` MCP tools or `hsq task`). Start sets `supervisorRunId: caller.runId`. Wait uses `task_wait`, which parks the task when the tasks it waits on have not matched within a short hold. Result uses `task_result`. Send/answer uses `task_send`. Remove uses `task_remove`.
  - An outside MCP client (`hsq mcp` or `POST /api/v1/mcp`) runs `task_start`, `task_wait`, `task_result`, and `task_remove` and receives the same `TaskResult` and `TaskRemoveResult` shapes.
  - All nine `cezar_*` agent tools become `squawk_*`. `squawk_wait` omits `kind: 'task'`. Saved runs and transcripts with `cezar_*` records keep opening.
  - `delegation/` is deleted. `features/workers/` and `features/conversations/` register only through `SquawkPluginApi`, appear as `bundled` in `hsq plugins`, advertise `capabilities.workers` and `capabilities.conversations`, and gate the cockpit's `Allow Squawk workers` and `Allow task messaging` toggles.
  - ADR 0078 records the supervisor relation and amends ADR 0058. All child issues of hearsay-tools/squawk#4589 close and [the master spec](2026-11-30-task-supervision-primitives.md) is `Status: done`.
- **Proof:**
  - `npm run lint` passes with `0` `delegation/` or `worker-scope/` entries in `lint/layer-import.baseline.json` (`17` non-worker entries left) and `0` `cez/bundled-feature-import` findings across non-test sources and shared `*.testkit.*` files.
  - `workflows/absent-workers-conversations-features.test.ts` proves boot succeeds with both folders absent, `hsq plugins` omits both, `hsq worker` exits `1` with `unknown command: worker`, `hsq message` exits `1` with `unknown command: message`, a task credential calling `POST /runs` fails `403`, `squawk_wait` omits `kind: 'request'`, and a task completes.
  - `packages/web/e2e/workers-conversations-absent.e2e.ts` proves the cockpit hides worker and messaging toggles and shows no worker surface when both folders are absent.
  - In a live cockpit on a real runner CLI with both folders loaded, a live task starts a second task, waits for it, reads its result, and removes it, and an MCP client runs the same four operations with matching result shapes.
  - `npm run prepr`, `node .github/scripts/check-citations.cjs`, and the Squeal Rule-5 after-counts table pass and are recorded here and in [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md).
- **Failure:**
  - With `features/workers/` absent, `hsq worker` exits `1` with `unknown command: worker`, and a task credential calling `POST /runs` or `hsq task start` fails with `403 denied_scope`.
  - A task calling any task operation on a task it does not supervise (or passing `--url` / `--repo` to `hsq task` inside a task) is refused by the same check on every surface (`403 denied_scope` or CLI exit `64`/`2`).
  - Calling a removed `cezar_*` tool returns `unknown_tool` (`404` on IPC, `isError: true` on MCP). `task_wait` has no `park` input: an outside MCP client never parks, and a task caller parks when the short hold ends unmatched.
  - Any non-test file or shared `*.testkit.*` file outside `features/workers/` or `features/conversations/` importing either folder fails `npm run lint`.

---

## Evidence

Verified on `origin/main` at `6c36ddb74` (2026-12-03, after E4 S2 PR hearsay-tools/squawk#4787 merged; `cezar_*` sweep and Rule-5 counts measured at `5cd550ed1`).

### 1. Two stacks and the `hsq task` credential escape

- **Private delegation stack:**
  - `delegation/routes.ts:32-84` mounts 20 routes under `/api/v1/delegation` on `127.0.0.1:0` (`delegation/transport.ts:10-20`), behind `authenticateDelegation` (loopback `Host`/`Origin`/`Sec-Fetch-Site`, 43-char `Bearer` token via `CredentialRegistry`, `withProjectAdmission`).
  - `delegation/service.ts:282-930` implements `DelegationService` (`discover`, `spawn`, `list`, `inspect`, `collect`, `steer`, `stop`, `summary`, `diff`, `wait`, `cancelWait`, `destroy`, `destroyForHuman`, and conversation endpoints `send`, `followUp`, `reply`, `conversation`, `inbox*`, `cancelRequest`, `waitRequests`, `waitPeers`).
  - `delegation/policy.ts:34-124` enforces worker and messaging rules over `runs/task-rights.ts:18-194`.
  - `delegation/cli.ts:87-105,332-391` implements `hsq worker` (12 verbs on `origin/main`; E5 S5 adds `answer` as a 13th) and `hsq message` (10 verbs), registered in `built-in-cli-commands.ts:62-69`.
  - `delegation/provision.ts:63-235` holds `provisionDelegationSession` and `DelegationController` (E5 S3 moves credentials, listener, and credential issuance into core).
- **Operator task API stack:**
  - `server/runs-routes.ts:168-949` mounts 48 routes (46 `/runs*` + `GET /run-summaries{,/archived}`) under `/api/v1/p/:projectId` and `/api/v1` behind `/api/*` Host/Origin middleware (`server/server.ts:346-441`) with no task bearer auth. `POST /runs` (`:317-341`) accepts no `workspace`, `baseline`, `context`, `attach`, or `supervisorRunId`. `POST /runs/:id/worker-destroy` (`:261-268`) calls `DelegationService.destroyForHuman`.
  - `task-cli/operations.ts:79-568` exposes shared typed operations over loopback `fetch` (`task-cli/http.ts:89-136`). `task-cli/cli.ts:84-198` exposes 14 `hsq task` verbs and no `remove` verb (deferred by E4 D6).
  - **Security gap (`task-cli/cli.ts:682-690,715-718`):** `refuseAgentSend` blocks only `hsq task send` when `HSQ_TASK_ID`/`CEZ_TASK_ID` is set. Every other `hsq task` verb calls `discoverCockpit` (`task-cli/discovery.ts:88-116`) and hits the cockpit loopback HTTP server as operator. By contrast, `discovery/cli.ts:108-112` already pins any session with `DELEGATION_URL`/`DELEGATION_TOKEN` to its private controller and refuses `--url`/`--repo`.

### 2. Two MCP servers and the `cezar_*` tool sweep

- **Session agent MCP server (`ci-wait/`):**
  - `ci-wait/controller.ts:79-215` serves a private Unix socket (`0o700`/`0o600`) or Windows named pipe with a 32-byte hex `TOOL_TOKEN`, MCP descriptor `cezar_ci_<32hex>` (`:125`), and `server.requestTimeout = 15000` (`:103`, client request-receipt timeout only, not handler response time). `ci-wait/tool-registry.ts:59` defaults per-tool `timeoutMs` to `15_000` (honored by `ci-wait/client.ts:97`; `features/automations/agent-tools.ts:23` already uses `720_000` ms).
  - `ci-wait/mcp.ts:11-31` serves `Server` name `'cezar-ci'` over stdio from `GET /api/v1/tools`. Pi (`runners/pi/extensions/pi-ci-wait.mjs:1-11`) and OMP (`runners/omp/omp-ci-wait.mjs:1-28`) load the same catalog via `registerRemoteSquawkTools` (`ci-wait/client.ts:106-116`).
  - **All 9 active `cezar_*` tools:** core `cezar_wait`, `cezar_ask`, `cezar_cancel_wait`, `cezar_done` (`ci-wait/tool-catalog.ts:44-74`, `built-in-tool-definitions.ts:15-33`); preview `cezar_preview_serve`, `cezar_preview_stop` (`preview/tool-catalog.ts:4-15`, `preview/agent-tools.ts:11-18`); bundled automations `cezar_schedule_task`, `cezar_scheduled_tasks`, `cezar_automation` (`features/automations/tool-catalog.ts:10-48`, `features/automations/agent-tools.ts:21-25`).
  - **Runners:** Four runners (`antigravity`, `claude`, `omp`, `pi`) read tool names from `squawkToolNames(env)` (`ci-wait/tool-names.ts:3-5`), while `codex` and `opencode` discover tools over MCP `tools/list` from `ci-wait/mcp.ts`. Antigravity (`runners/antigravity/mcp-name.ts:1-2`, `tool-normalization.ts:16-26`) pins server name `'squawk'` for its 64-char tool-name cap (`mcp_squawk_squawk_scheduled_tasks` = 33 chars; `mcp_squawk_task_remove` = 22 chars) and strips legacy `mcp_cezar_ci_<32hex>_`. OMP (`runners/omp/omp-runner.ts:74-99`, `omp/__fixtures__/golden.json:103`) shares a flat namespace with built-in `task` and `wait`, so `squawk_*` and `task_*` prefixes avoid collisions.
- **External orchestrator MCP server (`features/mcp/`):**
  - `features/mcp/tools.ts:46-554` serves `MCP_SERVER_NAME = 'squawk'` over stdio (`hsq mcp`, blocked inside tasks at `features/mcp/cli.ts:106-109`) and stateless Streamable HTTP (`POST /api/v1/mcp`, `features/mcp/http.ts:148-244`, bearer token + optional `allowedProject`). Exposes `project_list` plus 11 `task_*` tools (no `task_remove`); every `task_*` tool requires explicit `project` (`tools.ts:51,191`).
- **364-file reader sweep of `\bcezar_[a-z0-9_]+\b` at `5cd550ed1`:**
  - **73 runtime files:** 60 in `packages/cezar/src/`, 10 in `packages/contract/src/`, 1 in `packages/api-client/src/`, 2 in `packages/web/src/` (`server-card.tsx:78` is the only runtime UI literal; `thread-state.ts:153` is a comment).
  - **Prompt, catalog, and agent-error files:** `handoff.ts:211,215`, `workflows/{turn-end.ts:75,124,128,types.ts:85,completion-policy.ts:29-42,96,run/{wait-kinds.ts:43,45,482-483,turn-settler.ts:545,run-finish.ts:84,131,149,157}}`, `ci-wait/{errors.ts:70-225,tool-catalog.ts:24,45-72,tools.ts:65}`, `preview/{tool-catalog.ts:5,12,registration.ts:138}`, `delegation/provision.ts:76-77,149`, `features/jobs/command.ts:19`, `features/automations/{prompts.ts:103,110,125,tool-catalog.ts:11-46}`, `.github/scripts/friction-policy.cjs:95,97,140`.
  - **6 skills** (`.ai/skills/{auto-merge/SKILL.md:101,land-pr/SKILL.md:94,campaign/SKILL.md:72,189,campaign/references/{epic-mode.md:11,16-17,110,feature-delivery.md:65,130,cleanup-worker-brief.md:79,142,194}}`; `.agents/skills/*` symlink `.ai/skills/*`), **25 docs/ADRs** (`CLAUDE.md` symlinks `AGENTS.md`), **25 specs**, `.env.example:147,150,300`, `workflows/wait-kind-ids.ts:23-25` (imported by `lint/test-enum-literal.ts:4,25`), `lint/server-one-shot-reads.baseline.json:235`, and **232 test/e2e/testkit/fixture/mock/script files** (9 `web/e2e`, 8 `mock-*.mjs`, 2 `.ai/scripts`, 1 `.github/scripts` test, 212 unit/testkit/fixture files).
- **Saved data check:**
  - `packages/contract/src/waits.ts:95-99` (`waitViaSchema`) holds `'cezar_wait'`, `'cezar_wait_for_ci'`, and `'cezar_ask'`. `runs/run-decode.ts:95-102` salvages `waits`/`lastWaits` per entry, **not** `waitRegistrations` (`packages/contract/src/runs.ts:233`). Dropping `'cezar_wait'` or `'cezar_ask'` from `waitViaSchema` would make saved rows with receipts unreadable.
  - `runs/transcript-facts-fold.ts:99-118`, `packages/contract/src/tool-display.ts:183-206`, and `packages/web/src/routes/task-thread/thread-fold-reducers.ts` are tool-name-agnostic; saved `.events.ndjson` transcripts with `cezar_*` tool items keep rendering unchanged.

### 3. Remaining `delegation/` files, outside importers, and baselines

- **Layer baseline (`lint/layer-import.baseline.json`):** `41` entries at `6c36ddb74` (`24` `delegation/`, `0` `worker-scope/`, `17` non-worker — E4 S2 PR hearsay-tools/squawk#4787 removed `3` `scratch-cleanup.ts` entries and moved `worker-scope/` to `task-scope/`). E5 S2–S7 remove all `24`, leaving `17` non-worker and `0` `delegation/`/`worker-scope/` entries before E6.
- **`cez/bundled-feature-import` (`lint/bundled-feature-import.ts:1-81`):** No baseline (`:21`). Runs on `LINT_PATHS = ['packages']` (`lint/run.ts:35`), covering non-test sources (including `packages/cezar/scripts/`) and shared `*.testkit.*` outside `features/<id>/`.
- **Remaining `delegation/` files after E4 and E5 (21 existing at `6c36ddb74` + 2 from E5 = 23):** `capacity.ts`, `cli.ts`, `completion-obligations.ts`, `context.ts`, `conversation-reconciler.ts`, `conversation-send.ts`, `conversations.ts`, `family-end.ts`, `policy.ts`, `process-liveness.ts`, `provision.ts`, `questions.ts`, `request-wait-kind.ts`, `results.ts` (minus `workerRevision`), `routes.ts`, `service.ts`, `shared-workspace.ts`, `task-discovery.ts`, `worker-cleanup.ts`, `worker-deletion-proof.ts`, `worker-executions.ts` (`.identity.json` / `workerDeletionEvidence`), `worker-summary.ts`, `workspace-kinds.ts` (E4 S2 moved `scratch-cleanup.ts`, `private-record-file.ts`, and `worker-resource-holders.ts` into `runs/`).
- **19 non-core `src/` importers + 6 `packages/cezar/scripts/` importers outside `delegation/`:** `activity/{read-model.ts:5,requests.ts:3}`, `autosave-{cleanup.ts:8,holders.ts:5}`, `built-in-{cli-commands.ts:64,68,run-slots.ts:8,wait-kinds.ts:2}`, `discovery/cli.ts:17`, `headless-run.ts:5-6`, `index.ts:82,132`, `serve-{boot.ts:2,command.ts:7-8,stop.ts:2}`, `server/{project-context.ts:24,project-run-files.ts:6,repo-branch-sweep.ts:16,run-relationships.ts:2,runs-routes.ts:50-52,server.ts:9-10}`, plus `packages/cezar/scripts/{benchmark-conversation-lookup.ts:29,benchmark-family-reconcile.ts:2,benchmark-project.ts:24,26,benchmark-stuck-destroys.ts:2,benchmark-worker-lifecycle.ts:2,31,101,seed-archive-profile.ts:1}` (and `.ai/scripts/probe-questions.ts:3` outside `packages/`).
- **32 shared `*.testkit.*` importers at `6c36ddb74`** (`31` at `5cd550ed1` + `runs/scratch-cleanup.testkit.ts`; `29` after E5 S2/S6; zero baseline under `cez/bundled-feature-import`).
- **Cockpit `allowWorkers` / `allowMessaging` surfaces (unconditional today):** `packages/web/src/components/task-access-controls.tsx:11-57`, `routes/new-task-sections.tsx:257`, `routes/automations/editor.tsx:196`, `routes/task-thread/run-header.tsx:820,835-865`. Capabilities live in `packages/web/src/lib/capabilities.ts:1-117` and `test/capabilities.testkit.ts:7-10`.
- **Highest ADR number:** `docs/adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md`. Next is **`0078`**.

### 4. Master-spec statements corrected by code at `6c36ddb74`

| Master spec statement | Actual code at `6c36ddb74` | Impact on E6 |
| --- | --- | --- |
| E6 removes remaining `layer-import.baseline.json` entries | After E4 S2 (`-3`, at `6c36ddb74`) and E5 (`-24`), `0` `delegation/`/`worker-scope/` entries remain (`17` non-worker stay). | E6 removes `0` baseline entries, drops `delegation/` from `layers.json`, and clears `19` non-core `src/` + `6` `scripts/` + `29` post-E5 testkits (`32` at `6c36ddb74`). |
| E6 cockpit changes wait for hearsay-tools/squawk#4536 S4–S6 | All six slices of hearsay-tools/squawk#4536 are merged on `main`. | E6 waits only on E5 (and coordinates with open hearsay-tools/squawk#4693 slices). |
| `hsq task` serves outside clients while tasks use `hsq worker` | `task-cli/cli.ts:682-690,715-718` blocks only `send` inside a task; other verbs hit cockpit loopback as operator. | S2 pins `hsq task` inside a task to the task's session credential and refuses `--url`/`--repo`. |
| `task_wait` runs inside Squawk sessions over the agent MCP server | `ci-wait/tool-registry.ts:59` defaults `timeoutMs = 15_000` (honored by `client.ts:97`; `controller.ts:103` `requestTimeout` bounds request receipt only). | S4 sets `timeoutMs: 35_000` on `task_wait` so bounded calls succeed. |
| Core decouples `delegation/conversations.ts` in E5 | `activity/requests.ts:3` (`feature:activity`) still imports `delegation/conversations.ts`. | S5 decouples `activity/requests.ts` via a registered reader so `features/conversations/` passes `cez/bundled-feature-import`. |
| `cezar_*` -> `squawk_*` rename needs no compatibility | `runs/run-decode.ts:95-102` does not salvage `waitRegistrations`; dropping `'cezar_*'` breaks saved runs and writing new `via` values directly breaks schema-16 downgrade. | S3 keeps `'cezar_*'` in `waitViaSchema` on read and maps on-disk `via` across all wait kinds at the store boundary (P3). |
| `packages/web` has no `cezar_*` tool names | `packages/web/src/routes/task-thread/preview/server-card.tsx:78` renders `'cezar_preview_serve'`. | S3 updates `server-card.tsx:78` in the reader sweep. |
| One `task_*` surface covers start, wait, result, remove | `hsq task` and MCP lack `remove` (E4 D6), and `POST /runs` lacks `workspace`, `baseline`, `context`, `attach`, `summary`. | S1–S2 add those to the one task API before S4–S5 retire `DelegationService`. |

### 5. Baseline Squeal Rule-5 selection counts

Measured at `5cd550ed1` (2026-12-03) via `squeal status <path> --wait 60000 --json` (all 17 rows `complete: true`; `features/jobs/command.ts` is the `features/` folder floor per roadmap rule 5):

| Path at `5cd550ed1` | Total | Unit (non-e2e) | E2E | `complete` |
| --- | ---: | ---: | ---: | --- |
| `packages/cezar/src/delegation/routes.ts` | 385 | 267 | 118 | `true` |
| `packages/cezar/src/delegation/service.ts` | 573 | 455 | 118 | `true` |
| `packages/cezar/src/delegation/cli.ts` | 300 | 182 | 118 | `true` |
| `packages/cezar/src/delegation/policy.ts` | 579 | 461 | 118 | `true` |
| `packages/cezar/src/delegation/provision.ts` | 241 | 123 | 118 | `true` |
| `packages/cezar/src/delegation/conversations.ts` | 753 | 635 | 118 | `true` |
| `packages/cezar/src/delegation/request-wait-kind.ts` | 764 | 646 | 118 | `true` |
| `packages/cezar/src/runs/task-rights.ts` | 954 | 836 | 118 | `true` |
| `packages/cezar/src/task-cli/operations.ts` | 229 | 111 | 118 | `true` |
| `packages/cezar/src/task-cli/cli.ts` | 228 | 110 | 118 | `true` |
| `packages/cezar/src/features/mcp/tools.ts` | 155 | 37 | 118 | `true` |
| `packages/cezar/src/features/mcp/http.ts` | 152 | 34 | 118 | `true` |
| `packages/cezar/src/ci-wait/tool-catalog.ts` | 723 | 605 | 118 | `true` |
| `packages/cezar/src/ci-wait/controller.ts` | 559 | 441 | 118 | `true` |
| `packages/cezar/src/server/runs-routes.ts` | 298 | 180 | 118 | `true` |
| `packages/cezar/src/server/server.ts` | 305 | 187 | 118 | `true` |
| `packages/cezar/src/features/jobs/command.ts` (folder floor) | 166 | 48 | 118 | `true` |

Reduction targets apply only to files moving into `features/workers/` and `features/conversations/` above the `48`-unit folder floor (`routes.ts`, `service.ts`, `cli.ts`, `policy.ts`, `provision.ts`, `conversations.ts`, `request-wait-kind.ts`).

### 6. After Squeal Rule-5 selection counts (E6 close-out)

Measured on `main` at `b85fc16e2` (2026-12-06, after E6 S1–S6 merged; S7 edits docs, ADRs, and specs only) via `squeal status <path> --wait 60000 --json` (`.selection.testFiles.length`, split by `project === 'e2e'` vs non-e2e, and `.selection.complete`; all 24 rows `complete: true`; each after total includes `124` browser E2E specs vs `118` at `5cd550ed1`). Moved routes, service, CLIs, ledger, and request-wait modules (`delegation/{routes,service,cli,conversations,request-wait-kind}.ts` -> `features/{workers,conversations}/`) dropped `−38%` to `−80%` in unit-test selection; the `delegation/provision.ts` splits dropped `−9%` to `−17%` on `features/workers/` and grew `+4` / `+13` on `features/conversations/` versus the pre-E5 `5cd550ed1` baseline (down from `444` unit tests after E5); and core shared API/policy files (`task-cli/operations.ts`, `server/runs-routes.ts`, `core/task-actor-policy.ts`) grew because session `task_*` tools and task-actor routes now share the unified `/runs*` stack.

| File (`5cd550ed1` -> `b85fc16e2`) | Baseline total (`5cd550ed1`) | Baseline unit | After total (`b85fc16e2`) | After unit (non-e2e) | Unit delta | `complete` |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `delegation/routes.ts` -> `features/conversations/routes.ts` (S5; worker routes retired onto `/runs*`) | 385 | 267 | 252 | 128 | −139 (−52%) | `true` |
| `delegation/service.ts` -> `features/conversations/service.ts` (S5; worker endpoints retired onto `/runs*`) | 573 | 455 | 252 | 128 | −327 (−72%) | `true` |
| `delegation/cli.ts` -> `features/workers/cli.ts` (S5 split) | 300 | 182 | 215 | 91 | −91 (−50%) | `true` |
| `delegation/cli.ts` -> `features/conversations/cli.ts` (S5 split) | 300 | 182 | 237 | 113 | −69 (−38%) | `true` |
| `delegation/policy.ts` -> deleted in S5 (replaced by core `core/task-actor-policy.ts`) | 579 | 461 | 609 | 485 | +24 (moved to core) | `true` |
| `delegation/provision.ts` -> `features/workers/index.ts` (S5 split) | 241 | 123 | 236 | 112 | −11 (−9%) | `true` |
| `delegation/provision.ts` -> `features/workers/task-spawn.ts` (S5 split) | 241 | 123 | 231 | 107 | −16 (−13%) | `true` |
| `delegation/provision.ts` -> `features/workers/launch-part.ts` (S5 split) | 241 | 123 | 226 | 102 | −21 (−17%) | `true` |
| `delegation/provision.ts` -> `features/conversations/index.ts` (S5 split) | 241 | 123 | 260 | 136 | +13 | `true` |
| `delegation/provision.ts` -> `features/conversations/launch-part.ts` (S5 split) | 241 | 123 | 251 | 127 | +4 | `true` |
| `delegation/provision.ts` -> `core/session-controller.ts` (S1/S5 controller moved to core) | 241 | 123 | 448 | 324 | +201 (moved to core) | `true` |
| `delegation/conversations.ts` -> `features/conversations/conversations.ts` (S5) | 753 | 635 | 267 | 143 | −492 (−77%) | `true` |
| `delegation/request-wait-kind.ts` -> `features/conversations/request-wait-kind.ts` (S5) | 764 | 646 | 255 | 131 | −515 (−80%) | `true` |
| `runs/task-rights.ts` | 954 | 836 | 977 | 853 | +17 | `true` |
| `task-cli/operations.ts` | 229 | 111 | 409 | 285 | +174 | `true` |
| `task-cli/cli.ts` | 228 | 110 | 360 | 236 | +126 | `true` |
| `task-cli/task-tools.ts` | — | — | 388 | 264 | new (S4) | `true` |
| `features/mcp/tools.ts` | 155 | 37 | 163 | 39 | +2 | `true` |
| `features/mcp/http.ts` | 152 | 34 | 159 | 35 | +1 | `true` |
| `ci-wait/tool-catalog.ts` | 723 | 605 | 745 | 621 | +16 | `true` |
| `ci-wait/controller.ts` | 559 | 441 | 576 | 452 | +11 | `true` |
| `server/runs-routes.ts` | 298 | 180 | 578 | 454 | +274 | `true` |
| `server/server.ts` | 305 | 187 | 316 | 192 | +5 | `true` |
| `features/jobs/command.ts` (folder floor) | 166 | 48 | 173 | 49 | +1 | `true` |

---

## Decisions

### 1. A task as an actor of the one task API

1. **Actor and transport (`core/task-actor-policy.ts`, `core/session-controller.ts`):**
   - `TaskActor = { kind: 'operator' } | { kind: 'task'; projectId: string; runId: string; generation: string }`.
   - Operator requests on the cockpit keep ADR 0046, ADR 0055, and `features/mcp/` bearer + `allowedProject` checks unchanged.
   - Task requests authenticate with the E5 core session credential (`core/session-credentials.ts`, 43-char `Bearer` token, WeakSet-branded `Caller`) on the core loopback listener (`core/session-transport.ts`, `127.0.0.1:0`, never exposed to `HSQ_REMOTE=1`). Both `serve-command.ts` and `headless-run.ts` start `CoreSessionController`, which mounts the same `/runs*` route family with `actor = { kind: 'task', ... }` bound to `caller.projectId` behind `withProjectAdmission`.
2. **One check for every operation (`core/task-actor-policy.ts` over `runs/task-rights.ts`):**
   - Every task-actor call verifies `caller.projectId === project.id`, readable non-`invalid` actor record, active status (`running`/`waiting`, except `cancel-wait`), and `!historyDeleting(actor)`. Absent, wrong-project, and unrelated targets return uniform `403 denied_scope`.
   - **Start (`POST /runs`):** requires `features/workers/` loaded (via sealed task-spawn gate; absent returns `403 denied_scope`). Server **always** sets `supervisorRunId: caller.runId`, flat-family `parentRunId: family.id`, and `spawnGrant: childSpawnGrant(actor)`; `.strict()` validation rejects client-supplied supervisor fields. Enforces `maySpawn(actor, kind)`, `!finishing(actor)`, `allowWorkers`, `spawnCapacityRefusal` (32 outstanding, 1,024 creations), secret redaction, `clientRequestId` + `requestHash` replay, `narrowGrants`, and pinned `execution-identity`. Extends `createRunInputSchema` with optional `workspace?: 'owned' | 'shared' | 'project'`, `baseline?: string` (default `'parent-head'` for task `owned`), and `context` (100,000 chars / 32 attachments / 8 MiB).
   - **Read (`GET /runs*`):** list returns only `inspectableReceipts` / `supervisedRunsOf`; single-task reads require `mayOperate(actor, target, 'inspect' | 'diff')` or `authorizeRetainedResult`. `GET /runs/:id/result` stays strictly read-only (E2); a direct supervisor calling `task_result` / `hsq task result` on a settled target also posts `POST /runs/:id/result/acknowledge` (idempotent, task-actor-only) to commit snapshot + `workerAcknowledgements`. Add `GET /runs/:id/summary?offset=&limit=` (`runs/task-summary.ts`).
   - **Send (`POST /runs/:id/messages`, `POST /runs/:id/continue`):** replaces E5's `POST /:workerId/answer` and legacy `/api/v1/delegation` `steer`/`worker resume` (`/api/v1/delegation` retires in S5; `hsq worker resume` re-wires over `/runs*` (P1 A)). `POST /runs/:id/messages` adds optional `askSeq` (supervisor answers open `pendingAsk` via E5 `answerPendingQuestion` even during Finish pending, `409 stale_question` on mismatch); otherwise requires `steer` + `!finishing(actor)` + live target. `POST /runs/:id/continue` (`resume: true`) requires `steer` + `!finishing(actor)` + `allowWorkers`, accepts same-runner `model`/`effort`, and bumps `executionRevision`.
   - **Wait (`POST /runs/wait`):** task actor targets pass `resolveTaskWaitScope` (all supervised with `wait` + `!finishing`, or all peers with `allowMessaging` + `features/conversations/` loaded). `'message'` in `for` is admitted only for task actors waiting on peers.
   - **Stop (`POST /runs/:id/cancel`):** requires `mayOperate(actor, target, 'stop')`.
   - **Remove (`DELETE /runs/:id`):** runs E4 `workspaces/task-removal.ts` and returns `taskRemoveResultSchema` (`{ id, state, removedWorktree, removedHistory, teardownWarning?, work?, remaining?, retryAt? }`). Operator defaults `discardWork: true`, `removedHistory: true`; task actor requires `destroy`, defaults `discardWork: false` (refusing unlanded work with `409` + `work`), records `workerAcknowledgements`, and keeps `removedHistory: false` (P5).
   - **Operator-only routes:** `finish`, `archive`, `archive-finished`, `notify`, `pr`, `git/*`, `open-in*`, and `PATCH /runs/:id` return `403 denied_scope` to task actors.
3. **`hsq task` inside a task:** whenever `HSQ_TASK_ID`/`CEZ_TASK_ID` or session env is set, `task-cli/cli.ts` binds strictly to `sessionEndpoint` + `Bearer` token (`core/session-http.ts`), rejects `--url`/`--repo` (exit `64`), never calls `discoverCockpit`, fails closed without a token (exit `2`), and removes `refuseAgentSend` so `hsq task send` acts as the task actor.

> Verification: `server/runs-routes.ts` mounts 48 routes, not 40. `CoreSessionController` must default-deny task actors on every non-allowlisted route (`read-all`, `read`, `unread`, `pin`, `auto-resume`, `permissions`, `queued-messages/*`, `remove-worktree`, `worker-destroy`, `run-summaries/archived`, and unscoped reads like `handoff`, `images`, `commits`, `commit/:sha*`, `file-link`, `artifacts*`, `files`, `relationships`; 2026-12-05, S2: `/runs/:id/changes` admitted under the per-target `diff` right; 2026-12-05, S2: `/runs/:id/history` admitted under the per-target `inspect` right; 2026-12-05, S5: `POST /runs/cancel-wait` admitted for cancelling waits registered on the calling task actor's own run under the `wait` right (another run's wait id -> `403 denied_scope`, core symmetric cancel for core `POST /runs/wait`, peer waits gated on `conversationsAvailable`), and `POST /discover` admitted for read-only host runner/model discovery with no run target and zero secret/credential/env output, gated behind `authorizeTaskSpawnReplay` so `features/workers/` absence fails `403 denied_scope` — both supporting P1's thin `hsq worker` CLI after `/api/v1/delegation` retires). Also: (a) `runs/task-rights.ts:44-49,121-130` reads `run.delegation` and E5 `encodeRunRow` notes non-`delegation` rows with `parent_run_id` hide from older schema-16 `visitRootSummaries`, so task-actor `POST /runs` still commits flat-family `delegation` + receipt beside `supervisorRunId` (`RUN_DATABASE_SCHEMA_VERSION = 16`); (b) `packages/web/src/api/client-runs.ts:501` and `run-header.tsx` read `deleteRunResponseSchema`, so S1 must keep `deleted: true` or update those callers in S1; (c) operator `DELETE /runs/:id` keeps `removalRefusal` (`server/run-checkout.ts:170-180`) unless S1 routes worker deletion through verified removal.

### 2. One vocabulary (`hsq task`, `hsq worker`, `hsq message`)

- **Primary vocabulary:** `start`, `wait`, `status`, `log`, `diff`, `result`, `send`, `stop`, `remove`, `list` (plus operator-only `finish`, `archive`, `unarchive`, `notify`, `open`; `POST /runs/archive-finished` stays an operator-only HTTP route). Launch prompts teach `task_*` MCP tools first and `hsq task` for shell commands.
- **`hsq worker` (P1):** leaves `built-in-cli-commands.ts`. Under P1 Option A (decided), `features/workers/` registers a thin `hsq worker` CLI over `/runs*` (zero `DelegationService`); when `features/workers/` is absent, `hsq worker` exits `1` with `unknown command: worker`.
- **`hsq message`:** leaves `built-in-cli-commands.ts` and registers solely through `features/conversations/index.ts`; when absent, `hsq message` exits `1` with `unknown command: message`.

### 3. One `task_*` MCP tool surface and `cezar_*` to `squawk_*` rename

1. **Shared `task_*` catalog (`task-cli/task-tools.ts`):**
   - Outside MCP (`features/mcp/tools.ts`): exposes `project_list` + 12 `task_*` tools (existing 11 + `task_remove`), requiring explicit `project`, acting as `{ kind: 'operator' }`.
   - Inside-Squawk sessions (`CiToolController` / `squawk-tools.ts`): exposes the task-actor subset (`task_wait`, `task_status`, `task_log`, `task_diff`, `task_result`, `task_send`, `task_stop`, `task_remove`, `task_list`, plus `task_start` registered only by `features/workers/` (by `delegation/` from S4 until S5)). Omits `project` (bound from capability), omits `project_list`/`task_finish`/`task_archive`, and advertises no `task_*` tool when the session has no credential.
   - `task_start`, `task_wait`, `task_result`, and `task_remove` return identical contract shapes on both surfaces (outside MCP adds top-level `project`).
2. **`task_wait`: the caller's credential decides whether it parks (owner, 2026-12-02; P2 revised 2026-12-03):**
   - `task_wait` has no `park` input. The server reads the actor from the credential (Decision 1), so no caller states it and no caller can fake it.
   - Every call first holds `POST /runs/wait` for a short bound (`holdSeconds <= 25`). If the targets match within the hold, it returns `{ done: true, for, mode, runs }` inline on every surface.
   - **Task actor** (session credential, through `task_wait` or `hsq task wait`): when the hold ends unmatched, the server registers a parked task wait (`registerTaskWait`, `via: 'task_wait'`, `timeoutSeconds` 1–7,200 s, default 600 s) in the same call and returns `{ done: false, parked: true, waitId, deadline }`. The tool text tells the agent to end its turn; Squawk wakes it when the wait resolves or its deadline passes. A repeat call with the same targets returns the open wait (`deduplicated`), so a retry never stacks waits.
   - **Operator or outside MCP client** (`hsq task wait` outside a task, `POST /api/v1/mcp`, `hsq mcp`): Squawk cannot wake that session, so it never parks. When the hold ends unmatched it returns `{ done: false, timedOut: true, ... }` ("not yet, call again"). `hsq task wait` outside a task keeps re-holding until its own `--timeout`.
   - A task that only wants the current state calls `task_status`; it never parks.
   - Set per-tool `timeoutMs` (`35_000` ms) on the `task_wait` tool definition (honored by `ci-wait/tool-registry.ts:59` and `ci-wait/client.ts:97`; `ci-wait/controller.ts:103` `server.requestTimeout = 15_000` bounds request receipt only and does not cap response duration).
3. **`cezar_*` -> `squawk_*` rename:**
   - Rename all 9 tools: `squawk_wait`, `squawk_ask`, `squawk_cancel_wait`, `squawk_done`, `squawk_preview_serve`, `squawk_preview_stop`, `squawk_schedule_task`, `squawk_scheduled_tasks`, `squawk_automation`.
   - `squawk_wait` drops `kind: 'task'` in S4 (same slice that adds session `task_wait`), keeping `pr`, `timer`, `process`, plugin wait kinds, and `request` (only when `features/conversations/` loads).
   - Session MCP server name becomes `'squawk-session'` / `squawk_<32hex>` (Antigravity keeps `'squawk'` and legacy `mcp_cezar_ci_<32hex>_` stripping).
   - **No runtime alias:** calling `cezar_*` returns `unknown_tool` (`404` `{ code: 'unknown_tool', message: 'Unknown tool' }` on IPC at `ci-wait/controller.ts:187`; `{ isError: true, content: [{ type: 'text', text: 'Unknown tool' }] }` on session MCP at `ci-wait/mcp.ts:18`).
   - **Saved runs & transcripts:** `waitViaSchema` retains `'cezar_wait'`, `'cezar_wait_for_ci'`, and `'cezar_ask'` on read. Under **P3 Option A (decided)**, `runs/task-wait-codec.ts` maps `'squawk_wait'`/`'task_wait'` -> `'cezar_wait'` and `'squawk_ask'` -> `'cezar_ask'` across all wait kinds at the schema-16 store boundary. Saved `.events.ndjson` transcripts stay readable unchanged. Update all 364 repo readers via `node scripts/readers.mjs`, including `packages/web/src/routes/task-thread/preview/server-card.tsx:78`.

> Verification: (a) `ci-wait/controller.ts:119` sets `capability.env = { ...process.env }` with no per-session env; `launchPreamble` (`session-events.ts:96-100`) runs `launchParts` before `provisionCiSession`, so S4 must pass credential env into `CiToolController.provision` and gate `task_*` `enabled(env)` so `GET /api/v1/tools` matches `squawkToolNames(spec.env)` on the 4 runners calling it (`antigravity`, `claude`, `omp`, `pi`); (b) `ci-wait/tool-catalog.ts:24,64`, `ci-wait/errors.ts:211`, and `workflows/turn-end.ts:75` hardcode `"request"` and must derive it from `registeredWaitKinds()`; (c) calling a removed `cezar_*` tool returns `404 unknown_tool` on IPC (`controller.ts:187`), plain-text `isError: true` (`'Unknown tool'`) on `mcp.ts:18`, or runner unknown-tool error on Pi/OMP; pre-restart sessions lose their IPC socket (`monitorCiOwner`) and recover with the new catalog.

### 4. Two bundled features: `features/workers/` and `features/conversations/`

Per **P4** (decided: two folders):

- **Absorbed into core before splitting (19 non-core `src/` + 6 `scripts/` + 29 post-E5 testkits):**
  - Move `delegationFailure` into existing `core/delegation-error.ts`; add `core/{session-http,session-controller}.ts`, `runs/{task-capacity,task-summary}.ts`, extend `runs/task-executions.ts` (absorb `.identity.json`/`workerDeletionEvidence`/`process-liveness.ts`; retire `runs/worker-executions-registry.ts`), and add `workspaces/{family-branch-cleanup,task-cleanup}.ts`.
  - Two narrow plugin seams (roadmap rule 1): (a) sealed task-spawn gate checked by `POST /runs` for task actors (added in S1; registered by `delegation/` until S5, then by `features/workers/`; absent -> `403 denied_scope`); (b) sealed Activity request reader in `activity/requests.ts` (registered by `features/conversations/`; absent -> empty `requests: []`).
- **`features/workers/` (`feature:workers`):** `index.ts`, launch part (`order: 20`), spawn context/attachment/shared-workspace helpers (`context.ts`, `shared-workspace.ts`, `workspace-kinds.ts`), session `task_start` tool + task-spawn gate, optional thin `hsq worker` CLI over `/runs*` (P1), capability `workers`, and feature-local testkits. Registers solely through `SquawkPluginApi`.
- **`features/conversations/` (`feature:conversations`):** `index.ts`, `conversations.ts`, `conversation-send.ts`, `questions.ts`, `task-discovery.ts`, `conversation-reconciler.ts` (E5 S7), `completion-obligations.ts` (`conversations:open-requests`, E5 S4), `request-wait-kind.ts` (`kind: 'request'`), `routes.ts` (`/api/v1/conversations/*` on `CoreSessionController`), `cli.ts` (`hsq message`), launch part (`order: 25`), Activity request reader, capability `conversations`, and feature-local testkits. Registers solely through `SquawkPluginApi`.
- **Cockpit gating (`packages/web`):** `lib/capabilities.ts` adds `workersAvailability` and `conversationsAvailability`. `task-access-controls.tsx`, `new-task-sections.tsx`, `automations/editor.tsx`, and `run-header.tsx` hide each switch when its capability is absent and hide the fieldset when both are absent. Saved switch values stay intact on disk.
- **Baselines and `layers.json`:** `layer-import.baseline.json` holds `0` `delegation/`/`worker-scope/` entries after E5 (`17` non-worker entries remain; E6 removes `0` and adds `0`). `layers.json` replaces `"feature:workers": ["delegation/"]` with `"feature:workers": ["features/workers/"]` and adds `"feature:conversations": ["features/conversations/"]`. `cez/bundled-feature-import` passes with `0` findings. Update `lint/owner-policies.ts:256-257`, `workflows/wait-kind-ids.ts:23-25`, `lint/server-one-shot-reads.baseline.json:235`, and moved pins (`node scripts/readers.mjs --moved`). `check:pack` verifies both `dist/features/*/index.js` entries.

> Verification: (a) `lint/run.ts:35` (`LINT_PATHS = ['packages']`) runs `cez/bundled-feature-import` on `packages/cezar/scripts/` too, so S5 must update the 6 scripts importing `delegation/` plus `.ai/scripts/probe-questions.ts:3`, alongside the 19 non-core `src/` importers (`autosave-{cleanup,holders}.ts`, `index.ts`, `serve-{boot,stop}.ts` were omitted from 14) and remaining shared testkits; (b) the new sealed seams bring `boot.ts` from 14 registries (post-E5) to 17 (or 16 if session routes extend `http-route-registry.ts`); (c) `absent-workers-conversations-features.test.ts` proves `unknown command: worker`/`message` via `cli-dispatch.ts` `main(...)` after `bootRuntime({ bundledFeaturesDir: emptyFeatures, pluginsDir: emptyHost })` (matching `absent-automations-feature.test.ts:66-85`); (d) `run-header.tsx:820` gates `TaskAccessItems` on `run.delegation?.role === 'worker'` and should also check `run.supervisorRunId !== undefined` in S6.

### 5. ADR 0078 and ADR 0058 amendment

Write `docs/adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md` (next after `0077`) recording: (1) the seven core primitives and top-level `supervisorRunId` (E1–E6); (2) one `TaskActor` model and `/runs*` API across cockpit, CLI, MCP, and tasks; (3) one `task_*` MCP surface (`task_wait` bounded + Squawk-only `park`) and `cezar_*` -> `squawk_*`; (4) `features/workers/` and `features/conversations/` as two bundled plugins with zero outside imports.

Amend [ADR 0058](../../docs/adr/0058-task-workers.md): supersede the separate `/api/v1/delegation` worker stack and ledger-routed worker questions; state that `allowWorkers` and `allowMessaging` require their bundled features (hidden when absent); keep flat families, data-driven `spawnGrant`, default-on switches, worker survival across parent failure, and cooperative supervision.

> Verification: `0077` is the highest ADR at `6c36ddb74`, so `0078` is next. ADR 0058 (`docs/adr/0058-task-workers.md:43-60`) also records shared workspaces and verified destroy, which stay valid.

---

## Product decisions

Recorded on 2026-12-03. The owner accepted Option A for P1, P3, P4, P5 and P6, and revised P2.

- **P1 — `hsq worker` command: thin feature CLI vs retirement**
  - **Decision (owner, 2026-12-03):** **Option A.**
  - **Option A:** Register a thin `hsq worker` CLI in `features/workers/` over `/runs*` (zero `DelegationService`), while prompts teach `task_*` MCP tools and `hsq task` first. Absent `features/workers/` -> `unknown command: worker`.
  - **Option B:** Retire `hsq worker` completely even with `features/workers/` loaded.
  - **Reason:** Matches the master spec's partial decision and epic acceptance ("with both feature folders absent, `hsq worker` fails with `unknown command: worker`") while keeping shell-oriented skills working over one backend.

- **P2 — Who decides whether `task_wait` parks (owner, 2026-12-03): the credential.**
  - **Decision:** `task_wait` has no `park` input. Every call holds briefly and returns a match inline. When the hold ends unmatched, a task actor (session credential) parks and is woken by Squawk; an operator or outside MCP client gets "not yet, call again".
  - **Why not an explicit `park: true` (draft Option A):** every Squawk task prompt would have to teach the flag, a task that forgets it polls, and an outside client could send a flag that it cannot honor.
  - **Why not default `park: true` in sessions (draft Option B):** the same input would mean different things on different surfaces, and short waits that match within seconds would still cost a turn.

- **P3 — On-disk `waitViaSchema` encoding for `'squawk_wait'`, `'squawk_ask'`, `'task_wait'`**
  - **Decision (owner, 2026-12-03):** **Option A.**
  - **Option A:** Keep `RUN_DATABASE_SCHEMA_VERSION = 16` and map new `via` values to `'cezar_wait'`/`'cezar_ask'` at the `runs/task-wait-codec.ts` store boundary (matching E3), reading both forms in memory (**Extends**).
  - **Option B:** Write new `via` values directly to `runs.db` (keeping `'cezar_*'` readable) as a schema-16 **One-way door** or with a bump to schema `17` (also retiring E3's `worker`/`peer` codec).
  - **Reason:** `waitRegistrations` is not per-entry salvaged in `runs/run-decode.ts:95-102`; Option A keeps all E6 slices downgrade-safe on schema 16.
  > Verification: `runs/task-wait-codec.ts:22-28,382-421` encodes/decodes only `task`/`request` waits today; Option A must also map `via` on `pr`, `timer`, `process`, `human`, and `plugin` in `waits`, `lastWaits`, and `waitRegistrations[].wait`, and readers must keep accepting `'cezar_wait'`/`'cezar_ask'` after restart unless `taskWaitExtras` stores `via`. `RUN_DATABASE_SCHEMA_VERSION` stays `16` (`runs/run-database-version.ts:6`).

- **P4 — Bundled feature split: two folders vs one**
  - **Decision (owner, 2026-12-03):** **Option A.**
  - **Option A:** Two bundled feature folders: `features/workers/` and `features/conversations/`, each with its own capability and cockpit switch.
  - **Option B:** One bundled feature folder (`features/workers/`) holding both.
  - **Reason:** Matches Master Decision 8, epic hearsay-tools/squawk#4589 acceptance, and ADR 0058's two independent switches.

- **P5 — `task_remove` / `hsq task remove` history deletion for operators vs task actors**
  - **Decision (owner, 2026-12-03):** **Option A.**
  - **Option A:** One `task_remove` / `hsq task remove <id> [--discard-work]` returning one `TaskRemoveResult`. Operator defaults `discardWork: true`, deletes worktree and history (`removedHistory: true`). Task actor defaults `discardWork: false`, removes worktree, acknowledges `workerAcknowledgements`, and retains result + family receipt (`removedHistory: false`).
  - **Option B:** Delete the run row (`removedHistory: true`) for task actors too, keeping only the retained result snapshot under the family root.
  - **Option C:** Default both actors to workspace-only removal (`removedHistory: false`) and require `--delete-history` for operators.
  - **Reason:** Preserves E4 D1 for operators and ADR 0058's human-controlled history deletion for supervised tasks under one unified operation and result shape.

- **P6 — Cockpit "Workers" label (deferred from hearsay-tools/squawk#4713)**
  - **Decision (owner, 2026-12-03):** **Option A.**
  - **Option A:** Keep "Workers" ("Workers", "Allow Squawk workers") in the cockpit UI while APIs and MCP tools use `task_*` and `supervisorRunId`.
  - **Option B:** Rename cockpit labels to "Supervised tasks" (or "Subtasks") in S6.
  - **Reason:** Matches `features/workers/`, ADR 0058, and `docs/workers.md`, and avoids touching `run-relationships.tsx` and `activity-tab.tsx` while hearsay-tools/squawk#4713 is in flight.

---

## Case tables

### 1. Both ends (task acting on a task, outside MCP client, and operator)

#### 1a. Target task state

| Target state | Start / replay (`POST /runs`, `task_start`) | Wait (`POST /runs/wait`, `task_wait`) | Read (`status`, `result`, `diff`, `log`) | Send (`messages`, `continue`, `task_send`) | Remove (`DELETE /runs/:id`, `task_remove`) |
| --- | --- | --- | --- | --- | --- |
| **queued** | Same `requestId` + hash returns existing task (`200`, `created: false`); mismatch returns `400`/`409`. | Pending for `settled`/`attention`. Bounded holds; parked parks caller. | Returns `queued` + partial `TaskResult` (`settled: false`). Task actor needs `inspect`. | Queues input (`queued`). Task actor needs `steer` + `!finishing`. | Cancels queued run; unmaterialized `owned` skips Git removal. Operator deletes row (`removedHistory: true`); task actor completes cleanup (`removedHistory: false`). |
| **running** | Replay returns existing task (`200`). | Pending for `settled`; matches `attention` on bucket `permission`/`error`/`waiting` (`ATTENTION_RANK <= waiting`). | Live status, log, diff, partial `TaskResult`. Never writes `workerAcknowledgements`. | Delivers live (`delivered`). Task actor needs `steer` + `!finishing` (or `supervisorIdOf` for open ask). | Operator refuses active run (`409`). Task actor stops, runs teardown + scope stop, captures E2 result, removes worktree (refuses unlanded work unless `discardWork: true`). |
| **waiting** | Replay returns existing task (`200`). | Pending for `settled`; matches `attention` on bucket `waiting`/`error`/`permission` (not `monitoring` in `running` or `waiting-on-workers` in `none`). | Status (with `question`/`questionContext`), diff, partial `TaskResult`. | Open `pendingAsk`: answers via `answerPendingQuestion` (`askSeq` bound; allowed for supervisor during Finish pending and for operator/MCP). Else delivers/wakes or continues. | Same as **running**. |
| **Finish pending** (target root has `finishRequestedAt`) | Replay returns existing task; target cannot start children (`409`). | Matches `settled` only after target settles and `isTaskExecutionEnded`. | Allowed (`inspect`/operator). | Task-actor steer refused (`409`); answering open `pendingAsk` (`askSeq`) stays allowed so Finish clears the done gate. | Task actor destroy allowed; operator `DELETE` requires inactive target (`409`). |
| **stopping** | Replay returns existing task (`200`). | Pending for `settled` until `run.execution-ended`. | Allowed; `stopping: true`, partial result. | Refused (`409 incompatible_state`) on every surface. | Operator refuses (`409`); task actor waits up to 30 s for termination + scope stop, returning `409 incomplete` if unproven. |
| **review** | Replay returns existing task (`200`). | Matches `settled` (once `isTaskExecutionEnded`) and `attention` (bucket `waiting`, label `needs-review`). | Settled `TaskResult`. Direct supervisor `task_result` posts `/result/acknowledge` (`workerAcknowledgements`); operator/MCP read does not. | Without `resume: true`: `not-delivered` (`session closed`). With `resume: true`: `POST /runs/:id/continue` (task actor needs `allowWorkers` + `!finishing`, optional `model`/`effort` on same runner; bumps `executionRevision`). | Operator deletes worktree + history (`discardWork: true` default; `removalRefusal` still guards un-destroyed workers and roots with children). Task actor checks unlanded work (refuses unless `discardWork: true`), runs teardown + scope stop, captures result, removes worktree, writes `workerAcknowledgements`. |
| **done** | Replay returns existing task (`200`). | Matches `settled` (once `isTaskExecutionEnded`) and `attention`. | Same as **review**. | Same as **review**. | Same as **review**. |
| **failed** | Replay returns existing task (`200`). | Matches `settled` (once `isTaskExecutionEnded`) and `attention` (`error`). | Same as **review** (summary falls back to failure text). | Same as **review** (fresh session if none recorded). | Same as **review**. |
| **cancelled** | Replay returns existing task (`200`). | Matches `settled` (once `isTaskExecutionEnded`) and `attention`. | Same as **review**. | Same as **review** (refuses if destroyed). | Same as **review** (already-destroyed returns idempotent `complete`). |
| **deleted** | Task actor replay of deleted receipt returns `403 denied_scope`; operator starts fresh. | Matches `reason: 'deleted'` (`status: 'missing'`) unless unreadable. | Operator/MCP: `404`. Task actor with retained receipt (`authorizeRetainedResult`): `task_result` returns `source: 'stored'`; other reads `403`. | Operator/MCP: `404`. Task actor: `403 denied_scope`. | Operator/MCP: `404`. Task actor: `403 denied_scope`. |
| **history deletion pending** | Refused (`409`). | Resolves only from retained settled evidence. | Task actor reads retained result if `canDeleteRun` holds; operator sees `409`/status. | Refused (`409 incompatible_state`). | Refused (`409 incompatible_state`) until history deletion completes. |
| **restart** | Accepted `clientRequestId`/`requestId` replays from `runs.db`. | Parked waits recover from `runs.db`; HTTP `POST /runs/wait` gets `503`/disconnect and client retries (`500 ms -> 1 s -> 2 s`). | Stored `runs/<id>-results/` survives restart. | Queued inputs and continuations recover via `RunRecovery`. | Pending `workspaceRemoval`/`delegation.destroy` converges via recovery + `DESTROY_BACKOFF`. |
| **other process owns it** | Replay returns existing row; new start creates its own family. | `POST /runs/wait` arms one 5 s cold-recheck timer (E3); lagging marker stays pending while `foreign`. | `GET /runs/:id/result` stays read-only (`isActive: true`). Acknowledgement write refuses (`409`). | Refused (`409 RunWriteRefusedError`). | Refused (`409` / `incomplete`); never signals foreign PIDs or deletes files. |
| **unreadable record** | Fails closed (`409`). | Stays `pending` (`status: 'unreadable'`); never resolves as `deleted`. | Operator/MCP: `409 UNREADABLE_RUN_ERROR`. Task actor: `403 denied_scope`. | Refused (`409` operator / `403` task actor). | Refused (`409` operator / `403` task actor); worktree and row untouched. |

#### 1b. Acting end state

| Acting end state | Start (`POST /runs`, `task_start`) | Wait (`POST /runs/wait`, `task_wait`) | Read (`status`, `result`, `diff`, `list`) | Send (`messages`, `continue`, `task_send`) | Remove (`DELETE /runs/:id`, `task_remove`) |
| --- | --- | --- | --- | --- | --- |
| **Task: queued** | Impossible: no session credential exists before launch (`401`). | Impossible (`401`). | Impossible (`401`). | Impossible (`401`). | Impossible (`401`). |
| **Task: running** | Allowed iff `features/workers/` loaded, `maySpawn(actor, kind)`, `allowWorkers` on, capacity free; sets `supervisorRunId: caller.runId`. | Allowed for supervised (`wait`) or peer (`features/conversations/` + `allowMessaging`). Short hold, then parks when unmatched. | Allowed for `inspect`/`diff` and retained family results; direct supervisor acknowledges settled result. | Allowed for `steer` (`resume` needs `allowWorkers`); answering open ask uses `askSeq`. | Allowed for `destroy`; refuses unlanded work unless `discardWork: true`; retains result. |
| **Task: waiting** | Allowed while session credential is live; `401` once idle close revokes credential. | Same as **running** while live; `401` if idle-closed. | Same as **running** while live; `401` if idle-closed. | Same as **running** while live; `401` if idle-closed. | Same as **running** while live; `401` if idle-closed. |
| **Task: Finish pending** | Refused (`409 Parent finish is pending`). | Refused (`409 Parent finish is pending`). | Allowed (`inspect` stays open to collect before Finish). | Steer/`resume` refused (`409`); answering supervised `pendingAsk` (`askSeq`) stays allowed. | Allowed (`destroy` stays open before Finish). |
| **Task: stopping** | Credential revoked (`401`); racing call refused (`409`). | Refused (`401`/`409`). | Refused (`401`/`409`). | Refused (`401`/`409`). | Refused (`401`/`409`). |
| **Task: review** | Credential revoked at terminal transition (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). |
| **Task: done** | Credential revoked (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). |
| **Task: failed** | Credential revoked (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). |
| **Task: cancelled** | Credential revoked (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). |
| **Task: deleted** | Credential revoked (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). | Refused (`401`). |
| **Task: history deletion pending** | Refused (`409 Parent history deletion is pending`). | Refused (`409`). | Refused (`409`). | Refused (`409`). | Refused (`409`). |
| **Task: restart** | Pre-restart in-memory tokens are gone (`401`); resumed session gets a fresh token from `core:session-credential`. | Fresh token re-attaches; parked waits survive in `runs.db`. | Fresh token reads supervised tasks and retained results. | Fresh token sends/answers normally. | Fresh token retries incomplete removals. |
| **Task: other process owns it** | Impossible for this process's token; store mutation fails `409 RunWriteRefusedError`. | Refused (`409`). | Read-only reads pass; acknowledgement write fails `409`. | Refused (`409`). | Refused (`409`). |
| **Task: unreadable record** | Refused (`403 denied_scope`). | Refused (`403`). | Refused (`403`). | Refused (`403`). | Refused (`403`). |
| **Outside MCP client** | Valid token + allowed project: starts top-level task (`supervisorRunId` absent), even with `features/workers/` absent. Wrong project -> `forbidden`; bad/missing HTTP token -> `401`/`404`. | Bounded `POST /runs/wait` with 15 s heartbeats (`for`: `attention`/`settled`). Never parks; returns `timedOut` after the hold. | Reads any task in allowed project (`GET /runs/:id/result` read-only; never clears supervisor done gate). | Sends human input, answers pending ask, or resumes (`resume: true`). | Calls `DELETE /runs/:id` (`discardWork: true` default); returns `TaskRemoveResult` (`removedHistory: true`). |
| **Operator (cockpit / host `hsq task`)** | Starts top-level task (`supervisorRunId` absent) behind ADR 0046 / ADR 0055, even with `features/workers/` absent. | Bounded `POST /runs/wait` (`hsq task wait`, `start --wait`). | Reads any task; cockpit renders live or stored diff. | Sends human input, answers pending ask, or resumes (`--resume`). | Calls `DELETE /runs/:id` (`hsq task remove`, cockpit Delete) with `discardWork: true` default and `teardownWarning` toast. |

### 2. Removed rule text

> Close-out note (2026-12-06, S7 PR hearsay-tools/squawk#4993): `docs/areas/*.md` and `docs/sdlc/regression-proof.md` were deleted on `main` in hearsay-tools/squawk#4917 (which also pruned `AGENTS.md` and `AGENT_PROTOCOL.md`), so those rows are superseded by deletion rather than moved to updated `docs/areas/` files. All surviving live docs (`docs/adr/0058-task-workers.md`, `docs/workers.md`, `docs/waits.md`, `docs/plugins.md`, `docs/configuration.md`, `docs/runners/antigravity-wire.md`, `docs/sdlc/{ci,friction}.md`, `.ai/skills/**`, and the specs/roadmap) were updated across S3–S7.

| Document and paragraph | Disposition |
| --- | --- |
| `docs/adr/0058-task-workers.md:3-28` (private `/api/v1/delegation` worker stack and `cez worker`/`cez message` as the sole task-supervision API) | **Moved to** `docs/adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md` (amending ADR 0058; flat family, grants-as-data, and default-on switches stay in ADR 0058). |
| `docs/areas/cli.md:239-241` ("`hsq task send` is human input... It refuses inside a task (`HSQ_TASK_ID` is set)...") | **Dropped because** `hsq task` inside a task now authenticates as a task actor through the core session credential (`core/task-actor-policy.ts`). |
| `docs/areas/cli.md:113-116,209-219,251-252,340,462-466` (references to `cezar_wait`, `cezar_ask`, `cezar_schedule_task`, `cezar_scheduled_tasks`, and `cezar_wait` `kind: "task"`) | **Moved to** updated `docs/areas/cli.md` naming `squawk_wait`, `squawk_ask`, `squawk_schedule_task`, `squawk_scheduled_tasks`, and `task_wait`. |
| `docs/areas/http-api.md:142-144` ("matching agent `cezar_wait` `kind: 'task'` semantics") | **Moved to** updated `docs/areas/http-api.md` naming `task_wait` and `matchTaskWait`. |
| `docs/areas/workflows.md:21` ("`request` in `delegation/request-wait-kind.ts`, and `cezar_wait` builds `flatWaitInputSchema()`") | **Moved to** updated `docs/areas/workflows.md` naming `features/conversations/request-wait-kind.ts`, `squawk_wait`, and `task_wait`. |
| `docs/areas/automations.md:11,15,28,30` (references to `cezar_schedule_task`, `cezar_automation`, `cezar_scheduled_tasks`, and `cezar_ask`) | **Moved to** updated `docs/areas/automations.md` naming `squawk_schedule_task`, `squawk_automation`, `squawk_scheduled_tasks`, and `squawk_ask`. |
| `docs/areas/runners.md:480,575,584` (references to `cezar_ask`, `cezar_done`, `cezar_wait`) | **Moved to** updated `docs/areas/runners.md` naming `squawk_ask`, `squawk_done`, `squawk_wait`. |
| `docs/areas/web-ui.md:37` ("a `cezar_ask` wait before its turn end") | **Moved to** updated `docs/areas/web-ui.md` naming `squawk_ask`. |
| `AGENTS.md:88` ("Pending asks (`cezar_ask`, the ask card, a new field on the ask)") | **Moved to** updated `AGENTS.md` naming `squawk_ask` (`CLAUDE.md` symlinks `AGENTS.md`). |
| `AGENT_PROTOCOL.md:147,446-453,494-498` (references to `cezar_automation`, `cezar_ask`, `cezar_done`) | **Moved to** updated `AGENT_PROTOCOL.md` naming `squawk_automation`, `squawk_ask`, `squawk_done`. |
| `docs/waits.md:3,27,60-76,84,126,137-138` (rules naming `cezar_wait` with `kind: "task"`, `cezar_ask`, `cezar_done`, `cezar_cancel_wait`) | **Moved to** updated `docs/waits.md` naming `squawk_wait` (non-task waits), `task_wait`, `squawk_ask`, `squawk_cancel_wait`, and `squawk_done`. |
| `docs/workers.md:1-48,113,115,130,153` (rules describing `hsq worker` as the sole API on `/api/v1/delegation`, `cezar_wait`, and ledger-routed worker questions) | **Moved to** updated `docs/workers.md` describing the unified `task_*`/`hsq task` surface, `task_wait`, bundled `features/workers/` and `features/conversations/`, and optional thin `hsq worker` (P1). |
| `docs/{plugins.md:116,configuration.md:189}`, `docs/sdlc/{ci.md:1576,friction.md:145,370,regression-proof.md:142}` (references to `cezar_wait`, `cezar_ask`, `cezar_preview_serve`) | **Moved to** the same docs updated to `squawk_wait`, `squawk_ask`, and `squawk_preview_serve`. |
| `.ai/skills/{auto-merge/SKILL.md:101,land-pr/SKILL.md:94,campaign/SKILL.md:72,189,campaign/references/{epic-mode.md:11,16-17,110,feature-delivery.md:65,130,cleanup-worker-brief.md:79,142,194}}` (`cezar_ask`, `cezar_done`, `cezar_wait`) | **Moved to** the same skill files updated to `squawk_ask`, `squawk_done`, `squawk_wait`, and `task_wait` (`.agents/skills/*` are symlinks to `.ai/skills/*`). |
| `.ai/specs/2026-11-30-task-supervision-primitives.md:2` (`Status: active`, open E6 decisions) | **Dropped because** E6 completes the track; status updates to `Status: done` in S7 with ADR 0078 linked. |
| `.ai/specs/2026-11-18-plugin-core-roadmap.md` ("Track: task supervision" active wording) | **Moved to** the completed Track: task supervision summary with E6 Rule-5 counts and ADR 0078 in S7. |

---

## Plan

**Start gate:** E6 starts after **E5** (hearsay-tools/squawk#4774) merges.

Seven sequential slices. Writers follow the readers and routes that handle them: S1 lands unified `/runs*` task-actor routes beside legacy `/api/v1/delegation`; S2 switches `hsq task` and adds `remove`; S3 renames `cezar_*` -> `squawk_*` while keeping `kind: 'task'` on `squawk_wait`; S4 lands shared session `task_*` tools (with `task_wait`) and drops `kind: 'task'` from `squawk_wait`; S5 packages `features/workers/` and `features/conversations/` and deletes `delegation/`; S6 gates cockpit toggles; S7 writes ADR 0078, runs live acceptance, records Rule-5 counts, and closes hearsay-tools/squawk#4589.

### Reversibility summary

| Slice | Size | Tier | Breaking | Rollback |
| --- | --- | --- | --- | --- |
| S1 (Task actor policy, `CoreSessionController`, `/runs*` task-actor routes & `remove`) | Large | **Extends** | No | `git revert`; additive routes/fields, schema `16`. |
| S2 (`hsq task` session-credential binding + `remove`, MCP `task_remove`) | Medium | **Extends** | **Yes** (`!`) | `git revert`; CLI/MCP surface only. |
| S3 (`cezar_*` -> `squawk_*` rename & reader sweep) | Large | **Extends** (P3 A) | **Yes** (`!`) | `git revert` under P3 Option A (schema-16 boundary codec). |
| S4 (Unified `task_*` MCP surface, `task_wait` parks task actors, drop `kind: 'task'` from `squawk_wait`) | Large | **Extends** | **Yes** (`!`) | `git revert`; in-memory tool registration only. |
| S5 (Bundled `features/workers/` and `features/conversations/`, delete `delegation/`) | Large | **Extends** | **Yes** (`!`) | `git revert`; no disk format change, saved `delegation` rows keep opening. |
| S6 (Cockpit capability gating + absent-feature browser E2E) | Small-medium | **Extends** | No | `git revert`; additive capability checks in `packages/web`. |
| S7 (ADR 0078, ADR 0058 amendment, live acceptance, Rule-5 counts, docs) | Small | **Internal** | No | `git revert`; docs and ADR only. |

### S1 (hearsay-tools/squawk#4805) — Unified task actor policy, `CoreSessionController`, and `/runs*` task-actor routes

- **Tier:** **Extends** · **Breaking:** No · **Size:** Large.
- **What:** Implement Decisions §1.1–§1.2 and §4 core extractions (`core/{task-actor-policy,session-http,session-controller}.ts`, `delegationFailure` into `core/delegation-error.ts`, `runs/{task-capacity,task-summary}.ts`, extend `runs/task-executions.ts` and retire `runs/worker-executions-registry.ts`, `workspaces/{family-branch-cleanup,task-cleanup}.ts`). Extend `packages/contract/src/runs.ts` (`workspace`, `baseline`, `context`, `askSeq`, continue `model`/`effort`, `taskRemoveResultSchema`/`deleteRunResponseSchema`) and `server/runs-routes.ts` (default-deny `TaskActor` allowlist, `/result/acknowledge`, `/summary`, unified `DELETE /runs/:id`, `worker-destroy` over `task-cleanup.ts`). Update `packages/web/src/api/client-runs.ts` if `deleteRunResponseSchema` changes. Mount `/runs*` on `CoreSessionController` in `serve-{boot,command,stop}.ts`, `index.ts`, and `headless-run.ts` beside `/api/v1/delegation` until S5. Add the sealed task-spawn gate (`core/task-spawn-registry.ts`) and its `SquawkPluginApi` seam here, so `POST /runs` checks it from S1 on. Until S5, `delegation/` registers the gate (the same switches that allow `hsq worker spawn` today), so a task can start a supervised task through S1 to S4; S5 moves that registration into `features/workers/` unchanged.
- **Files:** `packages/contract/src/{runs.ts,task-result.ts,task-wait.ts}`; `core/{task-actor-policy.ts,session-http.ts,session-controller.ts,delegation-error.ts,task-spawn-registry.ts}`; `plugin/{api,index}.ts`; `boot.ts`; `delegation/provision.ts` (interim gate registration); `runs/{task-capacity.ts,task-summary.ts,task-executions.ts,ports.ts,store.ts}` (delete `runs/worker-executions-registry.ts`); `workspaces/{family-branch-cleanup.ts,task-cleanup.ts}`; `autosave-{cleanup,holders}.ts`; `built-in-run-slots.ts`; `server/{runs-routes.ts,project-run-files.ts,run-relationships.ts,repo-branch-sweep.ts,project-context.ts,server.ts}`; `index.ts`; `serve-{boot,command,stop}.ts`; `headless-run.ts`; `discovery/cli.ts`; `packages/web/src/api/client-runs.ts` (if `DELETE /runs/:id` response changes).
- **Tests:** Both-ends `TaskActor` matrix on `/runs*` (start sets `supervisorRunId`, rejects forged `supervisorRunId`, refuses when spawn gate absent, starts a supervised task when `delegation/` registers the gate, scoped reads/waits/sends/stops/removes, `/result/acknowledge`, `/summary`, operator-only `403`, headless listener); `server/contract-parity.runs.test.ts`; `server/delegation-cleanup.test.ts`.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
squeal run tests packages/cezar/src/core/task-actor-policy.test.ts packages/cezar/src/server/contract-parity.runs.test.ts packages/cezar/src/server/delegation-cleanup.test.ts --wait 60000
```

### S2 (hearsay-tools/squawk#4806) — Unified `hsq task` CLI (`remove`, session-credential binding) and MCP `task_remove`

- **Tier:** **Extends** · **Breaking:** **Yes** (`!` in PR title; `CHANGELOG.md`). Inside a task, `hsq task` binds strictly to the session credential and refuses `--url`/`--repo`; `hsq task send` works as the task actor instead of refusing unconditionally.
- **What:** Add `removeTask`, `acknowledgeTaskResult`, `getTaskSummary`, and start/send options in `task-cli/operations.ts`. Update `task-cli/{http,cli}.ts` (`hsq task remove`, session-credential binding, remove `refuseAgentSend`). Add `task_remove` and updated `task_start`/`task_send` schemas in `features/mcp/tools.ts`.
- **Files:** `task-cli/{http.ts,operations.ts,cli.ts}`; `features/mcp/{tools.ts,tools.test.ts}`; `CHANGELOG.md`.
- **Tests:** `task-cli/cli.test.ts` (inside-task credential binding, `--url`/`--repo` refusal, missing-token fail-closed, `remove` for operator and task actor, `send --ask-seq`, `start --workspace shared`), `features/mcp/tools.test.ts`, `features/mcp/http.integration.test.ts`.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
squeal run tests packages/cezar/src/task-cli/cli.test.ts packages/cezar/src/features/mcp/tools.test.ts packages/cezar/src/features/mcp/http.integration.test.ts --wait 60000
```

### S3 (hearsay-tools/squawk#4807) — Rename `cezar_*` agent tools to `squawk_*` (reader sweep + saved-run codec)

- **Tier:** **Extends** (P3 Option A) · **Breaking:** **Yes** (`!` in PR title; `CHANGELOG.md`). All nine `cezar_*` tools become `squawk_*` with no runtime alias.
- **What:** Implement Decisions §3.3 across all 364 repo readers (keeping `kind: 'task'` on `squawk_wait` until S4). Keep `'cezar_wait'`, `'cezar_wait_for_ci'`, and `'cezar_ask'` in `waitViaSchema` on read and map new `via` values across all wait kinds in `runs/task-wait-codec.ts` per P3. Update `packages/web/src/routes/task-thread/preview/server-card.tsx:78`, all prompt, tool-catalog, and agent-error files, all 6 `.ai/skills/` files, `workflows/wait-kind-ids.ts:23-25`, `lint/server-one-shot-reads.baseline.json:235`, and tests/fixtures/mocks.
- **Files:** `packages/contract/src/{waits.ts,wait-tools.ts,automation-tool.ts}`; `ci-wait/*`; `built-in-tool-definitions.ts`; `preview/*`; `features/{automations/*,jobs/command.ts}`; `handoff.ts`; `runs/{task-wait-codec.ts,run-decode.ts}`; `workflows/**`; `runners/**`; `lint/server-one-shot-reads.baseline.json`; `packages/web/src/routes/task-thread/preview/server-card.tsx`; `.ai/skills/**`; `.github/scripts/friction-policy.cjs`; `CHANGELOG.md`.
- **Tests:** Saved-run decode + schema-16 round-trip for pre-E6 `via` and `waitRegistrations`; saved `.events.ndjson` transcript replay; calling removed `cezar_*` returns `unknown_tool`; `ci-wait/{contract,mcp,tools}.test.ts`; `workflows/extension-ids.test.ts`; `lint/ast-rules-twins.test.ts`.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
node scripts/readers.mjs 'cezar_wait' 'squawk_wait'
node scripts/readers.mjs 'cezar_done' 'squawk_done'
node scripts/readers.mjs 'cezar_ask' 'squawk_ask'
squeal run tests packages/cezar/src/ci-wait/contract.test.ts packages/cezar/src/ci-wait/mcp.test.ts packages/cezar/src/workflows/extension-ids.test.ts packages/cezar/src/runs/run-persistence-saved-runs.test.ts --wait 60000
```

### S4 (hearsay-tools/squawk#4808) — One `task_*` MCP surface for sessions and outside clients (`task_wait` parks task actors; drop `kind: 'task'` from `squawk_wait`)

- **Tier:** **Extends** · **Breaking:** **Yes** (`!` in PR title; `CHANGELOG.md`). `squawk_wait` drops `kind: 'task'`; Squawk sessions call `task_*`.
- **What:** Implement Decisions §3.1–§3.2. Extract `task-cli/task-tools.ts` for both `features/mcp/tools.ts` (operator) and `CiToolController`/`workflows/run/squawk-tools.ts` (session task actor, passing per-session credential env into `CiToolController.provision`). Implement `task_wait` per Decision 3.2 and P2 (short hold, inline match, then park for a task actor and "not yet" for an operator or outside client; no `park` input), set per-tool `timeoutMs: 35_000` on `task_wait` (already honored by `ci-wait/tool-registry.ts:59` and `ci-wait/client.ts:97`), and drop `kind: 'task'` from `squawk_wait` (`wait-tools.ts`, `tool-catalog.ts`, `wait-input-descriptors.ts`). The session `task_start` tool is registered by the same registrar as the S1 task-spawn gate: `delegation/` until S5, then `features/workers/`. So sessions can start supervised tasks from S4 on.
- **Files:** `packages/contract/src/wait-tools.ts`; `task-cli/task-tools.ts`; `features/mcp/tools.ts`; `ci-wait/{controller.ts,tool-catalog.ts,tool-registry.ts,client.ts}`; `built-in-tool-definitions.ts`; `workflows/run/{squawk-tools.ts,task-wait-kind.ts,wait-input-descriptors.ts,wait-input-defaults.fixture.json}`; `CHANGELOG.md`.
- **Tests:** Session vs outside-MCP parity for `task_start`/`task_wait`/`task_result`/`task_remove` (matching shapes); `task_wait` match inside the hold returns inline on both surfaces; a task actor parks when the hold ends unmatched and is woken on resolution and on deadline; a repeat call returns the open wait; an outside client gets `timedOut` and never parks; `hsq task wait` inside a task parks the same way; `squawk_wait` rejects `kind: 'task'`; Antigravity 64-char and OMP/Pi checks.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
squeal run tests packages/cezar/src/features/mcp/tools.test.ts packages/cezar/src/workflows/run/task-wait-parity.test.ts packages/cezar/src/ci-wait/mcp.test.ts --wait 60000
```

### S5 (hearsay-tools/squawk#4809) — Package `features/workers/` and `features/conversations/` as bundled features and delete `delegation/`

- **Tier:** **Extends** · **Breaking:** **Yes** (`!` in PR title; `CHANGELOG.md`). Private `/api/v1/delegation` routes retire; `hsq worker` (P1) and `hsq message` register only through their bundled features.
- **What:** Implement Decisions §4: move the task-spawn gate and session `task_start` registrations (added in S1 and S4 with `delegation/` as interim registrar) into `features/workers/`; add the Activity request reader and session-route seams on `SquawkPluginApi` (`plugin/{api,index}.ts`, `boot.ts`, `core/session-controller.ts`, `activity/requests.ts`); move remaining `delegation/` into `features/{workers,conversations}/`; remove `worker`/`message` from `built-in-cli-commands.ts` and `registerRequestWaitKind` from `built-in-wait-kinds.ts`; clear remaining shared testkits (`29` post-E5; `32` at `6c36ddb74`), the `6` `packages/cezar/scripts/` importers, and `.ai/scripts/probe-questions.ts`; delete `delegation/`. Update `lint/{layers.json,owner-policies.ts}`, moved pins (`readers.mjs --moved`), derive `"request"` text from `registeredWaitKinds()`, and add `workflows/absent-workers-conversations-features.test.ts`.
- **Files:** `features/workers/*`; `features/conversations/*`; delete `delegation/*`; `core/session-controller.ts`; `activity/requests.ts`; `plugin/{api,index}.ts`; `boot.ts`; `built-in-{cli-commands,wait-kinds}.ts`; `lint/{layers.json,owner-policies.ts}`; `packages/cezar/scripts/*`; `.ai/scripts/probe-questions.ts`; shared `*.testkit.ts`; `workflows/absent-workers-conversations-features.test.ts`; `CHANGELOG.md`.
- **Tests:** `workflows/absent-workers-conversations-features.test.ts`, `plugin/bundled-features.test.ts`, `activity/requests.test.ts`, `features/{workers,conversations}/*.test.ts`, `npm run check:pack`.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
node -e '
const fs = require("node:fs");
const b = require("./packages/cezar/src/lint/layer-import.baseline.json");
const bad = b.entries.filter((e) => /(?:delegation|worker-scope)\//.test(e.target));
if (bad.length !== 0 || fs.existsSync("packages/cezar/src/delegation")) process.exit(1);
console.log("ok: delegation removed, worker baseline =", bad.length, "total =", b.entries.length);
'
squeal run tests packages/cezar/src/workflows/absent-workers-conversations-features.test.ts --wait 60000
```

### S6 (hearsay-tools/squawk#4810) — Cockpit capability gating for `workers` and `conversations` + absent-feature browser E2E

- **Tier:** **Extends** · **Breaking:** No · **Size:** Small-medium.
- **What:** Add `workersAvailability` and `conversationsAvailability` in `packages/web/src/lib/capabilities.ts` and seed them in `packages/web/src/test/capabilities.testkit.ts`. Gate `Allow Squawk workers` and `Allow task messaging` in `task-access-controls.tsx`, `new-task-sections.tsx`, `automations/editor.tsx`, and `run-header.tsx` (`TaskAccessItems`). Apply P6 label choice if changed. Add `packages/web/e2e/workers-conversations-absent.e2e.ts` and verify both present and absent states visually in the cockpit browser with screenshots.
- **Files:** `packages/web/src/lib/capabilities.ts`; `packages/web/src/test/capabilities.testkit.ts`; `packages/web/src/components/task-access-controls.tsx`; `packages/web/src/routes/{new-task-sections.tsx,automations/editor.tsx,task-thread/run-header.tsx}`; `packages/web/e2e/workers-conversations-absent.e2e.ts`.
- **Tests:** `task-access-controls.test.tsx`, `run-header.test.tsx`, `packages/web/e2e/workers-conversations-absent.e2e.ts`.
- **Acceptance check:**

```bash
npm run typecheck && npm run lint
squeal run tests packages/web/src/routes/task-thread/run-header.test.tsx --wait 60000
squeal run browser packages/web/e2e/workers-conversations-absent.e2e.ts --wait 60000
```

### S7 (hearsay-tools/squawk#4811) — ADR 0078, ADR 0058 amendment, live acceptance, Rule-5 delta, docs, and epic close-out

- **Tier:** **Internal** · **Breaking:** No · **Size:** Small.
- **What:** Write `docs/adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md` and amend `docs/adr/0058-task-workers.md`. Update every doc listed in [Removed rule text](#2-removed-rule-text) and `CHANGELOG.md`. Run live cockpit acceptance on a real runner CLI proving (a) a live task starts, waits for, reads the result of, and removes a second task, and (b) an outside MCP client does the same four operations with the same result shapes. Record after Squeal Rule-5 counts here and in [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md). Set this spec and [the master spec](2026-11-30-task-supervision-primitives.md) to `Status: done`.
- **Files:** `docs/adr/{0078-supervise-tasks-through-the-task-api-and-bundled-features.md,0058-task-workers.md}`; `AGENTS.md`; `AGENT_PROTOCOL.md`; `docs/{workers,waits,plugins,configuration}.md`; `docs/areas/{cli,http-api,workflows,runners,automations,web-ui}.md`; `docs/sdlc/{ci,friction,regression-proof}.md`; `.ai/specs/{2026-12-03-task-actors.md,2026-11-30-task-supervision-primitives.md,2026-11-18-plugin-core-roadmap.md}`; `CHANGELOG.md`.
- **Acceptance check:**

```bash
node .github/scripts/check-citations.cjs
npm run prepr
```

---

## Squeal Rule-5 measurement procedure

After S5 and in S7, measure every moved and affected file from [Evidence §5](#5-baseline-squeal-rule-5-selection-counts) plus the `features/jobs/command.ts` folder floor (requiring `complete: true`):

```bash
squeal status <path> --wait 60000 --json | node -e '
const fs = require("node:fs");
const j = JSON.parse(fs.readFileSync(0, "utf8"));
const list = j.selection?.testFiles ?? [];
const e2e = list.filter((x) => x.project === "e2e").length;
console.log({ total: list.length, unit: list.length - e2e, e2e, complete: j.selection?.complete });
'
```

---

## Shared-file map

### Overlap across E6 slices

| File | E6 slices | Coordination |
| --- | --- | --- |
| `packages/contract/src/wait-tools.ts` | S3, S4 | S3 renames `cezar_*` -> `squawk_*`; S4 drops `kind: 'task'` from `squawk_wait`. |
| `packages/cezar/src/ci-wait/{controller,tool-catalog}.ts` | S3, S4 | S3 renames tools; S4 wires per-session credential env into `provision` and drops `kind: 'task'`. |
| `packages/cezar/src/task-cli/{operations,cli}.ts` | S2, S4 | S2 adds `remove` + session-credential binding; S4 shares `task-tools.ts`. |
| `packages/cezar/src/features/mcp/tools.ts` | S2, S4 | S2 adds `task_remove`; S4 shares `task-tools.ts`. |
| `packages/cezar/src/core/session-controller.ts` | S1, S5 | S1 mounts `/runs*` task API; S5 adds plugin session-route hook. |
| `packages/cezar/src/built-in-tool-definitions.ts` | S3, S4 | S3 renames core tools; S4 wires session `task_*` and drops `kind: 'task'`. |
| `CHANGELOG.md` | S2–S5, S7 | Breaking notes in S2–S5; final track summary in S7. |

### Overlap with E4 (hearsay-tools/squawk#4760), E5 (hearsay-tools/squawk#4774), open cockpit hearsay-tools/squawk#4693 slices, and open PRs

E6 starts after **E5** merges (and E5 starts after **E4 S5** merges), so all E4 S1–S5 (S1 and S2 already merged on `origin/main` at `6c36ddb74`) and E5 S1–S7 edits below will already be on `main` before E6 S1 opens.

| File | E6 slice | E4 / E5 / cockpit hearsay-tools/squawk#4693 / open PR overlap | Coordination rule |
| --- | --- | --- | --- |
| `packages/contract/src/runs.ts` | S1 | E4 S1 (merged), E4 S3 (hearsay-tools/squawk#4763), E5 S1 (hearsay-tools/squawk#4775) | Build on E4's `workspace`/`teardownWarning` and E5's `supervisorRunId`. |
| `packages/cezar/src/runs/{store,ports,run-decode,task-executions}.ts` | S1, S3 | E4 S2 (merged at `6c36ddb74`, PR hearsay-tools/squawk#4787), E4 S4/S5 (hearsay-tools/squawk#4764, hearsay-tools/squawk#4765), E5 S1 (hearsay-tools/squawk#4775) | S1 extends E4 S2's `runs/task-executions.ts` with `.identity.json`; S3 preserves E5's `run-decode.ts` salvage rules. |
| `packages/cezar/src/runs/task-rights.ts` | S1 | E5 S1 (hearsay-tools/squawk#4775) | Build `core/task-actor-policy.ts` on E5's top-level `supervisorIdOf`. |
| `packages/cezar/src/core/{session-credentials,session-transport,launch-registry}.ts` | S1, S5 | E5 S3 (hearsay-tools/squawk#4777) | S1 evolves E5's core credentials and transport into `CoreSessionController`. |
| `packages/cezar/src/boot.ts`, `plugin/{api,index}.ts` | S5 | E5 S4 (hearsay-tools/squawk#4778, 14th registry) | S5 adds E6 seams after E5's 14th registry and seals all in `boot.ts`. |
| `packages/cezar/src/built-in-run-slots.ts`, `run-slot-entries.test.ts` | S1 | E4 S1 (merged); open PR hearsay-tools/squawk#4784 (`run-slot-entries.test.ts`, `docs/areas/runners.md`) | S1 retires `registerWorkerExecutions` after moving `.identity.json` to `runs/task-executions.ts`; rebase on PR hearsay-tools/squawk#4784. |
| `packages/cezar/src/server/{runs-routes,run-relationships,project-context}.ts` | S1 | E4 S3 (hearsay-tools/squawk#4763), E5 S1 (hearsay-tools/squawk#4775) | Build on E4's unified removal and E5's `supervisorIdOf`. |
| `packages/cezar/src/workflows/run/{squawk-tools,task-wait-kind,wait-kinds,wait-input-descriptors,wait-input-defaults.fixture.json,worker-questions,completion-gate,run-finish,turn-settler,session-events}.ts`, `workflows/{completion-policy,question-routing,turn-end,types}.ts`, `docs/waits.md` | S3, S4, S7 | E4 S5 (hearsay-tools/squawk#4765), E5 S3–S7 (hearsay-tools/squawk#4777 to hearsay-tools/squawk#4781); open PR hearsay-tools/squawk#4786 (`wait-input-descriptors.ts`, `wait-input-defaults.fixture.json`, `docs/waits.md`) | Run after E5 merges; rebase on PR hearsay-tools/squawk#4786 before S3/S4. |
| `packages/cezar/src/delegation/*` | S1, S5 | E4 S2 (merged at `6c36ddb74`), E4 S3–S4 (hearsay-tools/squawk#4763 to hearsay-tools/squawk#4764), E5 S2–S7 (hearsay-tools/squawk#4776 to hearsay-tools/squawk#4781) | Delete `delegation/` in S5 only after E4 and E5 finish all core moves. |
| `packages/cezar/src/lint/{layers.json,owner-policies.ts}` | S5 | E4 S2 (merged at `6c36ddb74`) | E4 S2 already removed `worker-scope/`; S5 replaces `delegation/` with `features/{workers,conversations}/`. |
| `packages/web/src/routes/task-thread/run-header.tsx` | S6 | E4 S3 (hearsay-tools/squawk#4763); open cockpit slices hearsay-tools/squawk#4729 (PR hearsay-tools/squawk#4788) and hearsay-tools/squawk#4744 | S6 edits only `TaskAccessItems` (lines 820, 835–865); rebase if hearsay-tools/squawk#4729 or hearsay-tools/squawk#4744 edits header tabs. |
| `packages/web/src/routes/task-thread/preview/server-card.tsx` | S3 | None (no open E4, E5, or hearsay-tools/squawk#4693 slice edits it) | Disjoint one-line update (`cezar_preview_serve` -> `squawk_preview_serve`). |
| `.ai/skills/campaign/{SKILL.md,references/feature-delivery.md}` | S3 | Open PR hearsay-tools/squawk#4785 | Rebase S3 `cezar_*` skill sweep after PR hearsay-tools/squawk#4785 merges. |
| `docs/areas/{web-ui,runners}.md`, `docs/sdlc/ci.md`, `docs/{workers,configuration}.md`, `CHANGELOG.md`, `.ai/specs/2026-11-18-plugin-core-roadmap.md` | S2–S7 | E4 S6 (hearsay-tools/squawk#4766), E5 S5–S7 (hearsay-tools/squawk#4779 to hearsay-tools/squawk#4781); open PRs hearsay-tools/squawk#4784 (`runners.md`), hearsay-tools/squawk#4788 (`web-ui.md`), hearsay-tools/squawk#4789 (`ci.md`) | Rebase if E4 S6 or those open PRs land in parallel. |
