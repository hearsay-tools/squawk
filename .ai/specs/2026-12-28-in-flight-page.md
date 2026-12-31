# In flight: the list, the scope and the lock
Status: done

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

- **Outcome:** In flight shows each running and holding task as one row with title, stage, last output and the time since it. From a page width of 1,100 px the scope stands beside the list, and the lock panel takes its place while a task is selected. A task that changes its first file moves from Plan to Build during its turn, not at its end.
- **Proof:** Browser E2E with screenshots at 1440 × 900 and 390 × 844, light and dark: 9 tasks; 30 tasks; no task. One E2E selects a row and a dot, finds each task in the lock panel in place of the scope, and closes the panel with Escape. One E2E sends a message from the lock panel and checks which task received it. Another confirms Stop and checks which task stopped. One test drives a task through Plan, Build, Verify and Land. One test places 30 tasks of the measured mix and finds no overlap.
- **Failure:** A project that could not be read is named, and the page never says that nothing works. With no live data the list stays, and says that stages and last outputs are missing.

## Evidence

Measured on one project's store, 2026-12-14 to 2026-12-28, 1,748 tasks; code read at `ba07f3eae`.

- **Load:** the median is 3 running and holding tasks at one time, 99% of moments have 15 or fewer, the highest is 23.
- **Time since the last output of a running task:** 89% under one minute, 95% under two, 0.5% over fifteen. With the drawn scale these tasks share a ring 21 to 29 px from the centre, and half of the sets with 7 tasks have dots that overlap.
- **With the first scale of the scope** (time since the last output; replaced, see F1) two or more dots overlap in 14 of 3,039 real moments (0.5%). Of 40 joined sets with 30 tasks, none has an overlap. With 60 tasks the median is 12 dots.
- **Changed files:** `diffStat` is refreshed only at the end of a turn (`recordTurnEndWork`, `packages/cezar/src/workflows/run/turn-bookkeeping.ts`). From the first change of a task to that moment the median is 176 s; 79% take more than 30 s.
- **Check state:** no run field holds it. The forge cache has it, and asks GitHub again only while a page asks, when its answer is older than 20 s (`SWR_COOLDOWN_MS`, `packages/cezar/src/server/forge-cache-client.ts`). The combined status of a pull request (`referenceStatusSchema`) is not enough: a draft, a requested change or a missing review hides that the checks passed. The `checks` read of the forge has the check state alone.
- **Workers in a shared workspace** have no worktree of their own, so they never get a `diffStat` (1,012 tasks). They are not rows of this page.
- **Reports:** 51% of tasks without a parent that last ten minutes or more send a `squawk_report` in the first ten minutes.
- **Workflows:** the only bundled one has one step. Every task of the period had one step.
- **Live data:** `GET /workspace/activity` and its topics already carry each working task with its latest tool title, its wait and its workers (`packages/contract/src/activity.ts`). `ToolActivityTracker` keeps the tool in memory only and drops it after a minute without events, unless a tool still runs. It ignores messages. A topic sends at most one frame in 500 ms (`ACTIVITY_COALESCE_MS`).
- **Stop:** the thread stops a task at the first click, with no question (`onStop`, now in `packages/web/src/routes/task-thread/thread-composer.tsx`).
- **Drafts:** the text and attachments of the thread's message field are kept for each task until the page reloads (`useComposerDraft`, `packages/web/src/routes/task-thread/composer-draft.ts`).

## Design

### 1. The data

Three fields join each root task and worker of the live Activity snapshot, not the run summary. So an output never causes a write or a summary frame.

