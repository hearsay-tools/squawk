# Plugin rich screens: General views vs. Shipped module
Status: draft

Decision note for hearsay-tools/squawk#5381 ([roadmap step 6](2026-11-18-plugin-core-roadmap.md#steps)).

## Goal

Compare two ways for a plugin that lives outside the product (`<config>/plugins/`) to supply a full cockpit screen, tested on the Reports page (`packages/web/src/routes/reports.tsx`) and studied on Activity, Automations, GitHub, and a task's Workers section:

1. **Prototype A — General views.** The cockpit ships general view templates (a searchable split list and a document reader). The reports plugin registers a plain JSON screen descriptor. No plugin code runs in the browser.
2. **Prototype B — Shipped module.** The reports plugin ships a prebuilt ES module (`screen.mjs`). The server serves that file from the plugin folder, and the cockpit dynamically imports and mounts it at runtime.

Both prototypes live on non-merging spike branches off `main` (`94ebd269d`). Neither prototype ships in this change.

## Out of scope

- Shipping either prototype on `main`.
- Editing `VISION.md` (follows the owner's decision on this note).
- Small cockpit items as data (navigation, task activity): tracked in hearsay-tools/squawk#5382.

## Done when

- Outcome: the owner has measured evidence from both working external-plugin prototypes, a paper study of Activity, Automations, GitHub, and Workers, an answer on where screen tests live, and one concrete recommendation to decide on.
- Proof: both spike branches (`spike/5381-general-views` at `d95626f2b` and `spike/5381-shipped-module` at `111a1d902`) passed live headless Chromium checks with bundled `dist/features/reports/` removed and `<config>/plugins/reports/` loaded from a folder with no `node_modules` ancestor.
- Failure: neither prototype leaves built-in `packages/web/src/routes/reports.tsx` or `reports.css` in the cockpit bundle, and `hsq plugins --json` refuses bundled `reports` before the browser runs.

---

## Recommendation

**Adopt General views (Prototype A) as the plugin rich-screen model for step 6, and do not force Activity, Automations, GitHub, or Workers into it.**

1. **Use General views for data-centric plugin screens**, starting with a `list-detail` template and an `html-document` reader for Reports (and a simple list-section template later for task activity items). General views guarantee cockpit UI consistency by construction, ship **1.8 KB** of plain JSON data in the plugin with no browser bundler, satisfy `VISION.md` without amendment, and keep all browser tests inside the cockpit rather than forcing Squawk to publish a browser E2E test harness.
2. **Keep complex, bespoke first-party interactive screens (Activity, Automations, GitHub, and the core Workers roster) as cockpit-owned views** gated by capability and navigation data (hearsay-tools/squawk#5382). Our paper study shows that trying to describe live SVG graph motion, cross-project triage drawers, DST-aware schedule editors, virtualized hybrid forge search, or cache-checking sequential bulk cleanup in JSON either removes their core behavior or turns the descriptor into an unmaintainable mini-framework.
3. **Keep ADR 0057's sandboxed opaque frame** (or a link to a plugin-served page in its own tab) as the last-resort escape hatch when an outside plugin needs interactive UI that general views cannot express.

**Owner decision needed:** accept this hybrid recommendation (General views for plugin rich screens; bespoke interactive first-party screens stay cockpit-owned; `VISION.md` unchanged), or choose Shipped module and authorize amending `VISION.md` plus building a versioned cockpit UI SDK and published browser test harness.

---

## 1. Prototype verification from `<config>/plugins/`

Both prototypes deleted `packages/web/src/routes/reports.tsx` (384 lines) and `packages/web/src/routes/reports.css` (24 lines) from `packages/web` and imported nothing from `packages/web/src/api/reports.ts` or `reports-live.ts` for the `/reports` screen.

Each prototype was built (`npm run build:server && npm run build:web`), copied into an isolated `/tmp` package directory with `dist/features/reports/` **moved out** into `<home>/plugins/reports/` (verified to have zero `node_modules` ancestors), booted with `hsq serve --port 0 --no-open`, and driven in headless Chromium (`agent-browser`, `1280×800`) against a fixture repository seeded with two tasks and two HTML reports (`Architecture Review` with 2 versions and `Release Notes` with 1 version).

| Check | Prototype A — General views (`spike/5381-general-views` @ `d95626f2b`) | Prototype B — Shipped module (`spike/5381-shipped-module` @ `111a1d902`) |
| --- | --- | --- |
| `hsq plugins --json` | `reports` loaded with `source: "host"`; `bundled` absent; `failed: []` | `reports` loaded with `source: "host"`; `bundled` absent; `failed: []` |
| Reports list + `2 versions` badge | Pass — rendered both reports, source task links, timestamps, and `2 versions` pill | Pass — rendered both reports, source task links, timestamps, and `2 versions` pill |
| Inline preview reader (`HtmlReportFrame`) | Pass — nested opaque `srcdoc` rendered `Release Notes` with Paper/Dark switch | Pass — nested opaque `srcdoc` rendered `Release Notes` with Paper/Dark switch |
| Search (`?q=Architecture`) | Pass — URL updated to `?q=Architecture`, filtered to `Architecture Review`, clear restored both | Pass — URL updated to `?q=Architecture`, filtered to `Architecture Review`, clear restored both |
| Live update (3rd report published while open, no reload) | Pass — `Live Performance Audit` appeared live in `4,606 ms` via `reports:project:default` | Pass — `Live Performance Audit` appeared live in `5,386 ms` via `reports:project:default` |
| Full-screen reader + `Source` toggle | Pass — opened `/p/default/reports/item`, rendered `HtmlReportFrame`, `Source` showed raw HTML | Pass — opened `?reader=...&run=...`, rendered `HtmlReportFrame`, version `<select>`, `Source` showed raw HTML |
| Uncaught browser errors | `none` | `none` |

---

## 2. What today's Reports page does that each prototype loses or changes

Today's Reports experience spans `packages/web/src/routes/reports.tsx` (384 lines), `reports.css` (24 lines), `api/reports.ts` (135 lines), `api/reports-live.ts` (162 lines), `lib/report-title.ts` (1 line), `routes/task-git/report-reader.tsx` (224 lines), and `components/html-report-frame.tsx` (133 lines). Notably, `packages/web/src/routes/task-thread/preview/task-preview-layout.tsx` also imports `useTaskReports` from `api/reports.ts` to populate report tabs on task pages and validate `/tasks/:id/report/:reportId`. Moving `/reports` alone does not remove that task-page coupling.

| Today's Reports capability | Prototype A — General views | Prototype B — Shipped module |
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

---

## 3. Side-by-side comparison

| Dimension | Prototype A — General views | Prototype B — Shipped module |
| --- | --- | --- |
| **UI consistency** | **Enforced by construction.** Every plugin screen uses cockpit typography, spacing, icons, focus rings, dark/light tokens, touch targets, and error/empty states. Both screenshots of Prototype A matched native cockpit styling immediately. | **Opt-in only.** Even when the host bridge passed 11 cockpit components (`SplitPage`, `Button`, `Input`, `Pill`, `HtmlReportFrame`, etc.), Prototype B drifted visually (missing icons, text `Preview` button, unstyled `<select>`). A third-party plugin can render arbitrary DOM/CSS, ignore theme tokens, or break mobile touch targets. |
| **What a plugin author ships** | One JSON-serializable descriptor (`screen.ts` → **1.8 KB** compiled JS) registered via `api.registerCockpitScreen(...)`. No React, no JSX, no CSS, no browser bundler. | Prebuilt browser ES module (`screen.mjs`, **9.7 KB** minified for Reports) plus any plugin CSS, registered via `api.registerCockpitModule(...)`. Author must target Squawk's exact host bridge, React runtime shim (`globalThis.__SQUAWK_PLUGIN_HOST__`), and CSS variable/utility contract. |
| **Trust & security** | **Zero external JS in the cockpit origin.** The server validates the descriptor with Zod; the cockpit renders plain text and passes HTML documents into ADR 0057's opaque-origin iframe. Safe even under remote/hosted sessions (`HSQ_REMOTE=1`) and future package installs. | **Full cockpit-origin code execution.** `screen.mjs` runs inside the cockpit's JavaScript realm and origin with access to the DOM, `localStorage`, session cookies/tokens, and every authenticated API — including in hosted/remote browsers. A `PluginErrorBoundary` catches render throws only, not malicious calls, global mutation, or event-handler errors. |
| **Build work & dev loop** | **None beyond existing `tsc`.** Works identically when booting from TypeScript source (`tsx`) and built `dist/`. Zero new dependencies in `packages/cezar`. | **Second browser toolchain required.** Added `scripts/build-reports-screen.mjs` (47 lines of `esbuild` + virtual React shim) to `packages/cezar` `postbuild`. Two concrete breakages appeared during the spike: (1) booting from source (`tsx`) **failed** in `loader.ts:193` whenever `dist/features/reports/screen.mjs` had not been prebuilt; (2) `import React from 'react'` inside `packages/cezar/src/features/reports/` failed `cez/feature-folder-escape` lint; (3) Tailwind v4 only scans `packages/web/src/`, so any utility class a plugin uses that `packages/web` did not already emit is silently missing unless the plugin bundles its own CSS. |
| **Runtime coupling & API surface** | Small, serializable, versionable JSON schema (`CockpitScreenDefinition`). Cockpit can upgrade React, Tailwind, TanStack Query, or React Router freely without breaking plugins. | Large, fragile runtime SDK (`React`, `react/jsx-runtime`, `SplitPage`, `Button`, `Input`, `Pill`, `Link`, `HtmlReportFrame`, `subscribeTopic`, `useSplitCapacity`, CSS tokens). Any React major upgrade or component prop change breaks prebuilt external `screen.mjs` files. |
| **Prototype size (measured vs `main` `94ebd269d`)** | **13 files, +659 / −412 lines.** Core registry: 90 lines; server route: 4 lines; cockpit general views: 478 lines (`12 KB` + `2.8 KB` lazy chunks); plugin descriptor: **63 lines** (`screen.js`: **1,847 B**; total plugin folder `dist/features/reports`: **46,932 B**). | **14 files, +715 / −414 lines.** Core registry: 53 lines; server routes: 25 lines; cockpit loader + bridge: 129 lines (`2.9 KB` lazy chunk); build script: 47 lines; plugin screen source: **427 lines** + 13 lines registration (`screen.mjs`: **9,691 B**; total plugin folder `dist/features/reports`: **57,545 B**). |

---

## 4. General views needed by Activity, Automations, GitHub, and Workers — and what does not fit

Audited directly against `main` (`94ebd269d`):

| Screen | Size on `main` (non-test) | General views it could use | What does **not** fit general views (exact code) |
| --- | --- | --- | --- |
| **Activity** (`routes/activity/` + `api/activity-live.ts`) | 47 prod files, 7,435 lines (+ 173 lines live client; 2 testkits excluded) | `BoardPage` framing, empty/sparse states, and a simple event list for `ActivityRail` ("Just now") and `IdleLine`. | **Almost the entire screen.** Custom snapshot-diff motion planner (`useActivityMotion`, `planMotion`, ghost exits, 3 s worker hold-then-fold, check-pass flashes); DOM-measured SVG routing (`ActivityLines`, `GlobalArcs`, `measureLines`, `useOverlayMeasure`); `requestAnimationFrame` comet loop (`createCometLoop`); Web Animations FLIP layout (`useFlip`, `placeCards`); recursive dependency trees with cross-card jump/highlight (`ActivityFlow`, `FlowNode`, `goToHome`); live 30-bar sparklines (`PulseBars`, `Heartbeat`); and cross-project `ActivityTriageDrawer` embedding `QuestionView`, `ReviewPanel`, and `SupervisorCardStack`. |
| **Automations** (`routes/automations/`) | 18 prod files, 2,204 lines | Card list with Current/Archived tabs (`AutomationsList`), filterable log table (`AutomationLogScreen`), read-only detail (`ArchivedAutomation`), and basic `FormPage` fields. | **Core editor and test-filter workflows.** 60×500 ms async `Test filter` polling loop + `gh` error classifier (`previewFailure` in `automations-list.tsx`); custom two-digit clock & DST-aware one-time date/timezone inputs (`TimeField`, `OnceFields`, `Intl.supportedValuesOf('timeZone')`); client-side next-5-runs recurrence preview (`NextRunsPreview`); live shell-quoted CLI preview (`CopyAsCliCard`); live `{{...}}` placeholder validation per trigger kind; `EnginePills` (`useRunnerModels` + signed-out links) and embedded `CompletionControls`/`TaskAccessControls`; two-phase save (`PUT` then `/enable` or `/pause`) with 409 revision conflict recovery that preserves user edits (`reloadToken`, `sectionOf`, `taskExtra`); receipt-deduplicated log retry (`retryable`); and embedded 5-row `InlineLog` inside every list card. |
| **GitHub** (`routes/github/` + `routes/task-github/`) | 26 prod files, 4,235 lines (plus shared `github-item-detail.tsx` 921 lines & `github-merge-box.tsx`) | Searchable list rows (`TablePage`) and a detail view container (`ReadingPage`). | **Virtualization, hybrid forge search, diff/merge, and handoff composer.** `virtua` dynamic scroll-owner virtualization + back-navigation `scrollToIndex` (`GithubListRows`, `resolveListScrollOwner`); narrow-aware `IntersectionObserver` paging (`useLoadMoreSentinel`); hybrid sidebar filters mixing client state, live-run joins, and server qualifier queries (`useGithubSidebarFilter`, `githubFilterGate`); debounced cross-state `gh search` fallback + 8-way empty verdict (`githubListVerdict`); multi-query `?refresh=1` cache buster (`useGithubRefresh`); deferred post-paint comment-count and 100-item checks hydration (`useGithubBadges`); drag-to-composer (`onDragStart`); `HandToAgent` (636 lines: cmdk workflow/skill pickers with `skillUsage` ranking, `SkillPreviewDialog`, caret-aware `PromptTemplateMenu`, per-item `localStorage` drafts, `⌘/Ctrl+Enter` submit); PR diff + `GithubMergeBox` (`GithubItemDetail`); phone portal `GithubItemBar`; and reference-gated `TaskGithubItemRoute`. |
| **Workers section** (`task-thread/worker-roster.tsx` + `run-relationships.tsx`) | 2 prod files, 838 lines (embedded in task Overview & header popover, not a route) | A general **task activity list section**: `ActivityRow` disclosure with count badge, status filter chips, and grouped rows (`In progress` / `Finished` with fold). | **Cleanup state machines and cross-query joins.** `BulkCleanUp` sequential `destroy.mutateAsync` loop that checks `mounted`, `queryScope()`, and **re-reads live TanStack Query cache (`queryClient.getQueryData`) before every iteration** so mid-batch resumed workers stay untouched (`cleaned`/`held`/`failed`/`changed` tally); two-stage destructive `CleanUpWorker` with unlanded-work refusal escalation ("Discard work and clean up") and 30 s ticking retry status (`Cleanup`/`NextCheck`); cross-query status split (`useShownWorkerStatus` joins `RunRelationships` with `useRuns` + `deriveAttention` to split `waiting` into amber `needs-you` vs violet `waiting`); durable `run.delegation.receipts` offline union (`workerIdsOf`); hover-stable `opensInActivity` routing; proportional stacked status bar (`STATUS_MARKS`); hero-deduplicated `WaitNote`; and task-chrome hooks (`useWorkersVerdict`, `useWorkersLive`) plus digest-gated `createRelationshipsRefresher`. |

**Takeaway from the paper study:** Reports fits a `list-detail` + `html-document` general view well, and simple future plugin pages (such as a text-file browser, artifact index, or webhook delivery log) fit the same templates. Activity, Automations, GitHub, and the Workers roster do **not**. Trying to generalize all four into JSON descriptors would recreate React in JSON.

---

## 5. Where the tests of a screen live

Owner rule (2026-12-15): **a test lives with the thing it proves.** Feature tests (routes, logic, data) live in the feature folder and move with the plugin. Place tests (proving a cockpit place works for any plugin) stay in the core/cockpit and use a small test plugin. Product tests (boot, parity) stay at product level.

### Baseline on `main` (`94ebd269d`)

- **Reports tests today (27 files):** 6 server unit/integration/parity tests in `packages/cezar/src/`, 1 package copy-out HTTP test (`packages/cezar/test/e2e/feature-copy-out.test.ts`), 1 contract test (`packages/contract/src/report-title.test.ts`), 14 web unit/component/route tests in `packages/web/src/`, and 5 browser E2E specs in `packages/web/e2e/` (`reports.e2e.ts`, `html-report-reader.e2e.ts`, `html-report-cards.e2e.ts`, `reports-webhooks-absent.e2e.ts`, `reports-workload.e2e.ts`).
- **Browser E2E helper surface today:** `packages/web/e2e/` contains **130** `*.e2e.ts` specs and **47** top-level non-spec code files (**46** helper modules + `vitest.config.ts`), plus 6 code fixtures under `fixtures/` and 11 docs/asset files.
- **What the 5 reports E2E specs import:** **9** local `packages/web/e2e/` helpers (`fixture-server`, `agent-browser` [1,090 lines], `seed-runs`, `seed-transcript`, `poll`, `route-shown`, `visual-ready`, `contrast`, `product`) plus internal monorepo paths (`../../cezar/src/home/home.ts`, `../../cezar/src/project-paths.ts`, `@open-mercato/cezar-api-client/contract/test-factories.testkit`, and `.ai/qa/build/cezar/dist/index.js`).
- **Published test helpers today:** **0.** `packages/cezar/package.json` publishes 100 exports (90 contract subpaths + 10 CLI/plugin entries) and **no** test or browser harness entry.

### Comparison on test placement

| Question | Prototype A — General views | Prototype B — Shipped module |
| --- | --- | --- |
| **1. Which tests does a plugin with a rich screen need of its own?** | **Data & server tests only:** route responses, query/search/cursor logic, live-topic frames, screen-descriptor schema validity, and copy-out HTTP integration (`feature-copy-out` style). No React unit tests and no browser E2E suite are needed because the plugin ships no browser code. | **Server tests + React component tests + real browser E2E tests.** Because the plugin owns its DOM, React state, CSS, focus management, keyboard navigation, and live-topic wiring, server tests cannot catch broken UI, missing Tailwind classes, React runtime mismatches, or broken browser interactions. |
| **2. Which helpers must Squawk publish for those tests?** | **None for browser testing.** At most a small optional server test helper (descriptor schema check + temp project/store fixture). Zero browser, DOM, Playwright, or `agent-browser` helpers need to be published or stabilized. | **A full, versioned UI + browser test harness** (e.g., `@hearsay-tools/squawk/plugin/test`): fixture server spawn/teardown (`fixture-server`), sandboxed home & run/transcript seeding (`Home.sandbox`, `seed-runs`, `seed-transcript`), a documented browser automation seam (currently 1,090-line `agent-browser.ts` + `route-shown` + `visual-ready` + `contrast` out of the 47 top-level `packages/web/e2e/` files), AND a mock `HostBridge` for jsdom/Vitest component tests. |
| **3. Which tests stay with the cockpit?** | **All rendering & browser tests:** unit tests for `GeneralListScreen`, `GeneralReaderPage`, and `HtmlReportFrame`; place E2E tests using one small fixture plugin (proving list, search, reader, live updates, scroll/focus restore, touch targets, and WCAG contrast for every general-view plugin); and product tests (boot, absent plugin). | **Loader & shell tests only:** `PluginScreenHost` unit/place tests with a minimal fixture `.mjs` module (load, error boundary, absent plugin, unmount cleanup), shared host-bridge component tests (`HtmlReportFrame`, `SplitPage`), and product boot tests. Every feature's own browser behavior moves into its plugin's test suite. |

---

## 6. What `VISION.md`'s rule on outside React code means for each way

`VISION.md` (line 39, under **Out of scope**) states:

> **Untrusted React code inside the cockpit bundle.** Future cockpit plugin UI uses server-described data slots or sandboxed frames, never external React components loaded into the SPA bundle.

- **Prototype A — General views:** **Fully compliant; no change to `VISION.md`.** Plugins supply server-described JSON data (`registerCockpitScreen`). The cockpit renders every view with its own bundled React components, and untrusted HTML snapshots stay inside ADR 0057's nested opaque-origin sandboxed iframe. This remains safe both under today's host-operator folder trust (ADR 0070) and under future npm/git plugin installation once a trust gate lands.
- **Prototype B — Shipped module:** **Violates `VISION.md:39`.** Even though `screen.mjs` is fetched dynamically at runtime rather than statically compiled into `vite build`, it still loads external React components directly into the cockpit SPA's JavaScript realm and origin (sharing `React` via `globalThis.__SQUAWK_PLUGIN_HOST__`). Adopting Prototype B would require:
  1. Explicitly amending `VISION.md` to permit host-trusted external React modules in the cockpit origin;
  2. Accepting that every UI plugin has full browser-origin authority (same trust boundary as in-process server code, extended into remote/hosted browsers under `HSQ_REMOTE=1`); and
  3. Designing a separate browser-side trust/signing or iframe-isolation boundary before allowing third-party npm/git UI plugins.

---

## 7. Next steps after owner decision

- **If the owner accepts General views (recommended):**
  1. Keep `VISION.md` unchanged.
  2. File the follow-up step 6 epic for general views (`list-detail` + `html-document` reader) after hearsay-tools/squawk#5382 lands navigation and task-activity items, closing Prototype A's four small gaps (POP scroll/focus restore, full-row 44px touch CSS, version switcher field, and general sub-route breadcrumb title).
  3. Keep Activity, Automations, GitHub, and Workers as cockpit-owned views gated by capability/navigation data.
- **If the owner chooses Shipped module instead:**
  1. Amend `VISION.md:39` and record the browser-origin trust model in an ADR.
  2. Design and version the cockpit `HostBridge` SDK, CSS isolation/theming strategy, source-mode dev build step, and a published `@hearsay-tools/squawk/plugin/test` browser test harness before moving the first screen out.

## Case tables

No case table applies: this decision note changes no runtime behavior on `main`. Both spike branches (`spike/5381-general-views` and `spike/5381-shipped-module`) remain unmerged reference prototypes.
