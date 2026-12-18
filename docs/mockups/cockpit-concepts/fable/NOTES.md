# Cockpit concept "four stations" (fable)

Open `index.html`. The **Concept** control at the bottom right reaches every screen on every page and flips the theme.
Keys `1`–`4` and `←` `→` switch stations, `N` opens the new-task panel, `G` the page map, `P` the project switch.
A URL selects a screen directly: `<page>.html?theme=light&shot=1#<id>`, for example `thread.html?theme=light&shot=1#cards`
(`shot=1` hides the Concept control). A screen id on the wrong page redirects to its page.
The mockup is static and opens from `file://` with no server and no network. All content is invented.

Files: five pages (`index.html`, `thread.html`, `ground.html`, `reference.html`, `phone.html`) share `concept.css` and
`concept.js`. `concept.js` also holds the bar, the edge cues, the Concept control and the icons, so every page uses one copy.

## The concept in five sentences

1. One 48 px bar replaces the project rail, the sidebar and the breadcrumb header, so every screen has the full window width.
2. The bar holds four stations in a fixed left-to-right order: **Tower** (needs you, plus the project overview), **In flight** (working and holding), **Hangar** (finished and failed) and **Intake** (GitHub issues and pull requests).
3. The screen edge points at the station that holds something for you: the left edge is amber when tasks need you, because Tower is the leftmost station, and the edge toward Hangar is red when a failed result is unread.
4. In flight is a radar scope that carries two facts per task (angle = stage, distance from the centre = time since the last output, dashed outer orbit = holding), and a **lock** on one blip shows its live output, workers, branch and pull request and lets you steer it without opening the thread.
5. All other pages are **Ground** pages behind one menu, the project switch holds projects, hosts and the all-projects scope, and on the phone the four stations sit side by side and a swipe moves between them.

## Screens

| Id | Page | Shows |
| --- | --- | --- |
| `tower-alert` | `index.html` | Tower when tasks need you: the first call open with its answers, the other calls one row each, a small scope, five summary lines. |
| `tower-calm` | `index.html` | Tower when nothing needs you: the scope, likely next calls, issues ready to launch. |
| `flight` | `index.html` | In flight: scope and the lock card. The strip list is behind the **Scope / Strips** switch. |
| `flight-30` | `index.html` | In flight with 30 tasks: clusters, few labels, the NO STAGES wedge, a short list in place of the lock card. |
| `hangar` | `index.html` | Hangar: unread results (Apron) first, one open in place, read results as a quiet list. |
| `intake` | `index.html` | Intake: Departures (issues, with Launch), Arrivals (pull requests), Autopilot (one line). |
| `thread` | `thread.html` | A task thread over its station: 56 px strip rack, thread column, 288 px instruments. |
| `thread-call` | `thread.html` | A thread whose task needs you: the question card sits beside the thread and marks the blocks it refers to. |
| `switch` | `index.html` | Project switch: projects by host with counts, the All projects scope, an offline host. |
| `map` | `ground.html` | Where every page goes: stations, bar, Ground, and the Ground menu as it opens. |
| `settings` | `ground.html` | A Ground page: the Ground tab row, the real Settings section list, **Agent defaults** in full, the save bar. |
| `new-task` | `index.html` | The composer as a panel over the station, opened from the bar, with every real control. |
| `new-task-issue` | `index.html` | The same panel opened from an Intake issue: prompt and skill prefilled from the link, never started by itself. |
| `cards` | `thread.html` | The card family on one sheet: collapsed rows as on Tower (left) and ten open cards (right). |
| `cards-thread` | `thread.html` | Cards beside the thread: the first required card open, the others one row each, with tabs. |
| `palette` | `index.html` | Command palette: tasks in this and other projects, actions, pages. |
| `empty` | `index.html` | A project with no tasks and no GitHub connection: composer first, empty scope, three stations. |
| `vocabulary` | `reference.html` | Words in use now, and candidate words for later with a verdict each. |
| `slice-1` | `reference.html` | First build slice: the current Needs you page, unchanged, under the new bar. |
| `slice-1-thread` | `reference.html` | The second view of the slice: the current thread page, unchanged, under the new bar. |
| `phone-tower`, `phone-flight`, `phone-flight-30` | `phone.html` | The stations on a phone. A swipe or the tab bar moves between them. |
| `phone-thread`, `phone-thread-call` | `phone.html` | A thread on a phone, and the question as a bottom sheet over the marked blocks. |
| `phone-settings` | `phone.html` | Settings on a phone: section picker, stacked fields, save bar. |
| `phone-new-task` | `phone.html` | New task on a phone: a full-screen surface, prefilled from an issue. |
| `phone-cards`, `phone-cards-merge` | `phone.html` | The two most common cards as bottom sheets: a question (required) and Merge PR (optional). |
| `phone-model` | `phone.html` | The swipe model: four stations side by side, overlays on top. |

