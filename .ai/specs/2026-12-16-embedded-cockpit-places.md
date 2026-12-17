# Let plugins fill embedded cockpit places as data
Status: done

Spec and plan for epic hearsay-tools/squawk#5450 ([roadmap step 6](2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots)), written under hearsay-tools/squawk#5451 and recorded in [ADR 0084](../../docs/adr/0084-embedded-cockpit-places.md). Builds on [cockpit items](2026-12-15-cockpit-items.md) ([ADR 0082](../../docs/adr/0082-cockpit-items.md)) and [plugin screen components](2026-12-15-plugin-screen-components.md) ([ADR 0083](../../docs/adr/0083-plugin-screen-components.md)).

## Goal

Reports and Automations screens already load as plugin modules (hearsay-tools/squawk#5397), and their navigation links and task activity lines already come from server data (hearsay-tools/squawk#5382). However, cockpit source in `packages/web/src` still hardcodes both features in embedded places that core screens draw: task tabs, task-list origin filters, task-row labels and sidebar marks, screen sub-route titles and project-switch checks, in-app link prefixes, workspace event names, and the GitHub page masthead action.

This epic opens those embedded places through server-described data registrations, moves Reports and Automations onto them, removes all remaining Reports-feature and Automations names from `packages/web/src` production code, and adds a lint guard so neither feature name returns.

## Out of scope

- Product code changes in this task (hearsay-tools/squawk#5451): delivered across slices S1 through S6 (hearsay-tools/squawk#5458 through hearsay-tools/squawk#5463).
- Webhooks embedded places (project settings field, new-task switch, task menu item with dialog, header status, sidebar mark, transcript lines): a later epic that adds a component place after hearsay-tools/squawk#5446 lands.
- Activity and GitHub full screens, the Preview pane, and the Workers section of a task: later step-6 epics.
- Core HTML report files of a task and their reader (`components/html-report-frame.tsx`, `lib/html-report.ts`, `lib/report-title.ts`, `routes/task-git/report-reader.tsx`, `routes/task-thread/report-cards.tsx`, `/tasks/:id/report*`, `/runs/:id/artifacts*`): core code on core routes; stays in core.
- Migrating saved SQLite provenance fields (`runs.data.automation`, `runs.data.automationTrigger`, `automation_runs`) or moving server feature code out of the repository.
- A stability promise for any cockpit place or installing plugins from npm or git (`VISION.md` Principle 5).

## Done when

- Outcome: `packages/web/src` production code names neither Automations nor the Reports feature; Reports supplies task tabs through `registerCockpitTaskTab`; Automations supplies task-list filters, task-row labels, screen metadata, and the GitHub page action through plugin registrations; every embedded place degrades cleanly when a plugin is absent or disabled (`HSQ_AUTOMATIONS=0`).
- Proof: all six child issues (hearsay-tools/squawk#5458 through hearsay-tools/squawk#5463) are closed; `cez/no-plugin-feature-in-cockpit` and CSS checks pass with zero baseline exceptions and fail on planted Reports and Automations names; CI loads Reports from `<config>/plugins/reports/`, opens a task report tab, and reads the report; a host-folder fixture plugin browser spec proves task tab, task-list filter, and task-row label appear when loaded and vanish when absent; existing Reports, Automations, GitHub, project-switch, and task-list browser specs pass unchanged; remote-host tests confirm embedded data places work through the host gateway without loading remote plugin code.
- Failure: a malformed, duplicate, colliding, or unauthorized registration rolls back the entire plugin setup with no partial state; a throwing or invalid runtime provider is omitted without breaking sibling providers or the task/list view; an unknown `filter` ID on bulk routes (`POST /runs/archive-finished`, `POST /runs/read-all`) fails closed with HTTP 400.

## Evidence

Recounted on `origin/main` at `c06c4ce8d` (identical to `524878cc4` for Reports and Automations files). All paths below are relative to `packages/web/src/` unless prefixed otherwise, excluding `*.test.*` and `*.testkit.*`.

### Three meanings of "report"

1. **The Reports feature** (leaves `packages/web/src`): saved report snapshots, `api/reports.ts`, `api/reports-live.ts`, `capabilities.reports`, `ReportsAppType`, routes `/reports` and `/reports/state`, topic `reports:project:<id>`.
2. **HTML report files of a task** (stays core): `components/html-report-frame.tsx`, `lib/html-report.ts`, `lib/report-libraries.ts`, `lib/report-surface.ts`, `lib/report-title.ts`, `plugin-kit/list-detail-reader.tsx`, `routes/task-git/report-reader.tsx`, `routes/task-git/publication-link.ts`, `routes/task-git/artifact-version-controls.tsx`, `routes/task-git/file-preview.tsx`, `routes/task-git/linked-file-preview.tsx`, `routes/task-git/task-files.tsx`, `routes/task-thread/report-cards.tsx`, core routes `/tasks/:id/report` and `/tasks/:id/report/:reportId` in `routes.tsx`, and core endpoints `/runs/:id/artifacts*`.
3. **An agent report sent to a webhook** (stays for Webhooks epic): `webhook.report` in `routes/task-thread/thread-fold-reducers.ts` and webhook settings copy.

Of 123 non-test files matching `report` in `packages/web/src`, 5 are direct Reports-feature files, 5 are shared task-tab host files that hardcode report-tab plumbing, 23 belong to core HTML report files/comments, 4 belong to webhooks, and the rest are unrelated English or internal names (`data-reports-dirty`, `reportedState`, `reportReady`).

### Complete inventory of cockpit places (recounted on `c06c4ce8d`)

#### Reports (5 direct feature files + 5 shared task-tab host files = 10 files)

| Place | Files (`packages/web/src/`) | Current coupling | Target slice |
| --- | --- | --- | --- |
| Task page report tabs & freshness | `api/reports.ts`, `api/reports-live.ts`, `routes/task-thread/preview/task-preview-layout.tsx`, `lib/capabilities.ts` | `useTaskReports` (paginated `GET /reports?runId=...`), `ReportsFence` (`reports:project:*`, `/reports/state`), `useWholeReads`/`useNamedSince`, `useReportsAvailability`, `findReportById` from `contract/reports` | S4 |
| Task header tab UI & redirect plumbing | `routes/task-thread/run-header.tsx`, `routes/task-thread/run-header.css`, `routes/task-thread/item-tab-fold.ts`, `routes/task-thread/preview/task-page.ts`, `routes/task-thread/report-notice.ts` | Hardcoded `ReportTabRef`, `ReportsTab` (`[data-slot="run-tabs-reports"]`), `reportMissing` redirect | S4 |
| Typed client union | `api/client-core.ts` | `ReportsAppType` in `cez` and `clientForHost` | S4 |

Outside `packages/web/src`, `packages/contract/src/live-coordination.ts` (`allowedLiveRead`) still allowlists `/reports/state` for `ListDetailScreen`'s shared-worker polling; it is outside `packages/web/src` and stays untouched by this epic.

#### Automations (32 working production files; 6 comment-only files excluded)

| Place | Files (`packages/web/src/`) | Current coupling | Target slice |
| --- | --- | --- | --- |
| Unused production code | `api/client-project.ts` (10 unused functions), `routes/new-task-form.ts` (`buildAutomationTask`), `lib/capabilities.ts` (`automationsAvailable`, `reportsAvailable`), `components/task-status-groups.tsx` (`TaskOriginRow`, `TaskOriginLine`), `routes/task-flows.css` (`.automation-editor`, `[data-route="automations"]`, `[data-slot="automation-inline-log"]`) | Dead exports and duplicated CSS (live screen styles already live in `features/automations/screen-src/automations.css`) | S1 |
| Tasks pages origin filter (`?origin=`, chips, empty states, URL state) | `lib/task-origin.ts`, `lib/task-groups.ts` (`sectionTasksPath`), `lib/global-tasks.ts`, `components/task-status-groups.tsx` (`OriginFilter`), `routes/task-list-parts.tsx`, `routes/tasks-overview-url-state.ts`, `routes/tasks-overview.tsx`, `routes/global-tasks.tsx`, `routes/global-tasks-filter-bar.tsx` | Closed `TaskOrigin = 'all' \| 'direct' \| 'automations'` predicate on `run.automationId` | S2 |
| Sidebar origin filter | `lib/sidebar-origin.ts`, `components/sidebar-origin-filter.tsx`, `components/task-quick-list.tsx` | `useAutomationsAvailable()`, per-host `cez-sidebar-origin`, `Needs you` exemption | S2 |
| Bulk actions by origin | `api/client-runs.ts`, `routes/global-tasks-hosts.ts`, `components/sidebar-archive.ts` (plus server `runs-routes.ts`, `run-archive.ts`, `run-read-flags.ts`, `contract/run-requests.ts`, `contract/run-predicates.ts`) | Core routes `POST /runs/archive-finished` and `POST /runs/read-all` take `{ automation?: boolean }` | S2 |
| Task-row label, sidebar mark, search text | `api/queries-runs.ts` (`useAutomationNames`), `lib/task-model.ts`, `lib/tasks-table.ts` (`extras.automation`), `components/task-table.tsx` (`AutomationBadge`), `components/task-quick-list.tsx` (`AutomationMark`, `AutomationNameContext`), `routes/tasks-overview.tsx` (`DetailedTaskCell`), `routes/global-tasks.tsx` | Calls `GET /automations?archived=include` per `(hostId, projectId)` and joins on `run.automationId` | S3 |
| Screen sub-routes & project-switch entity check | `routes.tsx` (`matchProjectRoute` hardcodes `/automations/*`), `lib/project-switch.ts` (`checkAutomation` calling `getAutomations`), `api/client-project.ts` (`getAutomations`) | Hardcoded sub-route matching and entity existence lookup | S5 |
| Screen sub-route titles | `lib/page-title.ts` | Hardcoded `/automations/new` and `/automations/:automationId` title suffixes | S5 |
| In-app link prefix check | `routes/task-thread/file-links.ts` (`COCKPIT_PATH`) | Hardcoded `automations` (and obsolete `inbox`) in `COCKPIT_PATH` regex | S5 |
| Workspace event forwarding | `api/global-events.tsx` (`WORKSPACE_EVENT_NAMES`) | Hardcoded `'automation-change'` in fixed listener allowlist and invalidation exclusion | S5 |
| GitHub page masthead link | `routes/github/github.tsx`, `routes/github/github-masthead.tsx` | Hardcoded `useAutomationsAvailable()` and `<Link to="/automations/new">Set up automations</Link>` | S5 |
| Capability hooks & typed client union | `lib/capabilities.ts` (`useAutomationsAvailability`, `useAutomationsAvailable`), `api/client-core.ts` (`AutomationsAppType`) | Feature-named hooks and Hono client union member | S5 |
| Saved prompt template migration | `lib/prompt-templates.ts` | Drops removed `'create-automation'` ID from stored user templates; stays as data migration | Kept (allowlisted) |

Additional verified facts:
- `packages/api-client/src/contract/automation*.ts` (7 files) has zero importers in `packages/web`, but `packages/cezar/src/lint/contract-shims.ts` enforces a 1-to-1 mirror shim for every file in `packages/contract/src/`. Those 7 shims stay until feature contracts leave `packages/contract/` and are not deleted in S1.
- Existing E2E tests assert `[data-slot="task-row-automation"]` (`task-status-groups.e2e.ts`, `quick-list.e2e.ts`), `[data-slot="origin-filter"] [data-origin="automations"]` (`task-status-groups.e2e.ts`), and `[data-slot="run-tabs"] > a[href=".../report/..."]` (`reports.e2e.ts`). Deriving `data-slot` and `data-origin` from the provider's registered ID (`automation`, `automations`, `reports`) keeps every existing browser spec passing unchanged with zero feature names in `packages/web/src`.

## Decisions

### Product decisions (owner approved, 2026-12-16)

1. **Task tab freshness and missing-item redirect:** Serve the complete, bounded tab list per task on `GET /runs/:id/cockpit-items` (pure data, grouped by provider), push invalidation through a core `cockpit-items-changed` workspace event, and keep one general fresh-read missing-target redirect rule in the core task layout. Delete `api/reports.ts`, `api/reports-live.ts`, and `ReportsFence` from `packages/web/src`.
2. **Task-list filter, bulk routes, and saved run data:** Plugins register server-applied task-list filters (`registerCockpitTaskFilter`). The server projects matching `cockpitFilters` and batch-resolved `cockpitRowLabels` onto `RunSummary` at response and SSE time. Bulk routes (`POST /runs/archive-finished`, `POST /runs/read-all`) replace `{ automation?: boolean }` with `{ filter?: string }` (`"direct"` or a registered filter ID; HTTP 400 on unknown ID; no alias). Saved SQLite provenance (`runs.data.automation`, `runs.data.automationTrigger`, `automation_runs`, stored `RunSummary.automationId`) stays unmigrated so upgrades keep opening saved runs without a schema migration.
3. **Disabled Automations (`HSQ_AUTOMATIONS=0`) on task rows and filters:** Hide both the Automations origin filter and its task-row badge and sidebar mark via `enabled: automationsEnabled`, matching its hidden navigation link. Keep the plain-text `"Launched by Automation"` activity line on the task page per [ADR 0082](../../docs/adr/0082-cockpit-items.md).
4. **GitHub page "Set up automations" link:** Add a small data place (`registerCockpitPageAction`, published in `health.cockpitPageActions`) so Automations registers the `/github` masthead action and `routes/github/` holds zero Automations names and zero guard exceptions.
5. **ADR location:** Write a new standalone [ADR 0084](../../docs/adr/0084-embedded-cockpit-places.md) recording all embedded places, the unified data-vs-component rule, and the remote host rule.

### Place summary: shape, bounds, order, and absent-plugin behavior

All four embedded places and all screen registration additions in this epic are **data** rendered by cockpit components. Every registration stages inside `runPluginSetup`, validates atomically (rolling back the entire plugin on any error or conflict), and seals at boot (`boot.ts`). Each new embedded place (`taskTab`, `taskFilter`, `taskRowLabel`, `pageAction`) owns its own unique-ID namespace (keyed by `(place, id)`), separate from the existing [ADR 0082](../../docs/adr/0082-cockpit-items.md) navigation and task-line namespace, so `reports` can own both `navigation:reports` and `taskTab:reports` and `automations` can own both `navigation:automations` and `taskFilter:automations`. Duplicate IDs within the same place namespace roll back the whole plugin setup. All strings are trimmed, nonblank, control-char-free plain text rendered as text.

| Place | Kind | Registration API | Wire surface | Schema bounds | Order | Without plugin / disabled |
| --- | --- | --- | --- | --- | --- | --- |
| Task tab | Data | `registerCockpitTaskTab` | `GET /runs/:id/cockpit-items` (`tabGroups`) | Group `id` `cockpitItemIdSchema` (`taskTab` namespace), `groupLabel?` ≤ 80 chars, `icon?` ≤ 80 chars, `targetKind?` `'artifact'`, `truncated?` boolean, `incomplete?` boolean; max 100 tabs per provider per run (overflow truncates and sets `truncated: true`); tab `id` ≤ 80 chars, `title` ≤ 120 chars, `matchIds?` max 64 strings (overflow truncates and sets `truncated: true`), `target` (`artifact` \| `page` \| `route`); optional `watch?(project, context)` demand hook | Groups sorted by `(order, id)`; tabs inside a group keep provider order (Reports: newest first) | Absent: no group emitted, no tabs shown, direct `/tasks/:id/report/:id` skips redirect and falls back to core `ReportReader` |
| Task-list filter | Data | `registerCockpitTaskFilter` | `health.cockpitTaskFilters` + `RunSummary.cockpitFilters` | `id` `cockpitItemIdSchema` (`taskFilter` namespace; forbids `'all'` and `'direct'`), `label` ≤ 40 chars, `emptyText?` ≤ 160 chars, `order` integer; max 16 filters per host; `matches(run, env)` sync predicate | `All`, `Direct`, then plugin filters by `(order, id)` (All Tasks unions live hosts by `id`, sorted by `(order, id)`) | Absent or `enabled(env) === false`: option omitted from `health` and `RunSummary.cockpitFilters`; with zero plugin filters, Tasks pages and Sidebar hide the origin filter strip; saved URL/storage filter coerces to `'all'` |
| Task-row label | Data | `registerCockpitTaskRowLabel` | `RunSummary.cockpitRowLabels` | `id` `cockpitItemIdSchema` (`taskRowLabel` namespace), `order` integer, `text` ≤ 80 chars, `icon?` ≤ 80 chars, `title?` ≤ 160 chars, `sidebarMark?` boolean (default `false`), `searchText?` ≤ 160 chars; max 4 labels per row | Sorted by `(order, id)` | Absent or `enabled(env) === false`: no label emitted, no table badge, no sidebar mark, no extra search text |
| Page action | Data | `registerCockpitPageAction` | `health.cockpitPageActions` | `id` `cockpitItemIdSchema` (`pageAction` namespace), `page` built-in or plugin route path (`^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$`), `label` ≤ 60 chars, `order` integer, `target` (`page` \| `route`, owned by same plugin), `enabled?` sync | Sorted by `(order, id)` per page; max 8 actions per page | Absent or `enabled(env) === false`: omitted from `health`; target page renders no button |
| Screen metadata additions | Data | `registerCockpitScreen` (extended) | `health.cockpitScreens` + `GET /api/v1/p/:projectId/cockpit/screen-entity` | `subRoutes?`: max 16 per screen, `path` relative literal/`:param` segments, `title?` ≤ 80 chars, `checkEntity?` boolean (requires `entityExists` handler on screen); `workspaceEvents?`: max 16 per screen, each `cockpitItemIdSchema`, forbidding core event names | `subRoutes` matched by React Router rank; `workspaceEvents` deduplicated union | Absent: no sub-route match, no title suffix, no entity check, no prefix entry, no workspace event subscription |

### Detailed design of the seven decisions

#### 1. Task tab (`registerCockpitTaskTab`, watcher demand, overflow, and `cockpit-items-changed`)

- **Registration:** `SquawkPluginApi.registerCockpitTaskTab({ id, order, groupLabel?, icon?, targetKind?, enabled?, tabs(project, run, env), watch?(project, context) })`.
  - `id` lives in the dedicated `taskTab` namespace (so Reports registers `id: 'reports'` without colliding with its `navigation:reports` item).
  - `tabs(project, run, env)` may be synchronous or async (bounded by a per-provider timeout of 5 s and isolated with `Promise.allSettled` + `runPluginSeam` so one failing or slow provider never hides other providers or the task).
  - Target validation at read time enforces the same ownership rules as [ADR 0082](../../docs/adr/0082-cockpit-items.md):
    - `{ kind: 'artifact', artifactId }` opens core `/tasks/:runId/report/:artifactId` (sideable beside Session; body stays `ReportReader` on core `/runs/:id/artifacts*` routes).
    - `{ kind: 'page', path }` must match a project screen registered by the same plugin (or a sub-path under it); navigates in place.
    - `{ kind: 'route', path }` must match a literal `GET` handler registered by the same plugin; opens in a new tab with `noopener,noreferrer`.
  - `matchIds?: string[]` lets a versioned group (such as Reports) map older snapshot IDs to the group's active tab without importing `findReportById` into `packages/web/src`.
- **Server response, overflow, and failure handling:** `GET /api/v1/p/:projectId/runs/:id/cockpit-items` extends `{ lines }` to `{ lines, tabGroups }`, where each group is `{ id, label?, icon?, targetKind?, truncated?, incomplete?, tabs }`.
  - When an installed plugin with `targetKind: 'artifact'` (Reports) finds 0 tabs for a run, it still emits `{ id: 'reports', label: 'Reports', icon: 'file-text', targetKind: 'artifact', tabs: [] }`. When the plugin is absent, no such group appears.
  - **Overflow does not drop the provider or cause false redirects:** if a provider returns more than 100 tabs for a run or a tab carries more than 64 `matchIds`, the server deterministically keeps the first 100 tabs and the first 64 `matchIds` per tab (provider order; newest first for Reports) and sets `truncated: true` on that group rather than rejecting the provider as invalid.
  - **Provider failure marks `artifact` groups non-authoritative:** if a `targetKind: 'artifact'` provider throws, times out (> 5 s), or returns invalid data, the server emits `{ id, label?, icon?, targetKind: 'artifact', incomplete: true, tabs: [] }` instead of omitting it silently, so another `artifact` provider cannot falsely trigger a missing-target redirect for the failed provider's artifacts. Non-artifact failing providers are omitted as before.
- **Watcher demand lifecycle and live invalidation without `ReportsFence`:**
  - **Streaming transport (SSE / WS):** Core reference-counts active task-page live subscribers per project (on the existing per-run event stream). When a project's task-viewer count transitions `0 → 1`, core calls each registered task-tab provider's optional `watch(project, context)` hook (isolated with `runPluginSeam`). Reports' `watch` acquires `reportsIndex(store).watch()`, keeping `ReportsWatch` scanning even while the `/reports` screen is closed. When the count drops `1 → 0` (last task-page subscriber disconnects), or on project disposal or server stop, core calls the returned disposer idempotently so idle projects stop scanning.
  - **Finite HTTP transport (WS/SSE blocked):** `global-events.tsx` already polls `GET /runs/:id/cockpit-items` on its periodic cadence. Inside Reports' `tabs(project, run, env)`, Reports calls `reportsIndex(store).markRead()` (renewing its 15 s demand lease) and reconciles that run before returning its tabs.
  - **Push invalidation:** Core exposes `notifyCockpitTaskItemsChanged(projectId, runId?, opts?)` on `ServerPluginContext` (emitting core workspace event `'cockpit-items-changed'` with `{ projectId, runId?, invalidateArtifacts?: boolean }`). `ReportsWatch` calls it on content changes. `global-events.tsx` listens for `'cockpit-items-changed'` and invalidates `queryKeys.runs.cockpitItems(...)` (and `[projectId, 'runs', 'artifacts']` when `invalidateArtifacts` is true).
- **Core fresh-read missing-target rule:** Because `GET /runs/:id/cockpit-items` returns the bounded tab list in one non-paginated response, `TaskPreviewLayout` replaces `useTaskReports`, `useWholeReads`, and `useNamedSince` with one small general hook on `useTaskCockpitItems` (where a tab matches `:reportId` when `:reportId` equals `tab.id`, appears in `tab.matchIds`, or — for `{ kind: 'artifact' }` targets — equals `tab.target.artifactId`):
  1. Only runs when at least one group in `tabGroups` declares `targetKind: 'artifact'` (so absent Reports sets `has = undefined` and lets `ReportReader` handle 404 directly).
  2. If any `targetKind: 'artifact'` group sets `truncated: true` or `incomplete: true` and `:reportId` does not match any returned tab (`tab.id`, `tab.matchIds`, or `tab.target.artifactId`), keeps `has = undefined` (no redirect to Session) so direct links to a 101st report, a 65th older version, or an artifact owned by a failed provider still load in core `ReportReader`.
  3. Otherwise (every `targetKind: 'artifact'` provider succeeded non-truncated), tracks the fetch count when the route's `:reportId` becomes active. If `:reportId` does not match any returned tab (`tab.id`, `tab.matchIds`, or `tab.target.artifactId`) and no fetch started after the route change, triggers one `refetch()` while keeping `has = undefined`.
  4. Once a post-navigation fetch succeeds with every `targetKind: 'artifact'` group complete and non-truncated and still without matching `:reportId`, returns `has = false` → `deriveTaskPage` redirects to `/tasks/:id` (`replace: true`) and `useReportMissingNotice` shows the one-shot toast.
- **Tab rendering in `RunHeader`:** A group with 0 tabs renders nothing; 1 tab (or a group without `label`) renders inline in `itemTabs` participating in `+N` overflow; 2 or more tabs in a labeled group render `[data-slot="run-tabs-<group.id>"][data-tab-group]` as a `<label> · N` dropdown menu (`run-header.css` styles `[data-tab-group]` so zero feature names stay in CSS).

#### 2. Task-list filter (`registerCockpitTaskFilter`), bulk routes, and saved run data

- **Registration:** `SquawkPluginApi.registerCockpitTaskFilter({ id, label, emptyText?, order, enabled?, matches(run, env) })`.
  - `id` rejects reserved values `'all'` and `'direct'`. `matches` is a synchronous predicate over frozen `CockpitTaskSummary` (`{ id, status, archived, automationId }`).
  - `GET /api/v1/health` publishes `cockpitTaskFilters: [{ id, label, emptyText?, order }]` filtered by `enabled(env)`.
- **Server projection onto `RunSummary`:** Every `RunSummary` list/stream path (`GET /run-summaries`, `GET /run-summaries/archived`, `GET /workspace/runs-index`, `WorkspaceRunFeed`) attaches `cockpitFilters?: string[]` in memory (omitted when empty; never written to SQLite). If any active filter predicate throws on a run, that evaluation is **`unknown`** (not `false`): the throwing filter ID is omitted from `cockpitFilters` and the server sets `cockpitFilterUnknown: true` on that `RunSummary` (omitted when no predicate threw).
- **Browser filtering:**
  - `origin === 'all'` matches every non-worker task.
  - `origin === 'direct'` matches tasks with `(run.cockpitFilters?.length ?? 0) === 0 && run.cockpitFilterUnknown !== true`.
  - `origin === <filterId>` matches tasks with `run.cockpitFilters?.includes(filterId) === true`.
  - Project Tasks and All Tasks (unioning `health.cockpitTaskFilters` across live hosts) render the origin strip whenever `cockpitTaskFilters` is non-empty. Sidebar (`SidebarOriginFilter`, preserving `Needs you` exemption and per-host `cez-sidebar-origin` storage) renders only when `cockpitTaskFilters` is non-empty **and** either at least one unarchived task matches a registered plugin filter or the active sidebar `origin !== 'all'` (preserving `packages/web/e2e/quick-list.e2e.ts` unchanged). When `cockpitTaskFilters` is empty, no origin filter strip renders on any surface and any stored/URL `origin` coerces to `'all'`.
- **Core bulk routes stop naming Automations:**
  - `POST /api/v1/p/:projectId/runs/archive-finished` changes `{ scope?, automation?: boolean }` to `{ scope?, filter?: string }`.
  - `POST /api/v1/p/:projectId/runs/read-all` changes `{ automation?: boolean }` to `{ filter?: string }`.
  - Server resolution: `filter === undefined` matches all; `filter === 'direct'` matches only runs where every active registered filter ran without error and returned `false` (any run where a filter predicate threw is treated as `unknown` and **excluded** from the `Direct` sweep so a plugin error can never archive or mark read a plugin-origin task); any other `filter` looks up the active registered filter by ID and applies `matches(run, env)` (excluding runs where that predicate throws), returning HTTP 400 (`unknown_filter`) if not found. `store.archive.archiveFinished(scope, predicate)` and `store.readFlags.markAllRead(predicate)` accept a generic `(run) => boolean` predicate instead of `automation?: boolean`. No backward-compatibility alias is kept (`VISION.md` Principle 5).
- **Why saved run data stays unmigrated:**
  - SQLite (`runs.db`) stores `runs.data.automation`, `runs.data.automationTrigger`, the schema-14 `automation_runs` index table, and healed `runs.summary.automationId` (`AUTOMATION_ORIGIN_HEAL_SQL`).
  - Upgrades must open existing saved runs without data loss (`VISION.md` Principle 5). Migrating those columns and JSON payloads is a `One-way door` database change touching core store files with no second run-launching plugin consumer yet (`VISION.md` Principle 2).
  - Keeping saved provenance in `runs.db` while projecting generic `cockpitFilters` and `cockpitRowLabels` at the HTTP/SSE boundary removes every Automations reference from `packages/web/src` and core bulk routes with zero migration risk.

#### 3. Task-row labels without N+1 requests (`registerCockpitTaskRowLabel`)

- **Batch projection design (zero extra HTTP requests):**
  - `SquawkPluginApi.registerCockpitTaskRowLabel({ id, order, enabled?, prepare(project, env) })`.
  - `prepare(project, env)` is synchronous and runs **once per project per list response** (receiving `{ id, root, dataDir }`, which works for both open `ProjectContext` projects and cold projects read from disk in `GET /workspace/runs-index`). It returns a lookup `(run: CockpitTaskSummary) => Omit<CockpitTaskRowLabel, 'id'> | null` or `null` to skip the project.
  - For a list of 500 runs in Project Tasks, All Tasks (across multiple hosts), or Sidebar, each provider executes `prepare` once per project (e.g., Automations loads its `Map<automationId, name>` once) and projects every row in `O(1)`.
  - Each valid label (`cockpitTaskRowLabelSchema`, max 4 per row, sorted by `(order, id)`) attaches to outgoing `RunSummary.cockpitRowLabels` in `GET /run-summaries`, `GET /run-summaries/archived`, `GET /workspace/runs-index`, and `WorkspaceRunFeed` (never persisted to SQLite).
  - When a plugin renames or deletes a backing entity (e.g., Automations edits an automation name), it calls `notifyCockpitTaskRowLabelsChanged(projectId)` on `ServerPluginContext` (emitting core workspace event `'cockpit-row-labels-changed'`), and `global-events.tsx` refreshes active run lists so labels update live.
- **Cockpit rendering and search:**
  - `TaskTable` and `DetailedTaskCell` render each entry of `run.cockpitRowLabels` as a pill (`data-slot="task-row-label"`, `data-label-id={label.id}`, shipped icon fallback, `title={label.title ?? label.text}`).
  - Sidebar `RunRowMetaLine` renders labels with `sidebarMark: true` as `<span data-slot={`task-row-${label.id}`} role="img" aria-label={label.title ?? label.text} title={label.title ?? label.text}>` with the mapped icon. Automations registers `id: 'automation'`, producing `data-slot="task-row-automation"` and `aria-label="Automation: <name>"` with zero feature names in `packages/web/src`.
  - Header and global search (`lib/tasks-table.ts`, `lib/global-tasks.ts`, `contract/run-search.ts`) match `run.cockpitRowLabels.map(l => l.searchText ?? l.text)` as generic `rowLabels` (replacing `extras.automation`).
  - `useAutomationNames` (`api/queries-runs.ts`) and `AutomationNameContext` (`task-quick-list.tsx`) are deleted completely.

#### 4. Screen registration additions (`registerCockpitScreen`)

Extend `CockpitScreenDefinition` and `health.cockpitScreens` with three data declarations (and derive the fourth automatically from `screen.route`):

1. **Sub-route titles (`subRoutes`):** Optional array (max 16 entries) of `{ path, title?, checkEntity? }` where `path` is relative to `screen.route` (e.g., `'new'`, `':id'`, `':id/log'`). `lib/page-title.ts` matches `projectPath` against registered `screen.subRoutes` and appends `' / ' + subRoute.title` when present, removing hardcoded Automations title checks.
2. **Project-switch entity check (`subRoutes[].checkEntity` + `entityExists`):** A screen with any `checkEntity: true` sub-route supplies `entityExists(project, params, env): boolean | null | Promise<boolean | null>` on `registerCockpitScreen`.
   - Core mounts `GET /api/v1/p/:projectId/cockpit/screen-entity?screenId=<id>&path=<subRoutePath>&<params>` (note: under `/api/v1/p/:projectId/cockpit/`, outside `/api/v1/cockpit/screens/` so it flows cleanly through the host gateway as JSON `{ exists: boolean | null }`).
   - `routes.tsx` (`matchProjectRoute`) matches registered `screen.subRoutes` generically (removing hardcoded `/automations/*` rules).
   - `lib/project-switch.ts` calls `GET /api/v1/p/:targetProject/cockpit/screen-entity` whenever the matched screen sub-route sets `checkEntity: true`, mapping `true` (keep sub-route), `false` (fall back), and `null` (disabled/unknown). `checkAutomation` and `getAutomations` are deleted.
3. **In-app link prefixes (`file-links.ts`):** Derived directly from `health.cockpitScreens` (`screen.route` matched at segment boundary `^<route>(?:\/|[?#]|$)`) passed via `TaskFileContextValue.screenRoutes`. `COCKPIT_PATH` drops `automations` and obsolete `inbox` with zero extra registration field.
4. **Workspace event names (`workspaceEvents`):** Optional string array (max 16 per screen, each `cockpitItemIdSchema`, rejecting core event names `project-added`, `project-removed`, `checkout-progress`, `project-ready`, `cockpit-items-changed`, `cockpit-row-labels-changed`). `api/global-events.tsx` attaches `EventSource` listeners for the union of registered `workspaceEvents` from `health.cockpitScreens` and dispatches them only to `onWorkspaceEvent` listeners (never invalidating project lists), removing `'automation-change'` from `WORKSPACE_EVENT_NAMES`.

#### 5. GitHub masthead link (`registerCockpitPageAction`)

- `SquawkPluginApi.registerCockpitPageAction({ id, page, label, order, target, enabled? })` stages alongside `registerCockpitNavigation` in `core/cockpit-items.ts`.
- `target` uses `cockpitTaskTargetSchema` (`page` targeting a screen or sub-path registered by the same plugin, or `route` targeting a literal `GET` handler registered by the same plugin).
- `GET /api/v1/health` publishes `cockpitPageActions` (filtered by `enabled(env)`, sorted by `(order, id)`, max 8 per page).
- Automations registers `{ id: 'github-setup-automations', page: '/github', label: 'Set up automations', order: 10, target: { kind: 'page', path: '/automations/new' }, enabled: automationsEnabled }`.
- `routes/github/github-masthead.tsx` renders `usePageActions('/github')` as `<PageShellActionButton variant="outline" asChild>`, removing `useAutomationsAvailable` and `/automations/new` from `routes/github/` with zero guard exceptions.

#### 6. Typed client union (`packages/web/src/api/client-core.ts`)

- S4 removes `ReportsAppType` from `packages/web/src/api/client-core.ts` once `api/reports.ts` and `api/reports-live.ts` are deleted.
- S5 removes `AutomationsAppType` from `packages/web/src/api/client-core.ts` once `getAutomations` is deleted from `api/client-project.ts`.
- `cez` and `clientForHost` keep only `<AppType | ActivityAppType | WebhooksAppType>` until Activity and Webhooks move in later epics. `packages/api-client/src/{automations-routes,reports-routes}.ts` stay only for server contract-parity tests.

#### 7. Cockpit source guard and planted-name proof

Add AST rule `cez/no-plugin-feature-in-cockpit` in `packages/cezar/src/lint/no-plugin-feature-in-cockpit.ts` (registered in `plugin.ts`, `.oxlintrc.json`, and `plugin.test.ts` with zero baseline) plus a matching CSS check in `packages/cezar/src/lint/design-guardian-css.ts`.

- **Scope:** All non-test, non-testkit files under `packages/web/src/**/*.{ts,tsx,css}`.
- **Blocked patterns (defined by imports, capabilities, API/route paths, topics, events, feature IDs, and fields — never the bare English word `report`):**
  1. **Imports:** Any import (value or type) from `@open-mercato/cezar-api-client/contract/automation*`, `@open-mercato/cezar-contract/automation*`, `@open-mercato/cezar-api-client/contract/reports`, `@open-mercato/cezar-api-client/contract/reports-constants`, `@open-mercato/cezar-contract/reports`, `@open-mercato/cezar-contract/reports-constants`, `@open-mercato/cezar-api-client/automations-routes`, `@open-mercato/cezar-api-client/reports-routes`, `@/api/reports`, `@/api/reports-live`, or relative equivalents; any import specifier naming `AutomationsAppType`, `ReportsAppType`, `AutomationsRoutesSchema`, or `ReportsRoutesSchema`; and any Automations or Reports-feature type or value symbol imported from the `@open-mercato/cezar-api-client` or `@open-mercato/cezar-contract` barrels (including `import('…').<Name>` type imports), while allowing core HTML report helpers (`reportTitle`, `ReportTitle`) and non-Reports-feature contract symbols (`WorkerChangeReport`, `SendAgentReport*`).
  2. **Capabilities and local aliases:** Any `.automations` or `.reports` property read or destructuring on `capabilities` or on a simple local variable alias initialized from a `capabilities` object (for example `const caps = health.capabilities; caps.automations` or `const caps = health?.capabilities ?? {}; const { reports } = caps`), everywhere in `packages/web/src` (including `lib/capabilities.ts` once feature helpers are deleted), and any call `useCapabilityAvailability('automations' | 'reports')` or `useCapabilityAvailable('automations' | 'reports')`.
  3. **Feature API paths, routes, topics, events, and feature ID literals (including static `+` concatenation):** String literals, zero-expression template literals, and top-level static `+` string concatenations matching `/automations` (at segment boundary), `/automation-log`, `/automation-checks`, `/reports` (excluding `/tasks/.../report`), `/reports/state`, `reports:project:`, `'automation-change'`, or exact feature ID literals `'automations'`, `'automation'`, or `'reports'` (including comparisons and JSX attributes such as `data-origin="automations"`).
  4. **Feature run fields and identifiers:** Property/identifier access to `automationId`, `automationTrigger`, `isAutomationTask`, `automationsAvailable`, `useAutomationsAvailability`, `useAutomationsAvailable`, `reportsAvailable`, `reportsAvailability`, `useReportsAvailability`.
  5. **CSS (`design-guardian-css.ts`):** Selectors naming `.automation-editor`, `[data-route="automations"]`, `[data-slot="automation-inline-log"]`, `[data-slot="task-automation-badge"]`, `[data-slot="task-row-automation"]`, or `[data-slot="run-tabs-reports"]` in `packages/web/src/**/*.css`.
- **Intentional static limits:**
  - `packages/api-client/src` itself is outside the cockpit rule because `automations-routes.ts`, `reports-routes.ts`, and `contract/automation*.ts`/`contract/reports*.ts` shims remain there for server contract-parity tests and `cez/contract-shims`.
  - Dynamic runtime string assembly (for example array `.join` from variables or external data) and free-form UI prose stay outside AST matching to avoid false positives on core HTML report files.
- **Explicitly allowed (zero false positives):**
  - Core HTML report files: `contract/report-title`, `reportTitle`, `html-report-frame.tsx`, `lib/html-report.ts`, `routes/task-git/report-reader.tsx`, `routes/task-thread/report-cards.tsx`, `/tasks/:id/report`, `/tasks/:id/report/:reportId`, `/runs/:id/artifacts*`, singular `'report'`, `REPORT_MISSING`.
  - Webhook reports: `'webhook.report'`, `reduceWebhookReport`.
  - Saved prompt template drop: `'create-automation'` in `packages/web/src/lib/prompt-templates.ts` (does not match `/automations`, feature ID literals, imports, capabilities, or `automationId`).
  - Generic English / UI states: `data-reports-dirty`, `reportedState`, `reportReady`, prose UI copy.
- **Planted-name proof (verified in S6 and hearsay-tools/squawk#5498 in unit tests and in a disposable scratch worktree):**
  - Plant Reports-feature and Automations violations — including feature ID literals (`origin === 'automations'`), barrel type imports (`import type { Automation, ReportsResponse } from '@open-mercato/cezar-api-client'`), local `capabilities` aliases (`const caps = health.capabilities; caps.automations`), static `+` concatenation (`'/auto' + 'mations'`), capability hooks, routes, topics, events, and CSS selectors — in `packages/web/src/` → `npm run lint` exits non-zero citing `cez/no-plugin-feature-in-cockpit` (and `design-guardian-css` for CSS) for every planted violation.
  - Confirm clean `packages/web/src/` (including `report-reader.tsx`, `report-cards.tsx`, `thread-fold-reducers.ts`, and `prompt-templates.ts`) exits `0` with zero baseline entries.

### Remote host rule

All four embedded places and all screen registration metadata additions in this epic are **pure data** served as JSON over project or workspace HTTP endpoints (`/api/v1/health`, `/api/v1/p/:projectId/run-summaries*`, `/api/v1/workspace/runs-index`, `/api/v1/p/:projectId/runs/:id/cockpit-items`, `/api/v1/p/:projectId/cockpit/screen-entity`). They pass transparently through the host gateway ([ADR 0077](../../docs/adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md)) with zero remote plugin code executed in the main cockpit origin.

Any future embedded place that loads plugin UI code (such as Webhooks settings or dialogs) must follow hearsay-tools/squawk#5446: never import a plugin module through the host gateway; load a bundled plugin's module from the main server against remote data, and show a notice without requesting code for a remote-only plugin.

## Plan

Deliver in six ordered slices, keeping `main` green and usable after every slice:

| Slice | Child issue | Scope | Key proof |
| --- | --- | --- | --- |
| S1 | hearsay-tools/squawk#5458 | Remove unused Reports and Automations code from `packages/web/src` (`client-project.ts` 10 functions, `buildAutomationTask`, `automationsAvailable`, `reportsAvailable`, `TaskOriginRow`, `TaskOriginLine`, dead Automations rules in `task-flows.css`) | Updated unit tests green; browser verification confirms Automations screen unchanged; `automations*.e2e.ts` green |
| S2 | hearsay-tools/squawk#5459 | Add `registerCockpitTaskFilter`, `health.cockpitTaskFilters`, server-projected `RunSummary.cockpitFilters`, and `{ filter?: string }` on `POST /runs/archive-finished` and `POST /runs/read-all`; move Project Tasks, All Tasks (multi-host), Sidebar, and bulk actions onto it | Core place unit tests with fixture plugin; HTTP 400 on unknown bulk filter; absent/disabled Automations hides origin filter; existing task-list and Automations E2E specs green |
| S3 | hearsay-tools/squawk#5460 | Add `registerCockpitTaskRowLabel` with synchronous per-project batch `prepare(project, env)`, server-projected `RunSummary.cockpitRowLabels`, and `cockpit-row-labels-changed`; move Automations badge, sidebar mark (`data-slot="task-row-automation"`), and search onto it; delete `useAutomationNames` and `AutomationNameContext` | Batch test proves one `prepare` call per project (0 per-row requests) across open and cold projects; absent/disabled Automations shows no badge or mark; existing task-list E2E specs green unchanged |
| S4 | hearsay-tools/squawk#5461 | Add `registerCockpitTaskTab` on `GET /runs/:id/cockpit-items` (`tabGroups`), core `cockpit-items-changed` invalidation, and general core fresh-read missing-target redirect + `RunHeader` tab grouping; move Reports onto it; delete `api/reports.ts`, `api/reports-live.ts`, `reportsAvailability`, `useReportsAvailability`, and `ReportsAppType` | Core place tests with fixture plugin; CI browser test loads Reports from `<config>/plugins/reports/`, opens a task report tab, and reads the report; existing `reports*.e2e.ts` green unchanged |
| S5 | hearsay-tools/squawk#5462 | Extend `registerCockpitScreen` (`subRoutes`, `entityExists` via `/cockpit/screen-entity`, `workspaceEvents`), derive in-app link prefixes from `health.cockpitScreens`, add `registerCockpitPageAction` for GitHub masthead; delete `getAutomations`, `AutomationsAppType`, `useAutomationsAvailability`, `useAutomationsAvailable` | Core unit tests cover sub-route titles, entity checks (`true`/`false`/`null`), link prefixes, workspace events, and page actions; existing Automations, project-switch, and GitHub E2E specs green unchanged |
| S6 | hearsay-tools/squawk#5463 | Add `cez/no-plugin-feature-in-cockpit` + CSS check with zero baseline, scratch-worktree planted-name proof, combined host-folder fixture plugin browser spec for all three embedded places (loaded + absent) and remote-host data proof; mark this spec `Status: done` and update roadmap and `docs/plugins.md` | Planted Reports and Automations names fail `npm run lint`; core HTML report code and `prompt-templates.ts` pass; host-folder fixture browser spec passes; remote host loads zero remote plugin code |

## Case tables

### Registration validation cases

| Case | Setup outcome | Runtime effect at shipped defaults |
| --- | --- | --- |
| Valid `registerCockpitTaskTab`, `registerCockpitTaskFilter`, `registerCockpitTaskRowLabel`, `registerCockpitPageAction`, or extended `registerCockpitScreen` | Staged and committed atomically; sealed at boot | Published in `health`, `RunSummary`, or `GET /runs/:id/cockpit-items` |
| Duplicate ID within the same place namespace (`navigation`/`taskLine`, `taskTab`, `taskFilter`, `taskRowLabel`, or `pageAction`) or reserved filter ID (`'all'`, `'direct'`) | Rejected during `runPluginSetup`; whole plugin setup rolled back | Host plugin skipped and reported in `hsq plugins` / `health.plugins.failed`; bundled failure stops boot |
| Same ID reused across different place namespaces (e.g., `navigation:reports` + `taskTab:reports`, or `navigation:automations` + `taskFilter:automations`) | Accepted | Each place resolves its own namespace independently; existing navigation IDs and E2E selectors (`data-origin="automations"`, `data-slot="run-tabs-reports"`) stay intact |
| `page` or `route` target not owned by the same plugin setup (in task tab or page action) | Rejected during setup; whole plugin setup rolled back | No orphan tab or page action |
| `subRoutes[].checkEntity: true` without an `entityExists` handler on the screen, or `workspaceEvents` naming a core event | Rejected during setup; whole plugin setup rolled back | Screen is not registered |
| `subRoutes` (> 16), `workspaceEvents` (> 16), oversized labels/titles, control chars, or async `enabled`/`matches`/`prepare` | Rejected during setup; whole plugin setup rolled back | No partial plugin state |

### Task tab and missing-target cases (`GET /runs/:id/cockpit-items`)

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Provider returns 0 tabs (`targetKind: 'artifact'`) | Task has no published HTML reports; Reports plugin loaded | `tabGroups` includes empty `reports` group; header shows no report tab |
| Provider returns 1 tab | Task has 1 HTML report | Renders inline in `itemTabs` participating in `+N` overflow fold |
| Provider returns 2+ tabs with `groupLabel` | Task has 2+ HTML reports | Renders `[data-slot="run-tabs-reports"][data-tab-group]` (`Reports · N`) dropdown; never folds |
| Older version ID in URL (`/tasks/:id/report/<oldId>`) | `oldId` appears in a tab's `matchIds` | Underlines that group's single tab; `ReportReader` shows version switcher |
| Task has 101 report groups (`truncated: true`) | Provider returns > 100 groups; user opens the 101st report directly | Server truncates to newest 100 tabs and sets `truncated: true`; direct link to the 101st report skips missing-target redirect (`has = undefined`) and opens in core `ReportReader` |
| Report group has 65 versions (`truncated: true`) | Provider returns > 64 `matchIds`; user opens saved link to the 65th (oldest) version | Server truncates `matchIds` to newest 64 and sets `truncated: true`; direct link to the 65th version skips missing-target redirect (`has = undefined`) and opens in core `ReportReader` with full version switcher |
| Active task publishes a report while `/reports` screen is closed | Streaming task-page subscriber holds `watch(project)` demand (`0 → 1`) | `ReportsWatch` reconciles and emits `cockpit-items-changed`; `global-events.tsx` invalidates `cockpit-items` and `[project, 'runs', 'artifacts']`; tab appears live without `ReportsFence` |
| Last task-page viewer disconnects or project disposes | Task-page subscriber count drops `1 → 0` | Core invokes `watch` disposer idempotently; `ReportsWatch` stops scanning idle projects |
| Cached `cockpit-items` lacks newly published `:reportId` | Navigating to `/tasks/:id/report/<newId>` from cached task | Fresh-read counter sees no post-navigation read yet; triggers one `refetch()` with `has = undefined` (no false redirect) |
| Post-navigation read succeeds (non-truncated) without `:reportId` | Opening deleted or nonexistent `:reportId` while Reports is loaded | `has = false` redirects to `/tasks/:id` (`replace: true`) and shows one-shot `Report missing or deleted` toast |
| Reports plugin absent | Opening `/tasks/:id/report/:id` without Reports plugin | No group declares `targetKind: 'artifact'`; `has = undefined`; no redirect; core `ReportReader` loads `/runs/:id/artifacts/:id` or shows 404 |
| One task-tab provider throws, times out (> 5 s), or returns invalid data | `GET /runs/:id/cockpit-items` | Non-artifact group is omitted; a `targetKind: 'artifact'` provider emits `incomplete: true` with empty `tabs`, suppressing missing-target redirects (`has = undefined`) so sibling providers, task lines, and valid artifact links stay unaffected |
| Finite HTTP transport (WS/SSE blocked) | Proxy refuses WebSocket/SSE | Periodic `GET /runs/:id/cockpit-items` poll in `global-events.tsx` runs Reports' `tabs(...)`, which calls `markRead()` (15 s lease) and reconciles the run |

### Task-list filter and bulk action cases

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Automations loaded and enabled | Opening Project Tasks, All Tasks, or Sidebar | `health.cockpitTaskFilters` includes `automations`; Tasks pages show `All`, `Direct`, `Automations` chips with accurate counts; Sidebar shows `SidebarOriginFilter` only when at least one unarchived task matches a plugin filter or `origin !== 'all'` (preserving `quick-list.e2e.ts`) |
| Automations installed but disabled (`HSQ_AUTOMATIONS=0`) or absent | Opening Project Tasks, All Tasks, or Sidebar | `health.cockpitTaskFilters` is empty; origin filter strip is hidden; `?origin=automations` or stored `cez-sidebar-origin` coerces to `'all'` |
| Sidebar filter active (`origin !== 'all'`) | Selecting `Direct` or `Automations` in Sidebar | `Working` and `Finished` filter by `cockpitFilters`; `Needs you` always shows every task |
| Multi-host All Tasks with mixed plugins | Host A has plugin filter `nightly`, Host B does not | All Tasks unions `cockpitTaskFilters` from live hosts; Host B rows have empty `cockpitFilters` and match `'all'` and `'direct'` only |
| `POST /runs/archive-finished` or `/runs/read-all` with `{ filter: 'automations' }` | Bulk action while `Automations` chip active | Server looks up active `automations` filter and applies its `matches(run, env)` predicate |
| `POST /runs/archive-finished` or `/runs/read-all` with `{ filter: 'direct' }` | Bulk action while `Direct` chip active | Server applies every active filter and sweeps only runs where every filter returned `false` without error |
| `POST /runs/archive-finished` or `/runs/read-all` with unknown or disabled `filter` | Stale client or bad caller sends `{ filter: 'unknown' }` | Server fails closed with HTTP 400 (`unknown_filter`); zero runs archived or marked read |
| One filter predicate throws on a run | Projecting `RunSummary` or running bulk action | Failing filter evaluates as `unknown` (not `false`): `RunSummary` omits that filter ID and sets `cockpitFilterUnknown: true`; both client `Direct` filtering and server `filter: 'direct'` / `filter: <throwingId>` bulk sweeps exclude that run while other runs remain unaffected |

### Task-row label and multi-host cases

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Project Tasks or Archived Tasks (`GET /run-summaries*`) | List of N runs (e.g., 500) | Each enabled provider's `prepare(project, env)` runs once per project; 0 per-row requests; rows carry `cockpitRowLabels` |
| All Tasks (`GET /workspace/runs-index`, local + remote hosts) | Open and cold projects across multiple hosts | Each host enriches its own projects once per project via `prepare`; cockpit sends 0 `GET /automations` calls |
| Automation renamed while list is open | Automations calls `notifyCockpitTaskRowLabelsChanged(projectId)` | Server emits `cockpit-row-labels-changed`; cockpit refreshes run lists and shows new label |
| Header or global search matches label text | Typing automation name in search box | Matches `run.cockpitRowLabels` (`searchText ?? text`) without reading `run.automationId` |
| Automations absent or `HSQ_AUTOMATIONS=0` | Opening Tasks pages or Sidebar | `cockpitRowLabels` omits automation entry; zero badges and zero sidebar marks rendered |
| Provider `prepare` or per-row resolver throws or exceeds bounds | Projecting `RunSummary` | That provider's label is omitted; other labels and the row still render; max 4 labels per row |

### State restore cases (project switch, host switch, and sidebar filter)

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Reopen without selection | None | Normal project home (`/p/:projectId/`) |
| Switch project on screen sub-route with `checkEntity: true` (e.g., `/automations/:id/log`) | Target project + sub-route params | Calls `/api/v1/p/:targetProject/cockpit/screen-entity`: `true` keeps sub-route; `false` falls back to screen root or project home; `null` (disabled/error) follows existing unknown-check fallback |
| Switch between hosts with different plugin filters | Destination's saved `cez-sidebar-origin` (keyed per host) | Destination's active filter if present in destination `health.cockpitTaskFilters`, else `'all'`; never reads source host's filter list |
| Reopen saved URL `?origin=<id>` when plugin is absent | Saved query parameter | Coerces displayed filter to `'all'` once destination health settles; waits while health is unknown without overwriting saved storage |
| Remote host open (`/h/<hostId>/...`) | Any embedded data place (task tab, filter, row label, page action, entity check) | Served as JSON through host gateway; zero remote plugin JS/CSS requested (`hearsay-tools/squawk#5446`) |
