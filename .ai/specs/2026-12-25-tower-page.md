# Tower: one decision open, the others one row each
Status: done

## Goal

Make the page behind the Tower station answer two questions within five seconds: what needs me, and where do I click?

Today the page groups decisions by task, puts a row of filters above them, and shows the radar only when nothing waits. This spec is slice 2 of [the four stations shell](2026-12-18-four-stations-shell.md). It changes the page, not the shell, the page routes, the card records or who may answer a card.

Visual target: `tower-alert`, `tower-calm` and `phone-tower` in [`docs/mockups/cockpit-concepts/fable-easy/`](../../docs/mockups/cockpit-concepts/fable-easy/), and `cards` in [`fable/`](../../docs/mockups/cockpit-concepts/fable/) for the kinds of card. Where a drawing and this spec differ, this spec wins; "Differences from the drawing" lists each case.

## Out of scope

- The rows and lists of In flight, Hangar and Intake (slices 3 and 4). They get only the page heading of §1.
- [In flight §3](2026-12-28-in-flight-page.md) defines the shared scope, stages and time scale.
- A decision card beside the conversation in a thread (slice 5, [Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px)).
- New card kinds, new card fields, several answers in one step.

## Done when

- **Outcome:** Tower shows one column with the first decision open and each other decision as one row, title first. An answer opens the next decision without a route change. With no decision left, the page says "No action needed" and links to the task the user opened last. All four stations start with the same heading.
- **Proof:** Browser E2E with screenshots at 1440 × 900 and 390 × 844, light and dark: three decisions of three kinds; two decisions of one task; calm with a return link; calm with one failed task. One E2E settles every decision with the keyboard only. One E2E proves that a second Enter after an answer sends nothing. Unit tests for the heading, the row model and the return link.
- **Failure:** While a project could not be read, the page names it and never says "No action needed". A decision that another window settled says "This no longer needs you" and sends nothing.

## Evidence

Read on `main` at `6ece94b4a`.

- **The page:** `packages/web/src/routes/needs-you/page.tsx` draws the filters and `DecisionList`; `ClearSkies` shows only when the page has no row at all, so one failed task hides it.
- **Rows are grouped by task** with a task heading over them (`TaskHeading` in `packages/web/src/routes/needs-you/decision-list.tsx`). A row leads with the title of the card, not of the task.
- **The unit of the Tower count is a decision** (`towerDecisions`, `packages/web/src/lib/station-model.ts`). One task can have two.
- **The next row opens after an answer** (`useSelection`, `packages/web/src/routes/needs-you/use-selection.ts`). Text typed as a reply or a retry note is state of the open row (`Reply` and `Failure` in `packages/web/src/routes/needs-you/state-decision.tsx`), so it is lost when another row opens.
- **One choice sends at once:** a question with one part says "Choose an option to send." (`AskFooterHint`, `packages/web/src/routes/task-thread/ask-card-parts.tsx`). No arrow keys move between options.
- **A permission needs its request:** the answer names a request id and an option id. The task summary has neither; the open row reads them from the history (`PermissionDecisionRow`, `packages/web/src/routes/needs-you/session.tsx`).
- **The radar** has 16 running and 12 holding slots, and no stage (`packages/web/src/routes/needs-you/clear-skies-radar.tsx`).
- **Known times of a hold:** a timer has an end (`waitingOn.at`). A summary carries one wait, and a timer is last in the order (`computeWaitingOn`, `packages/contract/src/waiting-on.ts`), so a timer beside another wait is not in it. A wait for checks has only a deadline, which is not an estimate.
- **Facts of today:** a task summary has `finishedAt` and `costUsd`. It has no merge time of a pull request.
- **Last page:** `cez-project-locations` holds one page for each project: the last one, which can be a task (`packages/web/src/lib/last-location.ts`). A visit to Tower replaces it, so on Tower no store names the task opened before.
- **Keys:** `j` and `k` are in the one table as next and previous item (`packages/web/src/lib/bare-keys.ts`).

## Design

### 1. The page heading, on all four stations

Each station page starts with the station name as an eyebrow, a heading that states the count in plain words, and one sentence. The heading uses the number and the unit of the bar, so the two never disagree.

| Station | Heading | At zero |
| --- | --- | --- |
| Tower | "3 decisions need you" | "No action needed" |
| In flight | "9 tasks in flight" | "Nothing in flight" |
| Hangar | "1 failed result to read"; with none failed, "3 unread results" | "No unread results" |
| Intake | "Issues and pull requests" | The same |

