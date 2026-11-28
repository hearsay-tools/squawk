# Server slots and bundled automations — working plan
Status: active

Working slice plan for [the server slots and bundled automations spec](2026-11-28-server-slots-and-bundled-automations.md)
(epic hearsay-tools/squawk#4420). Delete this file when S5 merges and the epic closes.
Paths are under `packages/cezar/` unless noted.

## Execution order and hot-file rules

S1, S2, and S3 touch `src/server/server.ts`, `src/server/start-server.ts`, and
`src/server/project-context.ts`. Slices execute sequentially against current `main` (each PR merges
before its successor starts) so no two open PRs collide on hot files and `main` stays usable at
shipped defaults after every merge.

## Slice details

### S1 — Extended HTTP route registry & Option (b) typed client (hearsay-tools/squawk#4441)
- **Registry (`src/core/http-route-registry.ts`):** Extend `HttpRouteDefinition` to a union of
  single-path handlers (`kind?: 'handler'`, keeping hearsay-tools/squawk#4402 callers unchanged) and Hono route bundles
  (`kind: 'bundle'`, `id`, `scope: 'project' | 'workspace'`, `createRoutes(context): Hono`).
  Keep one keyed registry, transactional staging in `src/plugin/api.ts`, and public re-exports in
  `src/plugin/index.ts`.
- **Mounting (`src/server/plugin-http-routes.ts`, `src/server/server.ts`):** Mount project-scoped
  plugin bundles onto `v1` (so they sit under `/api/v1/p/:projectId` and `/api/v1` behind `/api/*`
  origin guard, `resolveProjectScope`, `projectRoutePaths`, and `withProjectAdmission`) and
  workspace-scoped bundles under `/api/v1` behind `/api/*` origin guard. Keep `mountPluginHttpRoutes`
  outside `AppType`.
- **Typed client (`packages/api-client/src/automations-routes.ts`, `packages/web/src/api/client-core.ts`):**
  Declare `AutomationsAppType` over existing `@open-mercato/cezar-contract/*` schemas (12 project
  routes + 1 workspace route), export from `packages/api-client`, and compose
  `createSquawkClient<AppType | AutomationsAppType>()` in `client-core.ts`.
- **Temporary shell bridge (`src/built-in-http-routes.ts`, deleted in S4):** Register automations'
  two bundles via `registerHttpRoute` at boot; remove `createAutomationsRouteBundles` call and mount
  from `src/server/server.ts`.
- **Verification:** `npm run typecheck`, `npm run lint`, bidirectional `WireExact` parity test in
  `src/server/contract-parity.automations.test.ts`, `typed-bodies.test.ts`, `route-parity.test.ts`,
  `src/features/mcp/http.integration.test.ts`, and `createApp({ httpRoutes: [] })` 404 check.

### S2 — Server lifecycle hook, per-project state & generic tool service slot (hearsay-tools/squawk#4442)
- **Registry (`src/core/server-hook-registry.ts`):** Register-then-seal keyed registry sealed only
  in `src/boot.ts` (asserted by `src/boot.test.ts`) and empty-sealed in `src/core-registries.testkit.ts`
  (keeps core test Squeal selection clean). Expose `registerServerHook` on `SquawkPluginApi`,
  `PluginContributions.serverHooks`, and `hsq plugins`.
- **Server & project wiring (`src/server/{server,start-server,project-context,server-deps,runs-routes,workspace-projects}.ts`):**
  Add keyed per-project state map on `ProjectContext` (removing `automationStore`), expose narrow
  `startRun` port and `cockpitAddress`, invoke `onAppCreated`, `onServerStart`, `onServerStop`,
  `onProjectContextBuilt`, `onProjectContextDisposed`, and query `runSearchLabels?(project)` in
  `runs-routes.ts` for archived-run search.
- **Generic tool-service slot (`src/workflows/run/{squawk-tools,types,compose}.ts`, `src/workflows/run.ts`):**
  Replace `AutomationToolsSlot`, `AutomationToolService`, and `RunManager.setAutomationTools` with
  generic keyed `PluginToolServicesSlot` (`setToolService(key, service)` / `awaitToolService(key, signal)`
  retaining the 30 s startup-ready wait for recovered sessions).
- **Temporary shell bridge (`src/built-in-server-hooks.ts`, deleted in S4):** Move automations'
  `AutomationCoordinator`, `WorkspaceAutomationScheduler`, `reconcileAutomationReceipts`, tool
  binding, and search labels behind `registerServerHook`. Remove every `automations/` and
  `AutomationStore` import from `server/` (outside `automations-routes.ts` / `automation-log-retry.ts`).
- **Verification:** `npm run typecheck`, `npm run lint`, `boot.test.ts`, `automations-api.test.ts`,
  `automations-move.test.ts`, `project-context.test.ts`, `run-summaries-api.test.ts`,
  `workflows/automation-tools.test.ts`.

### S3 — Capability slot, open workspace events, lease helper & core `git.ts` (hearsay-tools/squawk#4443)
- **Capability registry (`src/core/capability-registry.ts`, `src/server/capabilities.ts`, `packages/contract/src/health.ts`):**
  Add register-then-seal `registerCapability({ name, evaluate })` on `SquawkPluginApi`, seal in
  `src/boot.ts` and `src/core-registries.testkit.ts`, report in `hsq plugins`, remove
  `automationsEnabled` from `server/capabilities.ts`, and make `capabilitiesSchema.automations`
  optional with plugin boolean passthrough. Temporary registration in `src/built-in-capabilities.ts`
  (deleted in S4).
- **Cockpit absent vs off (`packages/web/src/lib/capabilities.ts`, `packages/web/src/routes/automations/automations-route.tsx`):**
  Distinguish `absent` (plugin not in `health.plugins.loaded` and `capabilities.automations === undefined`)
  from `disabled` (`HSQ_AUTOMATIONS=0`, `capabilities.automations === false`): render cockpit Not
  Found when `absent`, keep `"Automations are off"` when `disabled`.
- **Open workspace events (`src/server/server-types.ts`):** Remove `'automation-change'` from core
  `WorkspaceEventName` and admit open plugin event strings on `WorkspaceEventBus`.
- **Migration lease & core helpers (`src/project-fence.ts`, `src/project-migration/auto.ts`, `src/core/git.ts`, `src/core/git-dir-stamp.ts`):**
  Add 10-line internal `holdProjectLease` / `heldProjectLeaseReasons` to `project-fence.ts`, switch
  `AutomationLease` and `project-migration/auto.ts` onto it, switch automations' 3 `cockpit-ownership.ts`
  imports directly to `project-fence.ts`, and move `server/git.ts` + `server/git-dir-stamp.ts` to `core/`.
- **Verification:** `npm run typecheck`, `npm run lint`, `capabilities.test.ts`, `project-migration/auto.test.ts`,
  `web` automations capability/route unit tests, `git*.test.ts`.

### S4 — Move `automations/` into `src/features/automations/` (hearsay-tools/squawk#4444)
- Move `src/automations/*`, `src/server/automations-routes.ts`, and `src/server/automation-log-retry.ts`
  into `src/features/automations/`.
- Add `src/features/automations/index.ts` registering HTTP routes, server hook, capability, CLI
  command (`automation`), 3 agent tools, and launch part (`order: 10`) through `SquawkPluginApi` only.
- Delete temporary `built-in-http-routes.ts`, `built-in-server-hooks.ts`, `built-in-capabilities.ts`
  automations wiring and remove automations entries from `built-in-cli-commands.ts`,
  `built-in-tools.ts`, and `built-in-launch-parts.ts`.
- Update `src/lint/layers.json`, `src/lint/plugin.test.ts`,
  `src/lint/test-unpinned-clock-date.baseline.json`, and testkits (`src/task-cli/cockpit.testkit.ts`,
  `src/workflows/automation-tools-parity.testkit.ts`).
- **Verification:** `npm run lint` (`cez/bundled-feature-import` passes with zero baseline),
  `npm run typecheck`, `npm run build && npm run check:pack`, unit & parity suites.

### S5 — Acceptance, ADR 0073, Squeal counts & close-out (hearsay-tools/squawk#4445)
- Add `src/workflows/absent-automations-feature.test.ts` and `packages/web/e2e/automations-absent.e2e.ts`.
- Run live acceptance on built `dist/index.js`: verify `hsq plugins` output and fire a real schedule
  in a live cockpit starting a task on a real runner CLI; record sanitized proof in the spec.
- Measure final Squeal rule-5 counts on `main`, write
  `docs/adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md`, update
  `docs/areas/http-api.md`, `docs/areas/automations.md`, `docs/plugins.md`, and
  `.ai/specs/2026-11-18-plugin-core-roadmap.md`.
- Mark spec `Status: done`, delete this `-plan.md` file, and close hearsay-tools/squawk#4420.

## Structural checks by slice exit

1. **Zero outside imports of `features/automations/` (S4 onward):** `npm run lint` (`cez/bundled-feature-import`, 0 baseline; S1–S3 track the shrinking 11-file + `runs-routes.ts` list).
2. **`server/` mounts no automations route (S1 onward):** `createApp({ httpRoutes: [] })` returns `404` on `/api/v1/automations` and `/api/v1/automation-checks/x`.
3. **One HTTP route registry + typed client (S1 onward):** `http-route-registry.test.ts` + bidirectional `WireExact` parity test + `npm run typecheck`.
4. **Sole seal boundary in `boot.ts` (S2 onward):** `src/boot.test.ts`.
5. **Tarball ships `dist/features/automations/index.js` (S4 onward):** `npm run build && npm run check:pack`.