## Where each current part lives

| Current page or shell part | In the concept |
| --- | --- |
| Project rail (projects, count pills, add project, reorder) | Project switch in the bar. The pills beside it sum the other projects. |
| Hosts in the rail | Group headers in the project switch, with state and latency. The bar shows the current host. |
| Workspace (all-projects) scope, `global-tasks` | "All projects" row in the project switch (`0`). It is a scope: the same four stations, wider. |
| Sidebar task list (Needs you, Working, Finished) | The four stations. In a thread, a 56 px strip rack keeps one-click task switching; `[` expands it. |
| Sidebar search | Bar `⌘K`: the command palette (`palette`). It reaches every task, page, issue and action. |
| Breadcrumb header (64 px) | Removed. The bar shows project and station; the thread header shows the task. |
| Needs you page, clear-skies radar | Tower. Alert: calls with answers inline. Calm: the scope, likely next calls and issues ready to launch. |
| Decision cards and needs-you rows | One row per call on Tower; the open card on Tower or beside the thread (`cards`, `cards-thread`). |
| Working page | In flight: scope and lock card; strips behind the switch. |
| Finished routes, archive | Hangar: **Apron** = unread results (failed first), read results below, link to the archive. |
| GitHub page | Intake: **Departures** (issues) and **Arrivals** (pull requests). Hidden when GitHub is not connected, as today. |
| Automations (today under Workflows) | Also one line in Intake as **Autopilot**, because they are a source of tasks. Editing stays in Workflows. |
| Task thread and its tabs | Opens over its station. Thread column plus instruments (stage ladder and five one-line rows). |
| New task page | A panel over the current station (`new-task`); a full-screen surface on the phone. |
| Git, Skills, Workflows, project Settings | Ground pages, project group. |
| Settings sub-navigation in the sidebar | A section list inside the Settings page, with the same two groups (`settings`). |
| Tools, Global settings, all-projects pages | Ground pages, workspace group. |
| Plugin nav items (project and workspace scope) | Ground menu and Ground tab row, in the group of their scope, sorted by `order`. |
| Theme toggle, version | Ground menu, Squawk group. |
| Mobile tab bar | Kept, with the same four items and order. A swipe also moves between them. |
| Mobile drawer and **More** sheet | Removed. Project switch = sheet from the project chip. Ground = sheet from the grid button. |

## Space

Current values come from the code (`PROJECT_RAIL_COLLAPSED_WIDTH` 60, `PROJECT_RAIL_EXPANDED_WIDTH` 232,
`DEFAULT_SIDEBAR_WIDTH` 264, breadcrumb `h-16`, mobile top bar 56, tab bar 54). Concept values come from the mockup CSS.

| Viewport | Current shell | Concept |
| --- | --- | --- |
| 1440 wide, main content width | 1116 px (rail collapsed), 944 px (rail expanded) | 1440 px on stations and Ground pages |
| 1440 wide, thread | 1116 px, side facts on other tabs | 1096 px thread region + 288 px instruments, after a 56 px strip rack |
| 1440 wide, new task | A page, 1116 px | A 760 px panel; 668 px of the station stay visible, dimmed |
| 900 high, chrome above content | 64 px | 48 px on stations; 48 + 44 px on Ground pages |
| 390 wide, main content width | 390 px | 390 px (no change) |
| 844 high, phone chrome | 56 + 54 = 110 px | 48 + 58 = 106 px |

