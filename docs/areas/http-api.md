# The HTTP API

[AGENTS.md § Task routing](../../AGENTS.md#task-routing) points here. Read this page before you change or review this area.

## Read first

`packages/cezar/src/server/server.ts`, then `packages/contract/src/*.ts` and `packages/cezar/src/server/validators.ts`

## Server

Hono app, binds to `127.0.0.1` only. A global `/api/*` request-origin guard (open-mercato/cezar#426) runs before every route except `/api/v1/health`: it rejects non-loopback `Host` headers (DNS-rebinding) in local mode and cross-origin mutating requests (CSRF) in both modes — zero-config, no token, so the same-origin cockpit and the Vite dev proxy pass untouched. The loopback test is `isLoopbackHostHeader` (anchored 127.0.0.0/8, missing Host = untrusted); never match it with a `127.` string prefix. Routes, validation and shapes follow the invariants below. CORS is deliberately enabled for `/api/v1/health` only (cross-origin discovery); never widen it. Because health is CORS-open, a hosted cockpit (`HSQ_REMOTE=1` or a non-loopback bind) trims `repoRoot` and `repo.root` to a basename and sends no `path` on `plugins.loaded`/`plugins.failed`, on each read and each push. A skipped plugin's `error` is always the fixed text for its reason, in both modes: the plugin's own message can name host paths or carry a secret, so only `hsq plugins` on the host prints it. No route installs, removes, enables or disables a plugin, in either mode ([ADR 0070](../adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md)). SSE endpoints replay from NDJSON then stream live, deduped by `seq`.

## Request and response shapes

Add the schema in `packages/contract/src/*.ts` FIRST, then chain the route and validate through the trio. `contract-parity*.test.ts` proves the schema and the route agree in both directions, and `typed-bodies.test.ts` proves the route reached `AppType` at all.

A runner id is an open string in the contract (`runnerSchema`). A route whose input names a
runner passes the `runners` option to its validator (`packages/cezar/src/core/runner-fields.ts`):
it refuses an id that no runner registered with the refusal the closed enum gave, and drops the
key of an unregistered runner from an object keyed by runner. The handler narrows the id with
`registeredRunnerId`. `GET /api/v1/runners` lists the registered runners and their display data
(hearsay-tools/squawk#3897).

Wait and workflow step unions keep their built-in arms strict and add one open `kind: 'plugin'`
member ([ADR 0069](../adr/0069-adopt-register-then-seal-registries-for-extension-tables.md)):
`packages/contract/src/waits.ts`, `wait-tools.ts`, and `activity.ts` carry plugin waits
(`pluginKind`, `summary`, optional `deadline`, `via`, `payload`, optional `result`), ranked in
`computeWaitingOn` after `process` and before `timer`, mapped in `deriveAttention` to
`monitoring` (`label: waitingOn.summary || 'waiting'`), and mapped in `deriveWebhookState` to
`'waiting-other'`; `packages/contract/src/workflows.ts`, `run-status.ts`, and
`runs.ts` carry plugin workflow steps (`pluginKind`, optional `config`). Over its private IPC
socket, `CiToolController` (`ci-wait/controller.ts`, `ci-wait/tool-registry.ts`) serves
`GET /api/v1/tools` and `POST /api/v1/tools/:name` so external tool hosts discover and invoke
session-enabled registered tools dynamically.

## Invariants

Four invariants. A feature that breaks any of them compiles on its own branch and stops working
when it lands — open-mercato/cezar#694 arrived with eleven unreachable routes for exactly this reason.

- **Every request and response shape is a zod schema in `packages/contract`, with its TypeScript
  type inferred from it (`z.infer`).** Never hand-write an API type, and never declare one in
  `server.ts` or in the api-client. The api-client re-exports the contract; the cockpit imports
  the schema when it wants to validate and the type when it wants to compile.
- **Register routes by CHAINING them into a family builder**, the way the ~24 families in
  `server.ts` already do. Hono accumulates route types through the chain only: a loose
  `app.get(…)` statement returns a value nobody keeps, so the route vanishes from `AppType`
  (`packages/cezar/src/server/app-type.ts`) and the typed client cannot see it — silently, with
  the server still serving it.
- **Validate bodies, path params and the query string as route MIDDLEWARE**, through the trio in
  `src/server/validators.ts` (`jsonZodValidator`, `paramZodValidator`, `queryZodValidator`), and
  read the result with `c.req.valid(…)`. Parsing inside a handler is invisible to hono, which is
  what let `POST /runs` accept `{ totalNonsense: 12345 }` from a typed client without complaint.
  The rejection shape is `{ error }` with 400/404/409.
- **Everything answers under `/api/v1`** (project-scoped: `/api/v1/p/:projectId/…`). The
  unversioned surface is gone.

The contract must describe EXACTLY what the route sends — no wider, no narrower. When a schema and
its route disagree, fix the SOURCE, never widen the schema; `contract-parity*.test.ts` asserts both
directions and a one-way check passes on real drift. An object-literal `type: 'x'` can widen to
`string` during hono's inference, erasing a discriminant consumers narrow on (`as const`).

When a new variant lacks a field the other variants require, give it its own arm in
`z.discriminatedUnion` on the existing discriminant; never make the shared field optional
to admit it. See `openWaitSchema` in `packages/contract/src/waits.ts` as changed in
hearsay-tools/cezarion#1250: CI and timer waits require `deadline`, while the human arm
has none.

A request schema is just as exact about what the route TAKES: it refuses everything its handler
would refuse for a shape reason — a pattern, a length, a character set — so a body the middleware
admits never comes back a 400 from the handler, and `AppType` never promises an input the route
turns away. Export a shared rule ONCE from `packages/contract` and use that constant in the schema,
the handler and the cockpit; the handler never refuses, on shape alone, a value the schema let
through. What a schema cannot know — a name already taken, a run another process holds — stays the
handler's to refuse. In hearsay-tools/cezarion#1081 the create-project schema admitted names the
handler refused through `isValidCheckoutName`; one project-name pattern exported from the contract
now serves the schema, the handler and the New project dialog.

A route that touches a run's checkout names its checkout intent and asks the run checkout module
(`server/run-checkout.ts`) once for the directory, the run-state refusals and the claim; it never
checks the worktree or takes a claim itself ([ADR 0062](../adr/0062-one-module-decides-run-checkout-access.md)).
Each route follows this rule once a slice of hearsay-tools/cezarion#3158 has migrated it. Until then the route keeps its own handler checks, and a change to it follows its Table A row in the [run checkout spec](../../.ai/specs/2026-11-10-run-checkout-module.md#table-a-each-route-and-its-checks-in-todays-order).

Import a contract VALUE from the module that defines it, never through a package root. The
service writes `@open-mercato/cezar-contract/<module>`. The cockpit writes
`@open-mercato/cezar-api-client/contract/<module>`, or `@open-mercato/cezar-api-client/<path>` for
the api-client's own modules. Both roots re-export every contract module, delegation's schemas
among them, so one value imported through a root loads them all, and an edit to any shared schema
then reruns tests that never use it (hearsay-tools/cezarion#1237). Types still come from the
roots, as `import type`. The lint rule `cez/contract-root-import` refuses every other root
import and names the subpath for each value.

## Home recovery

The workspace-only `/api/v1/home/recovery` GET returns the `home-recovery` contract.
POST `/home/recovery/restore` and `/home/recovery/accept` accept `{file, detectedAt}` using the
same HomeStore allowlist as the CLI, never a free filesystem path. Their successful
response is the fresh snapshot; a recovery failure returns `{error}` with 409.
They use the normal origin guard and require `localHandoff`; hosted sessions receive 403. Remote-settings grant files are host-CLI-only and receive 403 even locally. GET uses the same read boundary as workspace config. No file content is returned.

Recovery actions apply only to the incident named by `detectedAt`. A newer incident returns 409; an already resolved incident returns the current snapshot without writing. Explicit CLI backup restore can still select retained backups when no incident is open.
MCP token files (`mcp-tokens/<port>.json`) are also host-CLI-only and receive 403 on home-recovery mutations even locally.

## Plugin HTTP routes, server slots, and Streamable HTTP MCP (`/api/v1/mcp`)

Plugin HTTP routes register through one shared register-then-seal registry (`SquawkPluginApi.registerHttpRoute`, `core/http-route-registry.ts`), seal at runtime boot (`boot.ts`), and mount via `server/plugin-http-routes.ts` outside `AppType` RPC inference ([ADR 0073](../adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md)):

- **Single-path handlers** (`kind?: 'handler'`, e.g., bundled `mcp` at `/api/v1/mcp`, hearsay-tools/squawk#4402, and `hosts-gateway` at `/api/v1/hosts/:hostId/api/v1/*`, hearsay-tools/squawk#4540) mount at their exact path or pattern behind the global `/api/*` request-origin guard and before the SPA catch-all, with optional `managesBodyLimit: true` and `skipCompression: true` (both checked directly against Hono's `matchedRoutes(c)` so exemptions always match Hono's router).
- **Hono route bundles** (`kind: 'bundle'`, `scope: 'project' | 'workspace'`, hearsay-tools/squawk#4441) mount project bundles under both `/api/v1/p/:projectId` and `/api/v1` (behind the origin guard, `resolveProjectScope`, and `withProjectAdmission`) and workspace bundles under `/api/v1` (behind the origin guard only). Bundled features whose routes the cockpit calls keep typed `hc` coverage via schema types in `packages/api-client` composed into `createSquawkClient<AppType | AutomationsAppType | ReportsAppType | WebhooksAppType>()` (`packages/api-client/src/automations-routes.ts`, `packages/api-client/src/reports-routes.ts`, `packages/api-client/src/webhooks-routes.ts`), pinned bidirectionally by `contract-parity.automations.test.ts`, `contract-parity.reports.test.ts`, and `contract-parity.webhooks.test.ts`. The reports list `GET /api/v1/p/:projectId/reports` (`reportsQuerySchema`) takes `q` (search), `before` (an opaque cursor), `limit` (1–100) and `runId` (one task's reports; any other key is a 400). The filters combine; the order is newest first, one row per `(runId, groupKey)` pointing to the latest version with `groupKey`, `versionCount`, and oldest-to-newest `versionIds`, and an unknown `runId` returns an empty list.
- **Server lifecycle hooks and capabilities** register through `SquawkPluginApi.registerServerHook` (`core/server-hook-registry.ts`) and `SquawkPluginApi.registerCapability` (`core/capability-registry.ts`), providing `onProjectStoreOpened(project)` (fired synchronously once per served `RunStore` before recovery from `serve-command.ts`, `workspace-projects.ts` `prepareManager`, and `createApp`), per-project keyed state, `cockpitOrigin` (resolved when the listener binds, or `''` on `createApp` without a listener), `projects.resolveId(raw)` and `projects.registryEntry(raw)`, narrow `startRun`, generic `setToolService(key, service)`, `runSearchLabels`, open `WorkspaceEventBus` event names, `workspaceSummaryFeed` (`generation`, `emitSummary`, `hasSummarySubscribers` for `?runs=summary`-only frames without touching the local run `seq`), and `/api/v1/health` capability booleans without feature imports in `server/`.

The bundled `webhooks` feature (`features/webhooks/`, hearsay-tools/squawk#4569) registers its CLI command (`webhook`), launch part (`webhooks`, order `20`), project route bundle (`/agent-webhooks`, `/agent-webhooks/:webhook`), workspace route bundle (`/projects/:projectId/webhook/test`, `/projects/:projectId/webhooks*`), server hook (`webhooks`), and `capabilities.webhooks` capability. `POST /runs` and `POST /runs/:id/notify` stay core: `notify: true` checks `capabilities().webhooks === true` first and answers `400` (`Webhooks are not available on this cockpit`) before the per-project webhook check; `notify: false` still clears the field; the feature listens for `handoff` events with `notify: true` on `run.event` to send `task.subscribed`.

The bundled `mcp` feature (`features/mcp/http.ts`) mounts stateless Streamable HTTP (`WebStandardStreamableHTTPServerTransport`, `sessionIdGenerator: undefined`, `keepAliveMs: 15_000`) at `POST /api/v1/mcp`, calling the shared `task-cli` operations in-process via `app.fetch` (synthetic loopback `Host`, no `Origin`). It rejects any `Origin` header (`403`), enforces a 1 MiB body cap (`413`), returns `404` when no token is configured for the cockpit port (or `HSQ_MCP_TOKEN`), verifies `Authorization: Bearer <token>` with SHA-256 + `crypto.timingSafeEqual` (`401` + `WWW-Authenticate: Bearer` on missing/invalid/Basic auth), and returns `405` (`Allow: POST`) on non-`POST` methods. Project-scoped tokens filter `project_list` and reject any `task_*` call targeting another project or `project: "all"`.

The bundled `hosts` feature (`features/hosts/`, [Remote hosts](hosts.md), [ADR 0077](../adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md)) mounts a workspace-scoped route bundle at `/api/v1/hosts`, `/api/v1/hosts/projects`, `/api/v1/hosts/signals`, `/api/v1/hosts/runs-index`, `/api/v1/hosts/runs-search`, and `/api/v1/hosts/:id` (`HostsAppType` in `packages/api-client/src/hosts-routes.ts`, composed into `mainCez` via `createSquawkClient<AppType | HostsAppType>()` and pinned by `contract-parity.hosts.test.ts`, hearsay-tools/squawk#4537, hearsay-tools/squawk#4539, hearsay-tools/squawk#4540, hearsay-tools/squawk#4541), a streaming gateway handler at `ALL /api/v1/hosts/:hostId/api/v1/*` (`hosts-gateway`, `managesBodyLimit: true`, `skipCompression: true`, `features/hosts/gateway.ts`), and the `hosts` server lifecycle hook owning per-host SSH supervisors (`features/hosts/supervisor.ts`), registry reconciliation (`features/hosts/registry-reconciler.ts`), and the in-memory host task index (`features/hosts/runs-index.ts`). All connected-host requests across the gateway, `/api/v1/hosts/projects`, the task index reader, and `/api/v1/hosts/runs-search` enforce one shared admission check (`features/hosts/admission.ts`: saved in `<config>/hosts.json`, same entry fingerprint as the supervisor tracks, state `connected`, live loopback tunnel port). `GET /api/v1/hosts` answers every session with `id`, `label`, and live `state` (`connecting`, `connected`, `unreachable`, `needs-node`, `version-mismatch`, `not-hosted`, `identity-changed`, `several-servers`, `paused`, `cannot-persist`) only (plus a path-free `warning` if `<config>/hosts.json` cannot be parsed); sessions with `settingsAdmin` (ADR 0055) additionally receive admin-only host fields (`reason`, `kind`, `sshAlias`, `installId`, `port`, `addedAt`) and read-only `sshSuggestions` parsed from `~/.ssh/config`. `GET /api/v1/hosts/projects` answers every session with local projects plus each saved host's `id`, `label`, `state`, and `projects` (queried through the gateway for connected hosts within a 5 s deadline and a 1 MiB response cap; non-connected hosts return `projects: []`, a failed read on a connected host returns `projects: null`, hosts removed during the call are omitted, admin-only fields are never returned, and each project entry carries an optional server-computed `repoIdentity` from `remoteRepositoryIdentity` on `projectListEntrySchema` for **Run on** matching, hearsay-tools/squawk#4542). `GET /api/v1/hosts/runs-index[?hostId=<id>]` answers every session strictly from memory (never waiting for a host and never carrying local rows or admin-only fields) with host-stamped `runs`, per-host `{ id, label, state, stale, loaded, truncated, referenceStatuses, perProjectLimit? }`, and `{ generation, eventSeq }` fencing the summary-mode host delta events (`host-run-summary`, `host-run-deleted`, `host-usage`). `GET /api/v1/hosts/runs-search` fans out `?q=&limit=` concurrently across admitted connected hosts within a 5 s per-host deadline (starting no connection attempt), merges host-stamped matches, and lists every unanswered saved host with its closed reason class (`not-connected`, `deadline`, `error`). `POST /api/v1/hosts`, `PATCH /api/v1/hosts/:id`, and `DELETE /api/v1/hosts/:id` require `settingsAdmin` and answer `409` otherwise (`POST /api/v1/hosts` and `hsq host add` reserve `projects`, `runs-index`, `runs-search`, and `signals` while saved `hosts.json` entries stay readable), reconciling supervisors and the host task index after each registry write. `ALL /api/v1/hosts/:hostId/api/v1/*` sits behind the global `/api/*` guard, skips main-server response compression so responses stream unbuffered without double-compressing, streams framed request bodies (validated `Content-Length` or explicit `Transfer-Encoding: chunked` for every method, failing closed on length mismatch) and response bodies (including SSE) to `127.0.0.1:<tunnelPort>` with a fixed request-header allowlist (no `Origin`, `Cookie`, or `Authorization`), forwards response headers through a denylist (dropping hop-by-hop headers including `proxy-connection`, Connection-nominated headers, `set-cookie`, `access-control-*`, `strict-transport-security`, `clear-site-data`, `service-worker-allowed`, `alt-svc`, `refresh`, `www-authenticate`, and `location` so security headers such as `content-security-policy` stay intact), never forwards WebSocket upgrades (real WebSocket upgrades on a gateway path never reach Hono — `server/upgrade-router.ts` closes the unmatched socket with no HTTP answer; in-process or non-upgrade requests carrying `Upgrade` or `Connection: upgrade` reach the gateway and receive `400 host-upgrade-unsupported`), refuses nested gateway paths (matching decoded segments, `404 host-nested-gateway-unsupported`) and 3xx redirects other than `304 Not Modified` (`502 host-unexpected-redirect`), bounds on-demand connect at 10 s, upload write-idle stalls at 60 s, and response-header arrival at 60 s for `GET`/`HEAD` and 630 s for other methods (`502 host-unreachable`, with no body deadline for SSE), maps non-connected host states to `502 host-unreachable` or `409 host-*` (all gateway error answers carry `cache-control: no-store`), and answers `404` for unknown or replaced host ids. Every server also serves `GET /api/v1/workspace/identity` (`server/workspace-identity-routes.ts`, in `AppType`), returning `{ installId, version }` from the home install marker (`home/install-marker.ts`).

A committed migrated home also reports `legacy-change` rows
with `canImport`. POST `/home/recovery/import` takes the same `{file, detectedAt}` and
uses the same local-only and host-CLI grant guards. Import performs a three-way merge
through HomeStore and requires its backup to succeed. `/accept` means Ignore for a
legacy row: it keeps the live file and records the observed legacy hash and next merge
base. Deleted legacy files are Ignore-only.

## PR wait observations

The `ci-wait` contract includes `stuck` for a checks wait that has observed a check run
as QUEUED for at least the built-in 15-minute bound. The diagnostic names the
checks and observed queued minutes, then gives the close-and-reopen recovery.
The clock starts at first observation and resets after a cockpit restart. Head changes
and conflicts retain precedence. Merge waits and in-progress checks do not use
this outcome. The result uses the existing bounded diagnostic and checks fields.

## Server-held task waits

`POST /api/v1/p/:projectId/runs/wait` (mirrored at `/api/v1/runs/wait`) holds client task waits
on the server (`packages/cezar/src/server/task-wait.ts`, contract in
`packages/contract/src/task-wait.ts`, hearsay-tools/squawk#4705). The request takes `ids` (1–32),
`mode` (`one` | `any` | `all`, default `any`), `for` (non-empty unique subset of `attention` and
`settled`, default `['attention']`; `message` is refused with `400`), `timeoutSeconds` (1–1800,
default 120), and `holdSeconds` (1–60, default 25). Every target is evaluated solely through
`matchTaskWait` and `combineTaskWaitMode` (`workflows/run/task-wait-match.ts`), matching parked
task-wait semantics (`task_wait` / `hsq task wait` inside a task). If not immediately satisfied, the handler subscribes to
`store.lifecycle` (`run.attention-changed`, `run.execution-ended`, `run.deleted`, `store.closed`)
for up to `min(timeoutSeconds, holdSeconds)` seconds, answering `{ done: false, timedOut: false }`
on an intermediate chunk, `{ done: false, timedOut: true }` at the final timeout, and `503` on
`store.closed`. Client aborts unsubscribe and clear timers at once. Local tasks arm zero poll
timers; only requests naming at least one foreign-owned task (`runOwnership(id) === 'foreign'`)
arm a 5 s cold-recheck timer. The route sits behind the global `/api/*` Host/Origin guard (`403`)
and project scope/admission middleware.
