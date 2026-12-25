# Four stations: one bar in place of the project rail and the sidebar
Status: draft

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
- **The pages in slice 1.** Slice 1 changes the shell around the pages. Needs you, Working, Finished, GitHub, the thread and every Ground page keep their layout and code, with one exception: `/settings`, `/git` and `/github` draw the section list that the sidebar drew for them (§5). The page changes of the second mockup set (the Tower focus column, the In flight list beside the scope, the title-first rows on station pages) belong to slices 2 to 4.
- **The radar with stages (slice 4).** `RunSummary` carries no stage and no time of last output (see Evidence). The radar's two axes need new contract data and a measurement first.
- **Swipe between stations on the phone (slice 6).** A horizontal swipe on a finished row archives it today. The two gestures need one rule before either changes.
- **A fighter-cockpit look.** No head-up overlay, gauges or bezels. Both concept rounds rejected them: they cost space and contrast and compete with the thread text.
- **New card kinds, new task states, new plugin places.** Plugin navigation items keep their contract (`scope`, `order`, `mobile`).

## Done when

For slice 1:

- **Outcome:** At 768 px and wider, the cockpit shows one 48 px bar and no project rail, sidebar or breadcrumb header. The bar holds the project switch with the elsewhere chip, the four stations with one count each at most, the search field, **New task** and the **Ground** menu. A station page is as wide as the window. A thread has a 248 px task list with titles that the user can close; closed, the thread is as wide as the window. A 4 px amber line on the left edge shows while tasks need the user and the user is not on Tower.
- **Proof:** Browser E2E with screenshots at 1440 × 900 and 390 × 844, light and dark: a project with three decisions and one unread failure; a project with none; the project switch open with two hosts, one offline; the Ground menu open with one plugin item of each scope. One E2E measures `main.clientWidth === window.innerWidth` on a station page at 1440 px. One E2E checks at 900 px, in the fullest state, that the bar has no horizontal overflow and shows every station and count. Unit tests for the bar model, the edge-line rule and the project-switch model.
- **Failure:** A station whose feature is absent is not in the bar: without a forge the bar has three stations and no gap. A project on an offline host stays in the project switch with unknown counts and is not counted in the elsewhere chip.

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
- **Concept measurements:** the mockup bar is 48 px and a station page is 1440 px wide at 1440 px (`docs/mockups/cockpit-concepts/fable/NOTES.md`). The phone gains no width.
- **Measurements of the second mockup set** (`docs/mockups/cockpit-concepts/fable-easy/NOTES.md`, its `bar` screen):
  - The first bar design, with the lock chip, the host and three pill groups, needs 1,231 px in its fullest state after its own drop order. It clips at 900 px.
  - The bar of §1 needs 1,397 px with every part at full size and fits at 900 px with the drop order of §1.
  - In a thread at 1440 px, the 248 px task list, the 820 px reading column and the 288 px instruments fit. At 1280 px the list and the instruments leave about 696 px for the reading column.
- **A key conflict in the first design:** its Tower screen answers a question with `1` and `2`, and its bar switches stations with `1` to `4`. §9 removes the conflict.

## Design

### 1. The bar

One row, 48 px, at 768 px and wider. From the left:

| Part | Shows | Source |
| --- | --- | --- |
| Project switch | Initials mark and project name. Opens the panel of §4. | `SidebarProjectHeader` data |
| Elsewhere chip | Part of the project switch. The diamond and the number of tasks that need the user in every other project and connected host, the cross and the count of their unread failed results, then the word "elsewhere". A count of zero is not drawn. The chip is absent when both are zero. Opens the panel of §4. | `scopedSignal(…, 'drawer')`: `needsYou` and the unread failed count |
| Stations | Tower, In flight, Hangar, Intake. Each has its state glyph, its name and one count at most (table below). | The four core items, chosen by `id`: `needs-you`, `working`, `finished`, `github`; counts from `navCounts` |
| Host chip | The state and name of a host that is offline or degraded. Absent while every host is healthy. Opens the panel of §4 at the hosts. | `rail-hosts` data |
| Search | A field, 280 px: "Find a task or page" and the ⌘K hint. A click or ⌘K opens the command palette. | `openCommandPalette()` |
| New task | Link to `/new` (⌘N, `c`). | as today |
| Ground | Opens the menu of §5. | `visibleNavItems`, `workspaceNavItems` |

