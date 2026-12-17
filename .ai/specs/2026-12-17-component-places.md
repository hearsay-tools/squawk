# Component places and settings places for cockpit plugins
Status: active

Spec and plan for epic hearsay-tools/squawk#5499 ([roadmap step 6](2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots)), written under hearsay-tools/squawk#5500 and recorded in [ADR 0085](../../docs/adr/0085-component-places.md). Builds on [cockpit items](2026-12-15-cockpit-items.md) ([ADR 0082](../../docs/adr/0082-cockpit-items.md)), [plugin screen components](2026-12-15-plugin-screen-components.md) ([ADR 0083](../../docs/adr/0083-plugin-screen-components.md)), and [embedded cockpit places](2026-12-16-embedded-cockpit-places.md) ([ADR 0084](../../docs/adr/0084-embedded-cockpit-places.md)).

## Goal

Reports and Automations have left `packages/web/src` (hearsay-tools/squawk#5450), but Webhooks remains hardcoded across 25 cockpit production files and two core routes (`POST /runs` and `POST /runs/:id/notify`). Unlike Reports and Automations, Webhooks' project settings field and hand-off dialog hold plugin-owned form state, drafts, and test/delivery actions that bounded data cannot express. At the same time, upcoming per-project delegation and messaging grants need a plugin-contributed settings section built from data fields.

This epic opens the **component place** (loading a plugin component inside a cockpit-owned screen or dialog under ADR 0083's import map and ADR 0084 §3's remote-host rule), adds a **settings place** (data-field sections first, plus component sections and embedded fields), adds **task menu actions**, **new-task options**, **task header badges**, **sidebar-only row marks**, and **generic transcript notes**, moves Webhooks completely out of `packages/web/src`, and extends `cez/no-plugin-feature-in-cockpit` to Webhooks with zero baseline entries.

## Out of scope

- Product code in hearsay-tools/squawk#5500: delivered across slices S1–S7 (hearsay-tools/squawk#5506 through hearsay-tools/squawk#5512).
- Activity and GitHub screens, the Preview pane, and the Workers section of a task: later step-6 epics (Preview can reuse the component place).
- Moving the Workers and Conversations switches on `/new` onto the new-task option place: designed to fit (`group: 'access'`), moved in a later epic.
- The per-project delegation and messaging grants plugin itself: a separate task builds it on S1's data settings section place.
- Removing `features/webhooks/`'s 27 server `feature-folder-escape` baseline entries or moving server code out of the repository.
- Migrating saved `workspace.json` webhooks, saved SQLite `run.notify`, or historical NDJSON `handoff`/`webhook.*` logs (`VISION.md` Principle 5).
- Plugins installed from npm or git, project-scoped plugins, or a stability promise for any cockpit place (`VISION.md` Principle 5).

## Done when

- Outcome: `packages/web/src` production code names no Webhooks feature; Webhooks' settings field and hand-off dialog load from `features/webhooks/screen-src/` through the component place; its task menu actions, new-task switch, header status pill, sidebar mark, and transcript notes arrive as server-described data; every new place degrades cleanly when its plugin is absent; core routes and `ProjectListEntry` stop naming Webhooks while saved `workspace.json`, SQLite `run.notify`, and historical NDJSON logs still open on upgrade.
- Proof: all seven child issues (hearsay-tools/squawk#5506 through hearsay-tools/squawk#5512) are closed and this spec is `Status: done`; `cez/no-plugin-feature-in-cockpit` and CSS checks cover Webhooks with zero baseline entries and fail on planted names in a scratch worktree; Webhooks component unit tests live in `features/webhooks/screen-src/*.test.tsx` on `@hearsay-tools/squawk/cockpit-kit/test`; a host-folder fixture plugin browser spec proves every new place (data settings section, component settings field, task menu dialog/request action, new-task option, header badge, sidebar mark) locally, when absent, and over a remote host with zero remote JS/CSS requests through `/api/v1/hosts/:id/api/v1/cockpit/components/`; existing settings, new-task, `task-handoff.e2e.ts`, and `reports-webhooks-absent.e2e.ts` browser specs pass unchanged.
- Failure: any malformed, duplicate, colliding, or unauthorized registration rolls back the entire plugin setup atomically; a failing or timed-out runtime provider omits only its own items without breaking sibling providers or core screens; a failed or remote-only component renders an inline error boundary with Retry or a remote-host notice without crashing the host screen; an unknown `pluginOptions` key or failed `validate` hook on `POST /runs` fails closed with HTTP 400.

## Evidence

Recounted on `origin/main` at `9d6553777` (code identical to `5e50cf521`). All paths are relative to `packages/web/src/` unless prefixed otherwise, excluding `*.test.*`, `*.testkit.*`, and `packages/web/src/test/**`.

### Complete inventory of Webhooks places in `packages/web/src` (25 production files)

The epic Agent context noted 22 files at `66ee6cd0a`; recounting on `9d6553777` adds `lib/run-row-meta.ts` (`run.notify` cache key), `routes/task-thread/note-line.tsx` (`data-icon="handoff"`), and `routes/task-thread/thread-fold-state.ts` (`handedOff` state). `routes/github/hand-to-agent.tsx` is GitHub issue handoff to an agent (not Webhooks) and stays untouched.

| Place | Shape | Files (`packages/web/src/`) | Current coupling | Target slice |
| --- | --- | --- | --- | --- |
| Project settings: General → Webhooks field | Component | `routes/settings/webhooks/` (5 files, 582 lines: `trigger-labels.ts` 17, `webhook-card.tsx` 242, `webhook-draft.ts` 84, `webhook-fields.tsx` 167, `webhooks-section.tsx` 72; plus 364-line test), `routes/settings/project-general.tsx`, `api/client-workspace.ts`, `api/queries-workspace.ts` | Expandable draft cards, write-only token, dirty state tied to `SettingsSaveBar`, Send test, Clear token, Remove; reads `ProjectListEntry.webhooks` and calls `/projects/:projectId/webhooks*` | S3 |
| Task menu actions + Hand-off / Note dialog | Data menu + Component dialog | `routes/task-thread/handoff-action.tsx` (236 lines), `routes/task-thread/run-header.tsx`, `api/client-runs.ts` (`notifyRun`), `api/queries-runs.ts` (`useNotifyRun`) | Menu items (`Hand off to webhook…`, `Send a note…`, `Stop notifying`) plus responsive dialog/bottom-sheet posting to core `POST /runs/:id/notify` | S4 |
| New-task form: "Notify webhook" switch | Data | `routes/new-task-controller.ts`, `routes/new-task-form.ts`, `routes/new-task-sections.tsx`, `routes/new-task.tsx` | `useNotifyWebhook`, `withNotify`, `NotifyWebhookToggle` (`data-slot="notify-webhook-toggle"`), shown when project has task webhooks; sends `notify: true` on `POST /runs` | S5 |
| Task header: "Notifying" status pill | Data | `routes/task-thread/handoff-action.tsx` (`NotifyingStatus`), `routes/task-thread/run-header.tsx` | `[data-slot="notifying-status"]` send icon in desktop title row and `MobileStatusLine` when `run.notify === true` | S6 |
| Sidebar row: notify mark | Data | `components/task-quick-list.tsx`, `lib/run-row-meta.ts` | `[data-slot="task-row-notify"]` send icon at lead of sidebar meta line; `run.notify` in `meta.key` | S6 |
| Transcript: delivery and handoff lines | Data | `routes/task-thread/thread-fold-reducers.ts`, `routes/task-thread/thread-fold-state.ts`, `routes/task-thread/thread-state.ts`, `routes/task-thread/note-line.tsx` | Reducers for `handoff`, `webhook.failed`, `webhook.dry-run`, `webhook.report`; `handedOff` flag; `data-icon="handoff"` note icon | S6 |
| Shared helpers, capabilities, client union | Removed | `lib/webhook.ts` (40 lines), `lib/capabilities.ts` (`webhooksAvailability*`), `api/client-core.ts` (`WebhooksAppType`) | Formatting (`webhookLabel`, `taskWebhooks`, `webhookNames`), `capabilities.webhooks` hooks, Hono client union member | S6 |

Verified codebase facts on `9d6553777`:
- `routes/settings/registry.tsx` defines `SettingsSectionId` as a closed union of 11 IDs (`6` project, `5` global); `ProjectGeneral` is an index page outside `SETTINGS_SECTIONS`.
- `packages/contract/src/cards.ts` (`cardFieldSchema`) has `text`, `single_select`, `multi_select`, `toggle`, `engine`, and `display` — no `number` field.
- `packages/cezar/src/lint/feature-folder-escape/webhooks.baseline.json` lists **27** server import exceptions, so Webhooks cannot load from `<config>/plugins/` yet.
- `packages/cezar/src/lint/screen-source.ts` (`isScreenSource`, `cockpitSource`, `cockpitRoute`) already wires `packages/cezar/src/features/*/screen-src/` into all 13 cockpit design/folder lint checks, `tsconfig.screens.json`, and `packages/web/vitest.config.ts`.
- `packages/cezar/scripts/build-plugin-screens.mjs` currently wraps CSS in `@scope ([data-slot="plugin-screen-host"]){...}` and assumes one `index.tsx` per `screen-src/`.
- Existing browser specs (`task-handoff.e2e.ts`, `reports-webhooks-absent.e2e.ts`) assert `[data-slot="project-webhooks"]`, `[data-slot="webhook-card"]`, `[data-slot="notify-webhook-toggle"]`, `[data-slot="notify-webhook-subtitle"]`, `[data-action="handoff"]`, `[data-action="handoff-note"]`, `[data-action="handoff-stop"]`, `[data-slot="handoff-dialog"]`, `[data-slot="notifying-status"]`, `[data-slot="task-row-notify"]`, and `[data-icon="handoff"]`.

## Decisions

### Product decisions (owner approved, 2026-12-17)

1. **Settings place:** Support standalone sections (`registerCockpitSettingsSection`, `project` | `global`, ordered after core sections) and embedded fields inside allowlisted core sections (`registerCockpitSettingsField`, starting with `'project-general'`). Each accepts `kind: 'fields'` (`cockpitSettingsFieldSchema`: `toggle`, `number`, `text`, `select`, `hint`, `more`, `advanced`) or `kind: 'component'`. Data fields read/save through plugin-owned HTTP routes; `requiresSettingsAdmin?: boolean` enforces `hsq remote-settings enable`.
2. **Component place:** Register via `registerCockpitComponent({ id, place, entryPath, exportName?, stylePath?, title })` served at `/api/v1/cockpit/components/:id/{entry.mjs,style.css}` (refused with 404 by the host gateway). Multiple places in one plugin may share one built bundle via named exports. Extend CSS `@scope` to `[data-slot="plugin-component-host"]`. Cockpit owns outer frames, focus order, dialog/bottom-sheet dismissal + focus return, and `SettingsDraftScope`/`SettingsSaveBar`. Loading shows `role="status"` text; 3 s CSS timeout; inline error boundary with Retry; inline notice for remote-only plugins.
3. **Task menu actions:** `registerCockpitTaskAction` serves bounded `actions` on `GET /runs/:id/cockpit-items` with `kind: 'dialog'` (cockpit-owned Dialog/bottom-sheet hosting `PluginComponentHost`, showing inline Retry/Close or remote notice on load failure) and `kind: 'request'` (plugin-owned `POST` route with zero JS, working on remote hosts).
4. **New-task option place:** `registerCockpitNewTaskOption` (`group: 'run' | 'access'`, `kind: 'toggle'`, served via `GET /api/v1/p/:projectId/cockpit/new-task-options`) plus generic `pluginOptions?: Record<string, boolean>` on `POST /runs` with plugin `validate` hooks.
5. **Core names and saved data:** Keep `workspace.json` `webhook`/`webhooks` readable on disk, remove from `ProjectListEntry` and `PATCH /projects/:id`, add `GET /api/v1/projects/:projectId/webhooks`; move `POST /runs/:id/notify` into `features/webhooks/routes.ts`; keep saved SQLite `run.notify` readable while removing reads from `packages/web/src`; add generic `cockpit.note` event + server-side `registerCockpitTranscriptEvent` translator for saved `handoff`/`webhook.*` logs.
6. **Source and test placement:** Keep `features/<id>/screen-src/` so all 13 lint checks, `tsconfig.screens.json`, and Vitest discovery cover components. Webhooks unit tests live in `features/webhooks/screen-src/*.test.tsx` on `@hearsay-tools/squawk/cockpit-kit/test`; place tests and E2E proofs stay in core with a host-folder fixture plugin.
7. **Slice order:** Deliver S1 (data settings section) first so the delegation/messaging grants task can start immediately, then S2–S7.

### Place summary: shape, bounds, order, and absent-plugin behavior

All registrations stage inside `runPluginSetup`, validate atomically (rolling back the whole plugin on any error or conflict), and seal at boot (`boot.ts`). Each new place owns its own unique-ID namespace (`(place, id)`). All strings are trimmed, nonblank, control-char-free plain text rendered as text. Following hearsay-tools/squawk#5498, the cockpit validates every new remote-host JSON payload with its contract Zod schema before rendering.

| Place | Kind | Registration API | Wire surface | Schema bounds | Order | Without plugin / disabled |
| --- | --- | --- | --- | --- | --- | --- |
| Settings section | Data (`fields`) or Component | `registerCockpitSettingsSection` | `health.cockpitSettingsSections` + plugin `readRoute`/`writeRoute` | `id` `cockpitItemIdSchema` (forbids 11 core `SettingsSectionId`s and `'general'`), `scope` `'project' \| 'global'`, `title` ≤ 60, `description` ≤ 160, `icon` ≤ 80, `order` int, `requiresSettingsAdmin?` bool; `fields`: max 24 fields; `component`: same-plugin `componentId`; max 16 sections/host | Core sections first, then plugin sections by `(order, id)` | Omitted from `health`, sidebar, mobile picker/index; direct `/settings/:id` renders Not found |
| Settings field | Data (`fields`) or Component | `registerCockpitSettingsField` | `health.cockpitSettingsFields` | `id` `cockpitItemIdSchema`, `section` allowlisted core anchor (`'project-general'`), `order` int, `requiresSettingsAdmin?` bool; `fields` (max 12) or same-plugin `componentId`; max 8 fields/anchor | After core fields in anchor card, by `(order, id)` | Omitted from `health`; anchor renders core fields only |
| Component place | Component | `registerCockpitComponent` | `health.cockpitComponents` + `/api/v1/cockpit/components/:id/{entry.mjs,style.css}` | `id` `cockpitItemIdSchema`, `place` `'settings-section' \| 'settings-field' \| 'task-dialog'`, `title` ≤ 80, `entryPath` abs `.mjs`/`.js` (`.tsx`/`.ts` in source checkout for bundled only), `exportName?` JS identifier (default `'default'`), `stylePath?` abs `.css` | Referenced by `(id, place)` | Omitted from `health`; host renders nothing |
| Task menu action | Data (+ Component dialog) | `registerCockpitTaskAction` | `GET /runs/:id/cockpit-items` (`actions`) | `id` `cockpitItemIdSchema`, `order` int, `label` ≤ 60, `icon` ≤ 80, `meta?` ≤ 80, `metaTitle?` ≤ 240, `destructive?` bool, `action`: `{ kind: 'dialog', componentId, title ≤ 80, payload? ≤ 4 KiB }` or `{ kind: 'request', path, body? ≤ 4 KiB, successToast? ≤ 120 }`; max 8 actions/run | In plugin group before `Task settings`, by `(order, id)` | No plugin group or separator in desktop/phone task menu |
| New-task option | Data | `registerCockpitNewTaskOption` | `GET /api/v1/p/:projectId/cockpit/new-task-options` + `POST /runs` (`pluginOptions`) | `id` `cockpitItemIdSchema`, `group` `'run' \| 'access'`, `order` int, `kind` `'toggle'`, `label` ≤ 60, `hint?` ≤ 160, `title?` ≤ 320, `defaultValue` bool, `disabledWhenPlanFirst?` bool, `slot?` `cockpitItemIdSchema`; max 8 options/project | Appended to target group by `(order, id)` | Omitted from endpoint; no switch on `/new`; `POST /runs` rejects key with 400 |
| Task header badge | Data | `registerCockpitTaskBadge` | `GET /runs/:id/cockpit-items` (`badges`) | `id` `cockpitItemIdSchema`, `order` int, `icon` ≤ 80, `tone?` `'neutral' \| 'success' \| 'pending' \| 'danger'`, `label` ≤ 120 (aria-label), `title?` ≤ 320; max 4 badges/run | After `Archived` pill in title row and `MobileStatusLine`, by `(order, id)` | No badge rendered |
| Sidebar-only row mark | Data | `registerCockpitTaskRowLabel` (extended) | `RunSummary.cockpitRowLabels` | Adds optional `sidebarOnly?: boolean` (default `false`); skips table badge and row search when `true`; keeps existing 4 labels/row cap | Existing `(order, id)` | No sidebar mark rendered |
| Transcript note | Data | Core `cockpit.note` + `registerCockpitTranscriptEvent` | `GET /runs/:id/history`, `run-event-feed.ts` | `text` ≤ 2,000, `tone` `'dim' \| 'danger'`, `icon?` ≤ 80, `iconSlot?` `cockpitItemIdSchema`, `showClock?` bool | Event sequence order | New `cockpit.note` always renders; legacy `webhook.*`/`handoff` folds to nothing when plugin absent |

### Detailed design of the seven decisions

#### 1. Settings place (`registerCockpitSettingsSection`, `registerCockpitSettingsField`)

- **Registration & navigation:** `SquawkPluginApi.registerCockpitSettingsSection({ id, scope, title, description, icon, order, requiresSettingsAdmin?, enabled?, ...body })` and `registerCockpitSettingsField({ id, section, order, requiresSettingsAdmin?, enabled?, ...body })`, where `body` is either `{ kind: 'fields', readRoute, writeRoute, fields }` or `{ kind: 'component', componentId }`.
  - `id` cannot collide with the 11 core `SettingsSectionId` values or `'general'`. `readRoute` (GET) and `writeRoute` (PATCH or PUT) must match routes registered by the same plugin (`project` scope under `/api/v1/p/:projectId/...`; `global` scope under `/api/v1/...`). `componentId` must match a component registered by the same plugin with matching `place` (`'settings-section'` or `'settings-field'`).
  - `SettingsSidebar`, `SectionPills`, `SettingsIndexRoute` (mobile "Other project settings"), `routes.tsx`, `lib/page-title.ts`, and `lib/project-switch.ts` merge `SETTINGS_SECTIONS` with validated `health.cockpitSettingsSections`.
- **Data fields schema (`cockpitSettingsFieldSchema`):** Dedicated schema (not coupled to Supervisor Card `engine`/`display` types) supporting:
  - `toggle`: `{ id, type: 'toggle', label ≤ 80, hint ≤ 240, more? ≤ 600, advanced? }` (boolean, instant-save with `SavedCue`).
  - `number`: `{ id, type: 'number', label ≤ 80, hint ≤ 240, more? ≤ 600, min, max, step?, integer?, placeholder? ≤ 80, required?, advanced? }` (typed field registered with `useSettingsDraft` → `SettingsSaveBar`; client validates bounds before enabling Save).
  - `text`: `{ id, type: 'text', label ≤ 80, hint ≤ 240, more? ≤ 600, maxLength ≤ 4000, multiline?, placeholder? ≤ 160, required?, advanced? }` (typed field → `SettingsSaveBar`).
  - `select`: `{ id, type: 'select', label ≤ 80, hint ≤ 240, more? ≤ 600, options (1–32 `{ value ≤ 80, label ≤ 80, description? ≤ 160 }`), advanced? }` (instant-save with `SavedCue`).
  - All `advanced: true` fields fold behind one `Disclosure` (`More options`) after primary fields.
- **Read, save, and remote settings gate:** The cockpit reads values from `readRoute` (`{ values: Record<string, unknown>, editable?: boolean }`) and writes partial patches to `writeRoute` (`{ values: Record<string, unknown> }`). When `requiresSettingsAdmin: true`: the cockpit calls `useSettingsAdminRefresh()` on mount and after HTTP 409; when `capabilities.settingsAdmin !== true`, controls render disabled with the `hsq remote-settings enable` guidance; when `capabilities.remoteSettingsAdmin === true`, `<RemoteSettingsNotice>` renders above the form; plugin write handlers enforce `context.settingsAdmin()` and return HTTP 409 when denied. On remote hosts (`/h/<hostId>/...`), data-field sections work transparently through the host gateway; component settings follow ADR 0084 §3.

#### 2. Component place (`registerCockpitComponent`, loader, CSS scoping, kit boundary)

- **Registration and serving:** `core/cockpit-component-registry.ts` mirrors `core/cockpit-screen-registry.ts` (atomic staging, seal at boot). `GET /api/v1/cockpit/components/:id/:asset` serves `entry.mjs` and `style.css` (`x-content-type-options: nosniff`, `cache-control: no-store`), reading prebuilt files in built packages/host plugins and compiling `.tsx`/`.ts` in memory only in source checkouts for bundled features. Multiple component registrations in one plugin may point at one `entryPath` with distinct `exportName` values so shared helpers (e.g., `webhookLabel`) are bundled once.
- **Host gateway blocking:** `features/hosts/gateway.ts` extends `isCockpitScreenAssetPath` (or adds `isCockpitAssetPath`) to refuse `/api/v1/cockpit/components/` (including encoded, uppercase, double-slash, and dot-segment forms) with HTTP 404 before contacting any remote server.
- **CSS `@scope` and build:** `build-plugin-screens.mjs` discovers both `screen-src/index.{ts,tsx}` and optional `screen-src/components.{ts,tsx}` (built to `dist/features/<id>/components.mjs` + `components.css`), wrapping styles in `@scope ([data-slot="plugin-screen-host"], [data-slot="plugin-component-host"]){...}` so styles reach inline settings and portaled Radix dialogs without leaking into core chrome.
- **Cockpit host (`PluginComponentHost`), frames, and failure/retry:**
  - Props passed to every plugin component: `{ projectId: string | null, runId?: string, payload?: Record<string, unknown>, onClose?: () => void }`.
  - Cockpit owns the surrounding card/`SettingsDraftScope`/`SettingsSaveBar` in settings and the responsive Radix `<Dialog>`/`<DialogContent>` (bottom-sheet below `sm`, Escape/backdrop close, `onCloseAutoFocus` returning focus to `Run actions`) in task dialogs.
  - Stylesheets are `<link>`-attached with reference counting per resolved URL and a 3 s load fallback timeout. While loading, renders `<p role="status">Loading {title}…</p>`. On module load failure, missing export, or render throw, an isolated `ComponentBoundary` renders an inline `role="alert"` fallback with a **Retry** button (cache-busting `?retry=<uuid>`). On remote hosts (`/h/<hostId>/...`), `PluginComponentHost` matches the component against `useMainHealth` by `(id, place)` and loads JS/CSS only from `getMainApiBaseUrl()`; if absent on the main server, it renders a compact inline `data-slot="plugin-component-remote-notice"` notice without fetching remote assets.
- **Import boundary & `@hearsay-tools/squawk/cockpit-kit` additions:** Components may import only the 4 import-map names (`react`, `react/jsx-runtime`, `react-router`, `@hearsay-tools/squawk/cockpit-kit`), pure contract modules (`PURE_CONTRACT_MODULES`, adding `attention-constants` and `project-limits`), and local `screen-src/` files. Kit exports added strictly for real Webhooks components (ADR 0083 rule): `Badge`, `SettingsField`, `ImplicitSubmit`, `useSettingsDraft`, `useSavedCue`, `useSavedDraft`, `sameJson`, `useUnsentDraft`, `toast`, `RemoteSettingsNotice`, `useSettingsAdminRefresh`, `DialogHeader`, `DialogTitle`, `DialogDescription`, `DialogFooter`, `InfoIcon`, `SendIcon`, and `useInvalidateCockpitQueries` (or `useQueryClient` + core query-key invalidators).

#### 3. Task menu actions (`registerCockpitTaskAction`)

- `SquawkPluginApi.registerCockpitTaskAction({ id, order, enabled?, actions(project, run, env) })` (sync or async, 5 s timeout, `runPluginSeamAsync` isolated) appends up to 8 bounded `CockpitTaskAction` items to `GET /runs/:id/cockpit-items` (`{ lines, tabGroups, actions, badges }`).
- **`kind: 'dialog'`:** Selecting the row opens the cockpit-owned responsive `<Dialog>` (`data-slot={action.dialogSlot ?? 'plugin-task-dialog'}`) outside the menu, mounting `PluginComponentHost` for `action.componentId` with `{ projectId, runId, payload, onClose }`. If the component fails to load or is remote-only, the dialog stays open showing the inline error + **Retry** (or remote notice) and a **Close** button; closing returns focus to the `Run actions` trigger.
- **`kind: 'request'`:** Selecting the row sends `POST` to `action.path` (validated at setup to be owned by the same plugin) with `action.body`, shows `action.successToast` on 2xx or a danger toast on error, and invalidates `runs` + `cockpitItems` queries. Zero plugin JS loads; works over remote host gateways.
- Webhooks registers: when not notifying and project has task webhooks → `id: 'handoff'`, `kind: 'dialog'` (`dialogSlot: 'handoff-dialog'`, `payload: { mode: 'handoff' }`); when notifying → `id: 'handoff-note'` (`kind: 'dialog'`, `payload: { mode: 'note' }`, if reachable) and `id: 'handoff-stop'` (`kind: 'request'`, `path: '/api/v1/p/:projectId/runs/:id/notify'`, `body: { notify: false }`, `successToast: 'Stopped notifying the webhook'`). Existing `data-action="handoff|handoff-note|handoff-stop"` and `task-handoff.e2e.ts` pass unchanged.

#### 4. New-task option place (`registerCockpitNewTaskOption`) and `POST /runs`

- `SquawkPluginApi.registerCockpitNewTaskOption({ id, group, order, enabled?, describe(project, env), validate?(project, value, env), onRunStart?(project, run, value, env) })` registers per-project toggles (`group: 'run' | 'access'`).
- Core mounts `GET /api/v1/p/:projectId/cockpit/new-task-options` (works over host gateway; refetches when `Run on` switches host/project) returning up to 8 bounded options sorted by `(order, id)`.
- `POST /runs` (`createRunInputSchema`) drops `notify?: boolean` (no alias, `VISION.md` Principle 5) and adds bounded `pluginOptions?: Record<string, boolean>` (max 16 keys, included in `clientRequestHash`). Before starting a run, core rejects unknown or disabled keys with HTTP 400 and invokes each supplied option's `validate(project, value, env)` (returning HTTP 400 with `{ error }` on refusal — removing `notifyRefusal`, `WEBHOOKS_UNAVAILABLE_ERROR`, and `NO_WEBHOOK_ERROR` from core `start-run-options.ts`, and dropping `webhooks` from `CONTROL_LOCATIONS` once `NO_WEBHOOK_ERROR` lives in `features/webhooks/`). Accepted `pluginOptions` pass into run creation/lifecycle so Webhooks marks the run notifying (`hsq task start --notify` sends `pluginOptions: { notify: true }`).
- `ExecutionSettings` renders `group: 'run'` plugin switches in the Run settings group (Webhooks registers `id: 'notify'`, `slot: 'notify-webhook-toggle'`, `hintSlot: 'notify-webhook-subtitle'`) and reserves `group: 'access'` so Workers and Conversations can move later without moving them in this epic.

#### 5. Core names, saved project settings, and transcript notes

| Name | Decision | Reason |
| --- | --- | --- |
| `workspace.json` `project.webhook` / `project.webhooks` | **Stays on disk** (`workspace/config.ts` preserves it on read/write) | Saved home config with redacted tokens; upgrades must never lose configured webhooks (`VISION.md` Principle 5). |
| `ProjectListEntry.webhook` / `.webhooks` & `PATCH /projects/:id { webhook }` | **Removed** (no alias) | Core project wire contract stops naming Webhooks. Webhooks adds `GET /api/v1/projects/:projectId/webhooks` on its own route bundle; settings component and Webhooks server providers read it directly. |
| `POST /api/v1/p/:projectId/runs/:id/notify` | **Moved** from core `runs-routes.ts` to `features/webhooks/routes.ts` | Core stops owning notify route; absent Webhooks returns 404; keeping the path preserves `task-handoff.e2e.ts` and `hsq task notify` unchanged. |
| `POST /runs` `notify` & `start-run-options.ts` `notifyRefusal` | **Removed** (replaced by `pluginOptions`) | Core run-start stops naming Webhooks or reading project webhooks. |
| SQLite `runs.data.notify` (`run.notify`) | **Stays readable in SQLite**; **removed from `packages/web/src`** | Same rule as `automationId` in ADR 0084: avoids a `One-way door` DB migration so upgrades open saved notifying runs cleanly. Cockpit reads `cockpitRowLabels` and `cockpit-items` (`badges`/`actions`) instead. |
| Transcript events (`handoff`, `webhook.failed`, `webhook.dry-run`, `webhook.report`) | **Replaced on wire** by core `cockpit.note` + server-side `registerCockpitTranscriptEvent` | `thread-fold-reducers.ts` gets one generic `cockpit.note` reducer and `note-line.tsx` renders generic `icon` + optional `iconSlot` (`data-icon`). Webhooks emits `cockpit.note` for new events (staying readable even if Webhooks is later removed) and registers a server-side translator in `GET /runs/:id/history` and `run-event-feed.ts` so pre-upgrade `handoff`/`webhook.*` NDJSON logs still render identically with zero Webhooks names in `packages/web/src`. |

#### 6. Browser component folder and test placement

- **Component source:** Lives in `packages/cezar/src/features/<id>/screen-src/` alongside screens, keeping all 13 design/folder lint checks (`screen-source.ts`, zero exceptions for `screen-src/`), `tsconfig.screens.json`, and `packages/web/vitest.config.ts` discovery intact with zero churn to Reports or Automations.
- **Component unit tests:** Live in `packages/cezar/src/features/webhooks/screen-src/*.test.tsx` importing only `@hearsay-tools/squawk/cockpit-kit`, `@hearsay-tools/squawk/cockpit-kit/test` (`renderWithCockpitKit`), pure contracts, and local `screen-src/` files.
- **Place tests & E2E proofs:** Stay in core (`packages/cezar/src/plugin/`, `packages/web/src/`, `packages/web/e2e/`) using a small **host-folder fixture plugin** in `<config>/plugins/`. Because `features/webhooks/` still holds 27 server `feature-folder-escape` entries, it cannot load from `<config>/plugins/` yet; the fixture plugin proves every new place loads from disk, renders, saves, degrades when absent, and obeys the remote-host rule (`0` requests to remote `/api/v1/cockpit/components/`).

#### 7. Extending the cockpit source guard (`cez/no-plugin-feature-in-cockpit` + CSS)

Extend `packages/cezar/src/lint/no-plugin-feature-in-cockpit.ts` and `packages/cezar/src/lint/design-guardian-css.ts` (zero baseline) for all non-test, non-testkit files under `packages/web/src/`:
- **Imports:** `WebhooksAppType`, `@/lib/webhook`, `@open-mercato/cezar-api-client/webhooks-routes`, `@/routes/settings/webhooks*`, `@/routes/task-thread/handoff-action`, and relative equivalents.
- **Capabilities:** `capabilities.webhooks` reads/destructuring and `useCapabilityAvailability('webhooks')` / `useCapabilityAvailable('webhooks')`.
- **Paths, events, identifiers:** `/webhooks`, `/webhook/test`, `/agent-webhooks`, `/runs/:id/notify` (`/notify` run path), `'webhook.failed'`, `'webhook.dry-run'`, `'webhook.report'`, `webhooksAvailability`, `webhooksAvailable`, `useWebhooksAvailability`, `useNotifyRun`, `notifyRun`, `useNotifyWebhook`, `taskWebhooks`, `webhookLabel`, `webhookNames`, `ProjectWebhooksField`, `NotifyingStatus`, `HandoffDialog`, `run.notify` (`.notify` on run objects; keep `card.notify` allowed!).
- **CSS:** `[data-slot="project-webhooks"]`, `[data-slot="webhook-card"]`, `[data-slot="handoff-dialog"]`, `[data-slot="notifying-status"]`, `[data-slot="task-row-notify"]`, `[data-slot="notify-webhook-toggle"]`.
- **Explicitly allowed:** Core task handoff journal (`getRunHandoff`, `useRunHandoff`, `/runs/:id/handoff`, `Notes / handoff`), GitHub issue hand-to-agent (`gh-handoff-*`), and Supervisor Card `card.notify`.

## Plan

Deliver in seven ordered slices, keeping `main` green and usable after every slice:

| Slice | Child issue | Scope | Key proof |
| --- | --- | --- | --- |
| S1 | hearsay-tools/squawk#5506 | Add `registerCockpitSettingsSection` (`kind: 'fields'`, `project` \| `global`, `cockpitSettingsFieldSchema`, plugin read/write routes, `requiresSettingsAdmin`) and wire Settings nav, routes, `SettingsSaveBar`/`SavedCue`, and remote-settings gate | Host-folder fixture plugin proves data settings section loads, saves, works through host gateway, enforces `remote-settings`, and vanishes when absent (unblocks delegation grants task) |
| S2 | hearsay-tools/squawk#5507 | Add `registerCockpitComponent`, `/api/v1/cockpit/components/:id/{entry.mjs,style.css}` serving, host-gateway 404 blocking, multi-export `@scope` CSS build, `PluginComponentHost` (loading, 3 s CSS, Retry, remote notice), and kit additions | Core unit + host-folder fixture tests prove load, render, failure retry, ref-counted stylesheet cleanup, absent state, and remote-host blocking |
| S3 | hearsay-tools/squawk#5508 | Add `registerCockpitSettingsField` (`project-general`) and `kind: 'component'` settings support; add `GET /projects/:projectId/webhooks` and drop `webhook`/`webhooks` from `ProjectListEntry` and `PATCH /projects/:id`; move `routes/settings/webhooks/` + tests into `features/webhooks/screen-src/` | `workspace.json` upgrade test passes; Webhooks unit tests pass in `screen-src/`; `api/client-workspace.ts`, `queries-workspace.ts`, `project-general.tsx` drop Webhooks; `task-handoff.e2e.ts` & `reports-webhooks-absent.e2e.ts` green |
| S4 | hearsay-tools/squawk#5509 | Add `registerCockpitTaskAction` (`dialog` + `request`) on `GET /runs/:id/cockpit-items` and cockpit-owned responsive Dialog/bottom-sheet frame; move `POST /runs/:id/notify` to `features/webhooks/routes.ts`; move `HandoffDialog` + tests to `features/webhooks/screen-src/`; delete `handoff-action.tsx`, `notifyRun`, `useNotifyRun` | Fixture tests prove dialog failure Retry, remote notice, focus return, and zero-JS request actions; absent Webhooks returns 404 on `/notify`; `task-handoff.e2e.ts` & `reports-webhooks-absent.e2e.ts` green |
| S5 | hearsay-tools/squawk#5510 | Add `registerCockpitNewTaskOption` (`group: 'run' \| 'access'`, `GET /cockpit/new-task-options`) and generic `POST /runs` `pluginOptions` + `validate` hook; remove `notifyRefusal` from `start-run-options.ts`; move Webhooks Notify toggle onto it | Unknown/invalid `pluginOptions` returns 400; `clientRequestHash` covers `pluginOptions`; Workers/Conversations untouched; new-task & `task-handoff.e2e.ts` & `reports-webhooks-absent.e2e.ts` green |
| S6 | hearsay-tools/squawk#5511 | Add `registerCockpitTaskBadge` on `cockpit-items`, `sidebarOnly` on `registerCockpitTaskRowLabel`, core `cockpit.note` event + `registerCockpitTranscriptEvent`; move Webhooks header pill, sidebar mark, and transcript lines; delete `lib/webhook.ts`, `webhooksAvailability*`, `WebhooksAppType` | Saved runs with `notify: true` and `webhook.*`/`handoff` NDJSON logs render identically; `packages/web/src` holds zero Webhooks names; `task-handoff.e2e.ts` & `reports-webhooks-absent.e2e.ts` green |
| S7 | hearsay-tools/squawk#5512 | Extend `cez/no-plugin-feature-in-cockpit` + CSS check to Webhooks with zero baseline and scratch-worktree planted-name proof; add combined host-folder fixture + remote-host E2E spec; mark this spec `Status: done` and update roadmap and `docs/plugins.md` | Planted Webhooks names fail `npm run lint`; `card.notify` and handoff journal stay clean; host-folder fixture E2E passes locally, when absent, and on remote host with 0 remote `/cockpit/components/` requests |

## Case tables

### Registration validation cases

| Case | Setup outcome | Runtime effect at shipped defaults |
| --- | --- | --- |
| Valid settings section/field, component, task action, new-task option, task badge, or transcript event registration | Staged and committed atomically; sealed at boot | Published in `health`, `cockpit-items`, `new-task-options`, `RunSummary`, or event stream |
| Duplicate ID within one place namespace, core `SettingsSectionId` collision, unknown anchor section, or `.tsx` outside source checkout | Rejected during `runPluginSetup`; whole plugin rolled back | Host plugin skipped and listed in `hsq plugins`; bundled failure stops boot |
| Settings `readRoute`/`writeRoute`, task action `request.path`, or `componentId` not owned by the same plugin | Rejected during setup; whole plugin rolled back | No orphan route or cross-plugin component invocation |
| Invalid `number` bounds (`min > max`), > 24 section fields, > 12 embedded fields, bad `exportName`, oversized text, or control chars | Rejected during setup; whole plugin rolled back | No partial state |

### Settings place cases (data fields, component, and remote-settings gate)

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Data-field `toggle` or `select` changed | User flips switch or picks option | Saves immediately via `writeRoute`, flashes `Saved` cue, shows danger toast and reverts UI on error |
| Data-field `number` or `text` edited | User types a value | Registers with `SettingsSaveBar`; Save persists via `writeRoute`, failed save keeps draft dirty with inline error; Discard restores saved value |
| `requiresSettingsAdmin: true` on hosted cockpit without grant | Opening section or submitting write | Controls disabled with `hsq remote-settings enable` notice; direct write refused with HTTP 409; `useSettingsAdminRefresh` re-reads grant |
| `requiresSettingsAdmin: true` with grant enabled | Opening section | `<RemoteSettingsNotice>` renders above form; edits save normally |
| Data-field section viewed on remote host (`/h/<hostId>/...`) | Opening `/h/<hostId>/p/:id/settings/:section` | `readRoute` and `writeRoute` flow through host gateway as validated JSON; zero remote plugin JS requested |
| Component field/section absent or plugin removed | Opening General or `/settings/:id` | Field omitted from General; direct `/settings/:id` renders cockpit Not found |

### Component place loader and remote-host cases

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Local host loads component place | Opening General or clicking dialog task action | Shows `role="status"` loading line, attaches ref-counted stylesheet (3 s timeout), imports module via 4-name import map, renders inside `[data-slot="plugin-component-host"]` |
| Module fetch fails, export missing, or component throws | Broken bundle, 500, or render exception | Inline `role="alert"` error boundary with **Retry** (`?retry=<uuid>`); surrounding Settings page or Task page stays usable; dialog frame stays dismissible via Escape/Close |
| Remote host (`/h/<hostId>/...`), component also on main server | Opening General or task dialog on remote host | Matches `(id, place)` in main `health.cockpitComponents`; loads JS/CSS only from main server against remote host's API; zero gateway requests to `/cockpit/components/` |
| Remote host (`/h/<hostId>/...`), component only on remote host | Opening General or task dialog on remote host | Loads zero JS/CSS; renders compact inline `[data-slot="plugin-component-remote-notice"]` notice (inside dialog frame for task actions) |
| Direct request to `/api/v1/hosts/:id/api/v1/cockpit/components/...` | Any encoded, uppercase, double-slash, or dot-segment variant | Host gateway refuses with HTTP 404 before contacting the remote server |

### Task menu actions, new-task options, data places, and upgrades

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Task menu `dialog` action selected | Clicking `Hand off to webhook…` or `Send a note…` | Menu closes; cockpit opens responsive Dialog/bottom-sheet outside menu; closing returns focus to `Run actions` |
| Task menu `request` action selected | Clicking `Stop notifying` (local or remote host) | Sends `POST` to plugin route with zero plugin JS; shows success toast and refreshes run/items; danger toast on failure |
| New-task `POST /runs` with valid/invalid `pluginOptions` | Submitting `/new` or calling API | Validated options run plugin `validate` (400 on refusal) and reach run creation; unknown key or non-boolean returns HTTP 400; `clientRequestHash` includes `pluginOptions` |
| Saved `workspace.json`, SQLite `run.notify`, and NDJSON `webhook.*`/`handoff` | Upgrading an existing home and opening saved runs | Webhooks reads `workspace.json` without losing tokens; saved notifying runs show sidebar mark and header badge; `registerCockpitTranscriptEvent` projects old NDJSON events into `cockpit.note` |
| Webhooks plugin absent | Opening `/settings`, `/new`, `/tasks/:id`, Sidebar | Zero webhook controls, actions, badges, or marks appear; `POST /runs/:id/notify` returns 404; `POST /runs` with `pluginOptions: { notify: true }` returns 400 |
