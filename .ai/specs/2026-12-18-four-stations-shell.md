# Four stations: one bar in place of the project rail and the sidebar
Status: draft

## Goal

Give the cockpit one shell that shows what happens in a project at a glance and gives every page the full window width.

Today the desktop shell has three fixed parts before the page starts: the project rail, the sidebar and the breadcrumb header. At 1440 px they leave 1116 px for the page. The four pages that hold tasks (Needs you, Working, Finished, GitHub) are rows in a list of eight navigation items, with the same weight as Skills and Settings.

This spec replaces the rail, the sidebar and the breadcrumb header with one 48 px bar:

- **A project switch** shows the current project. Pills beside it sum what the other projects hold.
- **Four stations** in a fixed left-to-right order hold every task: **Tower** (needs you), **In flight** (working and holding), **Hangar** (finished and failed) and **Intake** (GitHub issues and pull requests).
- **An edge cue** on the screen edge points at the station that holds something for the user.
- **One Ground menu** holds every other page.

The owner chose this direction on 2026-12-18 from two independent concept rounds. The mockups in [`docs/mockups/cockpit-concepts/fable/`](../../docs/mockups/cockpit-concepts/fable/) are the visual target; its `NOTES.md` lists every screen.

The spec fixes the shell, the names and the order of work. It specifies slice 1 in full. Slices 2 to 6 are named here and each gets its own spec or plan before it starts.

## Out of scope

- **Machine names and routes.** `/needs-you`, `/working`, `/finished` and `/github` keep their paths. The `needs-you` webhook state, `hsq task wait --for attention`, the attention rungs, `ProjectSignal` field names and CLI words do not change. Only labels in the cockpit change.
- **The pages in slice 1.** Slice 1 changes the shell around the pages. Needs you, Working, Finished, GitHub, the thread and every Ground page keep their layout and code, with one exception: `/settings`, `/git` and `/github` draw the section list that the sidebar drew for them (§5).
- **The radar with stages (slice 4).** `RunSummary` carries no stage and no time of last output (see Evidence). The radar's two axes need new contract data and a measurement first.
- **Swipe between stations on the phone (slice 6).** A horizontal swipe on a finished row archives it today. The two gestures need one rule before either changes.
- **A fighter-cockpit look.** No head-up overlay, gauges or bezels. Both concept rounds rejected them: they cost space and contrast and compete with the thread text.
- **New card kinds, new task states, new plugin places.** Plugin navigation items keep their contract (`scope`, `order`, `mobile`).

## Done when

For slice 1:

- **Outcome:** At 768 px and wider, the cockpit shows one 48 px bar and no project rail, sidebar or breadcrumb header. The bar holds the project switch, the pills for other projects, the four stations with their counts, the lock chip, search, **New task**, the **Ground** menu and the host state. The page is as wide as the window; a thread is as wide as the window minus a 56 px strip rack. An amber tab on the left edge shows the count and the age of the oldest decision when tasks need the user and the user is not on Tower.
- **Proof:** Browser E2E with screenshots at 1440 × 900 and 390 × 844, light and dark: a project with three decisions and one unread failure; a project with none; the project switch open with two hosts, one offline; the Ground menu open with one plugin item of each scope. One E2E measures `main.clientWidth === window.innerWidth` on a station page at 1440 px. Unit tests for the bar model, the edge-cue rule and the project-switch model.
- **Failure:** A station whose feature is absent is not in the bar: without a forge the bar has three stations and no gap. A project on an offline host stays in the project switch with unknown counts and is not counted in the pills.

## Evidence

Verified against `main` at `61b1ea528`.