Station counts:

| Station | Glyph | Count |
| --- | --- | --- |
| Tower | Diamond | An amber pill with the diamond, the number of decisions (`navCounts`, as the Needs you item counts today) and the age of the oldest ("3 · 14m"). Absent at zero. |
| In flight | Filled dot | A plain muted number of running and holding tasks, with no pill. It is a fact, not an alert. Absent at zero. |
| Hangar | Check | While a failed result is unread: the number of unread failed results, red, with the cross. Else the number of unread finished results, green, with the check. Absent at zero. |
| Intake | The forge mark | None. |

- The glyph before a station name is the glyph task rows use for that state, drawn muted. The only colour in the bar is a count that asks for something.
- The Tower pill counts decisions and the elsewhere chip counts tasks, because those are the numbers the code has: `navCounts` counts decision rows of one project, and `ProjectSignal.needsYou` counts tasks. One task with two decisions is 2 on its own Tower and 1 in the chip of another project. The words for assistive technology and the project switch rows name the unit, so the two numbers are never read as one.
- The Hangar count and its glyph state one fact. A red cross beside the sum of failed and finished results would read as that many failures, so `withCount`'s sum is not used here.
- The station order is fixed and is the order of work: decide, watch, review, take new work. A station is a link; the current station has an underline and `aria-current="page"`.
- A station whose item is absent (no forge: Intake) is not drawn. The others keep their order.
- The stations are these four core items and no others. A plugin item is never a station on the desktop, whatever its `mobile` value: it is in the Ground menu (§5). Its `mobile` value keeps its meaning on the phone (§7).
- The bar names every count for assistive technology in words: "3 decisions wait, the oldest for 14 minutes", "1 failed result unread", "2 tasks in other projects need you".
- Each station's tooltip gives its plain name and its key (§9). The bar draws no key hints.
- The bar does not show the branch, a healthy host or the last opened task. The branch is in the project switch panel and in the thread header.
- In the workspace scope the project switch reads **All projects**, the elsewhere chip is absent, and the stations link to `/needs-you`, `/working` and `/finished` without a project prefix. Intake is absent there, as GitHub is today.
- The bar never wraps and never scrolls. Below the width at which the parts fit, it gives up width in this order: the search field shrinks to 150 px; the search field becomes an icon button; the word "elsewhere" and the age in the Tower pill go; **Ground** loses its label; **New task** loses its label; a host chip loses its name and keeps its state dot. Every station name and every count stays at 768 px.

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
5. **The title leads.** A row that stands for a task starts with the state glyph and the title. The squawk code is secondary text. Issue and pull request numbers stay in front of their titles.
6. **A new word needs a row** in the table below, added by the spec that introduces it, and a reason why the plain word does not serve.

Words in use after slice 1:

| Word | Plain meaning | Product concept |
| --- | --- | --- |
| Tower | Where you answer what tasks ask | The Needs you page |
| In flight | Tasks that work or wait now | The Working page: running and holding tasks |
| Hangar | Finished tasks | The Finished page and the archive |
| Intake | Where tasks come from | The GitHub page: issues and pull requests |
| Ground | Everything that is not a task | Git, Skills, Workflows, Tools, Settings, plugin pages |
| Squawk code | The short id of a task | The existing code, such as `@7616` |

Words for later slices: **Scope** (the radar) and **Lock** (the task selected on In flight, slice 4). No other word is reserved. The first mockup set's `vocabulary` screen lists candidates, among them flight plan, clearance, checklist, crew and logbook; a later spec may adopt one under rule 6.

### 4. The project switch

A panel under the project switch, 600 px wide, opened by a click or `P`. It takes over what the rail does.