The sentence on Tower depends on what waits:

| State | Sentence |
| --- | --- |
| One decision waits, start known | "It waits 14m." |
| Several wait, at least one start known | "The oldest waits 14m.", from the known starts, as in the bar |
| Decisions wait, no start known | No sentence |
| None waits, tasks in flight | "We’ll notify you when a task needs your attention." |
| None waits, none in flight | "We’ll notify you when a task needs your attention." |
| A project could not be read | The warning takes the place of the sentence |

- All projects has no Intake. The pages of one issue or one pull request do not change.
- The heading also shows while the list loads or when it could not be read, with no number that is not known.
- Nothing that the header shows today is lost. The project name goes beside the station name.
- On In flight, Hangar and Intake, the line is what they show today: the live state, or the name of the GitHub filter.
- On All projects, In flight and Hangar say how many more tasks are on other hosts; the heading keeps the number of the bar.
- On All projects, Tower counts the decisions of this server and of every connected host whose index is current. After the sentence, the page names each other saved host: "3 more on build-box, offline.", "Tasks of build-box are not counted: paused." or "Loading tasks of build-box." While a connected host has not answered, the heading is "Needs you" instead of "No action needed". An offline host does not hold it.
- While a project could not be read, the heading has no sentence. The notice with Retry stands directly under the heading and takes its place. When no known decision waits, the heading is "Tower is not complete".
- The parts of the other pages below the heading do not change.

### 2. The column

- **Which decisions, and their order,** do not change: required tiers first, then oldest first. Decisions of one task stay together.
- **The first decision is open** at 768 px and wider. On a phone it is open too (today none is). On All projects, while another host loads for the first time, the open decision is the first one known so far. It stays as soon as the user works in the list.
- **A closed row** has the diamond, the task title, a second line with the kind, the title of the card and the wait, and one button. The squawk code follows [rule 5 of the shell](2026-12-18-four-stations-shell.md): before the title, or at the start of the second line on a phone. It keeps tasks with matching titles apart. If the card names a pull request, its number links to the pull request beside the button, or below the second line on a phone. Two decisions of one task are two rows.
- A card without its own start time has no age in the row or frame. The task age is not the card age. This does not change order or draft keys.
- **The button** does the work only when nothing is left to read: **Done** on a manual item with no required field, and **Merge** when the brief leaves nothing to decide, as today. Every other row has **Open** or **Review**, which opens it. A permission is never allowed from a closed row.
- **After an answer** the next decision opens in place. The route and the scroll position do not change.
- **Typed text stays** with its decision while the user moves to another row and back, until the browser page closes or the decision ends. A new wait or failure on the same task starts empty. When a card changes, keep only the edits that still fit its fields. A confirmed archive clears the text, including a read from another window. An archive that may still fail does not. A failed send after a move names the decision without moving focus.
- **All projects:** the same column; the second line starts with the project name. On a phone the name can take its own line. Keep the kind in full, shorten the wait to “5m” and cut only the card title.
- On All projects all decisions are in one order, over every project and every connected host: required first, then the longest wait (owner, 2027-01-01). The last known decisions of a host that is not connected come last and take no answer ([one cockpit, many hosts](2026-12-30-one-cockpit-many-hosts.md)).
- A decision of another host has a tag with the name of the host, in the row and in the frame. Its squawk code has no copy action, because the code names another task on this server. **Open task** opens the page of that host.

### 3. The frame of the open decision

One frame serves every kind, a permission, a review, a reply and a failure too: the diamond, the kind, the wait and "1 of 3"; the task title; the card title; the context; the body; a footer with **Peek at session** and **Open task**. An amber border marks a decision that blocks its task. A decision that does not block has a neutral border, the tag **Optional** and **Dismiss**. The tag **Required** goes.

Show the position only for two or more decisions. The Needs you tab of a thread uses the same frame, counts the items in its selector and keeps **Peek at session**. It omits **Open task** because the task is already open. The decision beside Session uses this frame with **Fold** instead of the footer ([Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px)). Where the decision stays in the dock, the dock keeps its own layout.

### 4. Answers as a list, and keys