| Field | Content |
| --- | --- |
| `lastOutputAt` | The time of the last message, reasoning or tool event of the agent, its native subagents included. While Claude thinks and hides the text, the time moves too, at most once in five seconds for a task (hearsay-tools/squawk#6148) |
| `outputs` | The last three outputs, newest first. Each is one line: the tool title, or the first line of the message, at most 160 characters. Reasoning moves the time only. The text is redacted before it is cut, as tool titles are today |
| `stage` | `plan`, `build`, `verify` or `deliver`; absent when there is none |

- The tracker keeps the last output while the task is running or holding, and no longer drops it after a minute. At the end of a turn the record stores the time and the lines, so a restart loses only those of the turn that ran. After a restart the stored values show until the next output. Hidden thinking is live only: it adds no line, no saved event and no write, and the stored time stays that of the last output.
- A quiet task sends no event. The browser counts the time up itself.
- Output events are joined with the other changes of the topic, as tool events are today. They add no second stream.

### 2. The stage

The table, the join and the clock of [shell spec §10](2026-12-18-four-stations-shell.md) apply, with three additions.

- **The first changed file is pushed.** While the derived stage of a running task is Plan, whatever its report declares, Squawk checks for changed files after an edit or a command ends, at most once in ten seconds for a task. An edit or a command that ends inside these ten seconds gets its check when they are over, so none is lost. While one command runs for longer than a minute, the check repeats once a minute. Once a changed file is found, the check at the end of a turn is enough. So the cost stops as soon as the answer is known.
- **The check state** comes from the `checks` read of the forge cache; merged and closed come from the status of the pull request. That read gives the same empty answer for a pull request with no checks and for one it could not find. So an empty answer means "no checks", which counts as passed, only when the status of the pull request is known. Else the check state is not known. The server keeps it current for the pull requests that a working task created, about once a minute, while somebody watches In flight, Tower or a [thread](2026-12-28-thread-page.md) that shows the stage. A PR wait of the task updates it at once. With nobody watching, nothing is asked, and the last known state stays. When a report with a `stage` arrives, Squawk reads the changed files again and uses the last known check state; it does not ask GitHub.
- **A task with no worktree of its own has no stage from changed files.** It has no Plan and no Build from facts, only from its reports. Verify and Land still follow from the pull requests it created. A queued task that never started has no worktree yet, so it has no stage.

`squawk_report` gets the optional `stage`. A workflow step gets the optional `stage`. The bundled workflow needs none, because it has one step.

### 3. The scope

- **The distance is the stage.** Four rings go from the edge to the centre: Plan, Build, Verify, Land. A task moves inward as its stage advances, and outward when its stage goes back. The name of each ring stands on it at the bottom, and Land stands at the centre. The surface gets stronger toward the centre.
- **No stage:** when a task has no stage, a dashed ring outside Plan holds it, with the name "No stage". Without such a task the ring and its name are absent, and the other rings keep their size.
- **Running is a solid dot and holding a hollow one**, on the same ring. A legend under the dial, on Tower and In flight, names both marks with their counts.
- **A task that needs the user is an amber diamond** on the ring of its stage, on Tower and In flight. It is on the scope also when it is not in flight; the list and the heading do not change. While there is a diamond, the other marks are at 35% opacity, except one with hover or focus. The legend starts with "Needs you" and its count. A task in flight that also needs the user is one diamond and counts only there. A diamond shows no silent time and no worker points. Search, filters and a group narrow the diamonds too. Tasks of other hosts have none.
- **A click on a diamond opens the thread.** A diamond that joins with other marks becomes one larger diamond. Its number counts only the tasks that need the user, and its hint lists the tasks as in other groups. A click opens its first task that needs the user.
- **Silent tasks:** a running task with no output for ten minutes or more shows that time in bold beside its dot, as in the list (§4). The legend explains it while the dial has such a task. If no side of the dot has room, the time stays in the hint only.
- **The direction from the centre has no meaning.** It comes from the task address, so a task keeps its direction from Plan to Land. Tasks on one ring move aside only to keep a gap between them and from the name of the ring.
- Use the local rows that have live data after search and filters. The order of the rows does not change the picture.
- **Join visible overlaps**, not overlapping click areas. Dots are 10 px across and numbered groups 22 px. Diamonds are 14 px and 28 px from corner to corner. Repeat until no marks overlap. The click circles never overlap and never shrink below the visible marks. Their maximum diameter is 24 px, 28 px for a numbered diamond, or 44 px on a coarse pointer.
- A dot names the code, task, stage, state, last output and, for a holding task, its wait. Show these on hover and focus too. Draw up to three worker points beside a dot only if all fit nearer to that dot than to any other mark and outside all other click circles.
- A group filters the list to its members. Keep one `flight=project/run` parameter per member through reload and filter changes. The chip counts members still in flight, not search matches. Wait for the list and live data before giving a number or reporting no matches. The chip clears the group even if no member remains. **Clear filters** clears the group and search together.
- Tower uses the same scope at 304 px instead of 400 px. A dot opens its thread. A group without a diamond opens In flight with the same project scope and the group filter. There is no cap on tasks and no +K link.
- With no live data the scope is not drawn. Tower keeps the legend with its counts.
- With reduced motion nothing sweeps or slides.

### 4. The list

- Two groups: **Running** and **Holding**. A queued task, and a finished parent with a live worker, are in Holding.
- A row has the state glyph, the code in a **Squawk** column, the title and the stage bar with its name. The bar is the same width for “No stage”. Below a list width of 640 px the column goes away and the code starts the second line. A row that is one line in a wide list gets a second line there, with the code and the project.
- The final column stays in the same place in both densities. **Last output** gives the time since a running task's last output. **Waits for** gives a holding task's wait, including a queued task’s place or the number of open workers of a finished parent. Use a short label for a long wait and the full text in the title attribute. Without live data and on other hosts, show **State** with the full words instead.
- Up to 12 tasks, a second line shows the last output. For a holding task, show its time beside that output. Without a known output, omit both for a holding task. On All projects the project comes first on this line and stays even without an output.
- **Order:** running tasks with no output for a minute or more are first, the quietest on top. The others follow in the order they started, and their time is "now". So rows do not jump with each output. Holding tasks: the one that waits longest first. When the start of the wait is not known, the finish time counts for a finished parent, the creation time for a queued task, and else the time of the last output.
- Above 12 tasks a row is one line.
- From ten minutes without output the time is bold for a running task only. The time of a holding task is never bold.
- The header has no actions. The project switch in the bar changes the project and stays on In flight, and **New task** is in the bar. With no task on the page, the empty state offers **New task** and **View finished** (hearsay-tools/squawk#6279).
- Search and the filters of today stay over the list, as chips. They narrow the scope too. They never change the heading or the count.
- Tasks of other hosts come last under "On other hosts", with their state and no stage. They are not on the scope and cannot be selected. A click on such a row opens the task on its host, as today. `Tab` reaches it, and `Enter` then opens the task on its host.

### 5. The lock

- The panel shows the selected task in place of the scope, so it needs no scroll past the scope: title, state and code; the stage bar with the start time; its last three outputs; rows of facts; a message field; **Open thread** and **Stop**.
- The stage bar and the rows look as in the [thread](2026-12-28-thread-page.md): Waits, Workers with the count by state, Requests, Branch with its pull request, and Agent. A row without content is absent. A folded panel never lists single workers, and the unfolded list scrolls. It shows the first three open requests, at most two lines each, then how many more there are.
- Until the record arrives the rows are lines without a chevron, from the data of the list. Then they are the rows of the thread, Subagents, Plan and Workflow included, and each unfolds in the panel. They start folded, and a section unfolded here is also unfolded beside the thread. The links and actions in a section use the project of the task, also on **All projects**.
- **Close** or `Escape` closes the panel. The scope returns, and the focus goes to the row of the task, or to the list when a filter hides that row. `Escape` works from the message field too, because the draft stays. It does not close the panel from another field, when it closes a menu or a dialog, or while a dictation runs.
- Keep the scope or the panel in view as the list scrolls. Scroll inside the column when it is taller than the available space. Showing a task here does not mark it read.
- Read the task after the selection rests. Until a matching record arrives, show the facts and **Open thread** without the field or **Stop**. If the read fails or returns another task, offer **Retry**. A change of state can reach the list and the record in either order. Keep the field and focus, use the last confirmed record as the thread does, and read again if the two still differ after a second.
- Use the thread's rules to send, answer, finish or continue, including for a queued task. Each action uses the project and run of the displayed task, even on **All projects**.
- Show **Stop** when the thread shows it. Ask first and keep the title and task address from when the question opened. A change of order, title or group never changes the target. Close the question if the selection changes, the task ends or the record cannot be read. Before writing, read the same task again and check that it can still stop. **Stop** in the thread remains immediate.
- With no selection there is no panel and the scope is shown. A selection stays when the order changes. When its task leaves the page, the panel says so and offers **Open thread**, until the user closes it or selects another row. A search or a filter that hides the selected row does not end the selection: the panel keeps the task.
- The panel and thread share one draft per run ID, attachments included. Keep it when selection changes, the page narrows or the task leaves. Capture the address, text and attachments before sending. On success clear only the draft sent, never a later edit or another task's draft. On failure keep it.

### 6. Selection and keys

- A click on a row or its dot (not a diamond, §3) selects it, reveals the row and moves the focus to it. A click on its title opens the thread. Hover marks the row and its dot, and selects nothing.
- `↑` `↓` and `J` `K` select the next and the previous row; `Enter` opens the thread. They stop at either end and skip the tasks of other hosts, which `Tab` reaches (§4).
- With no selection a move key goes on from the row with the focus. With no such row, or when the selected task has left, it starts at the first visible local row. If filters hide a selection, move from its place in the full order to the next or previous visible local row.
- The arrow keys and `Enter` work while the focus is in the list. On a button or a link, `Enter` does what that control does.
- Bare keys follow shell spec §9. Text in the message field is kept, so it does not stop `J` and `K`.

### 7. Below 1,100 px and on a phone

The width of the page decides, not that of the window. The list stands alone, with no scope and no lock. A click anywhere on a row opens its thread. Narrowing the page clears selection. Widening it again shows the scope. On a narrow page the keys of §6 move the focus between the rows, and `Enter` opens the thread.

### 8. What leaves the page

The band of numbers at the top, the cards with connector lines between tasks, "Waiting outside", the rail of open requests, "Just now", "Group by" and the columns with tokens and cost. What a task waits for moves to its row. Workers and requests move to the lock. The table that shows today without the Activity feature leaves too; the list of §4 takes its place.

Other pages keep what they use: the times of `activity-format.ts`, `use-reduced-motion.ts` and `activity-loading.tsx`, and grouping and columns in the filter bar and the tables that other task lists share.

## Differences from the drawing

| The drawing | This spec | Why |
| --- | --- | --- |
| Distance is the time since the last output, and the angle is the stage | Distance is the stage | Readers took the distance for the time left, and nine of ten running tasks shared one ring |
| Strict order by quiet time | Tasks under one minute keep their order | Rows would change place every few seconds |
| "Verify 3/4", "step 3 of 5" | "Verify" | Every real task has one step |
| "One step" wedge | A "No stage" ring | A one-step task has a stage from facts |
| **Hold** | Not shown | No such control exists |

## Plan

| Part | Content | Needs first |
| --- | --- | --- |
| a | Last output: the tracker, the record, the three snapshot fields (§1). `stage` is in the contract and stays absent | Slice 3 |
| b | Stage: the derived rule, the pushed file check, the check state, the report and step fields (§2) | a |
| c | The page: the list, its order, search, filters, phone; the old view leaves (§4, §7, §8) | a |
| d | The scope on In flight and Tower, and the lock (§3, §5, §6) | c |

Parts b and c share no file and run at the same time: b changes the server and the contract, c changes the cockpit. Tower reads the live data from part d on, so until then only In flight counts as watching (§2). Until b is on `main`, a row has an empty stage bar. Parts c and d need the owner's QA.

## Case tables

### Stage of a one-step task

| Worktree | Changed files | Pull requests it created | Status | Last report | Stage |
| --- | --- | --- | --- | --- | --- |
| Own | None | None | Running | None | Plan |
| Own | First file, during the turn | None | Running | None | Build, within about ten seconds after the edit or the command ends, and within about a minute while a long command runs |
| Own | Some | None | Running | `verify`, newer than the change | Verify |
| Own | Some | One, checks pending | Holding | None | Verify |
| Own | Some | One, check state not known | Holding | None | Verify |
| Own | Some | One, all checks passed | Holding | None | Land |
| Own | Some | One, its status known, no checks | Holding | None | Land |
| None | Not known | None | Running | None | None |
| None | Not known | None | Running | `build` | Build |
| None | Not known | One, checks pending | Holding | None | Verify |
| Not created yet | Not known | None | Queued | None | None |

### The row and the scope

| Task | Last output | Row | Scope |
| --- | --- | --- | --- |
| Running | 20 s ago | "now", after the quiet ones | A solid dot on the ring of its stage |
| Running | 12 min ago | "12m", bold, near the top | A solid dot on the ring of its stage, with "12m" |
| Running | 2 h ago | "2h", bold | A solid dot on the ring of its stage, with "2h" |
| Running, not started its first output | None | "now"; "Starting" as the line | A solid dot on the ring of its stage |
| Holding | Not known, for example a task from before the upgrade | What it waits for, with no time | A hollow dot on the ring of its stage |
| Queued | None | Holding, "queued" and its place in the queue, with no time | A hollow dot, on the No stage ring if it never started |
| Finished parent with a live worker | Any | Holding, waits for workers | A hollow dot on the ring of its stage |
| Any, live data not available | Not known | Title and state only, in the order the tasks started | Not drawn; In flight says why, Tower keeps its counts |
| Server connection lost | Not known | “Last known tasks in flight”. Keep the selection, group and draft with attachments. Show stored facts only and mark the lock “Last known”. A failed send keeps the draft. Stop still needs a fresh read. | Hide the scope, live details and group count until activity answers again. |

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| "Activity view rules" in `packages/web/src/routes/activity/activity-flow-model.ts`: sections, cards, connectors, rail and feed | Replaced by §3 to §5 and §8. The Activity data and its topics stay. A hidden tab still releases the topic (`packages/web/src/api/activity-live.ts`). |
| §3: "The angle is the stage", with a quarter for each stage and a "No stage" wedge | Replaced on 2026-12-30 by "The distance is the stage" and the No stage ring (F1). |
| §3: "The distance is the time since the last output", with rings at 1, 5 and 15 minutes and holding tasks on the dashed outer ring | Replaced on 2026-12-30 by the stage rings, the hollow dot for holding and the silent time (F1). |
| §3: the server clock, and running and holding tasks spaced separately in start order, with ties broken by task address | Replaced on 2026-12-30: running and holding tasks share the ring, and the direction comes from the task address. The dial places no task by time. The rule for local rows with live data stays. |
| §5: the panel shows the stage as text, its workers with their state, and all open requests to and from it | Replaced on 2026-12-30 by the stage bar and the rows of facts that unfold in the panel. A folded panel shows the count of workers and the first three open requests. |
| §3: the frame and the title of the selected task on the scope | Dropped on 2026-12-31: the scope is not drawn while a task is selected (F6). |
| §5: the panel stands under the scope, and shows the first row with no selection | Replaced on 2026-12-31: the selected task takes the place of the scope, and closing it brings the scope back (F6). |
| §5: there is no panel without a task of this host and a selection | Dropped on 2026-12-31: there is no panel without a selection (F6). |
| §6: with no selection any move key starts at the first visible local row | Replaced on 2026-12-31: it goes on from the row with the focus, if there is one (F6). |
| §7: widening the page shows the first local task without selecting it | Replaced on 2026-12-31: widening shows the scope (F6). |
| Shell spec §3 and Plan: the lock is the panel under the scope | Changed there on 2026-12-31: it is in place of the scope (F6). |
| [Tower spec](2026-12-25-tower-page.md) §5: the scope has no stage names before slice 4 | Replaced by §3. |
| Shell spec §3: Scope and Lock are words for later slices | Part d puts both in the table of words in use. "Scope" is the picture of the tasks in flight and "Lock" is the selected task; "map" and "details" would each fit other things on the page. |
| Shell spec §9: `J` and `K` do nothing on In flight; `↑`, `↓` and `Enter` serve a list of choices or a menu | Extended by §6 to the rows of In flight. |
| Shell spec §10: an absent `diffStat` means Plan; the check state is a summary fact | Changed there with this spec: a task needs its own worktree, and the check state comes from the forge cache (§2). |
| Shell spec §10: the stage is a function over the task summary only | Changed there with this spec: it also uses the check state, which is not in the summary (§1, §2). |
| Shell spec §10: a report with a `stage` first reads all facts again | Changed there with this spec: it reads the changed files again and uses the last known check state (§2). |
| Shell spec, Plan: slice 4 starts with a `stage` on every step of every bundled workflow | Changed there with this spec: only a bundled workflow with more than one step needs it (§2). |
| Shell spec D13: In flight lists the quietest task first | Changed there with this spec: tasks under one minute keep their order (§4). |
| This spec before hearsay-tools/squawk#6301, §4: "The code is in the lock panel." | Dropped because each row now has the code (§4). The lock panel keeps it as a chip. |

## Decisions

The owner approved these, and the table of differences from the drawing, on 2026-12-28.

| # | Decision | Choice |
| --- | --- | --- |
| F1 | The scale of the scope | One ring for each stage, with Land at the centre. The owner chose it on 2026-12-30. It replaces the time since the last output, which said little and read as time left |
| F2 | The order of the list | Quiet for a minute or more first, the quietest on top; the others keep their order |
| F3 | Changed files | Checked during the turn, only until the first one is found |
| F4 | The live view of today | Leaves completely, with "Just now", grouping, tokens and cost |
| F5 | The name of the last stage | Land, not Deliver, on every page. It has the meaning of "Not landed" on the Git page: the merge. The stored value and the value in reports stay `deliver` (2026-12-30) |
| F6 | The scope and the lock | One at a time in the same place. The owner chose it on 2026-12-31: on a laptop the scope pushed the task down, and nobody needs both at once |