- A search field filters projects and hosts. It has focus when the panel opens.
- The first group is **Need you**: the other projects with a task that needs the user or an unread failed result; the project whose task has waited longest is first. A row in this group names its host in its second line.
- The other projects follow, grouped by host. "This server" is first, then saved hosts in their order. A host header shows its state.
- **All projects** is the last row. It is the workspace scope and shows the summed counts.
- A project row shows the initials mark, the name, the branch, one state fact and the counts of §1's elsewhere chip for that project. The current project is marked.
- A project on an offline host stays in the list with unknown counts.
- Choosing a project goes to `projectSwitchTarget`, as the rail does. A project on another host is a full page load, as today.
- Reorder by drag stays for the host groups, with the same store and the same keyboard support. The **Need you** group has its own order and no drag.
- **Add project** and **Manage hosts** are at the bottom. Add project opens the same three choices.
- The panel closes on Escape, on a choice and on a click outside. Focus returns to the switch.

### 5. The Ground menu and Ground pages

- The menu lists, in two groups, every navigation item that is not a station: the project group (Git, Skills, Workflows, Settings and project-scope plugin items) and the workspace group (Tools, Global settings and workspace-scope plugin items). Each group keeps the `order` sort. The current page is marked.
- A third group holds the theme toggle and the version chip from the sidebar footer.
- A Ground page is the bar and the page, with no shell row between them. The **Ground** button is marked as current and no station is underlined. The Ground menu moves between Ground pages. A station click leaves; Escape goes to the station the user came from.
- `/settings`, `/git` and `/github` lose the sidebar section list. Each page draws its own section list as its first column, with the same items and links. This is the one page change slice 1 makes.
- The command palette gains rows for Tools and Global settings, so it reaches every Ground page.

### 6. Threads

- A thread keeps its header and tabs. The breadcrumb's facts move: the task title is in the thread header already; the branch is in the thread header and in the project switch panel.
- **The task list** is a 248 px column on the left of every thread. It lists the project's tasks in the groups and order of today's sidebar list (Needs you, Working, Finished with unread results first; no Archived). A row has the state glyph, the title on one line, one muted fact (the wait word, or the time since the task started or finished) and the squawk code as secondary text. A click opens that task. The row of the open task is marked.
- A button in the thread header and `[` open and close the list. Closed, it takes no width. The choice is stored for the browser, not for each project.
- With no stored choice, the list is open when the window is at least 1,404 px wide and closed below. That is the width at which the list, the 820 px reading column and the 288 px side column of the thread fit with their gutters (248 + 24 + 820 + 24 + 288).
- `J` and `K` open the next and the previous task of the list (§9).
- The list is the answer to the largest cost of this change: outside a thread no task list is always in view. See D3.

### 7. The phone

Below 768 px in slice 1:

- The top bar holds the project switch with the elsewhere chip (without the word), search and **New task**. The project switch opens the panel of §4 as a sheet.
- The tab bar keeps its items and order, with the labels of §3 and the counts of §1: one count at most for each tab. At most five `mobile: 'tab'` items, as `phoneItems` picks them today: core items take slots before plugin items, and the chosen items show in the merged `order`. A plugin item with `mobile: 'tab'` keeps its tab while a slot is free; one that gets no slot is in the Ground sheet. The More button becomes **Ground** and opens the menu of §5 as a sheet, without the items that have a tab.
- The drawer and its left-edge swipe are removed. On a pushed screen the left-edge swipe still goes back.
- The edge line, the glow and the arrival note are not drawn on the phone. On a list screen the tab bar shows the counts.
- On a pushed screen the tab bar is hidden (`showTabBar`, `packages/web/src/lib/app-shell-route.ts:59`). There the pushed bar shows a chip with the diamond icon and the count when other tasks of the project need the user; a tap goes to Tower. The chip does not count the task on the screen.
- While the keyboard is open, no chip shows, as today: the user is writing.
- Row swipes do not change.

### 8. What slice 1 removes

`project-rail*.tsx`, the desktop sidebar as a shell part, the breadcrumb header, the mobile drawer, the sidebar width and rail expansion stores (`cez-sidebar-width`, `cez-project-rail-expanded`) and the per-project sidebar group folds (`cez-sidebar-collapsed`, `cez-sidebar-sections-collapsed`). The browser keys are left in place unread; nothing migrates them. The sidebar's task list rows are reused by the thread's task list (§6).