- **Three shell parts before the page:** the root is a flex row of `DesktopSidebar` (rail slot, then the sidebar) and a main column whose first row is the breadcrumb (`packages/web/src/components/app-shell.tsx:260-320`). The breadcrumb is `h-16` (`:328-346`).
- **Widths:** the rail is 60 px, or 232 px expanded (`PROJECT_RAIL_COLLAPSED_WIDTH`, `PROJECT_RAIL_EXPANDED_WIDTH`, `packages/web/src/lib/project-rail-expanded.ts:13-14`). The sidebar is 264 to 420 px (`MIN_SIDEBAR_WIDTH`, `MAX_SIDEBAR_WIDTH`, `packages/web/src/lib/sidebar-width.ts:21-23`) and has no collapsed state. 1440 − 60 − 264 = 1116.
- **The breakpoint:** `DESKTOP_MEDIA_QUERY = '(min-width: 768px)'` (`app-shell.tsx:48`), repeated in `mobile-tab-bar.tsx:13`.
- **The navigation list:** `NAV_ITEMS` has Needs you 10, Working 15, Finished 20, Git 30, GitHub 40 (forge only), Skills 60, Workflows 70, Settings 90 (`packages/web/src/components/nav-items.ts:34-47`). `WORKSPACE_ITEMS` has the three task pages, Tools and Global settings (`:49-55`). `mergeItems` adds plugin items of the matching scope, sorted by `order` then `id` (`:81-90`).
- **Station counts exist:** `withCount` gives Needs you an amber count, Working a violet count and Finished the sum of unread failed and unread finished, red when any failed (`nav-items.ts:65-79`). The values come from `navCounts`: decisions, not tasks, for Needs you (`app-shell-container.tsx:43-46`, `lib/needs-you-model.ts:79-85`).
- **Counts for other projects exist:** `scopedSignal` with `'drawer'` sums every project except the current one, plus connected hosts (`packages/web/src/lib/signal-scope.ts:25-27`). The phone menu badge uses it (`app-shell.tsx:296`).
- **What the rail carries:** projects with a signal badge, reorder by drag (`project-rail-sortable.tsx`), add project (`add-project-menu.tsx:112-124`), hosts with "This server" first (`rail-hosts.tsx:349-412`), the workspace links and the theme toggle (`project-rail.tsx:453-534`). A link to another host is a full page load (`rail-hosts.tsx:20-23`).
- **What the sidebar carries:** the project header, Search, **New task**, the view tabs, the task list in the groups Needs you, Working, Finished, Archived (`app-shell.tsx:646-731`, `lib/task-groups.ts:21-30`), and a footer with the Tools menu and the version chip (`:734-745`). On `/settings`, `/github` and `/git` the container swaps the task list for a section list of that page (`app-shell-container.tsx:140-170`).
- **Every route renders inside the shell:** `AppShellContainer` wraps `AppRoutes` (`app.tsx:73-75`). `/new` has no active item and is not full-screen (`nav-items.ts:110-112`).
- **Project switch target:** `projectSwitchTarget` returns the project's remembered page when the router serves it, else `/needs-you` (`packages/web/src/lib/project-switch.ts:45-70`). Storage keys are `cez-last-location` and `cez-project-locations`, per host (`lib/last-location.ts:20`, `:186`).
- **The phone shell:** a 56 px top bar (`app-shell.tsx:853`), a 54 px tab bar with at most five `mobile: 'tab'` items and a More button (`mobile-tab-bar.tsx:20-24`, `:89`, `:115-130`), and a drawer with projects, the task list and the global links (`mobile-projects.tsx`, `app-shell.tsx:571-608`).
- **Horizontal gestures today:** a swipe from the left edge opens the drawer, or goes back on a pushed screen (`shell-gestures.tsx:12-39`); a swipe left on a finished row archives it (`task-quick-list.tsx:469`, `task-table.tsx:758`). The table is in `docs/mobile.md:38-49`.
- **The command palette** reaches views, projects, tasks, unread finished tasks, skills and one action; ⌘K opens it and ⌘N or `c` starts a task (`command-palette.tsx:312-322`, `:474-626`). It has no row for Tools or Global settings.
- **The radar today** shows only when Needs you is empty (`routes/needs-you/page.tsx:114-115`). It has 16 running slots and 12 holding slots; running tasks above the limit are not drawn (`clear-skies-radar.tsx:26-66`, `:136-180`).
- **No stage, no time of last output:** `RunSummary` has `workflow`, `currentStepId`, `statePreview`, `startedAt`, `humanWaitSince` and `waitingOn` (`packages/contract/src/runs.ts:534-662`). Step kinds and `workflowCursor` are on `RunRecord` only (`:87-127`, `:254`, `:464`). No field holds the time of the last output. The Activity contract has the latest tool call and a tool-call rate (`packages/contract/src/activity.ts:42-48`, `:165-167`).
- **Tests that name the rail or the sidebar:** about 30 unit files and about 43 browser E2E files, among them `project-rail`, `project-sidebar`, `quick-list`, `settings-sidebar`, `git-sidebar`, `github-sidebar`, `mobile-projects` and `phone-shell-gestures`. `styles/token-contrast.test.ts:107-115` checks the sidebar row tokens.
- **The earlier naming rule:** [the Needs you spec](2026-12-15-needs-you-page.md) allowed aviation words "only where they cannot be misread" and rejected an aviation label for the page (§1, D1, D9). §3 below replaces that rule.
- **Concept measurements:** the mockup bar is 48 px; a station page is 1440 px wide at 1440 px and a thread is 1384 px beside a 56 px strip rack (`docs/mockups/cockpit-concepts/fable/NOTES.md`). The phone gains no width.