The gain is on desktop: 324 px of width (29 %) and 16 px of height. The phone gains almost nothing in space; it gains the swipe model.

## Density rules

- Each screen has one primary zone. Secondary facts are plain lines on the page background, or sit behind a disclosure row (`›`), a hover or the lock.
- A screen has one or two boxes, not five. Station gutters are 56 px.
- A call that has one safe action shows it on its row. Any other call opens its card.
- Amber means "needs you" and nothing else. The Start task button is teal here (it is gold today) for that reason.

## Decisions on the round 3 screens

**Ground pages (`settings`).** Three things say "you are in Ground": the Ground button in the bar takes the current-station
mark, no station is marked, and a 44 px Ground tab row sits under the bar. The tab row starts with "‹ Tower Esc" (the last
station) and then lists the other Ground pages, so one click moves between them. The edge cue stays on, so calls still reach
the user here. Settings keeps its real model: one section list with the groups "This project · name" and "Global · every
project", and the scope repeated beside the page title. I added no scope toggle, because the code has none and the two groups
hold different sections.

**New task (`new-task`).** It is a panel over the station, not a full-screen surface. A launch is short and frequent, the user
often writes the prompt while looking at a blip, an issue or a result, and the draft is already saved per project, so Esc can
close the panel without loss. The cost: 760 px is narrower than today's two-column page, so **Execution settings** stack under
the prompt. On the phone the panel is a full-screen surface, because nothing useful stays visible behind it.

**Cards (`cards`).** One row and one card frame serve every kind. A **REQUIRED** tag and an amber border mark a blocking
card; an **OPTIONAL** tag and a Dismiss button mark the others. Beside the thread, only the first required card is open.

**Radar under load (`flight-30`).** Every task keeps a blip. Labels show only for the lock, the hovered blip and the three
quietest running tasks. Blips of one state closer than 4 % of the scope width join in a numbered cluster. Up to about 12 tasks
every blip keeps its label; from 13 to about 40 these rules hold; above about 40, In flight opens in Strips view and the scope
becomes an unlabelled map. A phone switches above 12 tasks. These limits are estimates and need a test with real projects.

**Tasks without stages.** A one-step workflow flies in a narrow **NO STAGES** wedge at the top of the scope, as a square
blip. Distance and the holding orbit keep their meaning. The wedge shows only when such a task is in flight.

**Two extra screens.** `palette`, because the concept removes the sidebar task list and the palette is the stated way to
reach any task; that claim needs a picture. `empty`, because a new project is the first thing a user sees and it tests the
bar with no counts and with Intake hidden. A "host offline" bar state was not drawn: another host opens with a full page
load, so an offline host changes only the project switch, where `switch` already shows it.

## Where the brief and the code differ

The round 3 brief asked for real fields. These points of the brief do not exist in the code today, so the screens show what exists:

- **No plan-review card.** A finished task with changes is the task state "Ready for review" (Review changes, Send back, Open PR). **Plan first** shows the plan in the composer before launch. Earlier screens that said "Plan review" now say "Ready for review".
- **Permission, Ready for review, Task failed and Waiting for your reply are task states, not cards.** They use the same row as cards do.
- **The Merge PR card shows no check or review state.** It exists only while the pull request can merge and clears itself after two blocked reads. Its fields are Merge method, Require passing checks and Mark draft ready.
- **No "recommended" marker on an option.** The screens write "(Recommended)" inside the option label, which needs no new field.
- **No variants control in the composer.** It is not drawn.
- **No issue prefill.** The composer accepts a link with a skill and a reference (`?skill=…&ref=…`), shows "Prefilled from link — review and press Start" and never starts a task. `new-task-issue` uses that.
- **No Accounts section and no effort setting in Settings.** Accounts are in Global → Agents. Effort is set per task in the composer.

