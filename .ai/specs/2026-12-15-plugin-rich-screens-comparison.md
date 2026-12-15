# Plugin rich screens: General views vs. Shipped module vs. Screen components
Status: draft

Decision note for hearsay-tools/squawk#5381 and hearsay-tools/squawk#5394 ([roadmap step 6](2026-11-18-plugin-core-roadmap.md#steps)).

## Goal

Compare three ways for a plugin that lives outside the product (`<config>/plugins/`) to supply a full cockpit screen, tested on Reports (`packages/web/src/routes/reports.tsx`) and Automations (`packages/web/src/routes/automations/`), and studied on Activity, GitHub, and a task's Workers section:

1. **Prototype A — General views (hearsay-tools/squawk#5381).** The cockpit ships general view templates (a searchable split list and a document reader). The reports plugin registers a plain JSON screen descriptor. No plugin code runs in the browser.
2. **Prototype B — Shipped module with global bridge (hearsay-tools/squawk#5381).** The reports plugin ships a prebuilt ES module (`screen.mjs`). The server serves that file from the plugin folder, and the cockpit mounts it with React handed over through `globalThis.__SQUAWK_PLUGIN_HOST__`.
3. **Prototype C — Screen components with import map and cockpit UI kit (hearsay-tools/squawk#5394).** Both Automations (a custom interactive screen) and Reports (one ready-made `<ListDetailScreen>` kit component) move out of `packages/web` into feature-shipped browser ES modules loaded through a standard `<script type="importmap">` and one public `@hearsay-tools/squawk/cockpit-kit` entry.

All three prototypes live on non-merging spike branches: `spike/5381-general-views` (`d95626f2b`) and `spike/5381-shipped-module` (`111a1d902`) off `main` (`94ebd269d`), and `spike/5394-component-screens` (`32ebb77bd`) off `main` (`939a8c8fe`). None of the prototypes ships in this change.

## Out of scope

- Shipping any prototype on `main`.
- Moving the server part of automations outside the product (it keeps 54 listed exceptions).
- Editing `VISION.md` (follows the owner's decision on this note).
- A stability promise for the cockpit UI kit (the project has no compatibility promise until npm/git plugin installs land).
- Small cockpit items as data (navigation, task activity): shipped in hearsay-tools/squawk#5382.
- Moving the Activity and GitHub screens.

## Done when

- Outcome: the owner has measured evidence from all three working prototypes — including Automations moved completely out of the cockpit bundle behind an import map, Reports rebuilt as one ready-made kit component loaded from `<config>/plugins/`, a full classification of Automations' 34 cockpit imports, style and design-lint findings, test placement and helper counts, and one concrete recommendation between **Data only (A)**, **Components (B)**, or **Both (C)**.
- Proof:
  - `spike/5381-general-views` (`d95626f2b`) and `spike/5381-shipped-module` (`111a1d902`) passed live headless Chromium checks with bundled `dist/features/reports/` removed and `<config>/plugins/reports/` loaded with zero `node_modules` ancestors.
  - `spike/5394-component-screens` (`32ebb77bd`) removed all Automations and Reports screen code from `packages/cezar/web/dist/`, passed all four Automations browser E2E specs (`automations.e2e.ts`, `automations-github.e2e.ts`, `automations-disabled.e2e.ts`, `automations-absent.e2e.ts`) via Squeal against the module, proved single-copy React (`19.2.7`) through `<script type="importmap">` in both source mode (`tsx` + Vite dev) and built package mode (`vite build` + `hsq serve`), and passed live headless Chromium checks for Reports as one `<ListDetailScreen>` component loaded from `<config>/plugins/reports/` with zero `node_modules` ancestors.
- Failure: any prototype leaves built-in screen code in the cockpit bundle, loads a second copy of React, or fails browser checks against the moved screen.

---

## Recommendation (updated after hearsay-tools/squawk#5394)

**Choose B — Components (a browser import map + one `@hearsay-tools/squawk/cockpit-kit` entry + ready-made kit components such as `ListDetailScreen`), and do not build a second JSON view-descriptor system.**

Why **B (Components)** wins over **A (Data only)** and **C (Both)**:

1. **One mechanism covers both simple and custom screens.** Prototype C proved that a simple screen needs no separate JSON descriptor language: Reports written as one `<ListDetailScreen>` kit component is **69 lines** (`screen.mjs`: **1,801 B** built file, 0 B custom CSS) — matching the built file size of Prototype A's **63-line / 1,847 B** server-side descriptor (`screen.js`, which does not transfer to the browser) — while keeping native cockpit icons, cockpit layout chrome, live updates (`4,866 ms`), and a simplified version `<select>` without asking core for a schema change (Section 10 records the remaining prototype gaps — POP restore, 44px touch-overlay CSS, `useLeaveReader`, and `ArtifactVersionControls` — all recoverable once in `ListDetailScreen`). At the same time, Automations (17 files, 2,137 lines, four sub-routes, preserving its DST editor, CLI preview, `Test filter` UI, and inline log) moved completely out of `packages/web` and passed all four browser E2E specs unchanged.
2. **A (Data only) cannot move custom screens out of the product.** As Section 4 documented, Activity, Automations, GitHub, and Workers cannot fit JSON descriptors without recreating React in JSON. Under Data only, those features can never move cleanly to `<config>/plugins/` as self-contained UI plugins.
3. **C (Both) duplicates work for no gain.** Shipping both a JSON descriptor renderer (`GeneralListScreen`, `GeneralReaderPage`, Zod descriptor schema) and a component kit (`ListDetailScreen`, import map, `PluginScreenHost`) maintains two parallel UI extension systems when a 69-line `<ListDetailScreen>` wrapper already gives simple screens the same brevity and native consistency.
4. **The remaining costs of Components are concrete and solvable before shipping:**
   - Amend `VISION.md:39` so the rule distinguishes operator-installed plugins (host-folder trust, ADR 0070, allowed to run ES modules in the cockpit origin) from agent-written untrusted HTML (ADR 0057 sandboxed opaque iframe, unchanged).
   - Keep `@hearsay-tools/squawk/cockpit-kit` unstable until npm/git package installation lands (matching `VISION.md` Principle 5 and `@hearsay-tools/squawk/plugin`).
   - Keep browser contract constants separate from Zod schemas (avoiding the **327 KB** Zod v4 locale bloat measured in Automations' `screen.mjs`).
   - Ship a shared plugin CSS build step using Tailwind v4 `@theme reference` + `@layer utilities` (preventing the CSS cascade collision that broke 44×44px mobile switch targets in our first run).
   - Extend all seven cockpit design-lint rules to cover `packages/cezar/src/features/*/screen-src/**` and allow the four import-map specifiers in `cez/feature-folder-escape` for `screen-src/`.
   - Keep small cockpit items (navigation, task activity lines) as data (hearsay-tools/squawk#5382).

**Owner decision needed:** pick one of the three shapes:
- **A. Data only** — simple screens use JSON descriptors (`spike/5381-general-views`); custom screens (Automations, Activity, GitHub) stay cockpit-owned; `VISION.md:39` unchanged.
- **B. Components (recommended)** — plugins ship browser ES modules over an import map and `@hearsay-tools/squawk/cockpit-kit`, with ready-made kit components (`ListDetailScreen`) for simple screens; amend `VISION.md:39` for operator-installed plugins.
- **C. Both** — ship JSON descriptors for simple screens and the component kit for custom screens.

---

## Part I — Earlier hearsay-tools/squawk#5381 comparison (Reports only: General views vs. Global-bridge module)

### 1. Prototype verification from `<config>/plugins/` (hearsay-tools/squawk#5381)

Both hearsay-tools/squawk#5381 prototypes deleted `packages/web/src/routes/reports.tsx` (384 lines) and `packages/web/src/routes/reports.css` (24 lines) from `packages/web` and imported nothing from `packages/web/src/api/reports.ts` or `reports-live.ts` for the `/reports` screen.

Each prototype was built (`npm run build:server && npm run build:web`), copied into an isolated temporary package directory with `dist/features/reports/` **moved out** into `<home>/plugins/reports/` (verified to have zero `node_modules` ancestors), booted with `hsq serve --port 0 --no-open`, and driven in headless Chromium (`agent-browser`, `1280×800`) against a fixture repository seeded with two tasks and two HTML reports (`Architecture Review` with 2 versions and `Release Notes` with 1 version).

| Check | Prototype A — General views (`spike/5381-general-views` @ `d95626f2b`) | Prototype B — Shipped module (`spike/5381-shipped-module` @ `111a1d902`) |
| --- | --- | --- |
| `hsq plugins --json` | `reports` loaded with `source: "host"`; `bundled` absent; `failed: []` | `reports` loaded with `source: "host"`; `bundled` absent; `failed: []` |
| Reports list + `2 versions` badge | Pass — rendered both reports, source task links, timestamps, and `2 versions` pill | Pass — rendered both reports, source task links, timestamps, and `2 versions` pill |
| Inline preview reader (`HtmlReportFrame`) | Pass — nested opaque `srcdoc` rendered `Release Notes` with Paper/Dark switch | Pass — nested opaque `srcdoc` rendered `Release Notes` with Paper/Dark switch |
| Search (`?q=Architecture`) | Pass — URL updated to `?q=Architecture`, filtered to `Architecture Review`, clear restored both | Pass — URL updated to `?q=Architecture`, filtered to `Architecture Review`, clear restored both |
| Live update (3rd report published while open, no reload) | Pass — `Live Performance Audit` appeared live in `4,606 ms` via `reports:project:default` | Pass — `Live Performance Audit` appeared live in `5,386 ms` via `reports:project:default` |
| Full-screen reader + `Source` toggle | Pass — opened `/p/default/reports/item`, rendered `HtmlReportFrame`, `Source` showed raw HTML | Pass — opened `?reader=...&run=...`, rendered `HtmlReportFrame`, version `<select>`, `Source` showed raw HTML |
| Uncaught browser errors | `none` | `none` |

### 2. What today's Reports page does that each hearsay-tools/squawk#5381 prototype loses or changes

Today's Reports experience spans `packages/web/src/routes/reports.tsx` (384 lines), `reports.css` (24 lines), `api/reports.ts` (135 lines), `api/reports-live.ts` (162 lines), `lib/report-title.ts` (1 line), `routes/task-git/report-reader.tsx` (224 lines), and `components/html-report-frame.tsx` (133 lines). Notably, `packages/web/src/routes/task-thread/preview/task-preview-layout.tsx` also imports `useTaskReports` from `api/reports.ts` to populate report tabs on task pages and validate `/tasks/:id/report/:reportId`. Moving `/reports` alone does not remove that task-page coupling.

| Today's Reports capability | Prototype A — General views | Prototype B — Shipped module (global bridge) |
| --- | --- | --- |
| **Capability gate before fetch** (`useReportsAvailability` + `useHealth` avoids 404s while loading) | **Changed:** fetches `/api/v1/cockpit/screens` once; absent screen renders `NotFoundRoute` with no `/reports` request. | **Changed:** fetches `/api/v1/cockpit/modules` once; absent module renders `NotFoundRoute` with no `/reports` request. |
| **POP navigation restore** (`positions` Map auto-pages `fetchNextPage`, restores `scrollTop`, and focuses `[data-report-id]` on Back) | **Lost in prototype.** Recoverable in the general `list-detail` view for every list screen (~45 lines). | **Lost in prototype.** Plugin can implement it directly without core changes. |
| **`ReportsFence` live sync** (in-place `metadata` cache patching for unsearched lists, mid-fetch replay, trailing re-invalidation, immediate `GET /reports/state` lease on `finite` transport) | **Changed:** generic invalidation refetches active list queries on every frame change; loses in-place metadata patching and flight replay unless the descriptor models metadata-patch rules. | **Preserved in part:** plugin kept in-place `metadata` patching on unsearched lists; full TanStack Query cache sharing and `flights`/`trailing` fencing require exposing `QueryClient` on the host bridge. |
| **Full-row click overlay & 44px touch geometry** (`reports.css`: `.reports-open::after`, coarse-pointer 44px `.reports-task` box, `:has(:focus-visible)` whole-row focus ring) | **Lost in prototype.** Recoverable once in the general list template so every plugin list inherits WCAG/touch compliance. | **Lost in prototype.** Plugin must ship its own CSS file and maintain coarse-pointer / focus-ring rules itself. |
| **Visual icons & cockpit chrome** (`FileTextIcon`, `SearchIcon`, `EyeIcon`, `ArrowUpRightIcon`, `ArrowLeftIcon`) | **Preserved:** cockpit renders every icon from its own icon registry. | **Degraded in prototype:** without bundling Lucide or expanding the host SDK with icons, the plugin dropped row, search, preview, back, and external-link icons (rendered plain text `Preview` / `Back`). |
| **Shell breadcrumb & route title** | **Changed (bug observed):** clicking `Open reader` navigated to `/reports/item`, which the shell breadcrumb rendered as `repo / Not found` because the shell only knew `/reports`. Fixing this requires general sub-route title rules in the shell. | **Preserved:** keeping reader state in `?reader=&run=` stayed on `/reports`, so the breadcrumb remained `repo / Reports`. |
| **Version switcher in reader** (`ArtifactVersionControls` with `htmlOnly: true`, `vN of M`, timestamp, size, `Latest` button) | **Lost:** general `html-document` reader only knew one `contentPathTemplate` and had no version-group concept. Adding it widens the general reader schema. | **Preserved (simplified):** plugin rendered a `<select>` over `report.versionIds` directly, without asking core for a schema change. |
| **Navigation API `useLeaveReader`** (skips iframe `#anchor` history entries) & `#fragment` scrolling & `reportLinkState` missing-report toast | **Lost in prototype:** `navigate(-1)` can get caught on inner `#anchor` history entries. Fixable once in `GeneralReaderPage`. | **Lost in prototype:** query-param close avoids history traps inside `/reports`, but loses deep-link task-tab parity (`/tasks/:id/report/:reportId`). |
| **Sandboxed HTML rendering, Paper/Dark surface toggle, blocked-content notice, pinned Tailwind/Mermaid** (`HtmlReportFrame`, ADR 0057) | **Preserved verbatim:** cockpit renders `HtmlReportFrame` directly. | **Preserved only because host bridge exported `HtmlReportFrame`:** requires locking `HtmlReportFrame` props as a public plugin SDK surface. |
| **Task-page report tabs (`useTaskReports`)** | **Unchanged (still in cockpit):** `task-preview-layout.tsx` still reads `api/reports.ts`. | **Unchanged (still in cockpit):** moving task-thread report tabs would require a second plugin UI seam on task pages. |

### 3. Side-by-side comparison (hearsay-tools/squawk#5381)

| Dimension | Prototype A — General views | Prototype B — Shipped module (global bridge) |
| --- | --- | --- |
| **UI consistency** | **Enforced by construction.** Every plugin screen uses cockpit typography, spacing, icons, focus rings, dark/light tokens, touch targets, and error/empty states. | **Opt-in only.** Even with 11 bridged components, Prototype B drifted visually (missing icons, text `Preview` button, unstyled `<select>`). |
| **What a plugin author ships** | One JSON-serializable descriptor (`screen.ts` → **1.8 KB** compiled JS). No React, no JSX, no CSS, no browser bundler. | Prebuilt browser ES module (`screen.mjs`, **9.7 KB** minified for Reports) plus any plugin CSS, bound to `globalThis.__SQUAWK_PLUGIN_HOST__`. |
| **Trust & security** | **Zero external JS in the cockpit origin.** Server validates with Zod; untrusted HTML stays in ADR 0057's opaque iframe. | **Full cockpit-origin code execution.** Runs in the cockpit JS realm with full DOM and authenticated API access. |
| **Build work & dev loop** | **None beyond existing `tsc`.** Works identically from source (`tsx`) and built `dist/`. | **Second browser toolchain required.** Source boot failed at `loader.ts:193`; `import React` failed `cez/feature-folder-escape`; Tailwind skipped plugin folders. |
| **Prototype size (vs `main` `94ebd269d`)** | **13 files, +659 / −412 lines.** Plugin descriptor: **63 lines** (`screen.js`: **1,847 B**; folder: **46,932 B**). | **14 files, +715 / −414 lines.** Plugin screen: **427 lines** (`screen.mjs`: **9,691 B**; folder: **57,545 B**). |

### 4. General views needed by Activity, Automations, GitHub, and Workers — and what does not fit

Audited directly against `main` (`94ebd269d`):

| Screen | Size on `main` (non-test) | General views it could use | What does **not** fit general views (exact code) |
| --- | --- | --- | --- |
| **Activity** (`routes/activity/` + `api/activity-live.ts`) | 47 prod files, 7,435 lines (+ 173 lines live client; 2 testkits excluded) | `BoardPage` framing, empty/sparse states, and a simple event list for `ActivityRail` ("Just now") and `IdleLine`. | **Almost the entire screen.** Custom snapshot-diff motion planner (`useActivityMotion`, `planMotion`, ghost exits, 3 s worker hold-then-fold, check-pass flashes); DOM-measured SVG routing (`ActivityLines`, `GlobalArcs`, `measureLines`, `useOverlayMeasure`); `requestAnimationFrame` comet loop (`createCometLoop`); Web Animations FLIP layout (`useFlip`, `placeCards`); recursive dependency trees with cross-card jump/highlight (`ActivityFlow`, `FlowNode`, `goToHome`); live 30-bar sparklines (`PulseBars`, `Heartbeat`); and cross-project `ActivityTriageDrawer` embedding `QuestionView`, `ReviewPanel`, and `SupervisorCardStack`. |
| **Automations** (`routes/automations/`) | 17 prod TS/TSX files (2,137 lines) + `automations.css` (67 lines) | Card list with Current/Archived tabs (`AutomationsList`), filterable log table (`AutomationLogScreen`), read-only detail (`ArchivedAutomation`), and basic `FormPage` fields. | **Core editor and test-filter workflows.** 60×500 ms async `Test filter` polling loop + `gh` error classifier (`previewFailure` in `automations-list.tsx`); custom two-digit clock & DST-aware one-time date/timezone inputs (`TimeField`, `OnceFields`, `Intl.supportedValuesOf('timeZone')`); client-side next-5-runs recurrence preview (`NextRunsPreview`); live shell-quoted CLI preview (`CopyAsCliCard`); live `{{...}}` placeholder validation per trigger kind; `EnginePills` (`useRunnerModels` + signed-out links) and embedded `CompletionControls`/`TaskAccessControls`; two-phase save (`PUT` then `/enable` or `/pause`) with 409 revision conflict recovery that preserves user edits (`reloadToken`, `sectionOf`, `taskExtra`); receipt-deduplicated log retry (`retryable`); and embedded 5-row `InlineLog` inside every list card. |
| **GitHub** (`routes/github/` + `routes/task-github/`) | 26 prod files, 4,235 lines (plus shared `github-item-detail.tsx` 921 lines & `github-merge-box.tsx`) | Searchable list rows (`TablePage`) and a detail view container (`ReadingPage`). | **Virtualization, hybrid forge search, diff/merge, and handoff composer.** `virtua` dynamic scroll-owner virtualization + back-navigation `scrollToIndex` (`GithubListRows`, `resolveListScrollOwner`); narrow-aware `IntersectionObserver` paging (`useLoadMoreSentinel`); hybrid sidebar filters mixing client state, live-run joins, and server qualifier queries (`useGithubSidebarFilter`, `githubFilterGate`); debounced cross-state `gh search` fallback + 8-way empty verdict (`githubListVerdict`); multi-query `?refresh=1` cache buster (`useGithubRefresh`); deferred post-paint comment-count and 100-item checks hydration (`useGithubBadges`); drag-to-composer (`onDragStart`); `HandToAgent` (636 lines: cmdk workflow/skill pickers with `skillUsage` ranking, `SkillPreviewDialog`, caret-aware `PromptTemplateMenu`, per-item `localStorage` drafts, `⌘/Ctrl+Enter` submit); PR diff + `GithubMergeBox` (`GithubItemDetail`); phone portal `GithubItemBar`; and reference-gated `TaskGithubItemRoute`. |
| **Workers section** (`task-thread/worker-roster.tsx` + `run-relationships.tsx`) | 2 prod files, 838 lines (embedded in task Overview & header popover, not a route) | A general **task activity list section**: `ActivityRow` disclosure with count badge, status filter chips, and grouped rows (`In progress` / `Finished` with fold). | **Cleanup state machines and cross-query joins.** `BulkCleanUp` sequential `destroy.mutateAsync` loop that checks `mounted`, `queryScope()`, and **re-reads live TanStack Query cache (`queryClient.getQueryData`) before every iteration** so mid-batch resumed workers stay untouched (`cleaned`/`held`/`failed`/`changed` tally); two-stage destructive `CleanUpWorker` with unlanded-work refusal escalation ("Discard work and clean up") and 30 s ticking retry status (`Cleanup`/`NextCheck`); cross-query status split (`useShownWorkerStatus` joins `RunRelationships` with `useRuns` + `deriveAttention` to split `waiting` into amber `needs-you` vs violet `waiting`); durable `run.delegation.receipts` offline union (`workerIdsOf`); hover-stable `opensInActivity` routing; proportional stacked status bar (`STATUS_MARKS`); hero-deduplicated `WaitNote`; and task-chrome hooks (`useWorkersVerdict`, `useWorkersLive`) plus digest-gated `createRelationshipsRefresher`. |

---

## Part II — Custom screen proof on Automations and Reports via kit (hearsay-tools/squawk#5394)

All measurements below come from non-merging spike branch `spike/5394-component-screens` (`32ebb77bd`, branched from `main` at `939a8c8fe`, 59 files changed, `+1,595 / −2,112` lines).

### 5. Import map, single copy of React, source mode vs. built package, and build pipeline

#### How the loader and import map work

- **Cockpit import map (`packages/web/vite.config.ts`):** Four dedicated Vite/Rolldown entries (`plugin-react`, `plugin-jsx-runtime`, `plugin-react-router`, and `cockpit-kit`) build alongside `index.html` with `preserveEntrySignatures: 'exports-only'`. Because they share one Rolldown build graph, `plugin-react` (1,258 B) and `plugin-jsx-runtime` (195 B) import directly from the same `react-runtime-*.js` chunk as `index-*.js`, and `plugin-react-router` and `cockpit-kit` import the same React Router, `ProjectScopeContext`, and TanStack Query module instances.
- A Vite `transformIndexHtml` plugin injects `<script type="importmap">` in `<head>` before `<script type="module">`:
  - **Built package (`vite build` + `hsq serve`):** maps `"react"`, `"react/jsx-runtime"`, `"react-router"`, and `"@hearsay-tools/squawk/cockpit-kit"` to their fingerprinted `/assets/<entry>-<hash>.js` URLs.
  - **Source mode (`vite` dev server + `tsx packages/cezar/src/index.ts serve`):** maps the same four specifiers to `/src/plugin-kit/react-shim.ts`, `/src/plugin-kit/jsx-runtime-shim.ts`, `/src/plugin-kit/react-router-shim.ts`, and `/src/plugin-kit/index.ts`. Vite serves those over its own `/node_modules/.vite/deps/` pre-bundle, matching the SPA's module identities.
- **Server endpoints (`packages/cezar/src/server/cockpit-module-serve.ts`):**
  - `GET /api/v1/cockpit/modules` returns registered module metadata (`id`, `route`, `title`, `entryUrl`, optional `styleUrl`).
  - `GET /api/v1/cockpit/modules/:id/entry.mjs` serves prebuilt `.mjs`/`.js` directly via `readFile` (zero build tools imported at runtime in built packages or `<config>/plugins/`). When `entryPath` points to `.tsx`/`.ts` (source mode), it lazily imports `esbuild` and compiles the screen on demand in memory — **booting from source works with zero manual build step**, fixing Prototype B's `loader.ts:193` failure.
  - `GET /api/v1/cockpit/modules/:id/style.css` serves prebuilt `style.css` in built packages, or compiles plugin Tailwind utilities + custom CSS on demand in source mode.
- **Build pipeline (`packages/cezar/scripts/build-plugin-screens.mjs`):** Runs in `packages/cezar` `postbuild` and in `.ai/scripts/build-e2e.sh` (which builds `.ai/qa/build/cezar/dist` directly without running `postbuild`, and whose `BUILD_INPUT_PATHS` in `.ai/scripts/test-env-up.sh` must also include the build script). In production, `packages/cezar/src/pack-check.ts` would also need to assert each bundled screen's `screen.mjs` / `style.css` is packed.
- **How types reach a plugin author:** Inside the monorepo, a `tsconfig.json` `paths` entry would map `@hearsay-tools/squawk/cockpit-kit` directly to `packages/web/src/plugin-kit/index.ts` (pending — neither package tsconfig adds that alias on `32ebb77bd`, where server tsconfigs exclude `screen-src/`). For external plugin authors outside the repo, `packages/web` is private (`@open-mercato/cezar-web`, `noEmit: true`) and imports `@/*` aliases plus internal `@open-mercato/cezar-api-client`. Exposing types externally requires emitting a bundled or curated `dist/cockpit-kit.d.ts` from `packages/cezar` under `"./cockpit-kit": { "types": "./dist/cockpit-kit.d.ts" }` while browsers resolve runtime imports via `<script type="importmap">`.

#### Runtime verification (source mode, built package, and all 4 Automations E2E specs)

| Verification | Environment | Result |
| --- | --- | --- |
| **Zero Automations/Reports code in cockpit bundle** | `packages/cezar/web/dist/assets/` | Pass — `0` `automations*` or `reports*` chunks; `grep` for `AutomationEditor`, `CopyAsCliCard`, `NextRunsPreview`, `OnceFields` returned `0` matches in `web/dist/assets/*.js`. |
| **Single copy of React + live contexts (source mode)** | `tsx packages/cezar/src/index.ts serve` + `vite` dev server + headless Chromium | Pass — `Object.is(import('react').default, import('/src/plugin-kit/react-shim.ts').default) === true` (`React 19.2.7`), `sameUseState: true`, `hasStyleLink: true`, list rendered `New automation`, clicking navigated to `/p/repo/automations/new` with live `useConfig`/`useRunners`/`useWorkflows` and two-column `.automation-editor` grid (`536px 536px`), `errors: none`. |
| **Single copy of React + live contexts (built package)** | `node packages/cezar/dist/index.js serve` + headless Chromium | Pass — `Object.is(import('react').default, import('/assets/plugin-react-*.js').default) === true` (`React 19.2.7`), `sameUseState: true`, `hasRouterUseParams: true`, `hasStyleLink: true`, editor rendered identically in `1440×900`, `errors: none`. |
| **`packages/web/e2e/automations.e2e.ts`** | Squeal `browser` check (revision 41) | **PASS** — default-on sidebar/API, weekly schedule create paused, light/dark contrast QA, 390px phone overflow, 360×640 44×44px switch touch targets, manual run, enable, pause, log view, delete. |
| **`packages/web/e2e/automations-github.e2e.ts`** | Squeal `browser` check (revision 41) | **PASS** — GitHub poll create in UI, preview check via `/api/v1/automations/:id/check`, enable, execution log (`Baseline` / `Preview`). |
| **`packages/web/e2e/automations-disabled.e2e.ts`** | Squeal `browser` check (revision 41) | **PASS** — `CEZ_AUTOMATIONS=0` hides nav link, renders `"Automations are off"` from the loaded module, and API returns 409. |
| **`packages/web/e2e/automations-absent.e2e.ts`** | Squeal `browser` check (revision 41) | **PASS** — absent feature hides nav link, `PluginScreenHost` renders cockpit `Page not found` on `/automations` and `/automations/new`, API returns 404. |

### 6. Bundle sizes and cockpit delta (measured vs. `main` at `939a8c8fe`)

| Artifact | `main` (`939a8c8fe`) | `spike/5394-component-screens` (`32ebb77bd`) | Delta / notes |
| --- | --- | --- | --- |
| Cockpit `automations-route-*.js` + `.css` | `66,564 B` + `1,056 B` | `0 B` | Removed from cockpit bundle |
| Cockpit `reports-*.js` + `.css` | `10,601 B` + `1,014 B` | `0 B` | Removed from cockpit bundle |
| Cockpit `plugin-screen-host-*.js` | — | `2,427 B` | Lazy host loader + error boundary |
| Cockpit `cockpit-kit-*.js` | — | `14,437 B` | Public kit entry + `ListDetailScreen` (imports shared cockpit chunks) |
| Cockpit import-map shims (`plugin-react`, `plugin-jsx-runtime`, `plugin-react-router`) | — | `1,258 B` + `195 B` + `42,345 B` | `plugin-react-router` is 42 KB because `export * from 'react-router'` prevents tree-shaking unused router exports under `preserveEntrySignatures: 'exports-only'` |
| Cockpit `index-*.js` | `555,108 B` | `527,093 B` | **−28,015 B** (shared chunks split out for kit reuse) |
| Cockpit `index-*.css` | `245,806 B` | `243,815 B` | **−1,991 B** (Automations/Reports-only utilities dropped from cockpit CSS) |
| Cockpit `react-runtime-*.js` | `189,644 B` | `189,644 B` | **0 B** (identical single React chunk) |
| Total `packages/cezar/web/dist/assets/` | `9,225,081 B` | `9,316,702 B` | **+91,621 B (+1.0%)** |
| Automations plugin `screen.mjs` (current, with Zod bundled) | — | **`409,150 B`** | **327,274 B** is Zod v4 + 40+ locales pulled in solely by `automationEventSchema.options` and `automationLogResultSchema.options` |
| Automations plugin `screen.mjs` (measured with `zod` externalized) | — | **`81,876 B`** | Measured by passing `--external:zod` (distinct from a future build replacing Zod imports with plain enum constants); shows Automations screen code + schedule/zoned-time logic is ~80 KB |
| Automations plugin `style.css` | — | **`16,837 B`** | Minified Tailwind v4 `@layer utilities` + `automations.css` |
| Reports plugin `screen.mjs` | — | **`1,801 B`** | **69 lines** of TSX, **0 B** custom CSS (total `dist/features/reports/`: **47,475 B**) |

**Key bundle finding:** Importing a contract file that contains Zod schemas (`@hearsay-tools/squawk/plugin/contract/automations`) into a browser plugin bundle pulled **327 KB** of Zod v4 runtime and error locales into `screen.mjs` just to read two enum option arrays. If Components is adopted, browser-facing enum arrays and pure helpers should live in Zod-free contract files (or `zod` would have to be externalized). Likewise, `plugin-react-router` should export only the hooks/components plugins need rather than `export * from 'react-router'` to avoid shipping 42 KB of unshaken router exports.

### 7. The kit: classification of all 34 cockpit modules Automations used

Automations (`packages/web/src/routes/automations/`: 17 product `.ts`/`.tsx` files, 2,137 lines, `automations.css` 67 lines) imported 34 cockpit modules outside its folder on `main`. In Prototype C, **29 modules** (plus one split generic transport) went into the single `@hearsay-tools/squawk/cockpit-kit` entry, **4 modules** (including the automation-specific half of `api/client`) moved into `packages/cezar/src/features/automations/screen-src/`, and **1 module** (`routes/not-found`) was removed:

| # | Cockpit module on `main` | Symbols Automations used | Disposition | Rationale / notes |
| --- | --- | --- | --- | --- |
| 1 | `components/ui/button` | `Button` | **Kit** | Core UI primitive |
| 2 | `components/ui/disclosure` | `Disclosure`, `DisclosureButton`, `DisclosureContent`, `DisclosureSummary`, `DisclosureTrigger` | **Kit** | Core UI primitive |
| 3 | `components/ui/input` | `Input` | **Kit** | Core UI primitive |
| 4 | `components/ui/label` | `Label` | **Kit** | Core UI primitive |
| 5 | `components/ui/select` | `Select`, `SelectContent`, `SelectItem`, `SelectTrigger`, `SelectValue` | **Kit** | Core UI primitive |
| 6 | `components/ui/switch` | `Switch` | **Kit** | Core UI primitive |
| 7 | `components/ui/textarea` | `Textarea` | **Kit** | Core UI primitive |
| 8 | `components/centered-state` | `CenteredState` | **Kit** | Shared empty/disabled state chrome |
| 9 | `components/completion-controls` | `CompletionControls` | **Kit** | Shared task-launch form section (shared with New Task) |
| 10 | `components/design-icons` | `CpuIcon`, `GithubIcon`, `PlusIcon`, `RefreshCwIcon`, `SlidersHorizontalIcon`, `TerminalIcon`, `WorkflowIcon`, `ZapIcon` | **Kit** | Cockpit icon vocabulary (plus shared Lucide glyphs `CheckIcon`, `CopyIcon`, `FileTextIcon`, `EyeIcon`, `ArrowLeftIcon`, `ArrowUpRightIcon`, `ChevronRightIcon` so plugins never bundle Lucide) |
| 11 | `components/facet-filter` | `SegmentedControl` | **Kit** | Shared segmented toggle control |
| 12 | `components/page-shell` | `FormPage`, `PageShellActionButton`, `PageShellSparseFooter`, `ReadingPage`, `TablePage`, `pageShellDensity` | **Kit** | Shared page layout shells (also exports `SplitPage`, `PageShellSplitPane`, `PageShellEmptyState`, `useSplitCapacity` for Reports) |
| 13 | `components/picker-pill` | `PickerPill`, `PickerPillGroup`, `UnavailableRunnerLinks` | **Kit** | Shared runner/model/workflow picker control |
| 14 | `components/pill` | `Pill` | **Kit** | Shared badge/pill primitive |
| 15 | `components/status-dot` | `type StatusDotTone` | **Kit** | Shared status tone type |
| 16 | `components/task-access-controls` | `TaskAccessControls` | **Kit** | Shared task-launch access section (shared with New Task) |
| 17 | `lib/agents-settings-path` | `agentCardPath` | **Kit** | Deep-link helper into Settings → Agents |
| 18 | `lib/automation-cli` | `cliOf`, `shellQuote` | **Moved** | Automation-specific CLI command generator; moved into `features/automations/screen-src/automation-cli.ts` |
| 19 | `lib/automation-format` | `dayTime`, `logTime`, `onceResolved`, `relativeIn` | **Moved** | Moved into `features/automations/screen-src/automation-format.ts`. Note: `routes/task-thread/run-relationships.tsx` still imports `relativeIn`, so `relativeIn` stays in cockpit (or moves to a shared time utility) |
| 20 | `lib/capabilities` | `useAutomationsAvailability`, `useAutomationsAvailable`, `useConversationsAvailability`, `useWorkersAvailability` | **Kit (generalized)** | Replaced with generic `useCapabilityAvailability(name)` and `useCapabilityAvailable(name)` so the kit contains zero feature-specific capability names |
| 21 | `lib/default-labels` | `RUNNER_DEFAULT_LABEL` | **Kit** | Shared label constant for runner/model pickers |
| 22 | `lib/host-context` | `isHostPrefixed` | **Kit** | Shared host-prefix check |
| 23 | `lib/product-name` | `productCommand` | **Kit** | Shared product CLI brand name (`hsq`) |
| 24 | `lib/project-router` | `Link`, `useActiveProjectId`, `useNavigate` | **Kit** | Project-scoped router bindings reading `ProjectScopeContext` |
| 25 | `lib/status-semantics` | `automationStatusPresentation` | **Moved** | Automation-specific helper moved to `features/automations/screen-src/automation-status.ts`; kit exports generic `ARCHIVED_STATUS` and `StatusPresentation` type |
| 26 | `lib/utils` | `cn` | **Kit** | Shared class-name merge utility |
| 27 | `api/agent-accounts` | `useRunnerAvailability` | **Kit** | Core runner/account availability hook |
| 28 | `api/client` | `ApiError` + 11 automation HTTP functions (`getAutomations`, `createAutomation`, `updateAutomation`, `deleteAutomation`, `setAutomationEnabled`, `cancelAutomation`, `runAutomationNow`, `checkAutomation`, `getAutomationCheck`, `getAutomationLog`, `retryAutomationReceipt`) | **Split: generic kit + moved** | Kit exports generic `ApiError`, `getApiBaseUrl`, `queryScope`, `pluginApiUrl`, `pluginApiRequest`; all 11 automation HTTP calls moved into `features/automations/screen-src/automation-api.ts` |
| 29 | `api/global-events` | `onWorkspaceEvent` | **Kit** | Shared workspace event subscriber |
| 30 | `api/live-coordinator` | `onLiveReconcile` | **Kit** | Shared live transport and reconcile subscriber (plus `onLiveTransport`, `subscribeLiveRead`, `subscribeTopic` for Reports) |
| 31 | `api/queries` | `useConfig`, `useRunnerModels`, `useWorkflows` | **Kit** | Core TanStack Query hooks sharing the cockpit `QueryClient` (plus `useArtifact`, `useHealth`) |
| 32 | `api/runners` | `runnerPickerLabel`, `useResolvedRunner`, `useRunners` | **Kit** | Core runner catalog hooks |
| 33 | `routes/new-task-form` | `modelsForRunner` | **Kit** | Pure helper extracting selectable models for a runner (promoted out of `new-task-form` into kit) |
| 34 | `routes/not-found` | `NotFoundRoute` | **Removed** | `PluginScreenHost` renders `NotFoundRoute` directly when a module is absent, so the screen never imports it |

**Additional kit exports added for Reports (`ListDetailScreen`):** `ListDetailScreen`, `HtmlReportFrame`, `RelativeTime`, `useSearchParamsWriter`, `subscribeTopic`, `subscribeLiveRead`, `onLiveTransport`.

**What today's Automations screen does that the moved screen loses or changes:**
- **Zero user-facing behavior intentionally removed** on `/automations`, `/automations/new`, `/automations/:id`, and `/automations/:id/log`:
  - **Directly exercised by the four passing browser E2E suites:** schedule and GitHub poll creation in UI, `CEZ_AUTOMATIONS=0` (`"Automations are off"`), absent plugin (`Page not found`), light/dark contrast, 390px phone overflow, 360×640 44×44px switch touch targets, manual run, enable, pause, execution log view, and delete (`automations-github.e2e.ts` invokes the preview check endpoint directly rather than clicking the `Test filter` UI button).
  - **Preserved verbatim in the moved screen source (not directly exercised by those four browser suites):** DST-aware `OnceFields` transitions, `CopyAsCliCard` CLI preview, `Test filter` UI polling, and 409 revision-conflict edit reload.
- **One minor loading change:** cold navigation to `/automations*` now awaits `GET /api/v1/cockpit/modules` (cached 30 s) plus dynamic `import()` of `entry.mjs` before rendering, adding one short loading phase on first visit.
- **Cross-surface cockpit coupling remains outside the moved screen:** `packages/web/src/lib/project-switch.ts` and `packages/web/src/api/queries-runs.ts` still call `getAutomations`, and `sidebar-origin-filter.tsx`, `tasks-overview.tsx`, `global-tasks.tsx`, and `github.tsx` still check `useAutomationsAvailability` / `useAutomationsAvailable`. Moving the `/automations` screen removes the 2,137-line screen from `packages/web`, not those cross-surface hooks.

### 8. How styles reach the module, and what the design lint checks in it

#### Styles

1. **Cockpit theme tokens (`--background`, `--foreground`, `--card`, `--action`, `--accent-strong`, `--spacing`, `--spacing-tap`, light/dark `.light` class, density `[data-density]`)** live on `:root` in `packages/web/src/styles/index.css` and are automatically inherited by plugin DOM rendered inside the cockpit React tree.
2. **Missing Tailwind utilities are a real trap.** Removing `packages/web/src/routes/automations/` from `packages/web/src/` dropped **29 Tailwind utility classes** used nowhere else in `packages/web/src/` — including the entire desktop editor grid (`md:grid-cols-[minmax(0,1fr)_320px]`, `md:col-start-1`, `md:col-start-2`, `md:row-span-2`, `md:grid-rows-[auto_1fr]`, `md:top-4`), phone layout (`max-sm:grid`, `max-sm:grid-cols-2`, `max-sm:[&>:last-child:nth-child(odd)]:col-span-2`), and field widths/borders (`border-accent-text`, `min-h-[88px]`, `min-h-[1lh]`, `[field-sizing:fixed]`, `[word-spacing:-0.2em]`, `sm:w-48`, `sm:w-52`, `sm:w-72`, `w-44`, `ps-6`, etc.).
3. **Solution proven in Prototype C:** The plugin's build step compiles Tailwind v4 utilities referenced by `screen-src/` against the cockpit's `@theme` tokens using **`@theme reference`** wrapped in **`@layer utilities`**, concatenated with the plugin's custom stylesheet (`automations.css`), and ships `style.css` (`16,837 B` minified for Automations; `0 B` for Reports). `PluginScreenHost` mounts `<link rel="stylesheet" href="/api/v1/cockpit/modules/:id/style.css">` and removes it on unmount.
4. **Measured CSS cascade hazard:** On our first run, compiling Tailwind utilities *without* `@theme reference` and `@layer utilities` re-emitted `:root { --spacing-tap: calc(var(--spacing) * 11) }` and unlayered `.h-6`/`.w-10`/`.border` rules after the cockpit's unlayered `accessibility.css`, shrinking all six `[role="switch"]` controls below 44×44px at 360×640 (`automations.e2e.ts:155` failed with `small: 6`). Switching to `@theme reference` + `@layer utilities` emitted zero `:root` declarations and placed plugin utilities below unlayered `accessibility.css`, turning `automations.e2e.ts` green (`small: 0`). Any external plugin that ships unlayered CSS or its own Tailwind preflight can still break cockpit accessibility rules at runtime.

#### Design lint and architecture lint

Every cockpit design-lint rule in `packages/cezar/src/lint/` hardcodes a `packages/web/` path prefix:

| Lint rule | `applies` filter on `main` | Checks moved `features/*/screen-src/`? | Checks external `<config>/plugins/`? |
| --- | --- | --- | --- |
| `cez/design-guardian` (14 UI token/color/dialog/font/shadow rules) | `packages/web/(src\|e2e)/` | **No** (verified live: a synthetic file with `#ff0000`, `text-amber-400`, `dark:bg-white`, `h-screen`, `alert(1)` reported **6 findings** under `packages/web/src/routes/automations/` and **0 findings** under `packages/cezar/src/features/automations/screen-src/`) | **No** |
| `cez/card-2-contrast` | `packages/web/src/` | **No** | **No** |
| `cez/page-shell-override` | `packages/web/src/routes/` | **No** | **No** |
| `cez/button-size-override` | `packages/web/src/` | **No** | **No** |
| `cez/disclosure-chevron` | `packages/web/src/` | **No** | **No** |
| `cez/touch-target-spacing` | `packages/web/src/` | **No** | **No** |
| `cez/use-data-primitives` | `packages/web/src/` | **No** | **No** |
| `cez/feature-folder-escape` | `packages/cezar/src/features/<id>/` | **Yes — fails** on `import ... from 'react'`, `'react-router'`, and `'@hearsay-tools/squawk/cockpit-kit'` (allows only `node:*`, contract entries, `/plugin`, `/plugin/feature`) | **No** |

To preserve cockpit design enforcement for first-party bundled screens under Components, all seven design-lint rules must expand their path filter to include `packages/cezar/src/features/*/screen-src/`, and `cez/feature-folder-escape` must allow the four browser import-map specifiers inside `screen-src/`. Third-party plugins in `<config>/plugins/` remain unlinted at install time and rely on kit primitives (`ListDetailScreen`, `PageShell`, `Button`, `Switch`) for consistency.

### 9. Where the screen's unit and browser tests live, and which helpers they need

Owner rule (2026-12-15): **a test lives with the thing it proves.**

#### Measured baseline for Automations on `main` (`939a8c8fe`)

- **Unit tests (10 files, 1,582 lines in `packages/web/src/routes/automations/*.test.*`):**
  - **4 pure logic tests** (`cli-lines.test.ts`, `editor-draft.test.ts`, `event-phrases.test.ts`, `once-fields.test.ts`): need only `vitest` and contract modules (`automation-schedule`, `automations`). Move cleanly into `packages/cezar/src/features/automations/screen-src/`.
  - **6 React/jsdom component tests** (`automations-list.test.tsx`, `automations-route.test.tsx`, `copy-as-cli-card.test.tsx`, `editor.test.tsx`, `log.test.tsx`, `next-runs-preview.test.tsx`): import `@testing-library/react`, `@tanstack/react-query`, `react-router`, and **5 internal cockpit test helpers**: `@/api/query-client`, `@/api/queries`, `@/test/capabilities.testkit`, `@/test/runners.testkit`, and `@/test/css-rules` (plus `vi.mock` of API/router modules).
- **Cross-folder unit tests broken when `routes/automations/` and `lib/automation-cli.ts` moved out (observed live in Squeal):**
  - `packages/web/src/lib/automation-cli.test.ts` (25 tests), `packages/web/src/lib/host-context.test.tsx` (14 tests), `packages/web/src/lib/product-command-display.test.tsx` (3 tests) imported `editor-draft` and `copy-as-cli-card` directly.
  - `packages/web/src/routes.test.tsx` (5 tests) asserted `/automations*` loading and disabled states directly in jsdom, which now sit behind `PluginScreenHost`'s dynamic `import()`.
  - `packages/cezar/src/lint/test-unpinned-clock-date.test.ts` flagged 7 stale baseline entries pointing at deleted `packages/web/src/routes/automations/*.test.*` files.
- **Browser E2E tests (4 files in `packages/web/e2e/automations*.e2e.ts`):**
  - Import **5 local `packages/web/e2e/` helpers**: `agent-browser` (1,090 lines), `fixture-server`, `poll`, `route-shown`, and `contrast` (none published in `packages/cezar/package.json` today).

#### Where tests live under Components (Option B)

| Test layer | Where it lives | Helpers needed |
| --- | --- | --- |
| **Pure screen logic unit tests** (`editor-draft`, `once-fields`, `cli-lines`, `event-phrases`, `automation-format`, `automation-cli`) | Inside the feature folder (`features/<id>/screen-src/*.test.ts`), moving with the plugin | `vitest` + `@hearsay-tools/squawk/plugin/contract/*` only (zero cockpit test helpers) |
| **React component tests** (`editor`, `automations-list`, `log`, `copy-as-cli-card`) | Inside the feature folder (`features/<id>/screen-src/*.test.tsx`) | `jsdom` + `@testing-library/react` + a thin kit test harness (`renderWithCockpitKit` wrapping `MemoryRouter`, `QueryClientProvider`, mock `capabilities`/`runners`/`pluginApiRequest`) replacing the 5 internal `packages/web` testkits |
| **Place tests** (`PluginScreenHost`, import map single-React proof, `ListDetailScreen`, error boundary, absent plugin 404, CSS attach/cleanup) | Stay in `packages/web` with one minimal fixture plugin | Existing `packages/web` unit/E2E helpers |
| **Feature browser E2E tests** (`automations*.e2e.ts`, `reports*.e2e.ts`) | Stay in `packages/web/e2e/` while first-party features ship in the monorepo; move with external plugins only once Squawk publishes a small browser harness (`@hearsay-tools/squawk/plugin/test`) when npm/git installs land | Currently 5 internal `packages/web/e2e/` helpers (`agent-browser`, `fixture-server`, `poll`, `route-shown`, `contrast`); keeping them repo-internal until external installs avoids premature stabilization |

### 10. Reports as one ready-made kit component (`<ListDetailScreen>`), loaded from `<config>/plugins/`

On `spike/5394-component-screens` (`32ebb77bd`), `packages/web/src/routes/reports.tsx` and `reports.css` were deleted and replaced by `packages/cezar/src/features/reports/screen-src/reports-screen.tsx` (**69 lines**), which renders one `<ListDetailScreen>` from `@hearsay-tools/squawk/cockpit-kit` with zero custom JSX layout and zero custom CSS.

#### Live verification from `<config>/plugins/reports/`

Built with `npm run build:server && npm run build:web`, copied into an isolated temporary package directory with `dist/features/reports/` **moved out** into `<home>/plugins/reports/` (verified zero `node_modules` ancestors, bundled `dist/features/reports/` absent), booted with `hsq serve --port 0 --no-open`, and driven in headless Chromium (`agent-browser`, `1280×800`) on the same seeded fixture (`Architecture Review` v1+v2, `Release Notes` v1, then live `Live Performance Audit`):

| Check | Prototype A — General views (63 lines, `1,847 B`) | Prototype B — Hand-built module (427 lines, `9,691 B`) | Prototype C — One `<ListDetailScreen>` kit component (69 lines, `1,801 B`) |
| --- | --- | --- | --- |
| `hsq plugins --json` | `source: "host"`, `bundled` absent, `failed: []` | `source: "host"`, `bundled` absent, `failed: []` | **Pass** — `source: "host"`, `cockpitModules: ["reports"]`, `bundled` absent, `failed: []` |
| Plugin source / built JS / CSS / folder size | 63 lines / `1,847 B` / `0 B` / `46,932 B` | 427 lines / `9,691 B` / `0 B` / `57,545 B` | **69 lines / `1,801 B` / `0 B` / `47,475 B`** |
| Reports list, `2 versions` badge, source task link, `HtmlReportFrame` + Paper/Dark | Pass | Pass (missing icons) | **Pass** — native `FileTextIcon`, `SearchIcon`, `EyeIcon`, `ArrowUpRightIcon`, `2 versions` pill, source task link, `HtmlReportFrame` + Paper/Dark switch |
| Search (`?q=Architecture`) + clear restores both | Pass | Pass | **Pass** — `?q=Architecture` filtered to `Architecture Review`; clearing restored both and cleared `?q` |
| Live update (3rd report published while open, no reload) | Pass (`4,606 ms`) | Pass (`5,386 ms`) | **Pass (`4,866 ms`)** via `reports:project:<scope>` + `/reports/state` |
| Full-screen reader + version switcher + `Source` toggle + breadcrumb | Pass (no version switcher; breadcrumb bug `repo / Not found`) | Pass (version `<select>`; breadcrumb `repo / Reports`) | **Pass** — `?reader=<id>`, 2-option version `<select>`, `Source` showed raw HTML (`Architecture Review v2`), breadcrumb stayed `repo / Reports` |
| Uncaught browser errors | `none` | `none` | **`none`** |

#### Behavior lost or changed vs. today's Reports (`packages/web/src/routes/reports.tsx`)

- **Lost in `ListDetailScreen` prototype (recoverable once in the kit component for all list-detail screens):**
  - POP back-navigation scroll/page/focus restoration (`positions` Map auto-paging `fetchNextPage` + focusing `[data-report-id]`).
  - Full-row click overlay & coarse-pointer 44px `.reports-task` geometry (`reports.css`: `.reports-open::after` and `:has(:focus-visible)` whole-row ring).
  - Navigation API `useLeaveReader` (skipping inner `#anchor` history entries) and `#fragment` scrolling.
  - Deep-link task-tab navigation (`/tasks/:id/report/:reportId` + `reportLinkState` missing-report toast): Prototype C opens an inline `?reader=<id>` full-screen view instead (keeping the breadcrumb on `repo / Reports`, though `ListDetailScreen` could optionally link to `openTo` when provided).
- **Simplified vs. today's Reports:**
  - `ReportsFence` in-place `metadata` cache patching and mid-fetch flight replay are replaced by `subscribeTopic` / `/reports/state` invalidation refetching the active page.
  - Reader version switcher is a plain `<select>` (`v2`, `v1`) rather than `ArtifactVersionControls` (`vN of M`, timestamp, size, `Latest` button).
- **Unchanged (still in cockpit):** `packages/web/src/routes/task-thread/preview/task-preview-layout.tsx` still imports `useTaskReports` for task-page report tabs.

---

## Part III — `VISION.md` and next steps after owner decision

### 11. What `VISION.md`'s rule on outside React code means for each shape

`VISION.md` (line 39, under **Out of scope**) states:

> **Untrusted React code inside the cockpit bundle.** Future cockpit plugin UI uses server-described data slots or sandboxed frames, never external React components loaded into the SPA bundle.

- **A (Data only):** Compliant without editing `VISION.md`.
- **B (Components) or C (Both):** Requires amending `VISION.md:39` to narrow the ban to **untrusted / agent-generated UI** (which stays in ADR 0057's opaque sandboxed iframe), while permitting **operator-installed plugins** (which already execute arbitrary Node code in the server process under ADR 0070's host-folder trust model) to ship ES screen modules loaded via the cockpit import map. When package installation from npm or git is later designed, browser-origin execution must be part of the plugin trust gate alongside server-side execution.

### 12. Next steps after owner decision

- **If the owner chooses B — Components (recommended):**
  1. Amend `VISION.md:39` and record the browser import-map + cockpit-kit architecture and trust boundary in an ADR.
  2. Land the core loader + import map + `PluginScreenHost` + `cockpit-kit` (`@hearsay-tools/squawk/cockpit-kit`) + `ListDetailScreen`, keeping Zod-free browser contract constants, narrow router exports, `@theme reference` + `@layer utilities` CSS builds, `check:pack` coverage, and expanded design-lint/folder-escape rules.
  3. Move Reports onto `ListDetailScreen` first (proving `<config>/plugins/reports/` end to end in CI), then move Automations onto the kit and close the few remaining cross-surface seams (`project-switch`, `queries-runs`, `relativeIn`).
- **If the owner chooses A — Data only:**
  1. Keep `VISION.md:39` unchanged.
  2. Land General views (`list-detail` + `html-document`) for Reports and future data-centric plugins, closing Prototype A's four small gaps (POP restore, 44px touch CSS, version switcher, sub-route breadcrumb).
  3. Keep Activity, Automations, GitHub, and Workers as cockpit-owned views gated by capability and navigation data (hearsay-tools/squawk#5382).
- **If the owner chooses C — Both:**
  1. Amend `VISION.md:39`, then pay the maintenance cost of both the JSON view schema and the component kit.

## Case tables

No case table applies: this decision note changes no runtime behavior on `main`. All three spike branches (`spike/5381-general-views` @ `d95626f2b`, `spike/5381-shipped-module` @ `111a1d902`, and `spike/5394-component-screens` @ `32ebb77bd`) remain unmerged reference prototypes.