## Design

### 1. The bar

One row, 48 px, at 768 px and wider. From the left:

| Part | Shows | Source |
| --- | --- | --- |
| Project switch | Initials mark, project name, branch. Opens the panel of §4. | `SidebarProjectHeader` data |
| Elsewhere pills | `+N` projects, then the amber, violet and red counts of every other project and connected host. Hidden when all are zero. Opens the panel of §4. | `scopedSignal(…, 'drawer')` |
| Stations | Tower, In flight, Hangar, Intake, each with its count pills and a key hint `1`–`4`. | The four core items, chosen by `id`: `needs-you`, `working`, `finished`, `github`; counts from `navCounts` |
| Lock chip | The squawk code and state of the task the user opened last in this project. A click returns to its thread. Absent until a task was opened. | A new per-project record of the last opened task, stored per host beside `cez-project-locations` |
| Search | Opens the command palette (⌘K). | `openCommandPalette()` |
| New task | Link to `/new` (⌘N, `c`). | as today |
| Ground | Opens the menu of §5. | `visibleNavItems`, `workspaceNavItems` |
| Host | State dot and name of the current host. Opens the panel of §4 at the hosts. | `rail-hosts` data |

- The station order is fixed and is the order of work: decide, watch, review, take new work. A station is a link; the current station has an underline and `aria-current="page"`.
- A station whose item is absent (no forge: Intake) is not drawn. The others keep their order.
- The stations are these four core items and no others. A plugin item is never a station on the desktop, whatever its `mobile` value: it is in the Ground menu (§5). Its `mobile` value keeps its meaning on the phone (§7).
- The bar names every count for assistive technology with the words `withCount` builds today.
- In the workspace scope the project switch reads **All projects** and the stations link to `/needs-you`, `/working` and `/finished` without a project prefix. Intake is absent there, as GitHub is today.
- Below the width at which the parts fit, the bar drops in this order: key hints, the host name (the dot stays), the branch, the station labels' count text (the pills stay). It never wraps.

### 2. The edge cue

The screen edge points at a station that holds something for the user.

| Cue | Shows when | Side | Content | Click |
| --- | --- | --- | --- | --- |
| Needs you | `needsYou > 0` and the current station is not Tower | Left | Diamond icon, count, "need you", age of the oldest decision | Goes to Tower |
| Failed | `failedUnread > 0` and the current station is not Hangar | The side where Hangar is, seen from the current station | Cross icon, count, "failed, unread" | Goes to Hangar |

