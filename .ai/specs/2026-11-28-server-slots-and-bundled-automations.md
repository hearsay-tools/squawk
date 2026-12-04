# Server slots and bundled automations feature plugin
Status: done

Epic hearsay-tools/squawk#4420. Step 5 (second version) of
[the plugin core roadmap](2026-11-18-plugin-core-roadmap.md). Builds on
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md),
[ADR 0069](../../docs/adr/0069-adopt-register-then-seal-registries-for-extension-tables.md),
[ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md),
[ADR 0072](../../docs/adr/0072-add-a-launch-slot-and-load-bundled-feature-plugins.md), and
hearsay-tools/squawk#4402 ([MCP spec](2026-11-27-orchestrator-mcp-server.md)).
Baseline: `main` at `c7e5bb6cb` (audit measured at `b91e54a43`, verified unchanged on `c7e5bb6cb`).
The owner settled all five product decisions on 2026-11-28 (task `c6ec1eae`). Paths are under
`packages/cezar/` unless noted.

## Goal

Extend `SquawkPluginApi` with the server slots a full-featured plugin needs, keep the cockpit's
typed HTTP client covering automations routes without importing from `src/features/automations/`,
and move `automations` (including one-time scheduled tasks) into `src/features/automations/` as the
first bundled feature plugin with typed project-scoped routes, a server scheduler, and per-project
state. After this epic:

- One shared register-then-seal HTTP route registry (`src/core/http-route-registry.ts`) serves both
  single-path handlers (MCP at `/api/v1/mcp`) and `scope: 'project' | 'workspace'` Hono route
  bundles; `src/server/server.ts` mounts zero automations routes.
- `SquawkPluginApi` exposes a lean public server surface (`registerHttpRoute` extended,
  `registerServerHook`, `registerCapability`, and open `WorkspaceEventBus` event names), with no
  private core back door (ADR 0065 rule 1).
- `src/workflows/run/` drops `AutomationToolService`, `AutomationToolsSlot`, and
  `RunManager.setAutomationTools` in favor of a generic keyed `PluginToolServicesSlot`.
- `src/automations/`, `src/server/automations-routes.ts`, and `src/server/automation-log-retry.ts`
  move into `src/features/automations/` with `index.ts` registering solely through
  `SquawkPluginApi`; zero non-test source file outside `src/features/automations/` imports it
  (`cez/bundled-feature-import`, zero baseline).
- `packages/web` keeps full TypeScript coverage for all 13 automations routes through
  `AutomationsAppType` in `packages/api-client` (`createSquawkClient<AppType | AutomationsAppType>`),
  verified by bidirectional compile-time `WireExact` parity tests inside the plugin.
- `hsq plugins` lists `automations` as `bundled` with its HTTP routes, agent tools, CLI command,
  launch part, server hook, and capability.
- Booting with `features/automations/` absent completes tasks, answers `404` on `/api/v1/automations`,
  hides the Automations nav link, and renders the cockpit Not Found view on direct `/automations*`;
  booting with it present fires a real schedule in a live cockpit and runs a task on a real runner CLI.

## Out of scope

- Moving Automations views, or any cockpit view, into plugins: Step 6 (owner decision of 2026-11-26).
- Moving automations Zod schemas out of `packages/contract/`: cockpit views still read them until Step 6.
- Moving `artifacts`, `webhooks`, `preview`, `forge`, or `activity` into `src/features/`: later Step 5 epics.
- Removing automations' `src/server/forge/` imports: documented feature dependency until the forge epic.
- Replacing saved `runs/` provenance (`src/runs/automation-runs.ts`, SQL schema 14, decoders): saved data.
- Loading a feature folder unchanged from outside the product (feature kit) and stabilizing the plugin
  API (remains unstable per ADR 0070 section 7).
- Changes to `features/mcp/` beyond keeping `/api/v1/mcp` working on the shared route registry.
- Adding a new `shell-feature-import` lint baseline for unrelated unbundled features.

## Done when

