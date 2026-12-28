# In flight: the list, the scope and the lock
Status: active

## Goal

In flight answers "what works now, is anything stuck, and what is each task doing?". One page shows every task that runs or holds, the quietest first, with its stage and its last output. The scope beside the list shows the same tasks as a picture.

This spec is slice 4 of [the four stations shell](2026-12-18-four-stations-shell.md). Section 10 of that spec fixes the rule for a stage; this spec fixes the data and the page.

Visual target: `flight` and `flight-30` in [`docs/mockups/cockpit-concepts/fable-easy/`](../../docs/mockups/cockpit-concepts/fable-easy/). Where a drawing and this spec differ, this spec wins; "Differences from the drawing" lists each case.

## Out of scope

- The thread and its instrument column (slice 5). Swipe on a phone (slice 6).
- A control that pauses a task. Squawk has none.
- Stage and last output for tasks of another host in the list of this host. The page of that host shows them.
- Webhooks from GitHub.

## Done when

- **Outcome:** In flight shows each running and holding task as one row with title, stage, last output and the time since it. From 1,100 px the scope and the lock panel stand beside the list. A task that changes its first file moves from Plan to Build during its turn, not at its end.
- **Proof:** Browser E2E with screenshots at 1440 × 900 and 390 × 844, light and dark: 9 tasks; 30 tasks; no task. One E2E selects a row and finds the same task marked on the scope and shown in the lock panel, and the reverse. One E2E sends a message from the lock panel. One test drives a task through Plan, Build, Verify and Deliver. One test places 30 tasks of the measured mix and finds no overlap.
- **Failure:** A project that could not be read is named, and the page never says that nothing works. With no live data the list stays, and says that stages and last outputs are missing.

## Evidence

Measured on one project's store, 2026-12-14 to 2026-12-28, 1,748 tasks; code read at `ba07f3eae`.

- **Load:** the median is 3 running and holding tasks at one time, 99% of moments have 15 or fewer, the highest is 23.
- **Time since the last output of a running task:** 89% under one minute, 95% under two, 0.5% over fifteen. With the drawn scale these tasks share a ring 21 to 29 px from the centre, and half of the sets with 7 tasks have dots that overlap.
- **With the scale of §3** two or more dots overlap in 14 of 3,039 real moments (0.5%). Of 40 joined sets with 30 tasks, none has an overlap. With 60 tasks the median is 12 dots.
- **Changed files:** `diffStat` is refreshed only at the end of a turn (`recordTurnEndWork`, `packages/cezar/src/workflows/run/turn-bookkeeping.ts`). From the first change of a task to that moment the median is 176 s; 79% take more than 30 s.
- **Check state:** no run field holds it. The forge cache has it, and asks GitHub again after 60 s, only while a page asks.
- **Workers in a shared workspace** have no worktree of their own, so they never get a `diffStat` (1,012 tasks). They are not rows of this page.
- **Reports:** 51% of tasks without a parent that last ten minutes or more send a `squawk_report` in the first ten minutes.
- **Workflows:** the only bundled one has one step. Every task of the period had one step.
- **Live data:** `GET /workspace/activity` and its topics already carry each working task with its latest tool title, its wait and its workers (`packages/contract/src/activity.ts`). `ToolActivityTracker` keeps the tool in memory only and drops it after a minute without events. It ignores messages.

## Design

### 1. The data

Three fields join each root task and worker of the live Activity snapshot, not the run summary. So an output never causes a write or a summary frame.

| Field | Content |
| --- | --- |
| `lastOutputAt` | The time of the last message, reasoning or tool event of the agent |
| `outputs` | The last three outputs, newest first. Each is one line: the tool title, or the first line of the message, at most 160 characters. Reasoning moves the time only. The text is redacted before it is cut, as tool titles are today |
| `stage` | `plan`, `build`, `verify` or `deliver`; absent when there is none |

- The tracker keeps the last output while the task is running or holding, and no longer drops it after a minute. At the end of a turn the record stores the time and the lines, so a restart does not lose them.
- A quiet task sends no event. The browser counts the time up itself.
- Output events are joined: at most one frame per second for a project, as for tools today.

### 2. The stage

The table, the join and the clock of [shell spec §10](2026-12-18-four-stations-shell.md) apply, with three additions.

- **The first changed file is pushed.** While a running task is in Plan, Squawk checks for changed files after an edit or a command ends, at most once in ten seconds for a task. Once the task is in Build, the check at the end of a turn is enough. So the cost stops as soon as the answer is known.
- **The check state** comes from the forge cache. The server keeps it current for the pull requests that a working task created, about once a minute, while somebody watches In flight or Tower. A PR wait of the task updates it at once. With nobody watching, nothing is asked.
- **A task with no worktree of its own has no stage from changed files.** It has no Plan and no Build from facts, only from its reports.

`squawk_report` gets the optional `stage`. A workflow step gets the optional `stage`. The bundled workflow needs none, because it has one step.

### 3. The scope

- **The angle is the stage.** Plan, Build, Verify and Deliver have a quarter each. When a task has no stage, a "No stage" wedge appears at the top and the quarters become 80 degrees.
- **The distance is the time since the last output.** All running tasks with output in the last minute share one ring at a third of the radius. From one minute on, a task moves outward: 5 minutes and 15 minutes have a ring. After 15 minutes it stays on that ring. Holding tasks are on the dashed outer ring.
- **Inside its stage, tasks stand with equal space between them,** in the order in which they started.
- **Dots that still overlap join in a group with a number.** A click on a group shows only its tasks in the list, with a chip that ends this.
- A dot shows the title and the last output on hover and focus. The selected task has a frame and its title. Workers are small points beside their task.
- Tower uses the same scope, smaller, with the same rules. A dot there opens the thread, as today. The +K link and the 28 fixed places go.
- With reduced motion nothing sweeps or slides.

