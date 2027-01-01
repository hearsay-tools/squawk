# Four stations: one bar in place of the project rail and the sidebar
Status: done

## Goal

Give the cockpit one shell that shows what happens in a project at a glance, gives every page the full window width, and asks a new user to learn as little as possible before the first click.

Today the desktop shell has three fixed parts before the page starts: the project rail, the sidebar and the breadcrumb header. At 1440 px they leave 1116 px for the page. The four pages that hold tasks (Needs you, Working, Finished, GitHub) are rows in a list of eight navigation items, with the same weight as Skills and Settings.

This spec replaces the rail, the sidebar and the breadcrumb header with one 48 px bar:

- **A project switch** shows the current project. One chip inside it says what other projects need from the user.
- **Four stations** in a fixed left-to-right order hold every task: **Tower** (needs you), **In flight** (working and holding), **Hangar** (finished and failed) and **Intake** (GitHub issues and pull requests). Each station shows one count at most.
- **An edge line** on the left of the screen shows that tasks need the user. It glows once when a new decision arrives.
- **One Ground menu** holds every other page.

The owner chose this direction on 2026-12-18 from two independent concept rounds, and on 2026-12-25 adopted a second drawing that puts ease of use first (D11). Two mockup sets are the visual target:

- [`docs/mockups/cockpit-concepts/fable-easy/`](../../docs/mockups/cockpit-concepts/fable-easy/) for every screen it draws: the bar, Tower, In flight, the thread, Settings, the Ground menu, the project switch, Hangar, Intake and two phone screens. Its `NOTES.md` lists the twelve refinements (E1 to E12) with the cost of each.
- [`docs/mockups/cockpit-concepts/fable/`](../../docs/mockups/cockpit-concepts/fable/) for the screens the second set does not redraw: the cards, the new-task panel, the empty project and the other phone screens. Where the two differ, `fable-easy` and this spec win.

The spec fixes the shell, the names and the order of work. It specifies slice 1 in full. Slices 2 to 6 are named here and each gets its own spec or plan before it starts.

## Out of scope

- **Machine names and routes.** `/needs-you`, `/working`, `/finished` and `/github` keep their paths. The `needs-you` webhook state, `hsq task wait --for attention`, the attention rungs, `ProjectSignal` field names and CLI words do not change. Only labels in the cockpit change.
- **The pages in slice 1.** Slice 1 changes the shell around the pages. Needs you, Working, Finished, GitHub, the thread and every Ground page keep their layout, with two exceptions: `/settings`, `/git` and `/github` draw the section list that the sidebar drew for them (§5), and the thread header shows the branch (§6). The page changes of the second mockup set (the Tower focus column, the In flight list beside the scope, the title-first rows on station pages) belong to slices 2 to 4.
- **The radar with stages (slice 4).** `RunSummary` carries no stage and no time of last output (see Evidence). The radar's two axes need new contract data and a measurement first.
- **Station swipes outside phone station lists.** No swipe on Ground pages, in threads or on the lock card. No amber edge line on the phone.
- **A fighter-cockpit look.** No head-up overlay, gauges or bezels. Both concept rounds rejected them: they cost space and contrast and compete with the thread text.
- **New card kinds, new task states, new plugin places.** Plugin navigation items keep their contract (`scope`, `order`, `mobile`).

## Done when

For slice 1:

- **Outcome:** At 768 px and wider, the cockpit shows one 48 px bar and no project rail, sidebar or breadcrumb header. The bar holds the project switch with the elsewhere chip, the four stations with one count each at most, the search field, **New task** and the **Ground** menu. A station page is as wide as the window. A thread has a 248 px task list with titles that the user can close; closed, the thread is as wide as the window. A 4 px amber line on the left edge shows while tasks need the user and the user is not on Tower.
- **Proof:** Browser E2E with screenshots at 1440 × 900 and 390 × 844, light and dark: a project with three decisions and one unread failure; a project with none; the project switch open with two hosts, one offline; the Ground menu open with one plugin item of each scope. One E2E measures `main.clientWidth === window.innerWidth` on a station page at 1440 px. One E2E measures an 820 px reading column in a thread at 1440 px with the task list and task facts open. One E2E checks at 900 px, in the fullest state, that the bar has no horizontal overflow and shows every station and count. Unit tests for the bar model, the edge-line rule and the project-switch model. The structural checks of the Plan pass.
- **Failure:** A station whose feature is absent is not in the bar: without a forge the bar has three stations and no gap. A project on an offline host stays in the project switch with unknown counts and is not counted in the elsewhere chip.

## Evidence

Verified against `main` at `2813020d2`.