### 9. Keys

One key has one meaning on every page.

| Key | Does |
| --- | --- |
| `1` to `4` | Go to the station at that place in the bar. No page uses a digit for anything else. |
| `J`, `K` | The next and the previous item of the list at hand: the task list in a thread, the rows of a station page. |
| `↑`, `↓`, `Enter` | Move in a list of choices and choose: the answers of a decision, the rows of a menu or a panel. |
| `[` | Open or close the task list in a thread. |
| `P` | Open the project switch. |
| ⌘K | Open the command palette. |
| ⌘N, `c` | New task. |
| Escape | Close the open panel; on a Ground page, go to the station the user came from. |

No key is active while the user types in a field, except Escape and the ⌘ keys.

### 10. Stages (for slice 4)

In flight shows a stage for each task: **Plan**, **Build**, **Verify** or **Deliver**. No field holds a stage today (see Evidence). Slice 4 gets it from two sources. Facts decide first; the agent's report fills what facts cannot see. This section fixes the rule; the spec of slice 4 fixes the contract fields.

**Source 1: derived from facts.** A pure function over the task summary, the same for every runner, with no prompt.

| Stage | A one-step task is in it when | Fact |
| --- | --- | --- |
| Plan | It has no changed file and no pull request | `diffStat` absent or `files` 0; no `pullRequests` entry with `source: 'created'` |
| Build | It has changed files and no pull request it created | `diffStat.files` above 0 |
| Verify | At least one pull request it created has checks that are pending, failed or not known yet; or its status is `review` | `pullRequests`; the check state is a new summary fact |
| Deliver | It created a pull request, the checks of every pull request it created passed, and its status is not `review` | the same new fact |

- The rows are read from the bottom: the last row that matches gives the stage. A pull request with no checks at all counts as passed.
- A task can create several pull requests. One of them with checks not passed keeps the task in Verify. A merged pull request counts as passed. A pull request closed without a merge is left out.
- A pull request the task only declared as its subject (`source: 'declared'`) is not a stage fact: a review task names a pull request and builds nothing.
- A multi-step workflow does not use the table. Each step of its definition names its stage in a new optional `stage` field, and the task's stage is that of `currentStepId`. A step with no `stage` gives the task no stage.
- A task whose `diffStat` is `repointed` has no derived stage: its numbers describe another branch.

**Source 2: declared by the agent.** `squawk_report` gains an optional `stage` with the same four values. It covers what facts cannot see: the plan is settled before the first file changes; the agent verifies before a pull request exists. A report without `stage` declares nothing and clears nothing.

**The join.** Squawk records the time at which the derived stage last changed its value. Any cause counts: the first changed file, the last changed file reverted, a created pull request, a change of check state, a change of status, a step change. A fact that changes while the derived stage stays the same records nothing. No stage is a value too: a change to it or from it is recorded. The declared stage shows while its report is newer than that time. After a newer change the derived stage shows, also when that is no stage. A declared stage is never checked against the facts: the newer source wins, in both directions, so an agent can move a task back from Verify to Build.

**The clock.** Both times are the times Squawk stores the value, on one clock. The changed-file fact is read at the end of a turn today, so a file changed before a report would get a later time than that report and hide it. Slice 4 closes this: when a report with a `stage` arrives, Squawk first reads the facts again and records a change of the derived stage, and then stores the report. A change the agent made before its report is thus never recorded after it.

**No stage.** A task is drawn without a stage when it has no derived and no declared stage, or when its derived stage became empty after its last report: an empty stage bar in the list and the no-stage wedge on the scope. That state is correct, not an error.

**The other two fields need no agent.** The time of the last output and the last output line come from the event stream the run already writes.

## Plan