### 4. The list

- Two groups: **Running** and **Holding**.
- A row has the state glyph and the title; a second line with the last output, or for a holding task what it waits for; the stage bar with its name; and the time since the last output. On All projects the second line starts with the project. The code is in the lock panel.
- **Order:** running tasks with no output for a minute or more are first, the quietest on top. The others follow in the order they started, and their time is "now". So rows do not jump with each output. Holding tasks: the one that waits longest first.
- Above 12 tasks a row is one line.
- From ten minutes without output the time is bold.
- Search and the filters of today stay over the list, as chips. They narrow the scope too. They never change the heading or the count.
- Tasks of other hosts come last under "On other hosts", with their state and no stage. They are not on the scope.

### 5. The lock

- The panel under the scope shows the selected task: title, state, stage, start time and code; its last three outputs; what it waits for; its workers with their state; open requests to and from it; its branch and pull request; a message field; **Open thread** and **Stop**.
- The message field does what the field in the thread does, with the same rules for a task that runs or holds. **Stop** asks first, as in the thread.
- With no selection the first row is shown. A selection stays when the order changes. When its task leaves the page, the panel says so and offers **Open thread**, until the user selects another row.
- Text in the message field belongs to its task. It is not lost when another row is selected, and it is the same draft as in the thread.

### 6. Selection and keys

- A click on a row selects it. A click on its title opens the thread. Hover marks the row and its dot, and selects nothing.
- `↑` `↓` and `J` `K` select the next and the previous row; `Enter` opens the thread. Bare keys follow shell spec §9.

### 7. Below 1,100 px and on a phone

The list alone, with no scope and no lock. A click anywhere on a row opens its thread.

### 8. What leaves the page

The band of numbers at the top, the cards with connector lines between tasks, "Waiting outside", the rail of open requests, "Just now", "Group by" and the columns with tokens and cost. What a task waits for moves to its row. Workers and requests move to the lock.

## Differences from the drawing

| The drawing | This spec | Why |
| --- | --- | --- |
| Distance grows evenly from the centre | One wider ring for the last minute | Nine of ten running tasks would share one spot |
| Strict order by quiet time | Tasks under one minute keep their order | Rows would change place every few seconds |
| "Verify 3/4", "step 3 of 5" | "Verify" | Every real task has one step |
| "One step" wedge | "No stage" | A one-step task has a stage from facts |
| **Hold** | Not shown | No such control exists |

## Plan

| Part | Content | Needs first |
| --- | --- | --- |
| a | Last output: the tracker, the record, the snapshot fields (§1) | Slice 3 |
| b | Stage: the derived rule, the pushed file check, the check state, the report and step fields (§2) | a |
| c | The page: the list, its order, search, filters, phone; the old view leaves (§4, §7, §8) | a |
| d | The scope on In flight and Tower, and the lock (§3, §5, §6) | c |

Parts b and c share no file and run at the same time. Until b is on `main`, a row has an empty stage bar. Parts c and d need the owner's QA.

## Case tables

### Stage of a one-step task

| Worktree | Changed files | Pull requests it created | Status | Last report | Stage |
| --- | --- | --- | --- | --- | --- |
| Own | None | None | Running | None | Plan |
| Own | First file, during the turn | None | Running | None | Build, within about ten seconds |
| Own | Some | None | Running | `verify`, newer than the change | Verify |
| Own | Some | One, checks pending | Holding | None | Verify |
| Own | Some | One, check state not known | Holding | None | Verify |
| Own | Some | One, all checks passed | Holding | None | Deliver |
| None | Not known | None | Running | None | None |
| None | Not known | None | Running | `build` | Build |

### The row and the scope

| Task | Last output | Row | Scope |
| --- | --- | --- | --- |
| Running | 20 s ago | "now", after the quiet ones | The first ring |
| Running | 12 min ago | "12m", bold, near the top | Between the 5 and 15 minute rings |
| Running | 2 h ago | "2h", bold | The 15 minute ring |
| Running, not started its first output | None | "now"; "Starting" as the line | The first ring |
| Finished parent with a live worker | Any | Holding, waits for workers | The outer ring |
| Any, live data not available | Not known | Title and state only | Not drawn; the page says why |

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| "Activity view rules" in `packages/web/src/routes/activity/activity-flow-model.ts`: sections, cards, connectors, rail and feed | Replaced by §3 to §5 and §8. The Activity data and its topics stay. |
| [Tower spec](2026-12-25-tower-page.md) §5: the scope has no stage names before slice 4 | Replaced by §3. |
| Shell spec §10: an absent `diffStat` means Plan | Narrowed by §2 to a task with its own worktree. |
| Shell spec D13: In flight lists the quietest task first | Refined by §4 for tasks under one minute. |
| Shell spec §10: the event stream gives the time and line of the last output | Refined by §1: they are in the live snapshot, not in the run summary. |

## Decisions

The owner approved these, and the table of differences from the drawing, on 2026-12-28.

| # | Decision | Choice |
| --- | --- | --- |
| F1 | The scale of the scope | One wider ring for the last minute, then outward to 15 minutes |
| F2 | The order of the list | Quiet for a minute or more first, the quietest on top; the others keep their order |
| F3 | Changed files | Checked during the turn, only until the first one is found |
| F4 | The live view of today | Leaves completely, with "Just now", grouping, tokens and cost |
