# Load embedded plugin components in cockpit-owned screens and add a plugin settings place

Approved design: [component places spec](../../.ai/specs/2026-12-17-component-places.md) (epic hearsay-tools/squawk#5499, [roadmap step 6](../../.ai/specs/2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots)). Builds on [ADR 0057](0057-run-report-scripts-in-a-nested-opaque-frame.md), [ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md), [ADR 0077](0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md), [ADR 0082](0082-cockpit-items.md), [ADR 0083](0083-plugin-screen-components.md), and [ADR 0084](0084-embedded-cockpit-places.md).

## Context

[ADR 0083](0083-plugin-screen-components.md) lets plugins ship full cockpit screens as browser ES modules on `@hearsay-tools/squawk/cockpit-kit`, and [ADR 0084](0084-embedded-cockpit-places.md) lets plugins fill embedded cockpit places with server-described data while setting the rule that data is the default and components are reserved for plugin-owned browser state, forms, and dialogs.

A recount on `9d6553777` found 25 working cockpit production files in `packages/web/src` referencing Webhooks, plus hardcoded notify handling in core `POST /runs`, `POST /runs/:id/notify`, and `ProjectListEntry`. Webhooks' project settings editor (expandable draft cards, write-only tokens, dirty-state save bar, test delivery) and task hand-off dialog hold interactive browser state that bounded data cannot express. Meanwhile, `SETTINGS_SECTIONS` is a closed 11-item union with no plugin seam, blocking both Webhooks and upcoming data-driven project settings such as delegation and messaging grants.

## Decision

### 1. Component places inside cockpit-owned screens

Plugins register embedded UI components through `SquawkPluginApi.registerCockpitComponent({ id, place, entryPath, exportName?, stylePath?, title })` (with `id` globally unique across all component places, staged atomically inside `runPluginSetup`, sealed at boot, published in `health.cockpitComponents`). Supported places start with `'settings-section'`, `'settings-field'`, and `'task-dialog'`.

- **Loader and import boundary:** Component modules load through the same four-name browser import map (`react`, `react/jsx-runtime`, `react-router`, `@hearsay-tools/squawk/cockpit-kit`) established by [ADR 0083](0083-plugin-screen-components.md), served at `GET /api/v1/cockpit/components/:id/{entry.mjs,style.css}` (`x-content-type-options: nosniff`, `cache-control: no-store`). Multiple places in one plugin may share one built module via named `exportName` exports.
- **Cockpit-owned frames and isolation:** The cockpit owns the surrounding screen layout, focus order, `SettingsDraftScope`/`SettingsSaveBar` in settings, and the responsive Radix `<Dialog>`/bottom-sheet frame (including Escape dismissal and focus return) in task dialogs. `build-plugin-screens.mjs` scopes component styles to `@scope ([data-slot="plugin-screen-host"], [data-slot="plugin-component-host"])` so styles reach both inline settings and portaled dialogs without leaking into core chrome. `PluginComponentHost` shows an inline `role="status"` loading line, attaches ref-counted `<link>` stylesheets with a 3 s fallback timeout, and contains load or render failures inside an inline `role="alert"` error boundary with **Retry** without breaking the host screen.
- **Source and tests:** Bundled feature component source and unit tests live in `packages/cezar/src/features/<id>/screen-src/` (covered with zero baseline exceptions by all 13 cockpit design/folder lint rules, `tsconfig.screens.json`, and Vitest web discovery) on `@hearsay-tools/squawk/cockpit-kit/test`. Core place tests and browser specs stay in core using a host-folder fixture plugin.

### 2. Settings place: data fields first, components when needed

`registerCockpitSettingsSection` (`scope: 'project' | 'global'`, ordered after core sections by `(order, id)`) and `registerCockpitSettingsField` (embedded in allowlisted core anchors, starting with `'project-general'`) both accept either:

- **`kind: 'fields'` (data default):** A bounded `cockpitSettingsFieldSchema` (`toggle`, `number`, `text`, `select`, with `hint`, `more` disclosure, and `advanced` fold) that the cockpit draws using `SettingsField`, `SavedCue` (instant controls), and `SettingsSaveBar` (typed fields), reading and saving through plugin-owned HTTP routes.
- **`kind: 'component'`:** A registered `componentId` hosted by `PluginComponentHost` inside the cockpit's `SettingsDraftScope`, used only when interactive multi-item drafts or test actions exceed data fields (such as Webhooks).

Sections and fields declare `requiresSettingsAdmin?: boolean` (default `false`) to apply the `hsq remote-settings enable` read-only notice and HTTP 409 write gate on hosted cockpits.

### 3. Data-first embedded places for remaining Webhooks surfaces

Consistent with [ADR 0084](0084-embedded-cockpit-places.md) §1, every non-interactive or single-control surface stays data: `registerCockpitTaskAction` (`actions` on `GET /runs/:id/cockpit-items`, runtime-checked against each provider's own `task-dialog` components and `handlers`, dispatching `kind: 'request'` through one fixed host-relative `POST /api/v1/p/:projectId/runs/:id/cockpit-actions/:actionId` route with zero arbitrary wire paths and zero plugin JS), `registerCockpitNewTaskOption` (`group: 'run' | 'access'` on `GET /api/v1/p/:projectId/cockpit/new-task-options` paired with bounded `pluginOptions` and plugin `validate` hooks on `POST /runs`), `registerCockpitTaskBadge` (`badges` on `GET /runs/:id/cockpit-items`), `sidebarOnly` on `registerCockpitTaskRowLabel`, and core `cockpit.note` transcript events with a stateful per-run `registerCockpitTranscriptEvent` translator (lazily seeded on paged/resumed reads) for saved legacy logs. Core `ProjectListEntry`, `PATCH /projects/:id`, `POST /runs`, and `runs-routes.ts` drop Webhooks names while keeping saved `workspace.json` webhooks, SQLite `run.notify`, and historical NDJSON logs readable on upgrade (`VISION.md` Principle 5).

### 4. Trust rule and remote host rule

- **Trust rule:** An embedded component module runs in the cockpit browser origin under the **same host-operator trust** as a plugin's server code and full screens ([ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md), [ADR 0083](0083-plugin-screen-components.md), `VISION.md`). Agent-generated HTML remains isolated in the nested opaque sandboxed iframe ([ADR 0057](0057-run-report-scripts-in-a-nested-opaque-frame.md)). No remote cockpit session, HTTP route, or UI can install, enable, or upload component modules; project-scoped and npm/git plugins stay excluded until a trust gate covers both server and browser code.
- **Remote host rule ([ADR 0077](0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md), [ADR 0084](0084-embedded-cockpit-places.md) §3):**
  - Data places (data-field settings sections/fields, `request` task actions, new-task options, header badges, sidebar marks, `cockpit.note` events) exchange only Zod-validated JSON over project/workspace routes and work transparently through the host gateway with zero remote code.
  - Component places **never** load JavaScript or CSS through the host gateway. The gateway refuses `/api/v1/cockpit/components/` (including encoded, double-slash, and dot-segment variants) with HTTP 404 before contacting the remote server. When viewing `/h/<hostId>/...`, `PluginComponentHost` matches `(id, place)` against the main server's `health.cockpitComponents`, loads code only from the main server against the remote host's API, and renders an inline notice with zero asset fetches for any component registered only on the remote host.

## Consequences

- Webhooks leaves `packages/web/src`. The cockpit names it only in the notice for saved webhooks ([ADR 0088](0088-unbundle-webhooks.md) section 5).
- Data-driven plugin settings sections land first (S1), unblocking per-project delegation and messaging grants without requiring plugin browser bundles.
- Future step-6 epics (such as Preview panes) reuse `registerCockpitComponent`, `PluginComponentHost`, CSS `@scope`, and the remote-host gate without inventing a second component loader.
- Upgrades keep opening saved `workspace.json` webhooks, saved `run.notify` rows, and historical `handoff`/`webhook.*` transcripts with zero database migrations.
- All component and settings place APIs remain unstable until Squawk supports installing plugin packages from npm or git (`VISION.md` Principle 5).

## Considered Options

- **Let plugin dialog components render their own Radix `<Dialog>` portal.** Rejected. Forces every plugin to re-implement mobile bottom-sheet CSS, Escape handling, and focus return to `Run actions`, and leaves no clean frame to display loading, Retry, or a remote-host notice when the module fails to load.
- **Store data-field settings in an untyped core blob on `workspace.json`.** Rejected. Mixes plugin-specific schemas into core config and complicates write-only secrets or domain validation; plugin-owned read/write routes keep storage and validation inside each plugin while working through the host gateway.
- **Move Webhooks out of Settings → General into a standalone `/settings/webhooks` section.** Rejected. Changes user navigation and `CONTROL_LOCATIONS.webhooks` unnecessarily when `registerCockpitSettingsField` lets Webhooks stay in General cleanly.
- **Keep `webhook.*` reducers allowlisted in `packages/web/src/routes/task-thread/thread-fold-reducers.ts`.** Rejected. Leaves Webhooks event names and copy hardcoded in cockpit source; core `cockpit.note` plus a server-side legacy translator keeps `packages/web/src` clean while preserving saved transcripts.
