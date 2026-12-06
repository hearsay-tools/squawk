# Add server slots and load automations as a bundled feature

Approved design: [server slots and bundled automations feature plugin](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-28-server-slots-and-bundled-automations.md),
including the owner's five decisions of 2026-11-28 (task `c6ec1eae`). Epic
hearsay-tools/squawk#4420, second version of step 5 of the
[plugin core roadmap](../../.ai/specs/2026-11-18-plugin-core-roadmap.md). Builds on
[ADR 0065](0065-define-the-core-by-a-layer-map.md),
[ADR 0069](0069-adopt-register-then-seal-registries-for-extension-tables.md),
[ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md),
[ADR 0072](0072-add-a-launch-slot-and-load-bundled-feature-plugins.md), and
hearsay-tools/squawk#4402 ([MCP spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-27-orchestrator-mcp-server.md)).

## Decision

Squawk extends `SquawkPluginApi` with the server slots needed by a feature that owns HTTP routes,
background server lifecycle, per-project state, agent tool services, and `/api/v1/health`
capabilities; keeps the cockpit's typed HTTP client covering automations routes without importing
from `src/features/automations/`; and moves `automations` (including one-time scheduled tasks) into
`packages/cezar/src/features/automations/` as the first bundled feature plugin with typed
project-scoped routes and zero outside non-test imports. Paths below are under `packages/cezar/`
unless noted.

### 1. One shared HTTP route registry with project and workspace Hono bundles (`src/core/http-route-registry.ts`)

- `SquawkPluginApi.registerHttpRoute` retains the single-path handler shape introduced in
  hearsay-tools/squawk#4402 (`kind?: 'handler'`, `id`, `method`, `path`, `managesBodyLimit?`,
  `handle`) and adds a Hono route bundle shape (`kind: 'bundle'`, `id`,
  `scope: 'project' | 'workspace'`, `createRoutes(context): Hono`). No second HTTP route registry
  is added.
- `src/server/plugin-http-routes.ts` mounts project bundles on the project-scoped Hono app `v1`
  (served under both `/api/v1/p/:projectId` and `/api/v1`, behind the `/api/*` request-origin
  guard, `resolveProjectScope`, and `withProjectAdmission`) and workspace bundles on `workspaceV1`
  (under `/api/v1`, behind the request-origin guard only). Single-path handlers mount at their
  exact path before the SPA catch-all.
- Bundle validation rejects async factories, root wildcards, and non-Hono returns. Host plugin
  bundle failures isolate to a single warning without aborting `createApp`; bundled feature
  failures propagate so defects fail loudly.
- `src/server/server.ts` mounts zero automations routes directly; `mountPluginHttpRoutes` runs
  outside `AppType` RPC inference.

### 2. Typed cockpit HTTP client via `packages/api-client` schema type (Option b)

- `packages/api-client/src/automations-routes.ts` declares `AutomationsAppType` as a Hono schema
  type covering all 13 automations routes (12 project routes + 1 workspace route) using existing
  `@open-mercato/cezar-contract/*` Zod schemas.
- `packages/web/src/api/client-core.ts` composes `createSquawkClient<AppType | AutomationsAppType>()`.
  Hono's `hc` distributes over route unions via `UnionToIntersection` with zero runtime overhead,
  preserving full TypeScript inference across all cockpit callers even when
  `src/features/automations/` is deleted.
- Bidirectional compile-time `WireExact` parity tests (`src/server/contract-parity.automations.test.ts`)
  pin `AutomationsAppType` against the real Hono sub-apps returned by
  `src/features/automations/automations-routes.ts` so drift in either direction fails `typecheck`.

### 3. Server lifecycle hooks, per-project state, and generic tool services (`src/core/server-hook-registry.ts`)

- `SquawkPluginApi.registerServerHook` registers a keyed `ServerHookDefinition`
  (`id`, `onAppCreated?`, `onProjectContextBuilt?`, `onProjectContextDisposed?`, `onServerStart?`,
  `onServerStop?`, `runSearchLabels?`) in the tenth register-then-seal registry
  (`src/core/server-hook-registry.ts`, sealed only in `src/boot.ts` in production and empty-sealed
  in `src/core-registries.testkit.ts`).
- `ServerPluginContext` gives hooks `home`, `capabilities`, `modelCatalog`, `providerStatus`,
  `workspaceEvents`, `projects`, `ensureProjectReady`, `ensureProjectsReady`, and
  `resolveProjectForge`. Each `ServerProjectHandle` exposes a keyed `state` map (`get/set/delete`),
  a narrow `startRun` port, `cockpitAddress`, `store`, `root`, `dataDir`, and generic
  `setToolService(key, service)`.
