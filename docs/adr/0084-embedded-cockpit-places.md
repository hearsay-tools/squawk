# Fill embedded cockpit places with server-described data

Approved design: [embedded cockpit places spec](../../.ai/specs/2026-12-16-embedded-cockpit-places.md) (epic hearsay-tools/squawk#5450, [roadmap step 6](../../.ai/specs/2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots)). Builds on [ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md), [ADR 0077](0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md), [ADR 0082](0082-cockpit-items.md), and [ADR 0083](0083-plugin-screen-components.md).

## Context

[ADR 0082](0082-cockpit-items.md) lets plugins contribute cockpit navigation links and task activity lines as server-described data, and [ADR 0083](0083-plugin-screen-components.md) lets plugins ship full cockpit screens as browser ES modules on `@hearsay-tools/squawk/cockpit-kit`. After moving the Reports and Automations screens out of `packages/web/src` (hearsay-tools/squawk#5397), a recount on `c06c4ce8d` found that `packages/web/src` still hardcodes Reports in 5 direct feature files (plus 5 shared task-tab host files) and Automations in 32 working production files across embedded places that core screens draw: task tabs, task-list origin filters, task-row labels and sidebar marks, screen sub-route metadata, and the GitHub page masthead link.

At the same time, hearsay-tools/squawk#5446 established that the cockpit must never load plugin browser code from a remote host through the host gateway: a remote server cannot execute arbitrary JavaScript in the main cockpit origin.

## Decision

### 1. The rule for data against component

Unifying [ADR 0082](0082-cockpit-items.md) and [ADR 0083](0083-plugin-screen-components.md), every cockpit place uses one of two shapes:

- **Data place (default for embedded places):** Use server-described data when the cockpit owns the layout, widget, focus, routing, and interaction, and the plugin supplies bounded labels, targets, predicates, or static metadata. Only validated JSON crosses the server boundary. Data places require no plugin browser code in the cockpit shell and work automatically for remote hosts over the host gateway.
- **Component place:** Use a browser ES module over the import map and `@hearsay-tools/squawk/cockpit-kit` ([ADR 0083](0083-plugin-screen-components.md)) only when a place requires plugin-owned browser state, forms, dialogs, or custom interactive rendering that bounded data cannot express (full screens today; Webhooks settings fields and handoff dialogs, or Preview panes, in later epics).

Every embedded place and screen metadata addition needed to remove Reports and Automations from `packages/web/src` fits a **data place**.

### 2. The embedded data places and screen metadata additions

All registrations stage atomically inside `runPluginSetup`, roll back the entire plugin on any validation error or conflict, and seal at boot (`boot.ts`). Each new embedded place (`taskTab`, `taskFilter`, `taskRowLabel`, `pageAction`) owns its own unique-ID namespace separate from [ADR 0082](0082-cockpit-items.md)'s navigation/task-line namespace, so a feature can reuse its ID across places (for example `navigation:reports` and `taskTab:reports`, or `navigation:automations` and `taskFilter:automations`) while duplicate IDs within the same place still roll back setup. Bundled features and host-folder plugins in `<config>/plugins/` use the same `SquawkPluginApi`.

- **`registerCockpitTaskTab` (task page tabs):** Registers a sync or async per-task tab group provider `{ id, order, groupLabel?, icon?, targetKind?, enabled?, tabs(project, run, env), watch?(project, context) }`. `GET /api/v1/p/:projectId/runs/:id/cockpit-items` returns `{ lines, tabGroups }` in one non-paginated bounded response (max 100 tabs per provider per run and 64 `matchIds` per tab; overflow truncates deterministically and sets `truncated: true`, and a failed or timed-out `artifact` provider emits `incomplete: true` rather than being dropped silently). Targets are validated by plugin ownership (`artifact` opening core `ReportReader` on `/tasks/:id/report/:artifactId`, `page` opening a plugin screen, or `route` opening a literal plugin `GET` handler in a new tab). Core reference-counts active task-page subscribers per project to acquire and release each provider's optional `watch(project, context)` demand hook on streaming transport (while finite-transport polls renew demand via `tabs(...)`), live changes push through a core `'cockpit-items-changed'` workspace event, and core `TaskPreviewLayout` runs one general fresh-read check before missing-target redirects (matching `tab.id`, `tab.matchIds`, or `tab.target.artifactId`, and skipping redirect whenever any `artifact` group sets `truncated: true` or `incomplete: true` so direct links still open in `ReportReader`), deleting `ReportsFence` and `api/reports*.ts` from `packages/web/src`.
- **`registerCockpitTaskFilter` (task-list filters and bulk routes):** Registers `{ id, label, emptyText?, order, enabled?, matches(run, env) }` (forbidding reserved `'all'` and `'direct'`). `GET /api/v1/health` publishes visible `cockpitTaskFilters`; outgoing `RunSummary` responses and SSE frames carry server-projected `cockpitFilters?: string[]` (never persisted to SQLite; a throwing predicate marks the run `cockpitFilterUnknown: true` rather than `false`). Project Tasks, multi-host All Tasks, and Sidebar filter purely on `cockpitFilters` and hide the strip when no plugin filter is active (with Sidebar keeping its existing rule of showing the filter only when an unarchived task matches a plugin filter or `origin !== 'all'`). Core bulk routes (`POST /runs/archive-finished`, `POST /runs/read-all`) replace `{ automation?: boolean }` with `{ filter?: string }` (`"direct"` or a registered filter ID; HTTP 400 on unknown ID; runs whose predicate threw are excluded from `"direct"` and from that filter's sweep; no alias). Saved SQLite provenance (`runs.data.automation`, `runs.data.automationTrigger`, `automation_runs`, stored `RunSummary.automationId`) stays unmigrated so upgrades keep opening saved runs without a schema migration.
- **`registerCockpitTaskRowLabel` (batch task-row labels):** Registers `{ id, order, enabled?, prepare(project, env) }`. The server calls `prepare` once per project (open or cold) per list response and projects at most 4 bounded labels per row onto outgoing `RunSummary.cockpitRowLabels` (`GET /run-summaries*`, `GET /workspace/runs-index`, `WorkspaceRunFeed`) with zero per-row requests and zero client calls to `GET /automations`. Each label carries `{ id, text, icon?, title?, sidebarMark?, searchText? }`, powering table badges, sidebar marks (`data-slot="task-row-<id>"`), and search text; live renames refresh through a core `'cockpit-row-labels-changed'` workspace event.
- **`registerCockpitPageAction` (page masthead actions):** Registers `{ id, page, label, order, target, enabled? }` (reusing [ADR 0082](0082-cockpit-items.md) target ownership rules and `enabled(env)`), published in `health.cockpitPageActions` (max 8 per page). Automations uses it to place `"Set up automations"` on `/github` without referencing Automations in `packages/web/src/routes/github/`.
- **Screen registration additions (`registerCockpitScreen`):** Extends screen registrations and `health.cockpitScreens` with:
  1. `subRoutes` (max 16 per screen: `{ path, title?, checkEntity? }`) for generic sub-route title suffixes and project-switch routing;
  2. `entityExists(project, params, env)` served via `GET /api/v1/p/:projectId/cockpit/screen-entity` returning `{ exists: boolean | null }`;
  3. `workspaceEvents` (max 16 per screen, forbidding core event names) forwarded by `global-events.tsx` to `onWorkspaceEvent` without project-list invalidation;
  4. In-app link prefixes derived directly in `file-links.ts` from `health.cockpitScreens` routes.

See [packages/contract/src/cockpit-items.ts](../../packages/contract/src/cockpit-items.ts) (extended across slices S2–S5) and the [spec](../../.ai/specs/2026-12-16-embedded-cockpit-places.md#place-summary-shape-bounds-order-and-absent-plugin-behavior) for exact schema bounds.

### 3. The remote host rule

Following [ADR 0077](0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md) and hearsay-tools/squawk#5446:

- **Data places work through the host gateway.** Because task tabs, task-list filters, task-row labels, page actions, and screen entity checks exchange only validated JSON data over project/workspace API routes (none under `/api/v1/cockpit/screens/`), a cockpit viewing `/h/<hostId>/...` renders remote hosts' embedded data items directly with zero remote code execution.
- **Component places never load code from a remote host.** The host gateway answers 404 for `/api/v1/cockpit/screens/` (and any future plugin module asset path). When viewing a remote host, a bundled plugin's component loads from the **main server** against the remote host's API data (version-matched by the host supervisor); a component registered only on the remote host loads no code and renders a cockpit notice instead.

### 4. Enforcing zero feature names in cockpit source

Once slices S1–S5 land, `cez/no-plugin-feature-in-cockpit` (plus `design-guardian-css.ts`) enforces with zero baseline exceptions that `packages/web/src` production files contain no Reports-feature or Automations imports, capability reads, API/route paths, live topics, workspace events, `automationId` reads, or feature CSS selectors. The rule targets exact imports, capabilities, paths, and fields rather than the bare word `"report"`, so core HTML report files (`report-reader.tsx`, `html-report-frame.tsx`, `report-cards.tsx`), `webhook.report`, and `prompt-templates.ts`'s `'create-automation'` migration drop stay unaffected.

## Consequences

- `packages/web/src` production code carries zero Reports-feature or Automations names, zero `ReportsAppType`/`AutomationsAppType` client union members, and zero `useTaskReports`/`useAutomationNames`/`getAutomations` calls.
- Host-folder plugins in `<config>/plugins/` can contribute task tabs, task-list filters, task-row labels, page actions, and screen sub-route metadata without editing `packages/web` or `packages/contract`.
- Project Tasks, multi-host All Tasks, and Sidebar eliminate extra per-project `GET /automations` requests in favor of single-pass server batch projection on `RunSummary`.
- Removing a plugin folder or setting `HSQ_AUTOMATIONS=0` hides its embedded filters, row labels, and page actions without altering saved task history (`runs.db` needs no schema migration).
- Place tests stay in core with small fixture plugins; feature tests stay in feature folders on public entries; existing Reports, Automations, GitHub, and task-list browser specs pass unchanged.
- All embedded place APIs remain unstable until Squawk supports installing plugin packages from npm or git (`VISION.md` Principle 5).

## Considered Options

- **Plugin browser components for task tabs, task-list filters, or task-row labels.** Rejected. Reuses no core list/header rendering, complicates multi-host All Tasks, and blocks remote-only host plugins under hearsay-tools/squawk#5446 when bounded server data covers every requirement cleanly.
- **Per-row client fetches for task-row labels.** Rejected. Causes N+1 requests on Project Tasks, All Tasks, and Sidebar; single-pass server batch `prepare(project, env)` costs zero extra client HTTP requests.
- **Migrating SQLite `runs.data.automation`, `automationTrigger`, and `automation_runs` to a generic core `origin` column in this epic.** Rejected. Introduces a `One-way door` database migration with upgrade/downgrade risk before any second run-launching plugin exists (`VISION.md` Principles 2 and 5).
- **Keeping the GitHub page `"Set up automations"` link hardcoded behind a screen-route check.** Rejected. Leaves Automations route and copy inside `packages/web/src/routes/github/`, requiring a guard exception until GitHub leaves `packages/web`, and would misbehave when `HSQ_AUTOMATIONS=0` keeps the screen registered while hiding navigation.
- **Extending [ADR 0082](0082-cockpit-items.md) in place instead of writing ADR 0084.** Rejected. ADR 0082 predates screen components ([ADR 0083](0083-plugin-screen-components.md)) and the remote-host module rule (hearsay-tools/squawk#5446); a new ADR keeps ADR 0082's historical record intact while synthesizing both rules.