- A thread belongs to the station of its task's state. A Ground page has no station: both cues may show, Needs you on the left and Failed on the right.
- The cue is a button on the edge, 24 px wide, vertically centred. It has an icon, a number and words, so colour is not the only signal. The edge behind it has a 4 px line in the cue's colour.
- On Tower itself the left edge keeps the 4 px amber line and has no tab: the page already lists the decisions.
- When both cues fall on the same side, they stack, Needs you above.
- The cue fades in. With `prefers-reduced-motion` it appears without motion. It never pulses in a loop.
- The cue reads the current scope: the project's counts on a project route, the workspace counts on a workspace route.

### 3. Names

The cockpit uses aviation words for the places and things a user works with. This replaces the rule of [the Needs you spec](2026-12-15-needs-you-page.md) §1 that allowed such words only in an empty state.

Rules:

1. **One word names one product concept.** A word that names nothing the product records is not used.
2. **The plain word stays reachable.** Each station shows its plain subtitle on its page heading and in its tooltip. The command palette finds a place by both words ("Hangar" and "Finished").
3. **Machine names do not change:** routes, API fields, CLI words, webhook states and `ProjectSignal` fields.
4. **State labels stay plain:** running, holding, needs you, finished, failed. "Holding" is already the product's word for a task that waits for something other than the user.
5. **A new word needs a row** in the table below, added by the spec that introduces it.

Words in use after slice 1:

| Word | Plain meaning | Product concept |
| --- | --- | --- |
| Tower | Where you answer what tasks ask | The Needs you page |
| In flight | Tasks that work or wait now | The Working page: running and holding tasks |
| Hangar | Finished tasks | The Finished page and the archive |
| Intake | Where tasks come from | The GitHub page: issues and pull requests |
| Ground | Everything that is not a task | Git, Skills, Workflows, Tools, Settings, plugin pages |
| Strip | One row for one task | The task row in the thread's strip rack |
| Lock | The one task you keep at hand | The task opened last, shown as the lock chip in the bar. Slice 4 extends it to the task selected on the radar. |
| Squawk code | The short id of a task | The existing code, such as `@7616` |

Words reserved for later slices, with the concept each would name: **Apron** (unread results at the top of Hangar), **Departures** and **Arrivals** (issues and pull requests in Intake), **Autopilot** (automations), **Scope** (the radar). The mockup's `vocabulary` screen lists further candidates with a verdict each, among them flight plan, clearance, checklist, crew and logbook. None of them is adopted by this spec.

### 4. The project switch

A panel under the project switch, 600 px wide, opened by a click or `P`. It takes over what the rail does.

- A search field filters projects and hosts.
- **All projects** is the first row. It is the workspace scope and shows the summed counts.
- Projects are grouped by host. "This server" is first, then saved hosts in their order. A host header shows its state.
- A project row shows the initials mark, the name, the branch, at most two state words (`ProjectStateWords maxParts={2}`) and the count pills. The current project is marked.
- A project on an offline host stays in the list with unknown counts.
- Choosing a project goes to `projectSwitchTarget`, as the rail does. A project on another host is a full page load, as today.
- Reorder by drag stays, with the same store and the same keyboard support.
- **Add project** and **Manage hosts** are at the bottom. Add project opens the same three choices.
- The panel closes on Escape, on a choice and on a click outside. Focus returns to the switch.

### 5. The Ground menu and Ground pages

- The menu lists, in two groups, every navigation item that is not a station: the project group (Git, Skills, Workflows, Settings and project-scope plugin items) and the workspace group (Tools, Global settings and workspace-scope plugin items). Each group keeps the `order` sort.
- A third group holds the theme toggle and the version chip from the sidebar footer.
- On a Ground page the **Ground** button in the bar is marked as current and no station is underlined. A 44 px row under the bar shows a link back to the station the user came from (Escape does the same), then the Ground pages of both groups as tabs. The row is the only shell part a Ground page adds.
- `/settings`, `/git` and `/github` lose the sidebar section list. Each page draws its own section list as its first column, with the same items and links. This is the one page change slice 1 makes.
- The command palette gains rows for Tools and Global settings, so it reaches every Ground page.

### 6. Threads

