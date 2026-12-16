# Load plugin cockpit screens as browser modules on a cockpit UI kit

Approved design: [plugin screen components spec](../../.ai/specs/2026-12-15-plugin-screen-components.md) (epic hearsay-tools/squawk#5397, [roadmap step 6](../../.ai/specs/2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots)). Builds on [ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md), [ADR 0081](0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md), and [ADR 0082](0082-cockpit-items.md), and aligns with the updated `VISION.md` rule merged in hearsay-tools/squawk#5399.

## Context

[ADR 0082](0082-cockpit-items.md) lets plugins add small cockpit items (navigation links and task activity lines) as server-described data. Full cockpit screens such as Reports, Automations, Activity, and GitHub still live inside `packages/web`, so a host-folder copy of a plugin cannot supply its own screen.

A comparison and prototype study (hearsay-tools/squawk#5381, hearsay-tools/squawk#5394, [.ai/specs/2026-12-15-plugin-rich-screens-comparison.md](../../.ai/specs/2026-12-15-plugin-rich-screens-comparison.md)) proved that JSON view descriptors cover Reports but cannot express custom interactive screens such as Automations, Activity, or GitHub without rebuilding React in JSON. By contrast, a browser ES module loaded through a standard import map on a shared cockpit UI kit moved both Automations (custom interactive screen, 22 files) and Reports (69 lines on one ready-made `<ListDetailScreen>` component, `1,801 B` built JS, `0 B` custom CSS) completely out of `packages/web` while sharing one React instance. On 2026-12-15 the owner chose components over a second JSON screen format.

## Decision

### 1. A screen is a page, and components are the shared UI primitive

- A **screen** is a top-level routed destination (a page) in the cockpit shell, scoped to a project (`/p/:projectId/<route>` and `/p/:projectId/<route>/*`) or the workspace (`/<route>` and `/<route>/*`), owned by one plugin.
- **Components over the browser import map and `@hearsay-tools/squawk/cockpit-kit` are the shared UI primitive.** This epic opens only the screen (page) place (`registerCockpitScreen`). Future step-6 places that need UI (task-page tabs or panes, settings sections, new-task options, task-list filters) reuse the same import map, kit entry, CSS pipeline, and test helper behind place-specific registrations.
- Small cockpit items (navigation links and task activity lines) remain server-described data rendered by the cockpit ([ADR 0082](0082-cockpit-items.md)). No JSON screen descriptor format is built.

### 2. Browser import map and single React instance

- `packages/web/vite.config.ts` injects a `<script type="importmap">` before `<script type="module">` mapping four bare specifiers: `react`, `react/jsx-runtime`, `react-router`, and `@hearsay-tools/squawk/cockpit-kit`.
- In built packages (`vite build`), four dedicated Rolldown entries (`plugin-react`, `plugin-jsx-runtime`, `plugin-react-router`, `cockpit-kit`) build with `preserveEntrySignatures: 'exports-only'` in the same build graph as `index.html`, so plugin screens resolve to the exact same `react-runtime`, router, `ProjectScopeContext`, and TanStack Query module instances as the cockpit.
- In source checkouts (`vite` dev server), the import map maps the same four specifiers to `/src/plugin-kit/{react-shim,jsx-runtime-shim,react-router-shim,index}.ts` over Vite's pre-bundled dependencies.
- `plugin-react-router` exports only the narrow runtime router surface plugins use (`Link`, `Navigate`, `Outlet`, `Route`, `Routes`, `useLocation`, `useNavigate`, `useParams`, `useSearchParams`) rather than `export * from 'react-router'`.

### 3. Registration, serving, and dynamic routing

- `SquawkPluginApi.registerCockpitScreen({ id, scope?, route, entryPath, stylePath?, title })` registers a screen through `core/cockpit-screen-registry.ts`, staged and rolled back atomically inside `runPluginSetup` and sealed at boot (`boot.ts`).
- `GET /api/v1/health` publishes `cockpitScreens` beside `cockpitNavigation` so navigation, screen routing, host switching, and saved-location restore read one atomic per-host snapshot with no extra metadata round-trip.
- `cockpitNavigation` accepts `{ kind: 'page', path }` targeting a screen route registered by the same plugin in the same setup, so a host-folder plugin adds a navigable screen with zero edits to `packages/contract` or `packages/web`.
- `GET /api/v1/cockpit/screens/:id/entry.mjs` and `GET /api/v1/cockpit/screens/:id/style.css` serve prebuilt `.mjs`/`.js` and `.css` files directly via `readFile` (`x-content-type-options: nosniff`), importing zero build tools at runtime in built packages and `<config>/plugins/`. Source checkouts (`tsx`) compile `.tsx`/`.ts` entries on demand in memory; `.tsx`/`.ts` entries are rejected in built packages and host plugins.
- `PluginScreenHost` routes unmatched paths dynamically by longest segment-boundary prefix, shows a quiet `role="status"` loading line while awaiting the module and stylesheet (up to a 3 s CSS fallback timeout), contains load and render failures inside an error boundary with Retry, and unmounts the `<link>` stylesheet on route exit or host switch. Absent or failed plugins register no screen and render cockpit `Not found`; installed-but-disabled plugins hide their nav link while keeping their screen route active.

### 4. Cockpit UI kit boundary, types, styles, and Zod-free constants

- **Kit boundary rule:** An export enters `@hearsay-tools/squawk/cockpit-kit` only when it is (1) shared cockpit UI vocabulary, shell/host service, or core Squawk domain (runners, accounts, workflows, task options), (2) free of feature-specific names, and (3) directly imported by at least one real plugin screen (`VISION.md` Principle 2). Applying this rule keeps 64 value exports (including `relativeIn` promoted in S5, and dropping internal or unused symbols including `FileTextIcon` and `pluginApiUrl`).
- **Ready-made screens and unit-test helper:** Simple screens compose `<ListDetailScreen>` (preserving POP restore, 44 px touch-overlay CSS, `openTo` route navigation, built-in `HtmlReportFrame` reader fallback, and fenced live sync with optional in-place metadata patching). Screen unit tests live in `packages/cezar/src/features/<id>/screen-src/*.test.{ts,tsx}` and use `@hearsay-tools/squawk/cockpit-kit/test` (`renderWithCockpitKit`).
- **Styles:** Bundled screens compile Tailwind v4 utilities with `@theme reference` and `@layer utilities` (emitting zero `:root` declarations and sitting below unlayered `accessibility.css`), checked by expanded cockpit design and CSS lint rules (`packages/cezar/src/lint/`). Host plugins follow the same documented recipe without runtime CSS rewriting or Shadow DOM.
- **Zod-free constants and kit types:** Pure browser-safe contract constants (`automation-constants`, `automation-schedule-math`, `reports-constants`, `zoned-time`) emit as standalone `dist/contract/pure/<module>.js` + `.d.ts` files outside `dist/contract/index.js`, guarded against Zod imports at build time. `packages/cezar/package.json` exports `"./cockpit-kit": { "types": "./dist/cockpit-kit.d.ts" }` verified by `typecheck:package` and `check:pack`.
- **Stability:** `@hearsay-tools/squawk/cockpit-kit` is unstable until Squawk installs plugin packages from npm or git, matching `VISION.md` Principle 5 and [ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md).

### 5. Trust of an operator-installed screen module

- A plugin in `<config>/plugins/` is installed by the host operator with write access to the host filesystem and already executes arbitrary Node code in the Squawk process ([ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md)).
- That plugin's screen module runs in the cockpit browser origin under the **same host-operator trust** (`VISION.md`, updated in hearsay-tools/squawk#5399): it shares the cockpit DOM, React tree, and authenticated API session, and Squawk does not sandbox it in an iframe or Shadow DOM.
- **What stays untrusted and sandboxed:**
  - HTML generated by an agent still renders only inside the nested opaque sandboxed iframe ([ADR 0057](0057-run-report-scripts-in-a-nested-opaque-frame.md)).
  - No remote cockpit session (`HSQ_REMOTE=1`), HTTP route, or UI installs, enables, or uploads a plugin screen.
  - Project-scoped plugins and plugins installed from npm or git remain excluded until a trust gate covers both server code and browser-origin screen code (`VISION.md`).
- **Remote hosts behind the host gateway ([ADR 0077](0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md)):**
  - When the cockpit is open on a saved remote host (`/h/<hostId>/…`), screen modules and stylesheets load **only from the main server**, never through the host gateway.
  - The host gateway refuses `/api/v1/cockpit/screens/` paths with `404` before connecting to the remote server.
  - When both the main server and the remote host register the same screen (`id`, `scope`, and `route`) — including bundled screens such as Reports and Automations, and host-folder plugins installed on both machines — the cockpit loads the main server's module and stylesheet and runs it against the remote host's API.
  - A screen registered only on the remote host loads no code or stylesheet and renders a notice in its place.

## Consequences

- First-party screens (Reports, Automations, and later Activity and GitHub) and operator-installed host plugins share one loader, one React copy, one UI kit, and one component primitive.
- Bundled feature screens stay under the same design, accessibility, query-setter, live-transport, capability-read, wait-discipline, and folder-escape lint rules as `packages/web`.
- External host plugins in `<config>/plugins/` are not linted at install time; they inherit cockpit visual and accessibility consistency by composing kit primitives and following the documented CSS build recipe.
- Removing a plugin folder and restarting removes its navigation items, task lines, and screens cleanly without touching core bundles or saved task history.
- Because the kit is unstable before npm/git installs land, Squawk can refine or remove kit exports without deprecation windows (`VISION.md` Principle 5).
- To roll back before external plugins adopt screens, revert the registry, import map, and host commits together; no database or stored state migration is involved.

## Considered Options

- **Data-only general views (JSON screen descriptors).** Rejected. Covers simple list/reader screens such as Reports, but cannot express custom interactive screens (Automations, Activity, GitHub) without duplicating React in JSON.
- **Both JSON descriptors and screen components.** Rejected. Doubles the surface area to design, test, and maintain when a 69-line `<ListDetailScreen>` kit component gives simple screens the same brevity and visual consistency as a JSON descriptor.
- **Global bridge (`globalThis.__SQUAWK_PLUGIN_HOST__`) instead of an import map.** Rejected. Forces non-standard module conventions, complicates JSX runtime and TypeScript typing, and drifted visually in the hearsay-tools/squawk#5381 prototype.
- **Shadow DOM or iframe isolation for plugin screens.** Rejected for operator-installed plugins. Breaks shared cockpit `:root` theme tokens, Radix portals/dialogs, focus management, and keyboard navigation, while adding no trust boundary for code the host operator already runs in-process on the server (ADR 0070).