| Slice | Content | Needs first |
| --- | --- | --- |
| 1 | The shell: bar, edge line with glow and arrival note, project switch, Ground menu, the task list in threads, phone top bar and sheets. Pages unchanged, except the section lists of §5. | This spec |
| 2 | Tower: one focus column with the first decision open and the others one row each; answers as a list (§9); a small scope and two plain lines beside it; the calm state with a link back to the task the user opened last. One row and one frame for every card kind (`cards`). The page skeleton of §3 rule 3 on every station. | Slice 1 in use |
| 3 | Hangar (unread results first, read results as a list) and Intake (issues, pull requests, automations as sources), with title-first rows. New task as a panel over the station (`new-task`), so an issue stays in view while the user writes. | Slice 1 |
| 4 | In flight: the task list and the scope together with no mode switch, linked by hover and selection; the lock panel for the selected task under the scope. | The measurement below, and the contract change of §10: the stage from two sources, the time of the last output and the last output line |
| 5 | Thread: an instrument column, and a decision card beside the evidence it refers to. | Slice 1 |
| 6 | Phone: swipe between stations. | One rule for row swipes and station swipes |

**The measurement before slice 4.** Render the scope rules of the mockup (`flight-30`) with the task lists of real projects at 5, 15, 30 and 60 tasks. Record how many dots collide and from what count the scope must cluster. The list beside the scope finds a named task, so the scope's job is the picture: what is quiet, what is stuck, how the work is spread. Slice 4 starts only with these numbers, with a `stage` on every step of every bundled workflow (§10), and with two counts from real tasks: how long after a change `diffStat` and the check state reach the task summary, and how many running tasks sent a `squawk_report` in their first ten minutes. If the first number is above about 30 s, the derived stage needs its facts pushed, not polled. The list half of the page needs the same new contract data and no measurement.

**Order inside slice 1.** One PR cannot carry it: about 73 test files name the parts that go. The work splits by file set so that parts can run in parallel:

1. The bar model and the bar, behind the current shell (drawn above the breadcrumb in a dev build only), with its unit tests.
2. The project switch panel and the Ground menu, with their unit tests.
3. Section lists inside `/settings`, `/git` and `/github`.
4. The switch: the shell draws the bar, the thread's task list and the edge line; the rail, sidebar, breadcrumb and drawer go; E2E files move to the new selectors. `main` is usable at shipped defaults after each of 1 to 3, and after 4 as a whole.

## Decisions