- A thread keeps its header and tabs. The breadcrumb's facts move: the task title is in the thread header already; the branch moves to the project switch.
- **The strip rack** is a 56 px column on the left of every thread. It lists the project's tasks as marks with their squawk code, in the groups and order of today's sidebar list (Needs you, Working, Finished; no Archived). A click opens that task. `[` widens it to a list with titles, as wide as the sidebar was; the choice is stored.
- The rack is the answer to the largest cost of this change: outside a thread no task list is always in view. See D3. The mockup's `slice-1-thread` screen draws slice 1 without the rack and leaves it to a later slice; this spec moves it into slice 1 for that reason.

### 7. The phone

Below 768 px in slice 1:

- The top bar holds the project switch, the elsewhere pills, search and **New task**. The project switch opens the panel of §4 as a sheet.
- The tab bar keeps its items and order, with the labels of §3: at most five `mobile: 'tab'` items, as `phoneItems` picks them today: core items take slots before plugin items, and the chosen items show in the merged `order`. A plugin item with `mobile: 'tab'` keeps its tab while a slot is free; one that gets no slot is in the Ground sheet. The More button becomes **Ground** and opens the menu of §5 as a sheet, without the items that have a tab.
- The drawer and its left-edge swipe are removed. On a pushed screen the left-edge swipe still goes back.
- The edge cue is not drawn on the phone. On a list screen the tab bar shows the same counts.
- On a pushed screen the tab bar is hidden (`showTabBar`, `packages/web/src/lib/app-shell-route.ts:59`). There the pushed bar shows a chip with the diamond icon and the count when other tasks of the project need the user; a tap goes to Tower. The chip does not count the task on the screen.
- While the keyboard is open, no cue shows, as today: the user is writing.
- Row swipes do not change.

### 8. What slice 1 removes

`project-rail*.tsx`, the desktop sidebar and its task list as a shell part, the breadcrumb header, the mobile drawer, the sidebar width and rail expansion stores (`cez-sidebar-width`, `cez-project-rail-expanded`) and the per-project sidebar group folds (`cez-sidebar-collapsed`, `cez-sidebar-sections-collapsed`). The browser keys are left in place unread; nothing migrates them.

## Plan

| Slice | Content | Needs first |
| --- | --- | --- |
| 1 | The shell: bar, edge cue, project switch, Ground menu, strip rack, phone top bar and sheets. Pages unchanged, except the section lists of §5. | This spec |
| 2 | Tower: the decisions lead, with a small radar and one line each for the other stations; the calm state. One row and one frame for every card kind (`cards`). | Slice 1 in use |
| 3 | Hangar (unread results first, read results as a list) and Intake (issues, pull requests, automations as sources). New task as a panel over the station (`new-task`), so an issue stays in view while the user writes. | Slice 1 |
| 4 | In flight: the radar with a lock panel. | The measurement below, and a contract change for stage and time of last output |
| 5 | Thread: an instrument column, and a decision card beside the evidence it refers to. | Slice 1 |
| 6 | Phone: swipe between stations. | One rule for row swipes and station swipes |

**The measurement before slice 4.** Render the radar rules of the mockup (`flight-30`) with the task lists of real projects at 5, 15, 30 and 60 tasks. Record how many labels collide, and whether a person finds a named task faster than in the list. The mockup's limits (labels for all up to about 12 tasks; clusters up to about 40) are estimates. Slice 4 starts only with these numbers and with a stage mapping for every bundled workflow.

**Order inside slice 1.** One PR cannot carry it: about 73 test files name the parts that go. The work splits by file set so that parts can run in parallel:

1. The bar model and the bar, behind the current shell (drawn above the breadcrumb in a dev build only), with its unit tests.
2. The project switch panel and the Ground menu, with their unit tests.
3. Section lists inside `/settings`, `/git` and `/github`.
4. The switch: the shell draws the bar, the strip rack and the edge cue; the rail, sidebar, breadcrumb and drawer go; E2E files move to the new selectors. `main` is usable at shipped defaults after each of 1 to 3, and after 4 as a whole.

## Decisions