- The choices of a question are one list with one row each. The last row is "Write another answer…" when the question allows it. This holds wherever a question is drawn.
- `↓` and `↑` enter the list and move in it. `Enter` sends the marked choice when the question has one part and takes one choice. In a question with several parts or several choices, `Enter` marks it and **Send** sends.
- **Nothing is marked on arrival or after an answer.** Focus goes to the frame of the next decision. A second `Enter` therefore sends nothing.
- `J` and `K` open the next and the previous decision. They answer nothing. They stop at either end and do nothing while “This no longer needs you” is shown.
- A click on a choice does what it does today.
- One muted line under the column names the keys. It is not drawn on a phone.
- Typed text is kept, so it does not stop `J` and `K` on Tower. In a text field these keys type letters.
- The arrow keys work only while the focus is in the question or on its frame. They never take the scroll keys of a thread.
- When the comment field is open, `Enter` on a choice marks it and **Send** sends. `Enter` on **Write another answer…** opens the text field and sends nothing.
- Read-only and answered questions do not change.

### 5. Beside the column

From a page width of 1,100 px a second column shows the scope and two lines. Below that width it is not drawn while a decision waits. On wide screens, balance the outer margins and limit the width of the scope so the decision column gets the extra space.

- **The scope** uses the rules of [In flight §3](2026-12-28-in-flight-page.md) at 304 px, without permanent code labels. A dot opens its thread. A group opens In flight in the same project or All projects, filtered to its members. Show every task with live data, not a fixed number of places. Without live data Tower keeps the two counts and omits the dial. On All projects the scope, **Next** and **Today** cover this server only, and say "This server only" while another host is connected. When the server connection is lost, show **Last known** above the counts, keep **Next** from the stored tasks and wait for fresh activity before drawing the dial again.
- **Next** looks at the tasks whose shown wait is a timer (`waitingOn.kind` is `timer`). It names the one that ends first, with the time left: "Retry stuck pickups, in 12m". A task that also waits for something else, such as a pull request, shows that wait and is not a candidate. With no candidate, or when the time has passed, the line is absent.
- **Today** says how many tasks finished since local midnight and what they cost: "11 tasks finished · $18.40". The cost is absent when no task reports one. It shows a number only when the data is complete.

**How Today is read.** A separate optional read (`GET /workspace/finished-since`) on the selected host does not delay the page. Count main tasks of the shown projects with status `done` and `finishedAt` at or after local midnight, including archived tasks outside the index window. A task in review, failed or cancelled does not count. Add each counted task’s own cost and that of every descendant once, whatever its age or state. A reported zero is a value.

The browser sends local calendar midnight in UTC. The server accepts times up to 48 hours old or five minutes ahead for clock differences. Read again when the local day changes or a task finishes or continues. Combine nearby changes into one read. Keep the last number during a refresh only for the same day and projects. Show no line on the first load, an incomplete scope, or a refused, failed or unavailable read. While that answer is missing after a failure or an unavailable response, retry on a visible page about once a minute and when the browser or host reconnects.

### 6. Calm

When no decision waits, every project was read and every connected host answered:

- Center the heading and scope in a single column at every width. Show the Running and Holding counts and a "View In Flight" link for the current project or All projects. Do not repeat holding tasks in a list.
- Under the scope, show one **return link** labelled "Back to last task" with the task title, without its state.
- Show compact **Next** and **Today** lines when available (§5).
- A new decision replaces the calm state and opens. It takes no focus.

**The record behind the return link.** The browser stores the last opened task for each project and each host. Opening a thread writes it; nothing else does. The link shows when that task exists, is not archived and is not the last decision the user just answered. The exclusion lasts for this visit to Tower; a reload ends it. Opening Session, Preview, Needs you, Activity or a report tab writes the task of the address, not a task shown inside it. A redirecting page does not write; its target writes when the task loads. A link preview, Peek at session, the standalone reader and a task that fails to load do not write. On All projects use the newest record on this host. All projects does not list workers, so when that record names a worker it shows no link, not an older one.

Drop a record only on a confirmed archive or proof that the task is gone. Absence proves nothing for a worker or when a read is incomplete, truncated or started before the thread opened.

### 7. Failed tasks

A failed task with no open card is not on Tower. It is an unread result of Hangar ([Hangar spec](2026-12-27-hangar-intake-new-task.md) §2). A failed task with an open card stays a decision.

### 8. What goes

The filter row and its `?kind=` parameter, the task heading over a group, the words "Clear skies", and the tag **Required**. The line “3 cards · 3 tasks” goes too because it repeats the heading. An address with `?kind=` opens the page with every decision.

## Differences from the drawing