## Reused and new

Reused as is: all colour, radius and type tokens from `styles/index.css` (both themes); the signal pills and their tones;
state glyphs; thread cards, tool rows, composer; every card view (question, fields, checklist, task launch) and its labels;
the Settings sections, fields and save bar; the new-task controls; the clear-skies radar's dial and dashed holding orbit; the
mobile tab bar; the command palette.

New: the top bar and the removal of rail and sidebar; the edge cue; the scope's two axes, the sweep and the lock; the lock
card; the flight strip as the one list row; the Tower layout; the Apron list; the Intake board with Launch; the thread
instruments and strip rack; the Ground menu and Ground tab row; the project switch panel; the new-task panel; the collapsed
call row; horizontal swipe between stations on the phone.

## Three largest risks, and the first test

1. **Loss of the always-visible task list.** Today every task is one click away on every page. The concept gives that up outside
   threads and relies on the stations, the strip rack and the palette. Test first: with 15 live tasks, time "go from one thread
   to another task" and "see that a task finished" in both shells.
2. **The scope does not scale and needs data we may not have.** "Stage" needs a mapping from every workflow's steps to four
   sectors, and "time since last output" must be cheap to stream. Test: render real projects at 5, 15 and 40 tasks; check which
   workflows fit four stages.
3. **Cost and habit.** The shell touches every route, the mobile drawer and its gestures, and many e2e tests. The horizontal swipe
   takes the gesture that opens the drawer today. Test: build slice 1 (bar, edge cue, project switch) behind a flag, keep the
   pages, and see if the wider content and the cue hold up before any scope work.

## Rejected from the owner's idea

- **A fighter-cockpit look (HUD green, gauges, dense bezels).** It costs space and contrast and reads as a game. I kept the idioms
  that carry data: scope, lock, strips, edge cue.
- **Amber only as "the left side of the screen".** A fixed left glow says "something is wrong", not where. Here the edge always
  points at a station you can reach by going that way, and it carries a count, an age and a label.
- **A separate live map and a separate radar.** One scope serves Tower and In flight.
- **Aviation names for every page.** Git, Skills, Workflows and Settings keep their names. `vocabulary` lists the words in use and gives a verdict on each candidate.
- **Swipe between screens on desktop.** Desktop uses the bar, keys and the slide animation; swipe stays on the phone.
- **A hangar drawn as a building with bays.** A picture of a hangar holds fewer results than a list.

## Screenshots

`screenshots/<nn>-<screen>-<desktop|phone>-<dark|light>.webp`, desktop 1440×900, phone 390×844 at 2×, WebP quality 55.
01 Tower alert · 02 Tower calm · 03 In flight · 04 Hangar · 05 Intake · 06 thread · 07 project switch · 08 page map ·
09 phone model · 10 thread-call · 11 flight-30 · 12 vocabulary · 13 slice-1 · 14 settings · 15 new-task (and `-issue`) ·
16 cards (and `-thread`, `-merge`) · 17 slice-1-thread · 18 palette · 19 empty.
Light variants exist for 01, 03, 06, 10, 14, 15 and 16.

## History

- **Round 1.** Eight screens in both themes: the bar, four stations, thread, project switch, page map, phone model.
  The stations used several panels each.
  Commit `fca73cdca`.
- **Round 2.** The owner chose this concept as the base and asked for lower density.
  Every station went to one primary zone; added `thread-call`, `flight-30`, the NO STAGES wedge, `vocabulary` and `slice-1`.
  Commit `e56c0d1b9`.
- **Round 3.** The owner approved the direction and asked for settings, new task and cards.
  Added `settings`, `new-task`, `cards`, `cards-thread`, `slice-1-thread`, `palette`, `empty` and four phone screens; lighter `map` and `switch`.
  Texts and fields now follow the current code; this file became one current document.
- **Round 4.** Packaging only, no design change.
  One file became five pages with shared `concept.css` and `concept.js`; screenshots became WebP.
  Every text file is under 90,000 bytes.