| # | Decision | Choice |
| --- | --- | --- |
| D1 | Direction | One bar with four ordered stations replaces the rail and the sidebar. The owner chose it on 2026-12-18. |
| D2 | Names | Aviation words for places and things; plain words for states and for machines (§3). The owner chose the names on 2026-12-18 and sees them as a base for later vocabulary. |
| D3 | The task list | The always-visible list is given up outside threads. Inside a thread the strip rack keeps one-click switching. This is the author's proposal and the first thing to test in use. It replaces D8 of the Needs you spec. |
| D4 | Routes | Labels change, routes do not. A renamed route would break saved links for no gain. The author's proposal. |
| D5 | The edge cue points | The cue is on the side of its station and carries a count and words. A fixed glow on one side was rejected: it says that something is wrong, not where. |
| D6 | Order of work | The shell first with pages unchanged except the section lists of §5, then Tower. The radar waits for a measurement and for data. |
| D7 | The fighter-cockpit look | Not built (see Out of scope). |
| D8 | Density | One primary zone for each screen; secondary facts are plain lines or sit behind a row, a hover or the lock. The owner asked for lower density without losing facts on 2026-12-18. |
| D9 | Phone | Slice 1 keeps the tab bar and replaces the drawer with two sheets. Swipe between stations waits for slice 6. The author's proposal. |
| D10 | The mockups and the code | Where a mockup shows a control the code does not have, the code wins: the mockup's `NOTES.md` lists these under "Where the brief and the code differ". A slice that wants such a control specifies it. |

## Case tables

### State restore cases

Slice 1 changes the trigger of a project switch (the panel in place of the rail), not the rule.

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Open the cockpit at `/` with no saved location | None | The boot project's Tower (`/needs-you`) |
| Choose a project in the panel that has a remembered page | That page, from `cez-project-locations` | That page; its station is underlined, or **Ground** is marked and the Ground row shows the page |
| Choose a second project, then the first again | Each project's own remembered page | Each project's page; the bar's counts are those of the chosen project |
| The remembered page is a task that no longer exists | The page is verified (`verify`) and dropped | The project's Tower |
| The remembered page belongs to a feature that is absent (no forge: Intake) | Dropped, as today | The project's Tower; the bar has no Intake |
| Choose a project on another host | That host's own saved location | A full page load into that host's cockpit |
| Open a thread, then go to a station | The opened task becomes the project's last opened task | The lock chip shows that task's code and state |
| Open the cockpit with a last opened task saved for the project | That task | The lock chip shows it on every page of the project; on that task's own thread the chip is marked as current |
| Choose a second project, then the first again | Each project's own last opened task | The chip of the chosen project; a project with none has no chip |
| The last opened task was archived or deleted | The record is dropped on the first read that finds the task missing or archived | No chip |
| The runs index has not loaded yet | The record is kept and not judged | No chip until the index loads; then the chip or the drop above |
| The workspace scope (**All projects**) | None: the record is per project | No chip |
| A saved `cez-sidebar-width` or `cez-project-rail-expanded` value exists | Not read | The bar; no part has a stored width except the widened strip rack |

The station underline and the **Ground** mark derive from the route, and on a thread route from the state of its task (§2): when the task changes state, the underline moves with it. The lock chip reads the project's last opened task and is absent when that task no longer exists or is archived. No store holds the current station.

### Removed rule text

| Paragraph | Disposition |
| --- | --- |
| [Needs you spec](2026-12-15-needs-you-page.md) §1: "Aviation words appear only where they cannot be misread: the page's empty state (§4)." | Dropped because the owner chose aviation names for places on 2026-12-18. §3 of this spec is the rule now. "State labels stay plain" is kept there and here (§3 rule 4). |
| Needs you spec D1: an aviation label for the page was not chosen. | Dropped because of D2. The route name stays (D4). |
| Needs you spec D8: the preferred rule for which rows the sidebar shows. | Dropped because the sidebar is removed (D3). The strip rack takes its groups and order from today's list. |
| Needs you spec D9: aviation words in copy that cannot be misread. | Moved to §3 of this spec. |