| # | Decision | Choice |
| --- | --- | --- |
| D1 | Direction | One bar with four ordered stations replaces the rail and the sidebar. The owner chose it on 2026-12-18. |
| D2 | Names | Aviation words for places; plain words for states, actions, things and machines (§3). The owner chose the place names on 2026-12-18 and sees them as a base for later vocabulary; D11 narrowed the rule to places on 2026-12-25. |
| D3 | The task list | The always-visible list is given up outside threads. Inside a thread a list with titles keeps one-click switching. A 56 px rack of marks and codes was drawn first and rejected: people know a task by its title, not by its code. It replaces D8 of the Needs you spec. |
| D4 | Routes | Labels change, routes do not. A renamed route would break saved links for no gain. The author's proposal. |
| D5 | The edge | One amber line on the left, a glow and a note when a decision arrives. Two edge tabs with rotated text were drawn first and rejected: one sat on a side that moved with the current station, both repeated a number the bar shows, and a wide band that stays for hours teaches the user to ignore it. A fixed glow on one side was rejected earlier: it says that something is wrong, not where. |
| D6 | Order of work | The shell first with pages unchanged except the section lists of §5, then Tower. The radar waits for a measurement and for data. |
| D7 | The fighter-cockpit look | Not built (see Out of scope). |
| D8 | Density | One primary zone for each screen; secondary facts are plain lines or sit behind a row, a hover or the lock. The owner asked for lower density without losing facts on 2026-12-18. |
| D9 | Phone | Slice 1 keeps the tab bar and replaces the drawer with two sheets. Swipe between stations waits for slice 6. The author's proposal. |
| D10 | The mockups and the code | Where a mockup shows a control the code does not have, the code wins: the first mockup set's `NOTES.md` lists these under "Where the brief and the code differ". A slice that wants such a control specifies it. |
| D11 | Ease of use first | The owner adopted the twelve refinements of the second mockup set on 2026-12-25, with two corrections: the Hangar count states one fact (§1), and the task list opens by default only where the reading column keeps 820 px (§6). The test for every screen: a person who has never seen the cockpit can say within five seconds what needs them and where to click. |
| D12 | One count for each station | The bar gives up the working count of other projects, the issue count, the last opened task, the branch and the healthy host. Each is one click away: the project switch, Intake, the palette, the thread header. |
| D13 | Open points of the second mockup set | Station glyphs are muted. The elsewhere chip counts tasks that need the user, not projects. The task list's open state is one stored choice. `J` and `K` are one rule (§9). The arrival note stays 6 s and offers no answer. The return link of slice 2 shows on calm Tower only. In flight lists the quietest task first. The author's proposals. |
| D14 | Where a stage comes from | Facts first, the agent's report second (§10). The owner chose it on 2026-12-25. A stage set only by `squawk_report` was not chosen: reports come at milestones, so the stage goes stale between them; agents on different runners follow a prompt rule unevenly; and a report can contradict the facts. Facts alone were not chosen: they cannot see a settled plan or a local verification. |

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
| The workspace scope | **All projects**; no elsewhere chip; no Intake | The line reads the workspace count |
| A host is offline or degraded | The host chip shows between the stations and the search field | Unchanged |
| Every host is healthy | No host chip | Unchanged |
| The window is narrower than the parts need, a host chip shows | The drop order of §1 runs to its end: search is an icon button, the word "elsewhere" and the age are gone, **Ground** and **New task** have no label; the host chip keeps its state dot and loses its name last | Unchanged |
| The window is 768 px wide in the fullest state | Every station name and every count shows; no horizontal overflow | Unchanged |
| Below 768 px, a list screen | The phone top bar and the tab bar with one count for each tab | No line, no glow, no note |
| Below 768 px, a pushed screen, other tasks need the user | The pushed bar shows the chip with the diamond and the count | No line, no glow, no note |
| Below 768 px, the keyboard is open | No chip | No line, no glow, no note |
| The counts have not loaded yet | The stations show with no counts | No line; the first loaded count is not an arrival |

### Stage cases

Behaviour of §10 at shipped defaults. Slice 4 implements these; nothing in slice 1 shows a stage. In every row the task is a one-step task whose status is not `review`, unless the row says otherwise.

| Case | Derived | Declared | Shown |
| --- | --- | --- | --- |
| A one-step task has started, no file changed, no report | Plan | None | Plan |
| The agent reports `stage: build` before the first file changes | Plan | Build, newer than any recorded change | Build |
| The first file changes after that report | Build | Build, older | Build |
| The agent reports `stage: verify`, no pull request yet | Build | Verify, newer | Verify |
| The task creates a pull request; checks are pending | Verify | Verify, older | Verify |
| Checks pass | Deliver | Verify, older | Deliver |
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
| A task created two pull requests; one is merged, one has passed checks | Deliver | Any | The newer of the two |
| A task is holding or needs the user | Unchanged: a wait is a state, not a stage | Unchanged | The stage it had |
| A task record written before slice 4 | From its facts; the time of the last change is unknown and counts as older than any report | None | The derived stage |
| The agent changes a file, then reports `stage: verify` in the same turn | Build, recorded before the report is stored | Verify, newer | Verify |
| The agent reports `stage: verify`, then reverts its only changed file | Plan, newer | Verify, older | Plan |
| Checks go from pending to failed | Verify, unchanged: nothing is recorded | Build, from a report newer than the last recorded change | Build |
| The status is `review` and the checks of every created pull request passed | Verify: the `review` status wins over passed checks | Any | The newer of the two |
| The status leaves `review` and the checks of every created pull request passed | Deliver; the status change is recorded | Any older value | Deliver |
| The summary has not loaded the check state of a created pull request | Verify, by the table of §10 | Any | The newer of the two |
| A created pull request has no checks at all | Deliver: nothing is pending | Any | The newer of the two |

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