| The drawing | This spec | Why |
| --- | --- | --- |
| "Nothing needs you" and a recap of answers and tasks | "No action needed" and a notification sentence | State what the user needs to do. The radar already shows task counts. |
| Calm scope in a side column with "Open In flight ›" | Centered scope with "View In Flight" below the dial | With no decision column, the scope is the main content. |
| Return card with state and last output above likely decisions | "Back to last task" and the title below the scope, then Next and Today when available | Keep one shortcut without a second list of tasks. |
| "3 tasks need you" | "3 decisions need you" | The bar counts decisions. One task can have two. |
| The first choice is marked on arrival | No choice is marked | An Enter meant for something else would send an answer. |
| **Allow once** on a closed row | **Review** | The row can cut the command. The server needs the id of the exact request. |
| "Likely next … in ~4m (CI 7/9)" | **Next**, only for a task whose shown wait is a timer | No data says when checks end, or that they lead to a decision. |
| "4 PRs merged" | Not shown | The task summary has no merge time. |
| "Issues ready for a task" on calm Tower | Not in this slice | Intake holds them. Slice 3 changes how a task starts from an issue. |
| `Esc` goes back to the last task | No key | Escape leaves a Ground page; one key has one meaning. |

## Plan

| Part | Content | Needs first |
| --- | --- | --- |
| a | The page heading on the four stations (§1) | Slice 1 in use |
| b | Answers as a list (§4), in every place a question is drawn | Slice 1 in use |
| c | The column, the frame, `J` and `K`, kept text, the removals (§2, §3, §7, §8) | a, b |
| d | The scope, the two lines, calm, and the return link (§5, §6) | c |

Parts a and b run in parallel. `main` is usable after each part. Parts c and d change the look of a page, so both need the owner's QA.

## Case tables

### Return link

| Path or trigger | Stored value | Shown on calm Tower |
| --- | --- | --- |
| No thread was opened in this project | None | No link |
| Open a thread, then Tower | That task | Link to it |
| Open a thread of project A, switch to project B | A task for each project | The task of B, or no link |
| Reload on Tower | That task | The same link |
| The task was archived or deleted | That task | No link; the record is dropped |
| Storage is blocked or damaged | Unreadable | No link, no error |
| The same project name on another host | A record for each host | The task of this host |

### Page state

| Decisions | Failed, no card | Unread project | Page |
| --- | --- | --- | --- |
| Some | Any | No | The column |
| None | None | No | Calm |
| None | Some | No | Calm |
| Any | Any | Yes | The warning with Retry, then what is known; never "No action needed" |
| Any | Any | The project list is unavailable | On a project page, the notice of the shell with its one Retry, then what is known; never "No action needed" |

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| Tower §1: "Nothing needs you" and separate sentences for zero and nonzero flight counts | Replaced by one action heading and notification sentence. The radar shows the counts. |
| Tower §6: the return link comes first and includes task state | Moved below the scope. The shortcut identifies the task by title only. |
| Tower §6: "Holding now" lists up to three tasks, timers first, then oldest holds | Removed. The radar links to holding tasks and Next shows the earliest timer. |
| Tower §6: scope on the right or below the list on narrow screens | Replaced by one centered column at every width when calm. |
| [Needs you spec](2026-12-15-needs-you-page.md) §4 "Rows": one group for each task with a header | Dropped because of §2. The title leads each row. |
| Needs you spec §4 "One open row": none is open on a phone | Dropped because of §2. |
| Summary line “3 cards · 3 tasks” | Dropped because it repeats the heading (§8). |
| Needs you spec §4 "Filters" | Dropped because of §8. |
| Needs you spec §4 "Empty state" and D9 "Clear skies" | Dropped because of §6 and the naming rule of the shell spec. |
| Needs you spec D6: failed tasks on the page, not counted | Dropped because of §7. |
| This spec before hearsay-tools/squawk#6301, §2: the squawk code ends the second line, or starts the title when another task has the same title. | Moved to rule 5 of the [shell spec](2026-12-18-four-stations-shell.md). |
| This spec before hearsay-tools/squawk#6301, §2: "Use the short task ID when a legacy task has no code." | Dropped because a task without a code shows none on every page. |

## Decisions

The owner approved the original decisions and drawing differences on 2026-12-25. The calm layout in §6 reflects the later approved mockup.

| # | Decision | Choice |
| --- | --- | --- |
| T1 | The unit of the heading | Decisions, as in the bar |
| T2 | Failed tasks | On Hangar, since slice 3 |
| T3 | Filters | Removed |
| T4 | Arrival | No answer is marked; the first answer takes `↓` and `Enter` |
| T5 | Facts with no data | Not shown, and not estimated |