- **Three shell parts before the page:** the root is a flex row of `DesktopSidebar` (rail slot, then the sidebar) and a main column whose first row is the breadcrumb (`packages/web/src/components/app-shell.tsx:260-320`). The breadcrumb is `h-16` (`:328-346`).
- **Widths:** the rail is 60 px, or 232 px expanded (`PROJECT_RAIL_COLLAPSED_WIDTH`, `PROJECT_RAIL_EXPANDED_WIDTH`, `packages/web/src/lib/project-rail-expanded.ts:13-14`). The sidebar is 264 to 420 px (`MIN_SIDEBAR_WIDTH`, `MAX_SIDEBAR_WIDTH`, `packages/web/src/lib/sidebar-width.ts:21-23`) and has no collapsed state. 1440 − 60 − 264 = 1116.
- **The breakpoint:** `DESKTOP_MEDIA_QUERY = '(min-width: 768px)'` (`app-shell.tsx:48`), repeated in `mobile-tab-bar.tsx:13`.
- **The navigation list:** `NAV_ITEMS` has Needs you 10, Working 15, Finished 20, Git 30, GitHub 40 (forge only), Skills 60, Workflows 70, Settings 90 (`packages/web/src/components/nav-items.ts:34-47`). `WORKSPACE_ITEMS` has the three task pages, Tools and Global settings (`:49-55`). `mergeItems` adds plugin items of the matching scope, sorted by `order` then `id` (`:82-91`).
- **Station counts exist:** `withCount` gives Needs you an amber count, Working a violet count and Finished the sum of unread failed and unread finished, red when any failed (`nav-items.ts:66-80`). The values come from `navCounts` (`app-shell-container.tsx:44-47`): decisions, not tasks, for Needs you (`lib/needs-you-model.ts:79-85`), and working root tasks for Working (`lib/working-run.ts`, hearsay-tools/squawk#5872). A finished parent with a live worker counts as Working.
- **Counts for other projects exist:** `scopedSignal` with `'drawer'` sums every project except the current one, plus connected hosts (`packages/web/src/lib/signal-scope.ts:25-27`). The phone menu badge uses it (`app-shell.tsx:296`). With `except: null` it also sums the projects of the open server.
- **What the rail carries:** projects with a signal badge, reorder by drag (`project-rail-sortable.tsx`), add project (`add-project-menu.tsx:112-124`), hosts with "This server" first (`rail-hosts.tsx:349-412`), the workspace links and the theme toggle (`project-rail.tsx:453-534`). A link to another host is a full page load (`rail-hosts.tsx:20-23`).
- **What the sidebar carries:** the project header, Search, **New task**, the view tabs, the task list in the groups Needs you, Working and Finished (`app-shell.tsx:646-731`), and a footer with the Tools menu and the version chip (`:734-745`). On `/settings`, `/github` and `/git` the container swaps the task list for a section list of that page (`app-shell-container.tsx:140-170`). The list has no Archived group: a finished task stays until it is archived (`lib/sidebar-origin.ts:9-23`, hearsay-tools/squawk#5824).
- **Functions that live only in the sidebar on the desktop:** the project menu with Mark all read, Open in, Copy path and Project settings (`sidebar-project-header.tsx:131-204`); the plugin task filter at the top of the task list (`sidebar-origin-filter.tsx`); the plugin field `sidebarMark`, a mark on a task row (`task-quick-list.tsx:643`, `docs/plugins.md:846-848`); and the warning dot on Tools, which shows when no agent CLI or not the default runner is found (`tools-menu.tsx:48-60`).
- **Section pickers on the phone:** below 768 px the three pages already show their sections in the page: a disclosure in Settings (`routes/settings/settings-shell.tsx:96-119`), the checkout block and a pill strip in Git (`routes/repo-git/git-screen.tsx:20-29`), and filter pills in GitHub (`routes/github/github.tsx:463-468`).
- **The thread header draws no branch** (`routes/task-thread/run-header.tsx`). The branch is in the Activity dock only (`routes/task-thread/run-activity-dock.tsx:616-654`).
- **The thread's side pane** is off until the user turns it on (`routes/task-thread/preview/task-page.ts:163`). It shows from 1,280 px (`routes/task-thread/preview/use-media-query.ts:4`) and takes 30 to 75% of the width (`routes/task-thread/preview/preview-memory.ts:17-19`). The 288 px side column is only in the mockup. The reading column is 820 px by default (`--measure`, `styles/index.css:228`).
- **Projects of a host that is not connected are lost:** `GET /hosts/projects` sends `projects: []` for it (`packages/cezar/src/features/hosts/routes.ts:187-208`, `packages/contract/src/hosts.ts`). No code saves the last known list.
- **Only a human wait has a start time:** `humanWaitSince` is set from an open wait of kind `human` (`packages/contract/src/runs.ts:804-812`). The Needs you list uses the finish, start or creation time of the task for a permission or a review (`lib/needs-you-model.ts:68`). The host signals hold four counts for each project and no time (`packages/contract/src/project-signal.ts:12-17`).
- **Host states:** the contract has ten (`HOST_STATES`, `packages/contract/src/hosts.ts`). `lib/host-state.ts:19-90` gives each a label and a dot.
- **Every route renders inside the shell:** `AppShellContainer` wraps `AppRoutes` (`app.tsx:73-75`). `/new` has no active item and is not full-screen (`nav-items.ts:110-112`).
- **Project switch target:** `projectSwitchTarget` returns the project's remembered page when the router serves it, else `/needs-you` (`packages/web/src/lib/project-switch.ts:45-70`). Storage keys are `cez-last-location` and `cez-project-locations`, per host (`lib/last-location.ts:20`, `:186`).
- **The phone shell:** a 56 px top bar (`app-shell.tsx:853`), a 54 px tab bar with at most five `mobile: 'tab'` items and a More button (`mobile-tab-bar.tsx:20-24`, `:89`, `:115-130`), and a drawer with projects, the task list and the global links (`mobile-projects.tsx`, `app-shell.tsx:571-608`).
- **Horizontal gestures today:** a swipe from the left edge opens the drawer, or goes back on a pushed screen (`shell-gestures.tsx:12-39`); a swipe left on a finished row archives it (`task-quick-list.tsx:401`, `task-table.tsx:771`). The table is in `docs/mobile.md:38-49`.
- **The command palette** reaches views, projects, tasks, unread finished tasks, skills and one action; ⌘K opens it and ⌘N or `c` starts a task (`command-palette.tsx:335-345`, `:500-676`). `c` is the only page-wide key with no modifier today. It is ignored in a field, but not while a dialog is open (`lib/use-command-shortcut.ts:88-94`). It has no row for Tools or Global settings.
- **The radar today** shows only when Needs you is empty (`routes/needs-you/page.tsx:114-115`). It has 16 running slots and 12 holding slots; running tasks above the limit are not drawn (`clear-skies-radar.tsx:26-66`, `:136-180`).
- **No stage, no time of last output:** `RunSummary` has `workflow`, `currentStepId`, `statePreview`, `startedAt`, `humanWaitSince` and `waitingOn` (`packages/contract/src/runs.ts:556-668`). Step kinds and `workflowCursor` are on `RunRecord` only (`:87-128`, `:267`). No field holds the time of the last output. The Activity contract has the latest tool call and a tool-call rate (`packages/contract/src/activity.ts:42-48`, `:165-167`).
- **Tests that name the rail or the sidebar:** about 30 unit files and about 43 browser E2E files, among them `project-rail`, `project-sidebar`, `quick-list`, `settings-sidebar`, `git-sidebar`, `github-sidebar`, `mobile-projects` and `phone-shell-gestures`. `styles/token-contrast.test.ts:107-115` checks the sidebar row tokens.
- **The earlier naming rule:** [the Needs you spec](2026-12-15-needs-you-page.md) allowed aviation words "only where they cannot be misread" and rejected an aviation label for the page (§1, D1, D9). §3 below replaces that rule.
- **Concept measurements:** the mockup bar is 48 px and a station page is 1440 px wide at 1440 px (`docs/mockups/cockpit-concepts/fable/NOTES.md`). The phone gains no width.
- **Measurements of the second mockup set** (`docs/mockups/cockpit-concepts/fable-easy/NOTES.md`, its `bar` screen):
  - The first bar design, with the lock chip, the host and three pill groups, needs 1,231 px in its fullest state after its own drop order. It clips at 900 px.
  - The bar of §1 needs 1,397 px with every part at full size and fits at 900 px with the drop order of §1.
  - In a thread at 1440 px, the 248 px task list, the 820 px reading column and the 288 px instruments of the mockup fit. At 1280 px the list and the instruments leave about 696 px for the reading column.
- **A key conflict in the first design:** its Tower screen answers a question with `1` and `2`, and its bar switches stations with `1` to `4`. §9 removes the conflict.

## Design

### 1. The bar

One row, 48 px, at 768 px and wider. From the left:

| Part | Shows | Source |
| --- | --- | --- |
| Project switch | Initials mark and project name. Opens the panel of §4. | `SidebarProjectHeader` data |
| Elsewhere chip | Part of the project switch. The diamond and the number of tasks that need the user in every other project and connected host, the cross and the count of their unread failed results, the check and the count of their unread finished results, then the word "elsewhere". A count of zero is not drawn. The chip is absent when all are zero. Opens the panel of §4. | `scopedSignal(…, 'drawer')`: `needsYou` and the unread failed and finished counts. On **All projects**: only the unread counts of the other hosts |
| Stations | Tower, In flight, Hangar, Intake. Each has its state glyph, its name and one count at most (table below). | The four core items, chosen by `id`: `needs-you`, `working`, `finished`, `github`; counts from `navCounts` |
| Host chip | The state and name of a host that is offline or degraded (table below). Absent when no host is. Opens the panel of §4 at the hosts. | `rail-hosts` data |
| Search | A field, 280 px: "Find a task or page" and the ⌘K hint. A click or ⌘K opens the command palette. | `openCommandPalette()` |
| New task | Opens [the new-task panel](2026-12-27-hangar-intake-new-task.md) (§7) beside the page (⌘N, `c`); on `/new` it puts the focus in the form. Neutral, not gold: the one colour in the bar is a count that asks (D24). | as today |
| Ground | Opens the menu of §5. | `visibleNavItems`, `workspaceNavItems` |

Station counts:

| Station | Glyph | Count |
| --- | --- | --- |
| Tower | Diamond | An amber pill with the diamond, the number of decisions (`navCounts`, as the Needs you item counts today) and the age of the oldest wait ("3 · 14m", from the wait times of §11). Absent at zero. |
| In flight | Filled dot | A plain muted number of running and holding tasks, with no pill. A finished parent with a live worker counts, as in `navCounts`. It is a fact, not an alert. Absent at zero. |
| Hangar | Check | While a failed result is unread: the number of unread failed results, red, with the cross. Else the number of unread finished results, green, with the check. Absent at zero. |
| Intake | The forge mark | None. |

Host chip states, from `lib/host-state.ts`:

| Host state | Chip |
| --- | --- |
| `connected` | None |
| `connecting` | The chip of the state before this retry; none on the first connection |
| `paused` | None: the user paused it |
| `unreachable`, `needs-node`, `not-hosted`, `identity-changed`, `cannot-persist` | Offline |
| `version-mismatch`, `several-servers` | Degraded |

- The glyph before a station name is the glyph task rows use for that state, drawn muted. The only colour in the bar is a count that asks for something.
- The Tower pill counts decisions and the elsewhere chip counts tasks, because those are the numbers the code has: `navCounts` counts decision rows of one project, and `ProjectSignal.needsYou` counts tasks. One task with two decisions is 2 on its own Tower and 1 in the chip of another project. On **All projects** of this server the Tower pill counts the decisions of this server and of every connected host whose index is current, as the Tower page does. The words for assistive technology and the project switch rows name the unit, so the two numbers are never read as one.
- The Hangar count and its glyph state one fact. A red cross beside the sum of failed and finished results would read as that many failures, so `withCount`'s sum is not used here.
- The station order is fixed and is the order of work: decide, watch, review, take new work. A station is a link; the current station has an underline and `aria-current="page"`.
- A station whose item is absent (no forge: Intake) is not drawn. The others keep their order.
- The stations are these four core items and no others. A plugin item is never a station on the desktop, whatever its `mobile` value: it is in the Ground menu (§5). Its `mobile` value keeps its meaning on the phone (§7).
- The bar names every count for assistive technology in words: "3 decisions wait, the oldest for 14 minutes", "1 failed result unread", "2 tasks in other projects need you".
- Each station's tooltip gives its plain name and its key (§9). The bar draws no key hints.
- The bar does not show the branch, a healthy host or the last opened task. The branch is in the project switch panel and in the thread header (§6).
- In the workspace scope the project switch reads **All projects**. The Tower station counts the decisions of every connected host, so the elsewhere chip has only the unread results of other hosts there, because In flight and Hangar count this server only. It is absent when there are none. The stations link to `/needs-you`, `/working` and `/finished` without a project prefix. Intake is absent there, as GitHub is today.
- The bar never wraps and never scrolls. Below the width at which the parts fit, it gives up width in this order: the search field shrinks to 150 px; the search field becomes an icon button; the word "elsewhere" and the age in the Tower pill go; **Ground** loses its label; **New task** loses its label; a host chip loses its name and keeps its state dot, and the elsewhere chip loses its finished count beside another count. Every station name and every other count stays at 768 px.

### 2. The edge line

The left edge of the screen shows that tasks need the user. Tower is the leftmost station, so the line is on the side the user goes to.

- **The line.** A 4 px amber line on the full height of the left edge while the Tower count of §1 is above zero, on every page except Tower. It is not a control and carries no text. The words, the count and the click target are the Tower station in the bar.
- **An arrival** is a rise of the Tower count while the user watches one scope. The first loaded count, and a count that differs after a project switch or a scope change, is not an arrival. An arrival on Tower itself shows nothing: the page already lists the decision.
- **The arrival note.** On each arrival a note hangs from the Tower station for about 6 s: the title of the task, the kind of decision, the Tower count and a link "Open in Tower". An arrival while a note shows replaces its content and starts the 6 s again. The note never takes focus, and assistive technology reads it as a polite live region. It carries no answer control: an answer needs its evidence beside it. The note does not depend on the glow.
- **The glow.** On an arrival the left edge shows a wide amber gradient for about 2 s, then settles to the line. An arrival while the glow plays does not start it again. With `prefers-reduced-motion` no glow plays; the line and the note still show. Nothing pulses in a loop.
- A failed result has no edge signal. It shows on the Hangar station.
- The line reads the current scope: the project's count on a project route, the workspace count on a workspace route.
- The phone has no edge line (§7).

### 3. Names

The cockpit uses aviation words for its places. This replaces the rule of [the Needs you spec](2026-12-15-needs-you-page.md) §1 that allowed such words only in an empty state.

Rules:

1. **An aviation word names a place or one of three things:** the squawk code, the scope and the lock. States, actions and every other thing have plain words: task, decision, running, holding, finished, failed, unread results, issues, pull requests, automations.
2. **One word names one product concept.** A word that names nothing the product records is not used.
3. **The plain word stays in view.** Each station page starts with the station name as an eyebrow and a plain heading under it that states the count ("HANGAR", then "4 unread results"). Each station's tooltip gives the plain name. The command palette finds a place by both words ("Hangar" and "Finished").
4. **Machine names do not change:** routes, API fields, CLI words, webhook states and `ProjectSignal` fields.
5. **The title leads.** A row that stands for a task starts with the state glyph and the title. The squawk code is small text in the colour of the state. A desktop table has it in a first column named **Squawk**. A row or card without column names has it before the title. On a phone it starts the second line, so the title keeps the full width. An open panel has it as a chip that copies `@code`: before the title, or on a phone at the end of the top line. Use it once in each row or panel. Issue and pull request numbers stay in front of their titles.
6. **A new word needs a row** in the table below, added by the spec that introduces it, and a reason why the plain word does not serve.

Words in use:

| Word | Plain meaning | Product concept |
| --- | --- | --- |
| Tower | Where you answer what tasks ask | The Needs you page |
| In flight | Tasks that work or wait now | The Working page: running and holding tasks |
| Hangar | Finished tasks | The Finished page and the archive |
| Intake | Where tasks come from | The GitHub page: issues and pull requests |
| Ground | Everything that is not a task | Git, Skills, Workflows, Tools, Settings, plugin pages |
| Squawk code | The short id of a task | The existing code, such as `@7616` |
| Scope | The picture of tasks in flight | The dial on In flight and Tower |
| Lock | The selected task | The panel in place of the scope on In flight |

No other word is reserved. The first mockup set's `vocabulary` screen lists candidates, among them flight plan, clearance, checklist, crew and logbook; a later spec may adopt one under rule 6.

### 4. The project switch

A panel under the project switch, 600 px wide, opened by a click or `P`. It takes over what the rail does.

- A search field filters projects and hosts. It has focus when the panel opens.
- The first group is **Need you**: the other projects with a task that needs the user, the longest wait first. A row opens the project's Tower.
- The second group is **Unread results**: the other projects with an unread failed or finished result. Projects with a failure are first, the oldest failure first. Its heading has the cross, the check or both, for the outcomes in the group. A row opens the project's Hangar.
- A project can be in both groups. A row there has only the counts of its group, and names its host in its second line. A project whose host does not send the time is last in its part.
- Every project follows, grouped by host, also one that a group above lists. "This server" is first, then saved hosts in their order. A host header shows its state.
- **All projects** is the last row of each server's group. It keeps the station too, and opens Tower from Intake and from every page that is not a station. It is the workspace scope of that server and shows the summed counts of its projects. The row of this server counts the tasks that need the user on all connected hosts, the same tasks as Tower on All projects lists; its second line says "All connected hosts" then, and names the server when no other host is counted. The row of another host reads "All projects on build-box" and has the counts of that host only. On another server it is a full page load. A server that is not open and has no listed project has no such row.
- A project row shows the initials mark, the name, the branch, one state fact and the counts of §1's elsewhere chip for that project. The current project is marked.
- The row of the current project has a "…" menu: mark all read, open in an app and copy path. These are the actions of today's project menu, with the same conditions. Its link to the project settings goes: **Settings** is in the Ground menu.
- A project on a host that is not connected stays in the list, from the list the server saved (§11). Its counts are unknown and it is not in the elsewhere chip. The host header shows the state.
- Choosing a project under its host from a station opens the same station of that project (`stationPathIn`), without the search and filters. An issue or pull request page counts as Intake. From Intake, a project without GitHub opens Tower. From any other page, such as a thread or a Ground page, the row goes to `projectSwitchTarget`: the last page of that project. The command palette has the same rule.
- A project on another host is a full page load, as today. It keeps the station by the same rule. From any other page it opens its Tower.
- Reorder by drag stays for the host groups, with the same store and the same keyboard support. The **Need you** and **Unread results** groups have their own order and no drag.
- **Add project** and **Manage hosts** are at the bottom. Add project opens the same three choices. The cockpit has no page for hosts, so Manage hosts opens the hosts section of `docs/remote-access.md` in a new tab (D23).
- The panel closes on Escape, on a choice and on a click outside. Focus returns to the control that opened the panel: the project name, the counts chip or the host chip. When that control is gone, focus goes to the project name.

### 5. The Ground menu and Ground pages

- The menu lists, in two groups, every navigation item that is not a station: the project group (Git, Skills, Workflows, Settings and project-scope plugin items) and the workspace group (Tools, Global settings and workspace-scope plugin items). Each group keeps the `order` sort. The current page is marked. The **Tools** row has the warning dot that Tools has in the sidebar footer today, under the same condition.
- A third group holds the theme toggle and the version chip from the sidebar footer.
- A Ground page is the bar and the page, with no shell row between them. The **Ground** button is marked as current and no station is underlined. The Ground menu moves between Ground pages. A station click leaves, and so does Escape.
- Escape goes to the station the user came from. With no earlier station, for example after a direct link, it goes to Tower. Escape does nothing while a field has focus, while settings are unsaved, or when an open menu, panel or dialog used it. When only unsaved input stops it, a notice says why.
- `/settings` and `/git` draw their own section lists, with the same items and links. The list is the first column when the page has about 900 px or more. The page's own width decides (a container query), not the window's. Below that width the page shows the section picker it has on the phone today. [Intake](2026-12-27-hangar-intake-new-task.md) (§6) has filter chips over its list at every width, and no section list.
- The command palette gains rows for Tools and Global settings, so it reaches every Ground page.

### 6. Threads

- A thread keeps its header and tabs. The breadcrumb's facts move: the task title is in the thread header already, and slice 1 adds the branch of the task to the thread header. The branch of the project is in the project switch panel.
- **The task list** is a 248 px column on the left of every thread. It lists the project's tasks in the groups and order of today's sidebar list (Needs you, Working, Finished with unread results first). A finished task stays until it is archived. A row has the state glyph, the title on one line, one muted fact (the wait word, or the time since the task started or finished) and the squawk code as secondary text. A click opens that task. The row of the open task is marked.
- Pin and archive stay as row actions of the list. The plugin task filter is at the top of the list, with its stored choice. A row draws the mark of a plugin label with `sidebarMark`; the public field keeps its name.
- A button in the thread header and `[` open and close the list. Closed, it takes no width. The choice is stored for the browser, not for each project.
- With no stored choice, the list is open when the window is at least 1,404 px wide and closed below. That is the width at which the list, the 820 px reading column and the 288 px side column of slice 5 fit with their gutters (248 + 24 + 820 + 24 + 288).
- At 1440 px, with the list and the facts open, the reading column is 820 px. The [task facts](2026-12-28-thread-page.md) fit beside it on Session. At 1,156 px or more of thread width, without the list or New task panel, the Activity control shows or hides the column. From 1,188 px of thread width, an open decision replaces the 288 px facts with a 452 px column ([Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px)). The reading box can shrink to 728 px and the text stays 692 px wide. The side pane replaces the column. With the pane open or less room, the control opens the popover unless Overview is visible.
- `J` and `K` open the next and the previous task of the list (§9).
- The list is the answer to the largest cost of this change: outside a thread no task list is always in view. See D3.

### 7. The phone

Below 768 px in slice 1:

- The top bar holds the project switch with the elsewhere chip (without the word), search and **New task**. The project switch opens the panel of §4 as a sheet.
- The tab bar keeps its items and order, with the labels of §3 and the counts of §1: one count at most for each tab. At most five `mobile: 'tab'` items, as `phoneTabs` picks them today: core items take slots before plugin items, and the chosen items show in the merged `order`. A plugin item with `mobile: 'tab'` keeps its tab while a slot is free; one that gets no slot is in the Ground sheet. The More button becomes **Ground** and opens the menu of §5 as a sheet, without the items that have a tab.
- The drawer and its left-edge swipe are removed. On a pushed screen the left-edge swipe still goes back.
- The edge line, the glow and the arrival note are not drawn on the phone. On a list screen the tab bar shows the counts.
- On a pushed screen the tab bar is hidden (`showTabBar`, `packages/web/src/lib/app-shell-route.ts:59`). There the pushed bar shows a chip with the diamond icon when other tasks of the project need the user; a tap goes to Tower. The chip counts tasks, not decisions, and does not count the task on the screen.
- While the keyboard is open, no chip shows, as today: the user is writing.

**Station swipes (slice 6).** On a station list, swipe left for the next visible station in the tab bar or right for the previous one. Use the tab's target and add the same history entry as a tap. Skip plugin tabs and Ground. Do not wrap at either end.

- A single finger starts in the page, more than 24 px from both screen edges. At 10 px of travel on either axis, only a mostly horizontal move starts a swipe. A tie goes to the vertical gesture. The axis stays fixed.
- Move the page a short distance with the finger. Show only the neighbor's name at that side. Do not load or draw the neighbor before release. With reduced motion show the name without moving the page.
- Release at 80 px, or flick at least 30 px at 0.5 px/ms or faster, to open the neighbor. Otherwise return to rest. A swipe never activates the control under the finger.
- The same rule applies over a row, link or decision card. To archive a read result, use **⋯ → Archive**. The task list beside a desktop thread keeps its touch swipe to archive.

### 8. What slice 1 removes

`project-rail*.tsx`, the desktop sidebar as a shell part, the breadcrumb header, the mobile drawer, the sidebar width and rail expansion stores (`cez-sidebar-width`, `cez-project-rail-expanded`) and the per-project sidebar group folds (`cez-sidebar-collapsed`, `cez-sidebar-sections-collapsed`). The browser keys are left in place unread; nothing migrates them. The sidebar's task list rows are reused by the thread's task list (§6).

The functions of the removed parts have these homes:

| Function | Home |
| --- | --- |
| Mark all read, open in an app, copy path | The "…" menu on the current project's row in the project switch (§4) |
| Pin, archive | Row actions in the thread's task list (§6) |
| The plugin task filter | The top of the thread's task list (§6) |
| The plugin field `sidebarMark` | A mark on the row in the thread's task list (§6) |
| The Tools warning dot | The **Tools** row of the Ground menu (§5) |
| Why the GitHub page is absent | A line under the checks of the **Tools** page |
| The branch | The thread header and the project switch (§4, §6) |

### 9. Keys

One key has one meaning on every page.

| Key | Does |
| --- | --- |
| `1` to `4` | Go to the station at that place in the bar. No page uses a digit for anything else. |
| `J`, `K` | Open the next and the previous task in a thread, decision on Tower or result on Hangar. On Intake, move focus to the next and the previous row. On In flight, select the next or previous local task, or move focus on a narrow page. With no selection or focused row, either key starts at the first visible local task ([In flight §6](2026-12-28-in-flight-page.md)). |
| `E` | Archive the open result on Hangar. |
| `↑`, `↓`, `Enter` | Move in a list of choices and choose: the answers of a decision, the rows of a menu or a panel. In the In flight list, arrows move as `K` and `J`, and `Enter` opens the focused task. On Intake and In flight, `Enter` on a link or button activates that control. |
| `[` | Open or close the task list in a thread. |
| `]` | Show or hide task facts on Session when the column fits and the side pane is closed. |
| `P` | Open the project switch. |
| ⌘K | Open the command palette. |
| ⌘N, `c` | New task. |
| Escape | Close the open menu, panel or dialog. With none open, on a Ground page: go to the station the user came from, else to Tower (§5). On In flight: close the lock. |

A bare key is a key that acts on the page with no modifier: the digits, `J`, `K`, `E`, `[`, `]`, `P` and `c`. Bare keys do nothing while the user types in a field, and while a menu, panel or dialog is open. They work on the page beside [the new-task panel](2026-12-27-hangar-intake-new-task.md) (§7). A bare key that leaves the page (the digits, `J` and `K` in a thread, and `c` where New task opens its full page) also does nothing while the page has unsaved input, and a notice says why. Text and attachments that the thread and the In flight lock keep for the user's return do not count, and neither does a search. The keys live in one table in the code, and a test checks that each has one meaning.

In a field, Escape does not leave a Ground page (§5). The ⌘ keys work as today.

### 10. Stages (for slice 4)

In flight shows a stage for each task: **Plan**, **Build**, **Verify** or **Land** (stored as `deliver`; [In flight](2026-12-28-in-flight-page.md) F5). No field holds a stage today (see Evidence). Slice 4 gets it from two sources. Facts decide first; the agent's report fills what facts cannot see. This section fixes the rule; the spec of slice 4 fixes the contract fields.

**Source 1: derived from facts.** A pure function over what Squawk knows of the task, the same for every runner, with no prompt.

| Stage | A one-step task is in it when | Fact |
| --- | --- | --- |
| Plan | It has its own worktree, no changed file and no pull request | `worktreePath`; `diffStat` absent or `files` 0; no `pullRequests` entry with `source: 'created'` |
| Build | It has changed files and no pull request it created | `diffStat.files` above 0 |
| Verify | At least one pull request it created has checks that are pending, failed or not known yet; or its status is `review` | `pullRequests`; the check state comes from the forge cache ([In flight](2026-12-28-in-flight-page.md) §2) |
| Land | It created a pull request, the checks of every pull request it created passed, and its status is not `review` | the same check state |

- The rows are read from the bottom: the last row that matches gives the stage. A pull request with no checks at all counts as passed.
- A task can create several pull requests. One of them with checks not passed keeps the task in Verify. A merged pull request counts as passed. A pull request closed without a merge is left out.
- A pull request the task only declared as its subject (`source: 'declared'`) is not a stage fact: a review task names a pull request and builds nothing.
- A multi-step workflow does not use the table. Each step of its definition names its stage in a new optional `stage` field, and the task's stage is that of `currentStepId`. A step with no `stage` gives the task no stage.
- A task whose `diffStat` is `repointed` has no derived stage: its numbers describe another branch.

**Source 2: declared by the agent.** `squawk_report` gains an optional `stage` with the same four values. It covers what facts cannot see: the plan is settled before the first file changes; the agent verifies before a pull request exists. A report without `stage` declares nothing and clears nothing.

**The join.** Squawk records the time at which the derived stage last changed its value. Any cause counts: the first changed file, the last changed file reverted, a created pull request, a change of check state, a change of status, a step change. A fact that changes while the derived stage stays the same records nothing. No stage is a value too: a change to it or from it is recorded. The declared stage shows while its report is newer than that time. After a newer change the derived stage shows, also when that is no stage. A declared stage is never checked against the facts: the newer source wins, in both directions, so an agent can move a task back from Verify to Build.

**The clock.** Both times are the times Squawk stores the value, on one clock. The changed-file fact is read at the end of a turn today, so a file changed before a report would get a later time than that report and hide it. Slice 4 closes this: when a report with a `stage` arrives, Squawk first reads the changed files again and records a change of the derived stage, and then stores the report. A change the agent made before its report is thus never recorded after it.

**No stage.** A task is drawn without a stage when it has no derived and no declared stage, or when its derived stage became empty after its last report: an empty stage bar in the list and the No stage ring on the scope. That state is correct, not an error.

**The other two fields need no agent.** The time of the last output and the last output line come from the event stream the run already writes.

### 11. Server data (for slice 1)

The bar and the project switch show three facts that the server does not send today (see Evidence).

- **The projects of a host that is not connected.** The server saves the last project list it read from each saved host. While the host is not connected, `GET /hosts/projects` sends that list with the host's state. The state tells the cockpit that the list is not live, that its counts are unknown and that they are not in the elsewhere chip. The saved list survives a restart of the server. When the user removes the host, its saved list goes too. A missing or unreadable saved list gives an empty list and no error.
- **The start of every wait that needs the user.** Each task that needs the user carries the time its wait began, for a permission and a review too. The age in the Tower pill and the order of the **Need you** group (§4) use this time. The Needs you page uses it in place of the start or finish time of the task.
- **Times in the host signals.** For each project, the host signals carry the start of the longest wait and the time of the oldest unread failed result. The order of the **Need you** and **Unread results** groups needs them for a project on another host.

The times are optional fields. A remote host that does not send them still shows its projects and counts, and its projects sort last in their part of the group (§4).

## Plan

| Slice | Content | Needs first |
| --- | --- | --- |
| 1 | The server data of §11, then the shell: bar, edge line with glow and arrival note, project switch, Ground menu, the task list in threads, phone top bar and sheets. Pages unchanged, except the section lists of §5 and the branch in the thread header (§6). | This spec |
| 2 | [Tower](2026-12-25-tower-page.md): one focus column with the first decision open and the others one row each; answers as a list (§9); a small scope and two plain lines beside it; the calm state with a link back to the task the user opened last. One row and one frame for every card kind (`cards`). The page skeleton of §3 rule 3 on every station. | Slice 1 in use |
| 3 | Hangar (unread results first, read results as a list) and Intake (issues and pull requests, with a link to automations), with title-first rows. New task as a panel beside the page (`new-task`), so an issue stays in view while the user writes. Spec: [Hangar, Intake and the new-task panel](2026-12-27-hangar-intake-new-task.md). | Slice 1 |
| 4 | In flight: the task list and the scope together with no mode switch, linked by hover and selection; the lock panel for the selected task in place of the scope. Spec, with the results of the measurement: [In flight](2026-12-28-in-flight-page.md). | The measurement below, and the contract change of §10: the stage from two sources, the time of the last output and the last output line |
| 5 | Thread: a 288 px instrument column that fits beside the open task list and the 820 px reading column from 1,404 px, and a decision in its place when one waits, beside the conversation. Links in the decision open the evidence in the side pane, with the decision in the dock. Spec: [The thread](2026-12-28-thread-page.md). | Slice 1, and the stage of slice 4 for its first part |
| 6 | Phone: swipe between visible stations, including over rows. Archive from the row menu. | Phone shell and Hangar (slices 1 and 3) |

**The measurement before slice 4.** Render the scope rules of the mockup (`flight-30`) with the task lists of real projects at 5, 15, 30 and 60 tasks. Record how many dots collide and from what count the scope must cluster. The list beside the scope finds a named task, so the scope's job is the picture: what is quiet, what is stuck, how the work is spread. Slice 4 starts only with these numbers, with a `stage` on every step of every bundled workflow that has more than one step (§10), and with two counts from real tasks: how long after a change `diffStat` and the check state reach the task summary, and how many running tasks sent a `squawk_report` in their first ten minutes. If the first number is above about 30 s, the derived stage needs its facts pushed, not polled. The list half of the page needs the same new contract data and no measurement.

**Order inside slice 1.** One PR cannot carry it: about 73 test files name the parts that go. The work splits into seven parts by file set, so that parts can run in parallel:

| Part | Content | Needs first |
| --- | --- | --- |
| a | The server data of §11 | None |
| b | The bar model, the bar, the edge line and the arrival note, with the table of bare keys and the known-gap list below | None |
| c | The section lists inside `/settings`, `/git` and `/github`. The sidebar then keeps its task list on these pages. | None |
| d | The project switch panel and the Ground menu, and the two new rows of the command palette | a, b |
| e | The phone shell: top bar, tab bar and the two sheets. The drawer is no longer mounted. | b, d |
| f | The desktop switch: the shell mounts the bar, the edge line and the thread's task list, and stops mounting the rail, the sidebar and the breadcrumb. E2E files move to the new selectors. | a, b, c, d, e |
| g | The removal of the old code and stores (§8) | f |

Parts a, b and c run in parallel. The shipped shell does not mount the components of b and d before e and f. `main` is usable at shipped defaults after each part. Between e and f, the phone has the labels of §3 and the desktop has the labels of today.

**Structural checks.** Each check is a test that stays in the repository.

| Criterion | Check | Part |
| --- | --- | --- |
| Every navigation item, plugin items included, is exactly one of a station or a Ground row | A unit test over the core items and plugin items of both scopes and every `mobile` value | d |
| No source module or E2E file refers to a removed shell part | A unit test with a known-gap list of files. The list starts full in part b, only gets shorter, and is empty after part g. | b to g |
| Every bare key has one meaning | A unit test over the one table that holds the keys (§9) | b |
| No section is lost | A unit test that each registered section of `/settings` and `/git` is in its page list, and every filter of `/github` is a chip with no section list | c |

## Decisions

| # | Decision | Choice |
| --- | --- | --- |
| D1 | Direction | One bar with four ordered stations replaces the rail and the sidebar. The owner chose it on 2026-12-18. |
| D2 | Names | Aviation words for places; plain words for states, actions, things and machines (§3). The owner chose the place names on 2026-12-18 and sees them as a base for later vocabulary; D11 narrowed the rule to places on 2026-12-25. |
| D3 | The task list | The always-visible list is given up outside threads. Inside a thread a list with titles keeps one-click switching. A 56 px rack of marks and codes was drawn first and rejected: people know a task by its title, not by its code. It replaces D8 of the Needs you spec. |
| D4 | Routes | Labels change, routes do not. A renamed route would break saved links for no gain. The author's proposal. |
| D5 | The edge | One amber line on the left, a glow and a note when a decision arrives. Two edge tabs with rotated text were drawn first and rejected: one sat on a side that moved with the current station, both repeated a number the bar shows, and a wide band that stays for hours teaches the user to ignore it. A fixed glow on one side was rejected earlier: it says that something is wrong, not where. |
| D6 | Order of work | The shell first with pages unchanged except the section lists of §5 and the branch in the thread header, then Tower. The radar waits for a measurement and for data. |
| D7 | The fighter-cockpit look | Not built (see Out of scope). |
| D8 | Density | One primary zone for each screen; secondary facts are plain lines or sit behind a row, a hover or the lock. The owner asked for lower density without losing facts on 2026-12-18. |
| D9 | Phone | Slice 1 keeps the tab bar and replaces the drawer with two sheets. For slice 6 the owner chose the station over the row on 2026-12-28: one swipe has one meaning, and the menu keeps Archive. |
| D10 | The mockups and the code | Where a mockup shows a control the code does not have, the code wins: the first mockup set's `NOTES.md` lists these under "Where the brief and the code differ". A slice that wants such a control specifies it. |
| D11 | Ease of use first | The owner adopted the twelve refinements of the second mockup set on 2026-12-25, with two corrections: the Hangar count states one fact (§1), and the task list opens by default only where the reading column keeps 820 px with the facts (§6). The test for every screen: a person who has never seen the cockpit can say within five seconds what needs them and where to click. |
| D12 | One count for each station | The bar gives up the working count of other projects, the issue count, the last opened task, the branch and the healthy host. Each is one click away: the project switch, Intake, the palette, the thread header. |
| D13 | Open points of the second mockup set | Station glyphs are muted. The elsewhere chip counts tasks that need the user, not projects. The task list's open state is one stored choice. `J` and `K` are one rule (§9). The arrival note stays 6 s and offers no answer. The return link of slice 2 shows on calm Tower only. In flight lists the quietest task first; tasks with output in the last minute keep their order ([In flight](2026-12-28-in-flight-page.md) §4). The author's proposals. |
| D14 | Where a stage comes from | Facts first, the agent's report second (§10). The owner chose it on 2026-12-25. A stage set only by `squawk_report` was not chosen: reports come at milestones, so the stage goes stale between them; agents on different runners follow a prompt rule unevenly; and a report can contradict the facts. Facts alone were not chosen: they cannot see a settled plan or a local verification. |
| D15 | Data the server does not send | Slice 1 starts with server data (§11): the saved project list of a host that is not connected, and the start of every wait. Without them, the projects of an offline host vanish from the switch and the age of a permission or a review is wrong. The owner approved D15 to D22 on 2026-12-25. |
| D16 | Functions that only the sidebar has | Each gets one home in the new shell (§8). `sidebarMark` keeps its public name, so plugins do not change. |
| D17 | Escape and bare keys | Escape never loses text or unsaved settings, and always has a target: Tower when there is no earlier station (§5). Bare keys are off while a menu, panel or dialog is open, except on the page beside the new-task panel. `J` and `K` start in the thread's task list only, because slice 1 does not change the station pages (§9). |
| D18 | Which hosts the bar names | Only a host that is offline or degraded (table in §1). During a retry, it keeps the chip of the state before the try; the first connection and a paused host have none. |
| D19 | Counts of other projects | On **All projects** the elsewhere chip has only the unread results of other hosts, so no task is counted twice in the bar (changed on 2027-01-01, when Tower there got the decisions of all hosts). Waits and unread results have a group each (§4). The phone chip on a pushed screen counts tasks, as the elsewhere chip does (§7). |
| D20 | Where a section list goes | The width of the page decides, at about 900 px, not the width of the window (§5). The pickers of the phone serve narrow pages too. |
| D21 | The reading column | At 1440 px with the task list open, the reading column keeps 820 px beside the facts. Beside an open decision the text keeps 692 px ([Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px)). |
| D22 | Parts of slice 1 | Seven parts, the phone before the desktop and the removal last (Plan). Each stays small enough to review. The bar is not drawn in a dev build first: the unit tests cover it before it is mounted. |
| D23 | Manage hosts | The row stays and opens the guide: the hosts section of `docs/remote-access.md`, in a new tab. The owner chose it on 2026-12-25. |
| D24 | New task in the bar | Neutral, on the desktop and the phone: gold in the bar means only that a task needs the user. In flight and Hangar have no New task in their headers: the bar has the one button. Their empty states keep the primary button. The owner chose the neutral button on 2026-12-25 and one button for each page on 2026-12-30 (hearsay-tools/squawk#6279). |

## Case tables

### State restore cases

Slice 1 changes the trigger of a project switch (the panel in place of the rail), not the rule.

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Open the cockpit at `/` with no saved location | None | The boot project's Tower (`/needs-you`) |
| Choose a project in the panel that has a remembered page | That page, from `cez-project-locations` | That page; its station is underlined, or **Ground** is marked |
| Choose a second project, then the first again | Each project's own remembered page | Each project's page; the bar's counts are those of the chosen project |
| The remembered page is a task that no longer exists | The page is verified (`verify`) and dropped | The project's Tower |
| The remembered page belongs to a feature that is absent (no forge: Intake) | Dropped, as today | The project's Tower; the bar has no Intake |
| Choose a project on another host | That host's own saved location | A full page load into that host's cockpit |
| Open a thread with no stored task list choice, window 1,404 px or wider | None | The task list is open |
| Open a thread with no stored task list choice, window narrower than 1,404 px | None | The task list is closed; the header button opens it |
| Close the task list, then open another thread, another project or reload | The stored choice: closed | The task list is closed at every width |
| Open the task list in a narrow window, then reload | The stored choice: open | The task list is open at every width of the desktop shell |
| Start the server with a saved host offline | The last project list read from that host, from the server | The host's projects in the project switch with unknown counts; the host header shows the state |
| The host connects again | The saved list is replaced by the list the host sends | The live projects and counts |
| Start the server with no readable saved list for an offline host | None | The host header with its state and no projects; no error |
| Remove a saved host | Its saved project list is deleted | The host and its projects are gone |
| Press Escape on a Ground page opened from a station | None: the earlier station of this visit | That station |
| Press Escape on a Ground page opened by a direct link | None | Tower |
| A saved `cez-sidebar-width` or `cez-project-rail-expanded` value exists | Not read | The bar; no part has a stored width |

The station underline and the **Ground** mark derive from the route, and on a thread route from the state of its task: when the task changes state, the underline moves with it. No store holds the current station.

### Shell display cases

Behaviour at shipped defaults. Each row is one case a test of slice 1 covers.

| Case | The bar | The edge and the note |
| --- | --- | --- |
| A project route, no decision waits, nothing unread | Four stations; Tower and Hangar have no count; In flight has its number, or none at zero | No line |
| Decisions wait; the user is on In flight, Hangar, Intake, a thread or a Ground page | Tower has the amber pill with the count and the age | The line shows |
| Decisions wait; the user is on Tower | The same pill; Tower is underlined | No line; an arrival shows no glow and no note |
| An arrival while the user is not on Tower | The pill shows the new count | The glow plays once; the note shows for about 6 s with the newest decision; then the line |
| The count rises by two or more in one update | The pill shows the new count | One glow; one note, for the newest decision; the Tower count in the note gives the total |
| An arrival while a note shows | The pill shows the new count | The note changes to the newest decision and its 6 s start again; the glow starts again only if it has ended |
| The count falls, to zero or not | The pill shows the new count, or goes at zero | No glow, no note; at zero the line goes |
| The first load of the page with decisions waiting | The pill shows | The line shows with no glow and no note: nothing arrived while the user watched |
| The user changes the project or the scope | The counts of the new scope | The line follows the new scope; a different count after the change is not an arrival |
| An arrival with `prefers-reduced-motion` | The pill shows the new count | No glow; the line shows; the note shows |
| An arrival while the user types in a field | Unchanged | The glow and the note show; focus stays in the field |
| One task of another project has two decisions | The elsewhere chip shows 1; that project's own Tower pill shows 2 | Unchanged |
| A failed result is unread | Hangar shows the failed count, red, with the cross | No edge signal |
| No forge | Three stations, no gap; `4` does nothing | Unchanged |
| A plugin item with `mobile: 'tab'` | Not a station; it is in the Ground menu | Unchanged |
| A Ground page | **Ground** is marked; no station is underlined | As on a station other than Tower |
| The workspace scope; no other host needs the user or has an unread result | **All projects**; no elsewhere chip; no Intake | The line reads the workspace count |
| The workspace scope; two tasks on another connected host need the user, and one failed result there is unread | **All projects**; the Tower pill counts the decisions of both tasks; the elsewhere chip shows only the failed result; no Intake | The line reads the workspace count |
| A host is offline or degraded | The host chip shows between the stations and the search field | Unchanged |
| Every host is connected, on its first connection, or paused | No host chip | Unchanged |
| A host with an offline or degraded state is tried again | Its chip stays during `connecting` | Unchanged |
| A finished parent task has a live worker | In flight counts the parent | Unchanged |
| The window is narrower than the parts need, a host chip shows | The drop order of §1 runs to its end: search is an icon button, the word "elsewhere" and the age are gone, **Ground** and **New task** have no label; the host chip keeps its state dot and loses its name last | Unchanged |
| The window is 768 px wide in the fullest state | Every station name and every count shows; no horizontal overflow | Unchanged |
| Below 768 px, a list screen | The phone top bar and the tab bar with one count for each tab | No line, no glow, no note |
| Below 768 px, a pushed screen, one other task needs the user and has two decisions | The pushed bar shows the chip with the diamond and 1 | No line, no glow, no note |
| Below 768 px, the keyboard is open | No chip | No line, no glow, no note |
| The counts have not loaded yet | The stations show with no counts | No line; the first loaded count is not an arrival |

### Phone swipe cases

| Case | Result |
| --- | --- |
| Left from Tower, In flight or Hangar with GitHub | In flight, Hangar or Intake respectively, in the same project. Back returns to the previous station. |
| Right from Intake, Hangar or In flight | Hangar, In flight or Tower respectively |
| All projects, or a project without GitHub | Tower, In flight and Hangar only, in that scope |
| Right from Tower or left from the last station | Nothing moves or opens |
| Swipe over a read result | The station wins. Nothing is archived. The row menu still offers **Archive**. In one project and on **All projects**, **Undo** restores the task and its pin. |
| Short slow drag, browser cancel or second finger | The page returns to rest. No navigation. |
| Start within 24 px of either edge, in a field or in a horizontal scroller | No station swipe |
| Vertical first move | Scroll or pull to refresh, never a station swipe |
| Zoom, open keyboard, sheet, menu or dialog | No station swipe |
| Ground, a task, another pushed screen or a width of 768 px or more | No station swipe. The pushed screen keeps its edge gesture. |
| Reduced motion | The name shows and the swipe works without a slide |

### Panel, key and page cases

Behaviour at shipped defaults. Each row is one case a test of slice 1 covers.

| Case | Result |
| --- | --- |
| Three other projects: A waits for 5 minutes, B waits for 20 minutes, C has only an unread failed result from yesterday | **Need you** shows B, A; **Unread results** shows C |
| Two other projects have only an unread failed result | The project with the older failure is first |
| Two other projects wait; the host of one does not send the start of its wait | The project with a known start is first; the other follows |
| The Tools check finds no agent CLI, or not the default runner | The **Tools** row of the Ground menu has the warning dot |
| Escape on a Ground page while a field has focus | The page stays |
| Escape on a Ground page while settings are unsaved | The page and the unsaved values stay; one notice says why |
| Escape on a Ground page while a menu, panel or dialog is open | The overlay closes; the page stays |
| A bare key while a menu, panel or dialog is open | Nothing, except on the page beside the new-task panel |
| A digit, or `J` or `K` in a thread, while the page has unsaved input | The page and the unsaved values stay; one notice says why |
| `c` or ⌘N while the page has unsaved input | The panel opens and the unsaved values stay. Where New task opens its full page instead, the page stays and one notice says why |
| A digit in a thread with an attached image, no field in focus | The station opens; the image is there when the user comes back |
| `J` or `K` on a station page | Open a decision on Tower or a result on Hangar. Move focus on Intake. Select a task on In flight (move focus below 1,100 px). |
| A Ground page with sections, the page about 900 px wide or more | The section list is the first column; no picker |
| A Ground page with sections, the page narrower | The section picker; no first column |
| A thread at 1440 px, the task list open, the side pane closed | With facts, the reading column is 820 px. With facts or an open decision, the text is 692 px wide. |

### Stage cases

Behaviour of §10 at shipped defaults. Slice 4 implements these; nothing in slice 1 shows a stage. In every row the task is a one-step task whose status is not `review`, unless the row says otherwise.

| Case | Derived | Declared | Shown |
| --- | --- | --- | --- |
| A one-step task has started, no file changed, no report | Plan | None | Plan |
| The agent reports `stage: build` before the first file changes | Plan | Build, newer than any recorded change | Build |
| The first file changes after that report | Build | Build, older | Build |
| The agent reports `stage: verify`, no pull request yet | Build | Verify, newer | Verify |
| The task creates a pull request; checks are pending | Verify | Verify, older | Verify |
| Checks pass | Land | Verify, older | Land |
| Checks fail after they passed | Verify | Any older value | Verify |
| The agent reports `stage: build` after a failed check, to fix it | Verify | Build, newer | Build |
| The agent reports with no `stage` | Unchanged | The earlier declared stage stays, with its own time | The newer of the two, as before |
| The agent never reports | Any | None | The derived stage |
| A review task names a pull request as its subject and changes no file | Plan | None | Plan, until it reports another stage |
| The task's `diffStat` becomes `repointed` after a report | None, newer | A value, older | No stage |
| The agent reports a stage after the `diffStat` became `repointed` | None, older | A value, newer | The declared stage |
| A multi-step workflow, the current step has a `stage` | That stage; a step change that gives another stage is recorded | Any | The newer of the two |
| A multi-step workflow moves from a step with a `stage` to a step with no `stage` | None; the step change is recorded | None, or a value from an earlier step | No stage |
| A multi-step workflow moves between two steps with no `stage` | None, unchanged: nothing is recorded | None, or a value from an earlier report | The declared stage, else no stage |
| The agent reports a stage in a step with no `stage` | None, older | A value, newer | The declared stage |
| A task created two pull requests; one has passed checks, one has failed checks | Verify | Any | The newer of the two |
| A task created two pull requests; one is merged, one has passed checks | Land | Any | The newer of the two |
| A task is holding or needs the user | Unchanged: a wait is a state, not a stage | Unchanged | The stage it had |
| A task record written before slice 4 | From its facts; the time of the last change is unknown and counts as older than any report | None | The derived stage |
| The agent changes a file, then reports `stage: verify` in the same turn | Build, recorded before the report is stored | Verify, newer | Verify |
| The agent reports `stage: verify`, then reverts its only changed file | Plan, newer | Verify, older | Plan |
| Checks go from pending to failed | Verify, unchanged: nothing is recorded | Build, from a report newer than the last recorded change | Build |
| The status is `review` and the checks of every created pull request passed | Verify: the `review` status wins over passed checks | Any | The newer of the two |
| The status leaves `review` and the checks of every created pull request passed | Land; the status change is recorded | Any older value | Land |
| The summary has not loaded the check state of a created pull request | Verify, by the table of §10 | Any | The newer of the two |
| A created pull request has no checks at all | Land: nothing is pending | Any | The newer of the two |

### Removed rule text

| Paragraph | Disposition |
| --- | --- |
| [Needs you spec](2026-12-15-needs-you-page.md) §1: "Aviation words appear only where they cannot be misread: the page's empty state (§4)." | Dropped because the owner chose aviation names for places on 2026-12-18. §3 of this spec is the rule now. "State labels stay plain" is kept there and here (§3 rule 1). |
| Needs you spec D1: an aviation label for the page was not chosen. | Dropped because of D2. The route name stays (D4). |
| Needs you spec D8: the preferred rule for which rows the sidebar shows. | Dropped because the sidebar is removed (D3). The thread's task list takes its groups and order from today's list. |
| Needs you spec D9: aviation words in copy that cannot be misread. | Moved to §3 of this spec. |
| This spec before 2026-12-25, §1: the elsewhere pills (`+N` projects and three counts), the key hints, the branch and the host in the bar. | Dropped because of D11 and D12. The elsewhere chip and the host chip of §1 replace them. |
| This spec before 2026-12-25, §1: the lock chip and its per-project record of the last opened task. | Dropped from slice 1 because of D11. The record returns in slice 2 for the return link on calm Tower; that slice specifies it and its restore cases. |
| This spec before 2026-12-25, §2: the edge cue as two buttons, Needs you on the left and Failed on the side of Hangar. | Dropped because of D5. §2 is the rule now. |
| This spec before 2026-12-25, §3: the words Strip and Lock in use after slice 1, and the reserved words Apron, Departures, Arrivals and Autopilot. | Dropped because of D2 and D11. Lock stays as a word for slice 4. |
| This spec before 2026-12-25, §5: the 44 px Ground row with a link back and the Ground pages as tabs. | Dropped because of D11: it was a third navigation level and repeated the stations. |
| This spec before 2026-12-25, §6: the 56 px strip rack and its widened state. | Dropped because of D3. The task list of §6 replaces it. |
| This spec at hearsay-tools/squawk#5907, §1: on **All projects** the elsewhere chip is absent. | Dropped because of D19. It counts other hosts there. |
| This spec at hearsay-tools/squawk#5907, §5: each page always draws its section list as its first column, and this is the one page change of slice 1. | Dropped because of D20 and D16. The page width decides, and the thread header gets the branch. |
| This spec at hearsay-tools/squawk#5907, §6: the 288 px side column fits beside the task list and the reading column in slice 1. | Moved to slice 5 because of D21. The 1,404 px default stays. |
| This spec at hearsay-tools/squawk#5907, §9: `J` and `K` move in the rows of a station page, from slice 1. | Moved to the slices that change the station pages because of D17. |
| This spec at hearsay-tools/squawk#5907, §9: Escape is active while the user types in a field. | Kept for an open menu, panel or dialog. Dropped for leaving a Ground page because of D17. |
| This spec at hearsay-tools/squawk#5907, Plan: four parts, with the bar drawn above the breadcrumb in a dev build only. | Dropped because of D22. The seven parts of the Plan replace them. |
| This spec before 2027-01-01, §1, §4 and D19: on **All projects** the elsewhere chip counts the tasks of other hosts that need the user, and the **All projects** row counts one server. | Dropped because Tower on All projects lists the decisions of all connected hosts (hearsay-tools/squawk#6323). |
| This spec before slice 6, Out of scope: "Swipe between stations on the phone (slice 6). A horizontal swipe on a finished row archives it today. The two gestures need one rule before either changes." | Moved into §7. D9 supplies the rule that Plan row 6 was waiting for. |
| This spec before slice 6, §7: "Row swipes do not change." | Dropped because of D9. On a phone the swipe changes stations even over a row. The desktop thread list keeps its swipe. |
| [Hangar spec](2026-12-27-hangar-intake-new-task.md), Out of scope: "Swipe gestures on a phone. They stay as they are." | Kept for slice 3 only. Slice 6 replaces the phone rule in §7 of this spec. |
| [Mobile guide](../../docs/mobile.md), Gestures: a left swipe on a read result shows Archive and a long swipe archives it. | Dropped for both project and All projects lists because of D9. The row menu keeps **Archive**. In one project and on **All projects**, **Undo** restores the task and its pin. |
| This spec before hearsay-tools/squawk#6279, §4: "Choosing a project under its host goes to `projectSwitchTarget`, as the rail does." | Kept in §4 for a page that is not a station. Dropped for a station because the switch now keeps the station (`stationPathIn`): the bar has the only project picker of In flight and Hangar. |
| This spec before hearsay-tools/squawk#6279, §4: a project on another host "opens its Tower". | Kept in §4 for a page that is not a station. Dropped for a station because the switch keeps the station on each host. The full page load stays. |
| This spec before hearsay-tools/squawk#6279, D24: "The primary button elsewhere does not change." | Dropped because the owner chose one **New task** button for each page on 2026-12-30. D24 is the rule now: the headers of In flight and Hangar have no button, and their empty states keep the primary button. |
| This spec before hearsay-tools/squawk#6301, rule 5: "The squawk code is secondary text." | Dropped because the owner chose one place for the code on each width on 2026-12-31. Rule 5 names the places. |
| This spec before hearsay-tools/squawk#6301, rule 5: in Tower only, the code stands before the title when non-archived root tasks in the same project have matching titles. | Dropped because each row now shows its code in a place that a long title cannot clip. |