- **Outcome:** All five child issues (hearsay-tools/squawk#4441, hearsay-tools/squawk#4442,
  hearsay-tools/squawk#4443, hearsay-tools/squawk#4444, hearsay-tools/squawk#4445) are closed, this
  spec is `Status: done`, the `-plan.md` file is deleted, ADR 0073 records the server slots and
  typed client design, and the roadmap records before/after Squeal rule-5 selection counts.
- **Proof:** `npm run lint` (`cez/bundled-feature-import`, zero baseline) passes; `server/` mounts
  zero automations routes; `hsq plugins` lists `automations` as `bundled` with its routes, tools,
  command, launch part, server hook, and capability; `absent-automations-feature.test.ts` and
  `packages/web/e2e/automations-absent.e2e.ts` pass while `automations.e2e.ts`,
  `automations-github.e2e.ts`, and `automations-disabled.e2e.ts` stay green; a live schedule run in
  a built cockpit starts and completes a task on a real runner CLI; `npm run build && npm run check:pack`
  confirms `dist/features/automations/index.js` ships.
- **Failure:** Any non-test source file outside `src/features/automations/` importing inside it fails
  `cez/bundled-feature-import`; reading `core/server-hook-registry.ts` or `core/capability-registry.ts`
  before `boot.ts` seals them throws; `createApp({ httpRoutes: [] })` answers `404` on
  `/api/v1/automations` and `/api/v1/automation-checks/x`; `hsq automation` fails with
  `unknown command: automation` when the folder is absent; drift between `AutomationsAppType` and
  the real Hono sub-apps fails compile-time `WireExact` parity.

## Decisions

The owner settled all five product decisions on 2026-11-28.

### 1. Typed API client via `packages/api-client` schema type (Option b)

`packages/api-client/src/automations-routes.ts` declares `AutomationsAppType` (the 13-route Hono
schema type referencing existing `@open-mercato/cezar-contract/*` schemas). `packages/web` composes
`createSquawkClient<AppType | AutomationsAppType>()` in `packages/web/src/api/client-core.ts`
(Hono's `hc` distributes over unions via `UnionToIntersection` with zero runtime change).
Bidirectional compile-time `WireExact` parity tests inside `features/automations/` assert that
`AutomationsAppType` matches the real Hono sub-apps in both directions.

Why not Option (c) (exporting `AutomationsAppType` from `features/automations/`): measured on `main`,
`cez/bundled-feature-import` runs across all four packages (including `packages/web`) with zero
baseline and forbids `import type` into `features/<id>/`, and `packages/web/tsconfig.json` maps
workspace types directly to source so deleting `src/features/automations/` would break
`typecheck:web` and force a new `package.json` export per step-5 feature. Option (b) keeps
`cez/bundled-feature-import` untouched, compiles even with `src/features/automations/` deleted, and
removes cleanly alongside the contract schemas in Step 6.

### 2. Absent plugin vs `HSQ_AUTOMATIONS=0`

`HSQ_AUTOMATIONS=0` stays inside `features/automations/` with its exact current behavior:
`capabilities.automations: false`, routes answer `409`, sidebar hides the Automations link, and
direct navigation to `/automations*` renders `"Automations are off — Unset CEZ_AUTOMATIONS..."`
(preserving `automations-disabled.e2e.ts`). When `features/automations/` is absent, nothing
registers the `automations` capability or routes: `capabilities.automations` is omitted
(`automationsAvailable()` reads `false`), automation routes answer `404`, the sidebar hides the
link, and direct `/automations*` renders the cockpit Not Found view (distinguished via
`health.plugins.loaded` lacking `automations` and `capabilities.automations === undefined`).

### 3. Lean public `SquawkPluginApi` surface and internal migration lease helper

All new server slots live on the public `SquawkPluginApi` (unstable per ADR 0070 section 7; same
API for bundled and host plugins per ADR 0065 rule 1). Adding only what `automations` uses yields
two new methods and two extensions:

1. **`registerHttpRoute` (extended on `core/http-route-registry.ts`):** Keeps hearsay-tools/squawk#4402's single-path
   handler shape (`{ id, method, path, managesBodyLimit?, handle }`) and adds a Hono bundle shape
   (`{ id, scope: 'project' | 'workspace', createRoutes(context) }`). Project bundles mount under
   both `/api/v1/p/:projectId` and `/api/v1` behind the `/api/*` request-origin guard,
   `resolveProjectScope`, and `withProjectAdmission`; workspace bundles mount under `/api/v1` behind
   the request-origin guard only.
2. **`registerServerHook` (new, `core/server-hook-registry.ts`):** Registers one cohesive server
   hook (`id`, `onAppCreated?`, `onServerStart?`, `onServerStop?`, `onProjectContextBuilt?`,
   `onProjectContextDisposed?`, `runSearchLabels?`). The server context hands plugins `home`,
   `capabilities`, `modelCatalog`, `providerStatus`, `workspaceEvents`, `projects`, `prepareProject`,
   `prepareProjects`, and `resolveProjectForge`. Each `ServerProjectHandle` exposes keyed
   per-project state (`state.get/set/delete`), a narrow `startRun` port, `cockpitAddress`, `store`,
   `root`, `dataDir`, and generic `setToolService(key, service)` (replacing
   `RunManager.setAutomationTools` and `AutomationToolService` with `PluginToolServicesSlot`).
3. **`registerCapability` (new, `core/capability-registry.ts`):** Registers
   `{ name, evaluate(context) => boolean }` so `server/capabilities.ts` computes plugin capabilities
   in `GET /api/v1/health` without naming any feature. `packages/contract/src/health.ts` makes
   `capabilitiesSchema.automations` optional and admits plugin boolean keys; default installs and
   `HSQ_AUTOMATIONS=0` emit byte-identical wire payloads.
4. **Open `WorkspaceEventBus` event names (`server/server-types.ts`):** Removes `'automation-change'`
   from the closed core event union so any plugin can emit and subscribe to workspace SSE events.

The temporary `.ai/cezar/` → `.ai/squawk/` lease check (`project-migration/auto.ts`) does **not**
become a public plugin slot: `src/project-fence.ts` (already in `core` and already imported by
`automations/store.ts`) gains a 10-line internal `holdProjectLease(path, reason)` /
`heldProjectLeaseReasons(dataDir)` helper that deletes cleanly when migration is retired.

`PluginContributions` adds `serverHooks: string[]` and `capabilities: string[]`, and `hsq plugins`
prints them alongside `HTTP routes`, `agent tools`, `commands`, and `launch parts`.

### 4. Boundary tracking and retained dependencies

No new `shell-feature-import` baseline is added for unrelated unbundled features. This epic tracks
its 11 outside-importer production files (plus `server/runs-routes.ts:227`) explicitly below and
relies on `cez/bundled-feature-import` (zero baseline) once S4 moves the folder. Saved `runs/`
provenance (`runs/automation-runs.ts`, SQL schema 14) and automations' `server/forge/` imports stay
in place as documented dependencies. Automations' three `server/cockpit-ownership.ts` imports switch
directly to `project-fence.ts` (already verbatim re-exports), and `server/git.ts` +
`server/git-dir-stamp.ts` (zero server state) move to `core/`.

### 5. Delivery cadence

Land S0 (this spec, `-plan.md`, and child issues hearsay-tools/squawk#4441–hearsay-tools/squawk#4445) first as a docs PR, then deliver
slices S1–S5 sequentially into `main` so no concurrent PRs collide on `server.ts`,
`start-server.ts`, or `project-context.ts` and every intermediate `main` stays usable at shipped
defaults.

## Evidence

Measured on `main` at `b91e54a43` and verified unchanged on `c7e5bb6cb` (2026-11-28):

- `src/automations/`: 24 non-test files (4,674 lines), 1 testkit, 17 test files.
- `src/lint/layer-import.baseline.json`: 0 entries for `feature:automations`.
- 11 outside non-test importers of `src/automations/` + 1 implicit `ProjectContext` reader:
  1. `src/built-in-cli-commands.ts` (`automation` command) → S4 (`registerCliCommand`)
  2. `src/built-in-launch-parts.ts` (`automations` launch part) → S4 (`registerLaunchPart`)
  3. `src/built-in-tools.ts` (3 agent tools) → S4 (`registerAgentTool`)
  4. `src/server/automations-routes.ts` (13 routes) → S1 (`registerHttpRoute`), moves in S4
  5. `src/server/automation-log-retry.ts` (retry helper) → moves in S4
  6. `src/server/server.ts` (`AutomationStore` type, route mounts) → S1 & S2
  7. `src/server/server-deps.ts` (`AutomationStore` fallback) → S2
  8. `src/server/project-context.ts` (`AutomationStore`, `reconcileAutomationReceipts`) → S2
  9. `src/server/start-server.ts` (`AutomationCoordinator`, `WorkspaceAutomationScheduler`) → S2
  10. `src/server/capabilities.ts` (`automationsEnabled`) → S3 (`registerCapability`)
  11. `src/project-migration/auto.ts` (`automationLeaseHeld`) → S3 (`project-fence.ts` helper)
  12. `src/server/runs-routes.ts:227` (`project.automationStore.list()` for archived search) → S2 (`runSearchLabels`)
- Baseline Squeal rule-5 selection counts (`squeal status <path> --json`, all `complete: true` at `b91e54a43`):
  - `packages/cezar/src/server/server.ts`: **265** test files
  - `packages/cezar/src/core/registry.ts`: **1,204** test files
  - `packages/cezar/src/core/http-route-registry.ts`: **292** test files
  - `packages/cezar/src/server/project-context.ts`: **280** test files
  - `packages/cezar/src/server/start-server.ts`: **143** test files

## Case tables

No run state, run exit trigger, hold/resume transition, cross-run relationship, `ToolGrant` mapping,
worktree mutation, detached background process, or removed rule text changes. Stored automation
files, receipts, and leases do not move. The table below pins every boot, route, capability, and
migration-lease boundary condition.

### Boot, route, and capability cases

| Case | Path / trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Default install (`features/automations/` present) | `bootRuntime()` + `startServer()` | Loads `automations` (`source: 'bundled'`); `capabilities.automations: true`; all 13 routes serve `200`/`201`/`202`/`204`; scheduler starts after listener binds and projects prepare; `hsq plugins` lists routes, tools, command, launch part, server hook, capability |
| `HSQ_AUTOMATIONS=0` (plugin present, opted out) | `GET /api/v1/health`, `/api/v1/automations`, direct `/automations` | `capabilities.automations: false`; routes answer `409`; scheduler does not start; nav hides link; direct `/automations*` renders `"Automations are off"` |
| `features/automations/` folder absent | `bootRuntime({ bundledFeaturesDir })` | Boot succeeds; `hsq plugins` omits `automations`; `capabilities.automations` omitted (`automationsAvailable() === false`); `/api/v1/automations` answers `404`; `hsq automation` fails `unknown command: automation`; nav hides link; direct `/automations*` renders cockpit Not Found; tasks complete with no automations prompt |
| MCP route beside automations bundles | `POST /api/v1/mcp` | Served from the same `core/http-route-registry.ts`; skips global 32 MiB `bodyLimit` (`managesBodyLimit: true`); retains `404`/`401`/`403`/`405` auth behavior |
| Unsealed registry read | `registeredServerHooks()` / `registeredCapabilities()` / `registeredHttpRoutes()` | Throws unsealed error naming `boot.ts` / testkit hint (fail closed) |
| Active automation lease during automatic project move | `moveProjectWhenIdle()` in `project-migration/auto.ts` | `heldProjectLeaseReasons(dataDir)` returns `'an automation of this cockpit holds its lease'`; move pauses without renaming `.ai/cezar/` |
| Lease released after poll/schedule finishes | `AutomationLease.release()` | Removes path from `project-fence.ts` lease map; next startup move proceeds normally |

### Lock and ownership cases

`project-fence.ts` replaces `automations/store.ts`'s `heldLeases` set with an in-process map (`holdProjectLease(path, reason)` / `heldProjectLeaseReasons(dataDir)`); on-disk lease files (`automation-poll.lock`, plus write/log lock files), `cockpit.lock`, and migration fences (`squawk-migration.lock`) keep their existing format and acquisition order.

| Path | Locks or claims taken, in order | Owner check and result for missing or unreadable record |
| --- | --- | --- |
| Poll or schedule fire (`AutomationStore.acquireLease`) | 1. `projectWriteRefused(dataDir)` checks `squawk-migration.lock` / journal; 2. Exclusive file create `automation-poll.lock` (`wx`); 3. `holdProjectLease(leasePath, reason)` registers in `project-fence.ts` | `isLeaseAbandoned` checks stale age (`mtimeMs` > `staleAfterMs`) first and reclaims even unreadable metadata after expiry; while fresh, missing/unreadable `readLeasePid` returns `false` (not stolen) and dead PID (`ESRCH`) is reclaimed; `release()` removes the in-process entry before unlinking only if inode matches |
| Automatic project move (`moveProjectWhenIdle`) | 1. `blocker()` checks `heldProjectLeaseReasons(dataDir)` (in-process), `projectCockpits`, and foreign tasks; 2. `CockpitOwnership.fenceProject` acquires or reuses `cockpit.lock`, then takes `squawk-migration.lock` | Missing in-process entry means no lease held by this process; unreadable `squawk-migration.lock` fails closed (`ProjectMigrationFencedError('unreadable')`) and pauses the move; no run-id gate is added |

## Plan

Five child issues executed sequentially after S0 landed on `main`:

| Slice | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| S0 | hearsay-tools/squawk#4420 | Spec, plan, and child issues S1–S5 | — |
| S1 | hearsay-tools/squawk#4441 | Extended `registerHttpRoute` (project/workspace bundles) + `AutomationsAppType` in `packages/api-client` | S0 |
| S2 | hearsay-tools/squawk#4442 | `registerServerHook`, keyed per-project state, `startRun` port, `PluginToolServicesSlot`, `runSearchLabels` | S1 |
| S3 | hearsay-tools/squawk#4443 | `registerCapability`, open `WorkspaceEventBus`, `project-fence.ts` lease helper, cockpit Not Found, `core/git.ts` | S2 |
| S4 | hearsay-tools/squawk#4444 | Move `automations/` + route helpers into `src/features/automations/`; delete temp wiring; 0 outside imports | S3 |
| S5 | hearsay-tools/squawk#4445 | Absent unit & browser specs, live schedule run on real runner CLI, ADR 0073, Squeal counts, close hearsay-tools/squawk#4420 | S4 |

## Implementation record

Completed on 2026-11-28 across six slices:

- **S0 (spec, plan, and child issues):** PR hearsay-tools/squawk#4447 (merged at `bbbb66b99`).
- **S1 (extended HTTP route registry and Option (b) typed client, closes hearsay-tools/squawk#4441):**
  PR hearsay-tools/squawk#4457 (merged at `2c5009113`). Extended `src/core/http-route-registry.ts`
  with `kind: 'bundle'` (`scope: 'project' | 'workspace'`), mounted bundles via
  `src/server/plugin-http-routes.ts` outside `AppType`, added `AutomationsAppType` in
  `packages/api-client/src/automations-routes.ts`, composed
  `createSquawkClient<AppType | AutomationsAppType>()` in `packages/web/src/api/client-core.ts`,
  and added bidirectional `WireExact` compile-time parity tests.
- **S2 (server lifecycle hook, per-project state, and generic tool service slot, closes hearsay-tools/squawk#4442):**
  PR hearsay-tools/squawk#4467 (merged at `2566e1f73`). Added `src/core/server-hook-registry.ts`
  and `src/server/plugin-server-hooks.ts`, replaced `AutomationToolsSlot` / `setAutomationTools`
  with generic keyed `PluginToolServicesSlot`, added keyed per-project state and `runSearchLabels`,
  and decoupled `server.ts`, `start-server.ts`, `project-context.ts`, `server-deps.ts`,
  `workspace-projects.ts`, and `runs-routes.ts`.
- **S3 (capability slot, open workspace events, lease helper, absent UX, and core git helpers, closes hearsay-tools/squawk#4443):**
  PR hearsay-tools/squawk#4468 (merged at `e1de2a71d`). Added `src/core/capability-registry.ts`,
  decoupled `src/server/capabilities.ts` (preserving byte-identical key order), made
  `capabilitiesSchema.automations` optional in `packages/contract/src/health.ts`, distinguished
  `absent` (`<NotFoundRoute />`) from `disabled` (`"Automations are off"`) in `packages/web`,
  opened `WorkspaceEventName` in `src/server/server-types.ts`, added internal
  `holdProjectLease`/`heldProjectLeaseReasons` in `src/project-fence.ts`, and moved
  `git.ts`/`git-dir-stamp.ts` to `src/core/`.
- **S4 (move automations into `src/features/automations/`, closes hearsay-tools/squawk#4444):**
  PR hearsay-tools/squawk#4469 (merged at `e3ecda8da`). Moved `src/automations/`,
  `src/server/automations-routes.ts`, and `src/server/automation-log-retry.ts` into
  `src/features/automations/`, added `index.ts` registering all six contribution kinds solely
  through `SquawkPluginApi`, removed temporary `built-in-*` bridges, updated `layers.json`,
  `test-unpinned-clock-date.baseline.json`, `.github/mutants/`, and `.ai/skills/auto-merge/check.mjs`,
  and verified `cez/bundled-feature-import` with zero baseline and `dist/features/automations/index.js`
  in `check:pack`.
- **S5 (acceptance, ADR 0073, Squeal counts, and close-out, closes hearsay-tools/squawk#4445 and
  hearsay-tools/squawk#4420):** Added `src/workflows/absent-automations-feature.test.ts` and
  `packages/web/e2e/automations-absent.e2e.ts`, ran live schedule acceptance on built
  `dist/index.js` with `claude` (`haiku`), wrote
  [ADR 0073](../../docs/adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md),
  updated `docs/plugins.md`, `docs/areas/http-api.md`, `docs/areas/automations.md`, and the
  plugin core roadmap, and deleted the `-plan.md` file.

### Final Squeal rule-5 selection counts

Measured on `main` at `e3ecda8da` (`squeal status <path> --json`, all `complete: true`):

| File | Baseline (`b91e54a43`) | After S4 (`e3ecda8da`) | Delta |
| --- | --- | --- | --- |
| `packages/cezar/src/server/server.ts` | 265 | 267 | +2 (new slot tests) |
| `packages/cezar/src/core/registry.ts` | 1,204 | 1,211 | +7 (new registry/slot tests) |
| `packages/cezar/src/core/http-route-registry.ts` | 292 | 295 | +3 (new bundle/hook tests) |
| `packages/cezar/src/server/project-context.ts` | 280 | 282 | +2 (new hook tests) |
| `packages/cezar/src/server/start-server.ts` | 143 | 143 | 0 |
| `packages/cezar/src/core/server-hook-registry.ts` | — | 642 | new (empty-sealed in `core-registries.testkit.ts`) |
| `packages/cezar/src/core/capability-registry.ts` | — | 642 | new (empty-sealed in `core-registries.testkit.ts`) |
| `packages/cezar/src/features/automations/index.ts` | — | 141 | new (isolated behind leaf modules & plugin loader) |

### Sanitized live acceptance record (2026-11-28)

- **Build & plugin report (`e3ecda8da`):** Built `packages/cezar/dist/index.js` (`check:pack ok — 3078 files`, `bundled features automations, jobs, mcp`). Running `node packages/cezar/dist/index.js plugins` with an isolated sandbox `HSQ_HOME` reported 9 loaded bundled plugins (`claude`, `codex`, `opencode`, `pi`, `omp`, `antigravity`, `automations`, `jobs`, `mcp`) and 0 skipped, with `automations  bundled` listing `commands: automation`, `HTTP routes: automations, automation-checks`, `server hooks: automations`, `capabilities: automations`, `agent tools: cezar_schedule_task, cezar_automation, cezar_scheduled_tasks`, and `launch parts: automations`.
- **Live scheduled task on a real runner CLI:** Started `node packages/cezar/dist/index.js serve --repo <tmpRepo> --port 0 --no-open` with isolated `HSQ_HOME`, `HSQ_DRY_RUN=0`, `HSQ_AUTONAME=0`, `HSQ_REVIEW_GATE=0`, `HSQ_WORKERS=0`, and `HSQ_MESSAGING=0`.
  - `GET /api/v1/health` answered `200` with `capabilities.automations: true` and `plugins.loaded` containing `automations` (`source: "bundled"`).
  - Created a one-time schedule (`POST /api/v1/automations`, `kind: "schedule"`, `schedule: { type: "once", at: "2026-11-28T21:41", timeZone: "UTC", latestStartMinutes: 10 }`, `task: { runner: "claude", model: "haiku", worktree: true, autonomous: true }`) at `2026-11-28T21:39:56Z` (created paused) and enabled it via `POST /api/v1/automations/<id>/enable`.
  - The live `WorkspaceAutomationScheduler` fired on the wall clock at `2026-11-28T21:41:00.019Z`, logging `result: "launched"` with receipt and run ID.
  - The launched task ran on the real `claude` CLI (`model: "haiku"`, `createdAt: "2026-11-28T21:41:00.008Z"`) and completed with `status: "done"` at `2026-11-28T21:41:07.284Z` (7.3 s).