- `src/workflows/run/squawk-tools.ts` replaces `AutomationToolsSlot`, `AutomationToolService`, and
  `RunManager.setAutomationTools` with a generic keyed `PluginToolServicesSlot`
  (`setToolService(key, service)` / `awaitToolService(key, signal)` preserving the 30 s
  startup-ready wait for recovered sessions).
- `src/server/runs-routes.ts` queries `collectRunSearchLabels(project)` across registered server
  hooks instead of reading a feature-specific store on `ProjectContext`.

### 4. Capability slot, open workspace events, absent-vs-disabled UX, and internal helpers

- `SquawkPluginApi.registerCapability` registers `{ name, evaluate(context) => boolean }` in the
  eleventh register-then-seal registry (`src/core/capability-registry.ts`). `src/server/capabilities.ts`
  evaluates registered capabilities without importing any feature module or `src/plugin/loader.ts`
  (preserving `core/harness-parity-closure.test.ts`), protects core capability keys from shadowing,
  isolates host evaluator failures, and preserves exact key order so default and `HSQ_AUTOMATIONS=0`
  wire payloads stay byte-identical.
- `packages/contract/src/health.ts` makes `capabilitiesSchema.automations` optional and admits
  additional boolean plugin capability flags.
- `packages/web/src/lib/capabilities.ts` and `packages/web/src/routes/automations/automations-route.tsx`
  distinguish four states (`'unknown' | 'available' | 'disabled' | 'absent'`):
  - `HSQ_AUTOMATIONS=0` (plugin loaded, `capabilities.automations === false`): routes answer `409`,
    sidebar hides the link, and direct `/automations*` renders `"Automations are off"`.
  - `features/automations/` absent (`capabilities.automations === undefined`, `automations` not in
    `health.plugins.loaded`): routes answer `404`, sidebar hides the link, and direct
    `/automations*` renders cockpit `<NotFoundRoute />` (`Page not found` / `Back to tasks`).
- `WorkspaceEventName` in `src/server/server-types.ts` removes `'automation-change'` from the
  closed core union and admits open plugin event strings on `WorkspaceEventBus`.
- The temporary `.ai/cezar/` → `.ai/squawk/` migration lease check (`src/project-migration/auto.ts`)
  uses an internal 10-line `holdProjectLease(path, reason)` / `heldProjectLeaseReasons(dataDir)`
  helper in `src/project-fence.ts` rather than adding a public plugin slot that would outlive
  migration. `src/server/git.ts` and `src/server/git-dir-stamp.ts` move to `src/core/`.

### 5. Automations as a bundled feature plugin (`src/features/automations/`)

- `src/automations/`, `src/server/automations-routes.ts`, and `src/server/automation-log-retry.ts`
  move into `src/features/automations/`. `src/features/automations/index.ts` (backed by focused
  leaf modules `cli-command.ts`, `capability.ts`, `launch-part.ts`, `server-plugin.ts`, and
  `agent-tools.ts`) registers all six contribution kinds solely through `SquawkPluginApi`:
  - `commands: automation`
  - `HTTP routes: automations, automation-checks`
  - `server hooks: automations`
  - `capabilities: automations`
  - `agent tools: cezar_schedule_task, cezar_automation, cezar_scheduled_tasks`
  - `launch parts: automations` (order `10`)
- `PluginContributions` adds `serverHooks: string[]` and `capabilities: string[]`, printed by
  `hsq plugins`.
- Zero non-test source files outside `src/features/automations/` import inside it
  (`cez/bundled-feature-import`, zero baseline).

## Consequences

- **Server shell decoupled from automations.** All 11 outside non-test importers and the
  `runs-routes.ts` search-label read are gone; `src/server/` mounts zero automations routes and
  imports zero automations modules.
- **Reusable server plugin pattern for remaining Step 5 features.** Future bundled features
  (`webhooks`, `artifacts`, `preview`, `forge`, `activity`) can use the same `registerHttpRoute`,
  `registerServerHook`, `registerCapability`, `setToolService`, and open `WorkspaceEventBus` slots.
- **Typed client preserved with compile-time parity.** `packages/web` keeps full `hc` type safety
  without violating `cez/bundled-feature-import` or breaking when `src/features/automations/` is
  removed; `AutomationsAppType` removes cleanly in Step 6 alongside the cockpit views and schemas.
- **Deferred work.** Moving Automations views into plugins waits for Step 6; saved `runs/`
  provenance (`src/runs/automation-runs.ts`, schema 14) stays as saved data; automations'
  `src/server/forge/` dependency stays until the forge Step 5 epic; the plugin API remains unstable
  until Squawk installs external packages from npm or git (ADR 0070 section 7).
