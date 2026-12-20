# Let plugins ship cockpit screens as components on a cockpit UI kit
Status: done

Spec and plan for epic hearsay-tools/squawk#5397 ([roadmap step 6](2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots)), written under hearsay-tools/squawk#5398 and recorded in [ADR 0083](../../docs/adr/0083-plugin-screen-components.md).

## Goal

A plugin can contribute small cockpit items as data (hearsay-tools/squawk#5382, [ADR 0082](../../docs/adr/0082-cockpit-items.md)), but full cockpit screens still live inside `packages/web`. On 2026-12-15, after the proof in hearsay-tools/squawk#5394 ([comparison](2026-12-15-plugin-rich-screens-comparison.md)), the owner chose **screen components on a cockpit UI kit** and merged the matching trust rule into `VISION.md` (hearsay-tools/squawk#5399).

This epic delivers the screen-component place and moves the first two screens onto it:

1. Extend cockpit design lint, cockpit discipline rules, and `cez/feature-folder-escape` to feature screen source folders before any screen moves.
2. Add screen registration (`registerCockpitScreen`), the browser import map, the `@hearsay-tools/squawk/cockpit-kit` entry with exported types, dynamic routing in `PluginScreenHost`, and a cascade-safe plugin CSS build step.
3. Add the ready-made `ListDetailScreen` component (preserving full Reports behavior), the `@hearsay-tools/squawk/cockpit-kit/test` unit-test helper, and standalone Zod-free browser contract modules.
4. Move the Reports screen onto `ListDetailScreen` and prove host-folder loading from `<config>/plugins/reports/` in CI.
5. Move the Automations screen and all its unit tests into `packages/cezar/src/features/automations/screen-src/`.

## Out of scope

- A JSON screen descriptor format (general views): the owner chose components only.
- The Activity and GitHub screens, and the Workers section of a task: later epics.
- Embedded step-6 places inside existing core screens (task-page report tabs in `task-preview-layout.tsx`, task-list origin filters, new-task options, task menu items, settings sections): later epics that reuse the same component primitive and kit.
- Moving the server part of Automations out of its 54 listed `cez/feature-folder-escape` exceptions.
- A stability promise for `@hearsay-tools/squawk/cockpit-kit` or installing plugins from npm or git: waits for the package-install trust gate (`VISION.md` Principle 5).
- Publishing a browser E2E test harness package for outside plugins: feature browser specs stay in `packages/web/e2e/` while features ship in this repository.
- Editing `VISION.md`: already merged in hearsay-tools/squawk#5399.

## Done when

- Outcome: `packages/cezar/web/dist/assets/` contains zero Reports or Automations screen chunks; Reports and Automations load through the browser import map and `@hearsay-tools/squawk/cockpit-kit` with one shared React instance; both screens' unit tests live in their feature folders importing only public entries; a host-folder plugin can register and open a custom screen without editing `packages/web` or `packages/contract`.
- Proof: all five child issues (hearsay-tools/squawk#5402 through hearsay-tools/squawk#5406) are closed, existing `reports*.e2e.ts` and `automations*.e2e.ts` browser specs pass unchanged, CI opens Reports and reads a report from `<config>/plugins/reports/` with zero `node_modules` ancestors, a host-folder fixture plugin browser spec opens its screen and gets `Not found` when absent, each changed lint rule has a unit test and scratch-worktree red proof, and `dist/features/automations/screen.mjs` bundles zero Zod code under 100 KB.
- Failure: a malformed, conflicting, missing-file, or `.tsx` (in built/host mode) screen registration rolls back the entire plugin setup; an absent or failed plugin renders cockpit `Not found` with no partial state; a plugin screen that throws at load or render stays contained inside `PluginScreenHost`'s error boundary without breaking the rest of the cockpit.

## Evidence

Measured on `main` (`5f972181f`) and on reference spike branch `spike/5394-component-screens` (`32ebb77bd`, off `939a8c8fe`):

- The spike moved Automations (22 files in `packages/cezar/src/features/automations/screen-src/`) and Reports (69 lines on `ListDetailScreen`, `1,801 B` built JS, `0 B` CSS) out of `packages/web`, proved one React copy (`19.2.7`) in source and built modes, and passed all four `automations*.e2e.ts` specs.
- The spike deleted Automations' 10 unit test files (`1,572` lines) instead of moving them and left 3 cross-folder web tests broken (`automation-cli.test.ts`, `host-context.test.tsx`, `product-command-display.test.tsx`).
- The spike exported 85 value symbols from `packages/web/src/plugin-kit/index.ts`; 20 of those 85 were never imported by Automations or Reports (16 were internal to `ListDetailScreen` and 4 were internal transport/health helpers).
- Importing `automationEventSchema.options` and `automationLogResultSchema.options` from `@hearsay-tools/squawk/plugin/contract/automations` pulled `327,274 B` of Zod v4 into Automations' `409,150 B` `screen.mjs` (`81,876 B` without Zod). Every `./plugin/contract/<module>` package export currently points to `./dist/contract/index.js`.
- `export * from 'react-router'` in `plugin-react-router` produced a `42,345 B` shim even though Automations imported only `Link` and `useParams`.
- Compiling plugin Tailwind CSS without `@theme reference` and `@layer utilities` re-emitted `:root` tokens after `accessibility.css` and shrank six `[role="switch"]` controls below 44×44 px (`automations.e2e.ts:155`). Switching to `@theme reference` + `@layer utilities` fixed all six.
- Thirteen lint checks currently filter on `packages/web/` (the seven design AST rules, `design-guardian-css`, `raw-query-setter`, `live-transport-outside-owner`, `capability-read-outside-owner`, `automations-capability-read-outside-owner`, and `unit-wait-discipline`), while `cez/feature-folder-escape` rejects the four import-map specifiers.
- `packages/web/src/routes.tsx` in the spike still hardcoded `automations/*` and `reports` routes, and `packages/contract/src/cockpit-items.ts` hardcoded `page = z.enum(['/activity', '/reports', '/automations'])`, which prevented a host-folder plugin from adding a new screen route without editing core files.
- Nine moved test files (`7` Automations, `2` Reports) hold entries in `packages/cezar/src/lint/test-unpinned-clock-date.baseline.json`.
- Eight cockpit files outside the two screens still touch Reports or Automations (`run-relationships.tsx`, `project-switch.ts`, `queries-runs.ts`, `sidebar-origin-filter.tsx`, `tasks-overview.tsx`, `global-tasks.tsx`, `routes/github/github.tsx`, and `task-preview-layout.tsx`).

## Screen definition and composition model

A **screen** is a **page**: a top-level routed destination in the cockpit shell owned by one plugin.

- **Scope:** A screen is either project-scoped (`/p/:projectId/<route>` and sub-routes `/p/:projectId/<route>/*`) or workspace-scoped (`/<route>` and `/<route>/*`), matched at a segment boundary.
- **Contract:** On the server, the plugin calls `api.registerCockpitScreen({ id, scope, route, entryPath, stylePath?, title })`. In the browser, `entryPath` is an ES module whose `default` export is a React component. The cockpit shell mounts that component in its main content area with the sidebar, top bar, active project context, theme tokens, and React Router context already active.
- **Shared component primitive:** Components over the browser import map and `@hearsay-tools/squawk/cockpit-kit` are the single UI code primitive for plugins. This epic opens only the **screen (page)** place (`registerCockpitScreen`). Future step-6 places that need UI (such as task-page tabs/panes, settings sections, new-task options, or task-list filters) reuse the exact same import map, kit entry, CSS pipeline, and test helper behind place-specific registrations. Small cockpit items (sidebar navigation links and task Workflow lines) stay server-described data rendered by the cockpit ([ADR 0082](../../docs/adr/0082-cockpit-items.md)).
- **Three levels of composition:**
  1. **Inside a screen (two tiers on one kit):** Simple screens render one ready-made kit screen component (`<ListDetailScreen ... />`) configured by props and callbacks (0 B custom CSS). Custom screens compose page shells (`TablePage`, `FormPage`, `ReadingPage`), UI primitives (`Button`, `Input`, `Select`, `Switch`, `Disclosure`, `Pill`), core task-launch sections (`CompletionControls`, `TaskAccessControls`, `PickerPillGroup`), core hooks (`useRunners`, `useWorkflows`, `useCapabilityAvailability`), `pluginApiRequest`, and nested React Router `<Routes>`.
  2. **Across one plugin:** One `setup(api)` atomically registers the plugin's HTTP routes, live topics, CLI commands, navigation link (`registerCockpitNavigation` targeting its screen route), task lines (`registerCockpitTaskLine`), and screen (`registerCockpitScreen`).
  3. **Across plugins:** Plugins never import another plugin's screen or internals (`cez/feature-folder-escape`). Cross-plugin interaction uses cockpit URLs (`<Link to="/tasks/..." />`), core workspace events (`onWorkspaceEvent`), and shared core kit primitives.

## Decisions

### 1. Product decisions (owner, 2026-12-15)

1. **Cold load and error state:** On first visit, `PluginScreenHost` shows one quiet inline status line (`Loading <title>…`, `role="status"`) and awaits the screen's stylesheet (with a 3 s fallback timeout) before revealing the screen so layout does not jump. Subsequent visits reuse the browser's cached module. On load or render failure, `PluginScreenHost` shows a cockpit error state (`CenteredState`, `role="alert"`) with a Retry button while the rest of the cockpit stays usable.
2. **Reports full-screen reader:** Keep today's behavior for Reports. Clicking a row or "Open reader" navigates to `/tasks/:runId/report/:reportId` via `openTo` on `ListDetailScreen`, preserving task-tab parity, `ArtifactVersionControls`, `useLeaveReader`, `#fragment` scrolling, Source toggle, Download, and POP Back restoration. When another plugin uses `ListDetailScreen` without `openTo`, `ListDetailScreen` opens a built-in full-screen reader with `HtmlReportFrame`, Source toggle, and `useLeaveReader`.
3. **Absent/failed vs disabled screens:** An absent or failed-to-load plugin registers no screen, so visiting its URL renders cockpit `Not found` (and reopening a saved location after a host switch without that plugin falls back to Home, matching ADR 0082). An installed-but-disabled plugin (such as Automations with `HSQ_AUTOMATIONS=0`) hides its navigation link via `enabled` while keeping its screen registered, so bookmarked URLs keep showing `"Automations are off"`.
4. **Host-plugin styles:** Bundled screens build CSS with `@theme reference` and `@layer utilities` and pass cockpit CSS lint. External plugins in `<config>/plugins/` follow the same documented build recipe; Squawk does not rewrite host-plugin CSS or mount screens in Shadow DOM at runtime, matching host-operator trust ([ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md), `VISION.md` hearsay-tools/squawk#5399).
5. **`VISION.md` alignment:** ADR 0083 aligns with the merged `VISION.md` rule (hearsay-tools/squawk#5399); hearsay-tools/squawk#5398 leaves `VISION.md` untouched.

### 2. Kit boundary rule and classification of all 85 prototype exports

An export enters `@hearsay-tools/squawk/cockpit-kit` only when **all three** conditions hold:

1. **Shared cockpit vocabulary, shell/host service, or core Squawk domain.** Design primitives, page shells, icons, ready-made screen templates, project-scoped routing, generic capability checks, workspace/live reconcile hooks, plugin HTTP transport, and core task-launch controls/hooks (runners, accounts, workflows, task options) qualify. Feature-owned logic never enters.
2. **Zero feature-specific names.** No export names a bundled feature; generic hooks (`useCapabilityAvailability(name)`) and generic transport (`pluginApiRequest`) replace feature-named helpers.
3. **Active first-party screen consumer.** No speculative export enters before a first-party screen imports it directly (`VISION.md` Principle 2). Helpers used only inside a kit component such as `ListDetailScreen` stay internal to `packages/web/src/plugin-kit/` until a second screen needs them directly.

Applying this rule to the prototype exports in `spike/5394-component-screens:packages/web/src/plugin-kit/index.ts` (`32ebb77bd`, plus `relativeIn` promoted in S5) kept **64** exports and dropped **22**. Embedded settings add **9** and the task dialog adds **2** for **75** current exports:

| Category | Disposition | Count | Exports | Reason |
| --- | --- | ---: | --- | --- |
| UI primitives | **Keep** | 15 | `Button`, `Disclosure`, `DisclosureButton`, `DisclosureContent`, `DisclosureSummary`, `DisclosureTrigger`, `Input`, `Label`, `Select`, `SelectContent`, `SelectItem`, `SelectTrigger`, `SelectValue`, `Switch`, `Textarea` | Core design-system controls imported by Automations |
| Page chrome and ready-made screens | **Keep** | 13 | `CenteredState`, `FormPage`, `ListDetailScreen`, `PageShellActionButton`, `PageShellSparseFooter`, `PickerPill`, `PickerPillGroup`, `Pill`, `ReadingPage`, `SegmentedControl`, `TablePage`, `UnavailableRunnerLinks`, `pageShellDensity` | Shared layout shells, badges, runner pickers, and ready-made list/reader screen imported by Reports and Automations |
| Icons | **Keep** | 12 | `CheckIcon`, `CopyIcon`, `InfoIcon`, `SendIcon`, `CpuIcon`, `GithubIcon`, `PlusIcon`, `RefreshCwIcon`, `SlidersHorizontalIcon`, `TerminalIcon`, `WorkflowIcon`, `ZapIcon` | Cockpit icon vocabulary imported by Automations and Webhooks so plugins never bundle Lucide |
| Core task-launch controls and core domain hooks | **Keep** | 14 | `CompletionControls`, `SpawnGrantLayers`, `TaskAccessControls`, `RUNNER_DEFAULT_LABEL`, `agentCardPath`, `modelsForRunner`, `runnerPickerLabel`, `spawnGrantDraft`, `useConfig`, `useResolvedRunner`, `useRunnerAvailability`, `useRunnerModels`, `useRunners`, `useWorkflows` | Core Squawk task-launch domain shared with New Task, Workflows, Workers settings, and the cockpit `QueryClient`. Promote `modelsForRunner` out of `routes/new-task-form.tsx` into `lib/runner-models.ts` before exporting |
| Host shell, router, capabilities, live reconcile, HTTP | **Keep** | 14 | `ARCHIVED_STATUS`, `ApiError`, `Link`, `cn`, `isHostPrefixed`, `onLiveReconcile`, `onWorkspaceEvent`, `pluginApiRequest`, `productCommand`, `relativeIn`, `useActiveProjectId`, `useCapabilityAvailability`, `useCapabilityAvailable`, `useNavigate` | Generic cockpit shell context, project-scoped navigation, relative-time formatting, generic capability checks, workspace/reconcile events, and scoped plugin JSON transport |
| Embedded settings | **Keep** | 10 | `Badge`, `ImplicitSubmit`, `SettingsField`, `sameJson`, `toast`, `useInvalidateCockpitQueries`, `useSavedCue`, `useSavedDraft`, `useSettingsDraft`, `useUnsentDraft` | Webhooks and Workers use the host save bar, saved cue, reload guard, shared controls and query refresh. |
| Internal to `ListDetailScreen` | **Drop** | 17 | `ArrowLeftIcon`, `ArrowUpRightIcon`, `ChevronRightIcon`, `EyeIcon`, `FileTextIcon`, `HtmlReportFrame`, `PageShellEmptyState`, `PageShellSplitPane`, `RelativeTime`, `SearchIcon`, `SplitPage`, `liveTransport`, `onLiveTransport`, `subscribeLiveRead`, `subscribeTopic`, `useArtifact`, `useSplitCapacity` | Used only inside `packages/web/src/plugin-kit/list-detail-screen.tsx`; neither Reports nor Automations imports them directly. Promote later only when another plugin screen needs them |
| Encapsulated or unused | **Drop** | 5 | `getApiBaseUrl`, `pluginApiUrl`, `queryScope`, `useHealth`, `useSearchParamsWriter` | `getApiBaseUrl`, `pluginApiUrl`, and `queryScope` are internal to `pluginApiRequest`; `useHealth` is hidden behind `useCapabilityAvailability` so raw `health.capabilities` reads stay guarded; `useSearchParamsWriter` has no direct screen caller yet |

Type-only exports accompanying kept symbols (`StatusDotShape`, `StatusDotTone`, `StatusPresentation`, `CapabilityAvailability`, `KitRequestOptions`, `ListDetailItem`, `ListDetailScreenProps`) stay exported alongside their values.

### 3. Registration, dynamic routing, import map, and source vs built/host mode

- **Server registration (`packages/cezar/src/core/cockpit-screen-registry.ts`):**
  `SquawkPluginApi.registerCockpitScreen(def)` registers `{ id, scope = 'project', route, entryPath, stylePath?, title }`. `prepareCockpitScreens` runs inside `runPluginSetup` beside `prepareCockpitItems`:
  - `id` matches `cockpitItemIdSchema` (`^[a-z][a-z0-9._-]{0,79}$`) and must be unique.
  - `title` is nonblank, trimmed, control-char-free, at most 80 characters.
  - `route` starts with `/`, has clean path segments (`^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$`), does not collide with reserved prefixes owned by static cockpit routes (`/` exact, `/activity`, `/api`, `/git`, `/github`, `/needs-you`, `/new`, `/settings`, `/skills`, `/tasks`, `/tools`, `/workflows`, plus `/p` in workspace scope where `/p/:projectId/*` mounts the project layout, and `/reports` and `/automations` until S4 and S5 remove their static routes), and does not overlap another registered screen's `(scope, route)` at a segment boundary.
  - `entryPath` and optional `stylePath` must be absolute paths to existing regular files (no directory or missing target). `.mjs`/`.js` are always accepted; `.tsx`/`.ts` are accepted **only** for bundled features when running from a TypeScript source checkout, never in built `dist/` or for host plugins in `<config>/plugins/`.
  - Any failure throws and rolls back all registrations from that plugin setup. `boot.ts` seals the registry with `sealCockpitScreens()`.
- **Navigation integration (`packages/contract/src/cockpit-items.ts`, `core/cockpit-items.ts`):**
  Extend `cockpitNavigationItemSchema` and `prepareCockpitItems` so `target: { kind: 'page', path }` accepts either a remaining built-in page (`'/activity'`) or a literal screen `route` staged by the same plugin in `setup(api)`. Extend `cockpitTaskTargetSchema` so `target: { kind: 'page', path }` also accepts a sub-path under a staged screen route of the same plugin (for example `/automations/:id/log`).
- **Health metadata and serving (`packages/cezar/src/server/cockpit-screen-serve.ts`):**
  - Include `cockpitScreens: [{ id, scope, route, title, entryUrl, styleUrl? }]` in `GET /api/v1/health` right beside `cockpitNavigation`. Putting screen metadata on health avoids an extra metadata round-trip on cold navigation and keeps `navigation`, `screens`, `LastLocationController`, and host switching on one atomic per-host snapshot.
  - Serve `GET /api/v1/cockpit/screens/:id/entry.mjs` (`text/javascript; charset=utf-8`) and `GET /api/v1/cockpit/screens/:id/style.css` (`text/css; charset=utf-8`), both with `x-content-type-options: nosniff` and `cache-control: no-store`.
  - Built packages and host plugins read prebuilt files directly with `readFile` and import **zero** build tools (`esbuild`, `tailwindcss`) at runtime.
  - Source checkouts (`tsx`) keep on-demand in-memory `esbuild` + Tailwind v4 compilation when `entryPath` ends in `.ts`/`.tsx`, so local development works with no manual pre-build step.
- **Import map and narrow router shim (`packages/web/vite.config.ts`):**
  A Vite `transformIndexHtml` plugin injects `<script type="importmap">` before `<script type="module">` mapping four bare specifiers:
  - `react` → `plugin-react` (`/assets/plugin-react-<hash>.js` in build, `/src/plugin-kit/react-shim.ts` in dev)
  - `react/jsx-runtime` → `plugin-jsx-runtime` (`/assets/plugin-jsx-runtime-<hash>.js` in build, `/src/plugin-kit/jsx-runtime-shim.ts` in dev)
  - `react-router` → `plugin-react-router` (`/assets/plugin-react-router-<hash>.js` in build, `/src/plugin-kit/react-router-shim.ts` in dev)
  - `@hearsay-tools/squawk/cockpit-kit` → `cockpit-kit` (`/assets/cockpit-kit-<hash>.js` in build, `/src/plugin-kit/index.ts` in dev)
  - `react-router-shim.ts` exports **only** the narrow runtime surface plugin screens need (`Link`, `Navigate`, `Outlet`, `Route`, `Routes`, `useLocation`, `useNavigate`, `useParams`, `useSearchParams`), replacing `export * from 'react-router'` so Rolldown tree-shakes unused router code.
- **Dynamic route host (`packages/web/src/routes/plugin-screens/plugin-screen-host.tsx`, `packages/web/src/routes.tsx`):**
  In S2, keep the existing static `reports` and `automations/*` `<Route>` entries in `packages/web/src/routes.tsx` so `main` stays usable across S2 and S3; S4 removes the static `reports` route when Reports registers its screen, and S5 removes the static `automations/*` routes when Automations registers its screen. The project-scope catch-all (`*`) and workspace fallback (checked before `LegacyPathRedirect` redirects unmatched paths to the boot project) match `pathname` against `health.cockpitScreens` for the active scope by longest segment-boundary prefix:
  - While health for the active host is unknown, show a quiet `role="status"` loading line.
  - When no screen matches after health settles, render `<NotFoundRoute />`.
  - When a screen matches, mount `<PluginScreenHost screen={matched} />`: attach `<link rel="stylesheet" href={styleUrl}>` (if present, awaiting `load`/`error` up to 3 s), dynamically `import(entryUrl)` keyed to active host and module URL, wrap the rendered component in an error boundary with Retry, and remove the `<link>` on unmount or host switch.
  - `matchProjectRoute` and `LastLocationController` recognize registered screen routes from the same `cockpitScreens` list so breadcrumbs, active nav highlighting, and saved-location restore work for any host plugin screen.
- **Build and tarball verification:**
  `packages/cezar/scripts/build-plugin-screens.mjs` discovers bundled features with `screen-src/`, compiles `dist/features/<id>/screen.mjs` and optional `style.css`, runs in `packages/cezar` `postbuild` and `.ai/scripts/build-e2e.sh`, and is listed in `.ai/scripts/test-env-up.sh` `BUILD_INPUT_PATHS`. `packages/cezar/src/pack-check.ts` (`findPackGaps`) asserts every bundled feature screen's `screen.mjs` (and `style.css` when present), `dist/cockpit-kit.d.ts`, and every `dist/contract/pure/*.js` + `.d.ts` file exist in the tarball.

### 4. Styles: cascade-safe plugin CSS build

- `build-plugin-screens.mjs` (and source-mode `loadCockpitModuleStyle`) extracts cockpit `@theme` and `@custom-variant` blocks from `packages/web/src/styles/index.css`, rewrites every `@theme` block to **`@theme reference`**, and compiles Tailwind v4 utilities referenced in `screen-src/*.{ts,tsx}` inside **`@layer utilities`**.
- `@theme reference` emits **zero** `:root` token declarations, so plugin CSS cannot overwrite cockpit light/dark `.light` tokens, density variables, or `--spacing-tap`.
- Wrapping generated utilities in `@layer utilities` places them strictly below cockpit's unlayered `accessibility.css` in the CSS cascade, preserving 44×44 px coarse-pointer switch and touch targets.
- Any custom screen CSS (for example `automations.css`) is linted by `design-guardian-css` (blocking raw colors, `:root` token overrides, `page-shell` overrides, and `status-dot`/`pill` overrides), wrapped in `@layer components`, concatenated after `@layer utilities`, and minified with `esbuild`.
- Reports ships no custom `.css` file (only the scoped Tailwind utility classes used by its empty-state command chip): `packages/web/src/plugin-kit/list-detail-screen.css` owns the full-row click overlay, coarse-pointer 44 px sublink geometry, and `:has(:focus-visible)` ring once inside the cockpit stylesheet.
- External plugin authors in `<config>/plugins/` receive the same `@theme reference` + `@layer utilities` recipe in `docs/plugins.md`; no runtime CSS rewriting or Shadow DOM is applied.

### 5. Lint rules covering `features/*/screen-src/`

Slice 1 updates all **13** lint checks below before any screen moves, adding unit tests and a scratch-worktree red proof of each planted finding:

| # | Rule and file (`packages/cezar/src/lint/`) | Scope change | Planted finding in `features/<id>/screen-src/` that proves it |
| --- | --- | --- | --- |
| 1 | `cez/design-guardian` (`design-guardian.ts`) | Match `features/*/screen-src/**/*.ts(x)` alongside `packages/web/(src\|e2e)/` | `className="text-amber-400"` and `alert(1)` in `probe.tsx` |
| 2 | `guardianCssProblems`, `statusStyleProblems`, `pageShellStyleProblems` (`design-guardian-css.ts`) | Scan `features/*/screen-src/**/*.css` alongside `packages/web/{src,e2e}`; treat as route CSS and forbid `:root` overrides | `[data-slot="page-shell"] { max-width: 900px; }` and `color: #ff0000;` in `probe.css` |
| 3 | `cez/card-2-contrast` (`card-2-contrast.ts`) | Match `features/*/screen-src/**/*.tsx` alongside `packages/web/src/` | `className="bg-card-2 text-muted-foreground"` in `probe.tsx` |
| 4 | `cez/page-shell-override` (`page-shell-override.ts`) | Match `features/*/screen-src/**/*.tsx` alongside `packages/web/src/routes/` | `<TablePage className="max-w-3xl">` in `probe.tsx` |
| 5 | `cez/button-size-override` (`button-size-override.ts`) | Match `features/*/screen-src/**/*.tsx` alongside `packages/web/src/` | `<Button className="h-7 px-2">` in `probe.tsx` |
| 6 | `cez/disclosure-chevron` (`disclosure-chevron.ts`) | Match `features/*/screen-src/**/*.tsx` alongside `packages/web/src/` | `<DisclosureButton><ChevronDownIcon /></DisclosureButton>` in `probe.tsx` |
| 7 | `cez/touch-target-spacing` (`touch-target-spacing.ts`) | Match `features/*/screen-src/**/*.tsx` alongside `packages/web/src/` | Two adjacent `<Button size="icon-sm" />` siblings in a `gap-0` flex row in `probe.tsx` |
| 8 | `cez/use-data-primitives` (`use-data-primitives.ts`) | Match `features/*/screen-src/**/*.tsx` alongside `packages/web/src/` | `new Date(iso).toLocaleDateString()` in `probe.tsx` |
| 9 | `cez/raw-query-setter` (`raw-query-setter.ts`) | Match `features/*/screen-src/**/*.ts(x)` alongside `packages/web/src/` | `const [, setParams] = useSearchParams(); setParams({ q: 'x' })` in `probe.tsx` |
| 10 | `cez/live-transport-outside-owner` (`live-transport-outside-owner.ts`) | Match `features/*/screen-src/**/*.ts(x)` alongside `packages/web/src/` | `new WebSocket('/ws')` and `new EventSource('/events')` in `probe.tsx` |
| 11 | `cez/capability-read-outside-owner` and `cez/automations-capability-read-outside-owner` (`capability-read-outside-owner.ts`, `automations-capability-read-outside-owner.ts`) | Match `features/*/screen-src/**/*.ts(x)` alongside `packages/web/src/` | `health.capabilities.automations` and `health.capabilities.reports` in `probe.tsx` |
| 12 | `cez/unit-wait-discipline` and `cez/test-wait-discipline` (`unit-wait-discipline.ts`, `test-wait-discipline.ts`) | `unit-wait-discipline` covers `features/*/screen-src/**/*.test.{ts,tsx}`; `test-wait-discipline` excludes `screen-src/` | `await waitFor(() => expect(true).toBe(true), { timeout: 500 })` (no `// bound:`) in `probe.test.tsx` |
| 13 | `cez/feature-folder-escape` (`feature-folder-escape.ts`) | Split sub-scopes with zero baseline in `screen-src/` across all features. Production `screen-src/`: allow only `react`, `react/jsx-runtime`, `react-router`, `@hearsay-tools/squawk/cockpit-kit`, pure Zod-free contract entries, `import type` from contract entries, and relative `./` inside `screen-src/` (forbid `node:*`, `/plugin`, `/plugin/feature`, and server siblings). Test `screen-src/*.test.{ts,tsx}`: also allow `vitest`, `@testing-library/react`, and `@hearsay-tools/squawk/cockpit-kit/test` | `import { readFileSync } from 'node:fs'` or `import { Button } from '../../../../web/src/components/ui/button'` in `screen-src/probe.tsx`; `import React from 'react'` in server file `features/<id>/server-probe.ts` |

### 6. Unit tests and the kit test helper (`@hearsay-tools/squawk/cockpit-kit/test`)

- **Placement:** Screen unit tests live with the screen code in `packages/cezar/src/features/<id>/screen-src/*.test.{ts,tsx}` (roadmap "Where tests live"). Pure logic tests (`cli-lines.test.ts`, `editor-draft.test.ts`, `event-phrases.test.ts`, `once-fields.test.ts`, `automation-cli.test.ts`) stay plain Vitest `.test.ts` files importing only `./` and pure Zod-free contract entries. React component tests (`automations-list.test.tsx`, `automations-route.test.tsx`, `copy-as-cli-card.test.tsx`, `editor.test.tsx`, `log.test.tsx`, `next-runs-preview.test.tsx`, `reports-screen.test.tsx`, `reports-restore.test.tsx`) import only public entries (`react`, `react-router`, `@testing-library/react`, `vitest`, `@hearsay-tools/squawk/cockpit-kit`, `@hearsay-tools/squawk/cockpit-kit/test`, and pure contract entries).
- **Vitest project:** Add a `screen-unit` jsdom project (or include `../cezar/src/features/*/screen-src/**/*.test.{ts,tsx}` in `packages/web/vitest.config.ts`) with `--no-experimental-webstorage` and aliases for `@hearsay-tools/squawk/cockpit-kit`, `@hearsay-tools/squawk/cockpit-kit/test`, and `@hearsay-tools/squawk/plugin/contract/*`. Exclude `src/features/*/screen-src/**` from `packages/cezar/vitest.config.ts` so Node tests do not double-run browser tests.
- **Helper API (`packages/web/src/plugin-kit/test.tsx`, exported as `@hearsay-tools/squawk/cockpit-kit/test`):**
  - `renderWithCockpitKit(ui, options?)`: wraps `ui` in a fresh `QueryClientProvider` (`retry: false`, `gcTime: 0`) and `MemoryRouter` (`initialEntries`, optional `projectId` route wrapper or custom `routes`), seeds cockpit query cache state (`capabilities`, `runners`, `runnerModels`, `runnerAvailability`, `config`, `workflows`), and installs a scoped `pluginApi` handler (`onPluginApi?: (req) => Response | unknown`) so tests never mock internal `@/api/*` modules. Returns `{ ...renderResult, queryClient }`.
  - `createCockpitTestClient()` and `seedCockpitTestState(client, state)` for tests that drive custom router trees or inspect cache mutations.
  - `cssRules(cssText)`: pure CSS rule parser over raw CSS text imported via `import css from './automations.css?raw'`, removing any `node:fs` import from `editor.test.tsx`.
- **Cross-folder test cleanup and clock pinning:** Move `packages/web/src/lib/automation-cli.test.ts` into `features/automations/screen-src/`. Replace Automations imports in `packages/web/src/lib/host-context.test.tsx` and `packages/web/src/lib/product-command-display.test.tsx` with core fixtures. Update `packages/web/src/routes.test.tsx` to test `PluginScreenHost` with a tiny fixture screen module. Pin unpinned clocks in all 9 moved test files so their stale entries leave `test-unpinned-clock-date.baseline.json` (never add moved paths to shrink-only baselines).
- **Non-E2E behaviors proved by unit tests:** Daylight-saving `OnceFields` transitions (`once-fields.test.ts`, `editor.test.tsx`), shell-quoted CLI preview (`cli-lines.test.ts`, `automation-cli.test.ts`, `copy-as-cli-card.test.tsx`), `Test filter` polling and `gh` error classification (`automations-list.test.tsx`), and 409 revision-conflict edit reload (`editor.test.tsx`).

### 7. Contract constants without Zod and kit types for authors

- **Zod-free pure contract modules:**
  Split pure browser-safe constants, option arrays, and pure schedule/time helpers out of Zod-importing contract modules into dedicated Zod-free modules in `packages/contract/src/`:
  - `automation-constants.ts`: `AUTOMATION_EVENTS`, `AUTOMATION_LOG_RESULTS`, limits, and defaults (zero `zod` import).
  - `automation-schedule-math.ts`: `SCHEDULE_TYPES`, `SCHEDULE_HOURS_OPTIONS`, `WEEKDAY_NAMES`, `ONCE_*`, `normalizeSchedule`, `onceInstant`, `onceWallParts`, `isRealOnceAt`, `onceCutoff`, `hm`, `scheduleLabel`, `cronOf`, `parseCron`, `occurrencesBetween`, `nextOccurrence` (zero `zod` import).
  - `reports-constants.ts`: `REPORTS_QUERY_MAX`, `findReportById`, and pure types (zero `zod` import).
  - `zoned-time.ts`: already Zod-free; included in the pure set.
  Existing schema modules (`automations.ts`, `automation-schedule.ts`, `reports.ts`) import and re-export from these pure modules so there is one source of truth.
- **Standalone built emission (never routed through `dist/contract/index.js`):**
  `packages/cezar/scripts/inline-contract.mjs` emits each pure module to its own standalone `dist/contract/pure/<module>.js` + `.d.ts` and runs a build guard asserting zero `zod` imports in `dist/contract/pure/`. `packages/cezar/package.json` maps `"./plugin/contract/<pure-module>"` to `{ "types": "./dist/contract/pure/<pure-module>.d.ts", "default": "./dist/contract/pure/<pure-module>.js" }`. Inside `screen-src/`, `cez/feature-folder-escape` allows runtime value imports only from the pure allowlist (while `import type` works for any contract module). Automations' built `screen.mjs` drops from `409 KB` to under `100 KB` (~82 KB measured).
- **Kit types for authors:**
  - **Inside the monorepo:** Add `packages/cezar/tsconfig.screens.json` (run in `npm run typecheck`) with `jsx: "react-jsx"`, `DOM` lib, and `paths` mapping `@hearsay-tools/squawk/cockpit-kit` → `../web/src/plugin-kit/index.ts` and `@hearsay-tools/squawk/cockpit-kit/test` → `../web/src/plugin-kit/test.tsx`. Keep `src/features/*/screen-src/**` excluded from Node server `tsconfig.json`.
  - **External plugin authors:** Add `packages/cezar/scripts/build-cockpit-kit-types.mjs` (run in `postbuild`) to emit a self-contained `dist/cockpit-kit.d.ts` with zero `@/*` or private `@open-mercato/*` references. Export `"./cockpit-kit": { "types": "./dist/cockpit-kit.d.ts" }` in `packages/cezar/package.json` (types-only on Node; browsers resolve runtime imports via `<script type="importmap">`). Verify in `typecheck:package` by typechecking an external fixture `.tsx` screen against the packed package, and require `dist/cockpit-kit.d.ts` in `check:pack`.

### 8. Reports parity in `ListDetailScreen` and cross-surface coupling

- **`ListDetailScreen` (`packages/web/src/plugin-kit/list-detail-screen.tsx` + `list-detail-screen.css`):**
  1. Preserves `positions` Map POP navigation restore (auto-paging `fetchNextPage`, waiting for placeholder data to settle, restoring `scrollTop`, focusing `[data-item-id]`, clearing on search change).
  2. Owns full-row click overlay (`.list-detail-open::after`), coarse-pointer 44 px sublink geometry, and `:has(:focus-visible)` focus ring once in cockpit CSS.
  3. Supports `openTo` + `openState` so Reports navigates directly to `/tasks/:runId/report/:reportId` (preserving `ReportReader`, `ArtifactVersionControls`, `useLeaveReader`, `#fragment`, Source, Download), and renders a built-in full-screen `HtmlReportFrame` reader with `useLeaveReader` and Source toggle when `openTo` is omitted.
  4. Integrates a generic `LiveListFence` (generalizing `ReportsFence`) supporting WebSocket topic subscriptions (`liveTopicPrefix`), immediate finite-transport state lease + 5 s polling (`liveStatePath`), mid-fetch flight replay + trailing re-invalidation, and an optional `patchItemMetadata(item, frame)` callback so unsearched lists patch metadata in place without refetching.
- **Cross-surface coupling outside the two screens:**
  - `packages/web/src/routes/task-thread/run-relationships.tsx` importing `relativeIn`: move `relativeIn` to shared cockpit helper `packages/web/src/lib/format-relative.ts` in Slice 5 so `lib/automation-format.ts` is deleted cleanly.
  - `packages/web/src/lib/project-switch.ts` (`getAutomations`), `packages/web/src/api/queries-runs.ts` (`getAutomations`), `sidebar-origin-filter.tsx`, `tasks-overview.tsx`, `global-tasks.tsx`, `routes/github/github.tsx` (`useAutomationsAvailability`/`useAutomationsAvailable`), and `packages/web/src/routes/task-thread/preview/task-preview-layout.tsx` (`useTaskReports`): stay in `packages/web` for now and belong to later step-6 places (task pane tabs, task list filters, and entity route checks). All degrade cleanly when Reports or Automations is absent.

## Plan

Deliver in five ordered slices, keeping `main` green and usable after every slice:

| Slice | Child issue | Scope | Key proof |
| --- | --- | --- | --- |
| S1 | hearsay-tools/squawk#5402 | Extend all 13 lint checks and split `cez/feature-folder-escape` for `features/*/screen-src/` | Unit tests plus scratch-worktree red proof of each planted finding |
| S2 | hearsay-tools/squawk#5403 | `registerCockpitScreen`, `health.cockpitScreens`, navigation screen targets, `/api/v1/cockpit/screens/:id/*`, Vite import map, 64-export `cockpit-kit`, dynamic `PluginScreenHost`, `build-plugin-screens.mjs`, `dist/cockpit-kit.d.ts`, `check:pack` | Single-React proof in source and built package; `typecheck:package`; host-folder fixture plugin browser spec (present and absent) |
| S3 | hearsay-tools/squawk#5404 | Full-parity `ListDetailScreen`, `@hearsay-tools/squawk/cockpit-kit/test` (`renderWithCockpitKit`), `screen-unit` jsdom Vitest project, standalone `dist/contract/pure/*.js` Zod-free constants | Unit tests for `ListDetailScreen` (POP restore, 44 px CSS, `openTo`, built-in reader, in-place patch), `renderWithCockpitKit`, zero-Zod build guard, `check:pack` |
| S4 | hearsay-tools/squawk#5405 | Move Reports screen onto `ListDetailScreen` (0 B CSS) and move its unit tests into `features/reports/screen-src/`; delete `routes/reports.{tsx,css}` and hardcoded route | Zero Reports chunks in `web/dist/assets/`; `reports*.e2e.ts` green unchanged; CI browser spec loads Reports from `<config>/plugins/reports/` with zero `node_modules` ancestors |
| S5 | hearsay-tools/squawk#5406 | Move Automations screen and all 10+ unit test files into `features/automations/screen-src/`; move `relativeIn` to `lib/format-relative.ts`; delete `routes/automations/` and hardcoded routes; mark spec `Status: done` and update roadmap and `docs/plugins.md` | Zero Automations chunks in `web/dist/assets/`; `screen.mjs` under 100 KB with zero Zod; unit tests cover DST, CLI preview, `Test filter`, and 409 reload; all four `automations*.e2e.ts` green unchanged |

## Case tables

### Registration validation cases (`registerCockpitScreen`)

| Case | Setup outcome | Runtime effect at shipped defaults |
| --- | --- | --- |
| Valid `.mjs`/`.js` entry (and optional `.css`) in built or host plugin | Staged and committed on boot | Listed in `health.cockpitScreens`; served via `readFile` with zero build tools |
| Valid `.tsx`/`.ts` entry in bundled feature under source checkout (`tsx`) | Staged and committed on boot | Compiled on demand in memory with `esbuild` and Tailwind v4 `@theme reference` |
| `.tsx`/`.ts` entry in built `dist/` or host plugin `<config>/plugins/` | Rejected in `prepareCockpitScreens`; whole plugin setup rolled back | Host plugin skipped and reported in `hsq plugins` and `health.plugins.failed`; bundled failure stops boot |
| Reserved static route (e.g. `/activity`, `/tasks`, `/settings`, `/`, workspace `/p`) or duplicate `(scope, route)` prefix | Rejected in `prepareCockpitScreens`; whole plugin setup rolled back | Conflicting plugin registers no screen, route, or navigation item |
| Missing, non-absolute, or non-regular `entryPath` or `stylePath` | Rejected in `prepareCockpitScreens`; whole plugin setup rolled back | No partial plugin state; cockpit continues booting |
| Navigation item targets `{ kind: 'page', path }` matching a screen staged by the same plugin | Accepted in `prepareCockpitItems` | Sidebar/More/palette links to the plugin screen with zero core edits |
| Navigation item targets `{ kind: 'page', path }` of another plugin's screen or unregistered route | Rejected in `prepareCockpitItems`; whole plugin setup rolled back | No orphan navigation link |

### Screen loading and failure cases (`PluginScreenHost`)

| Case | Trigger | Displayed state at shipped defaults |
| --- | --- | --- |
| Cold navigation to registered screen | First visit to `/p/:projectId/<route>` | Quiet `role="status"` (`Loading <title>…`) while module imports and `styleUrl` loads (up to 3 s fallback), then reveals screen without layout jump |
| Repeat navigation to same screen | Re-entering route in same session | Browser module cache resolves immediately; stylesheet reattaches cleanly |
| Screen route with sub-path | Navigating to `/automations/new` or `/automations/:id/log` | Longest segment-boundary prefix matches `automations`; screen's nested `<Routes>` renders the sub-page |
| Installed but disabled plugin (`HSQ_AUTOMATIONS=0`) | Opening bookmarked `/automations` URL | Navigation item hidden by `enabled`, screen stays registered, module renders `"Automations are off"` |
| Absent or failed-to-load plugin | Opening `/reports`, `/automations`, or `/demo` when plugin absent | `health.cockpitScreens` omits it; cockpit renders `<NotFoundRoute />` without issuing feature API requests |
| Network error, non-JS response, missing default export, or render exception | `import(entryUrl)` rejects or component throws | Contained by `PluginScreenHost` error boundary: `CenteredState` (`role="alert"`) with Retry button; sidebar and other routes stay usable |
| Host switch while viewing a plugin screen | Switching from Host A (has plugin) to Host B (lacks plugin) | Host A's `<link>` stylesheet unmounts; Host B's `health.cockpitScreens` omits the route; state restore sends user to Home (not stale Host A screen) |

### State restore cases

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Reopen without selection | None | Normal project home (`/p/:projectId/`) |
| Switch between projects or hosts | Destination's saved location | Destination's available screen only if destination's `health.cockpitScreens` includes it; never source host's module or CSS |
| Plugin absent or health unknown | Saved plugin screen URL | Home once health confirms plugin absent; keep waiting and never overwrite saved storage while health is `unknown` |
| Back navigation (`POP`) from `/tasks/:id/report/:reportId` to `/reports?q=...` | Saved `{ scroll, row, pages }` in `ListDetailScreen` | Auto-pages until saved row exists (or list ends), waits for placeholder data to settle, restores `scrollTop`, and focuses `[data-item-id]` |
| Saved nested plugin route (e.g. `/automations/:id/log`) | Full path and query | Verified destination with owning navigation item highlighted, not raw path as title |
