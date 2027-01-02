# The thread: task facts and the decision beside the conversation
Status: done

## Goal

A thread answers "where does this task stand?" and "what must I decide?" without a click. A column at the right shows the facts of the task. When a decision waits, the same column shows the decision, and the conversation it is about stays readable beside it.

This spec is slice 5 of [the four stations shell](2026-12-18-four-stations-shell.md).

Visual target: `thread` in [`fable-easy/`](../../docs/mockups/cockpit-concepts/fable-easy/) for the facts, and `thread-call` in [`fable/`](../../docs/mockups/cockpit-concepts/fable/) for the decision. Where a drawing and this spec differ, this spec wins; "Differences from the drawings" lists each case.

## Out of scope

- Numbered marks on parts of the conversation. An agent cannot name a part of it today; a later spec can add this.
- A measure of the used context, and the time spent in each stage. No data exists for them.
- Three columns at once: the conversation, this column and the side pane.
- The strip "Ready for review" and the permission card. They stay where they are.
- The phone keeps its status line, its card dock and its tabs.

## Done when

- **Outcome:** On a desktop a thread shows its stage, waits, workers, branch and agent beside the conversation. An open question or card stands beside the conversation too, and its links open the evidence on the same screen. At 1,440 px the text of the conversation is 692 px wide with the facts and with the decision beside it.
- **Proof:** Browser E2E with screenshots at 1440 × 900, light and dark: a running task; a task with one question; a task with a question and a merge card. One E2E measures 692 px of text with the task list and the facts open at 1,436 px. One E2E answers a question in the column and sees the facts return. One E2E opens a file from a card and sees card and file together. One E2E changes a field of a card, moves the card to the dock and back, and finds the edit. The phone pictures at 390 × 844 do not change.
- **Failure:** With no live data the column shows the facts it has and leaves the stage out. While the server is lost, the last known facts stay and are marked "Last known facts", and the stage is left out until fresh data arrives (hearsay-tools/squawk#6188). A decision is never hidden: where the column does not fit, it is in the dock, as today.

## Evidence

Read on `main` at `b04139692`. Widths follow from the styles and constants.

- **The reading column** is a box of 820 px with 64 px of space inside on each side, so text and cards are 692 px wide. With the side pane open the space is 18 px, and the width of the text follows the divider (`packages/web/src/routes/task-thread/session-layout.css`).
- **At 1,440 px with the task list open** the page is 1,192 px wide. A column of 288 px leaves 904 px; one of 452 px leaves 740 px.
- **The facts are in two places today:** the popover of the Activity control in the header, and the Overview tab. They draw mostly the same sections (`run-activity-dock.tsx`, `activity-board.tsx`).
- **Decisions are docked** over the message field, at most 70% of the window high. With the side pane on, the Needs you tab draws the open card beside the conversation, but then no evidence fits.
- **What a card links to today:** a question can scroll to the place where it was asked. A merge card opens GitHub, although the task has its own page for that pull request. With the side pane on, a file link opens Changes there when Changes is shown and the file changed, else Files. With it off, the link opens the Files page without the conversation.
- **Permission** is drawn in the conversation, normally under the command it is about.
- **Drafts:** the answer to a question is stored for the page. The edits of every other card are lost when the card moves between the dock and the Needs you tab as a whole page; beside the conversation they stay (`use-card-form.ts`).

## Design

### 1. The column

- It is on the Session tab only, at the right of the conversation and the message field, under the header. The other tabs use the whole page.
- **It is 452 px wide** with the facts, with an open decision and with a folded one. So a fold, an arrival or an answer does not move the conversation.
- **It shows from a page width of 1,188 px** (728 + 8 for a scrollbar + 452). The space beside the text shrinks from 64 to at least 18 px, so the text keeps its 692 px. This is the real width of the thread, without the task list and the New task panel. The side pane keeps its own rule: a window of 1,280 px or more, less the New task panel.
- Below that width the thread is as today.
- With the wide reading width of the settings, the conversation fills what the column leaves, up to 1,180 px. The width at which the column shows does not change.
- A thread that shows the column does not repeat the step, the workers and the cost in the Activity control. The status and the branch stay in the header.
- **The side pane replaces it.** One thing stands at the right of the conversation at a time. When the side pane closes, the column is back.
- The Activity control in the header, and the key `]`, hide and show it. The choice is stored for this browser, one choice for all tasks. Where the column does not fit or the side pane is open, the control opens the popover, as today, and `]` does nothing.

### 2. The facts

In this order. A row without content is absent.

| Row | Content | Opens |
| --- | --- | --- |
| Stage | Plan, Build, Verify, Land, the current one with its own bar color and full ink; the start time | Nothing |
| Waits | What the task waits for, with the time left | The list of waits with their actions |
| Workers | The count by state | The workers |
| Subagents | The count by state | The subagents |
| Plan | The number of finished steps of the agent's plan | The plan |
| Workflow | Its name, only with more than one step or a line of a plugin | The steps and the lines of plugins |
| Branch | The pull request with its state, or "No pull request"; the number of changed files | Branch, base and worktree |
| Agent | Runner, model and cost, by the user's setting for costs | Tokens and effort |

- A row opens in place, with the section of today's popover. The open rows are remembered as the popover remembers them.
- The stage comes from the live data of [slice 4](2026-12-28-in-flight-page.md). A thread that shows it counts as watching for the check state. A task with no stage has only its start time in that row; a queued task that never started has its place in the queue there. A done, cancelled or archived task shows no stage, also when the live data still has it.
- A finished task shows the same rows, with the finish time.
- A task with no worktree of its own, or whose worktree is not created yet, has the Branch row only when it created a pull request.
- When the column is hidden, the Activity control shows its short facts again, as today. A click on it brings the column back (§1).
- A worker task shows the same rows. The live data lists the workers of a root task in the entry of that task, each with its own stage; a worker shows that stage, never the stage of its root task. A worker of a worker is not in the live data, so it has no stage.

### 3. The decision

- When a question or a card waits, the column shows it in place of the facts, in the frame of Tower. Order, arrival and the next card after an answer follow the rules of today's dock. One card is open; each other card is one folded card under "After this", and all manual items together are one, To do.
- **A fold control closes the card.** Then each waiting card and To do is one folded card over the facts. It keeps the surface and the top line of the open card: the kind, the time it waits, Optional, and **Open** in the place of **Fold**. Its title is below that line; To do with several items shows the first title and the number of the others. A click on it opens the card. So an optional item does not hide the facts for days.
- A notice that a task could not resume stands over the facts until the user closes it.
- Under the cards of "After this" stand two short rows, Task and Branch, that open the facts.
- Where the column does not fit, the decision is in the dock.
- The decision scrolls inside the column. Its buttons stay in view.
- The message field and the line over it keep their text and their rules of today.
- **Hidden with `]`,** or with the side pane open, the decision is in the dock, as today. So it is never out of sight.
- A decision that arrives does not take the focus and does not move the reading position. When the last one is answered, the facts return.
- **A move keeps the work.** Each edit and each choice in a card stays when the card moves between the column, the dock and the Needs you tab. For this, part b stores the edits of every card for the page, as answers to questions are stored today.
- **A move keeps the focus.** When the focus is in the card that moves, it goes to the same control in the new place, else to the frame of the card. "Go to the question" finds the decision where it is.

### 4. The evidence

A link in a decision in the thread, including the Needs you tab, opens its evidence in the side pane, and the decision moves to the dock under the conversation. So both are on the screen. Below the width of the side pane the link keeps its usual destination. Links in the conversation, Tower and Hangar, and clicks that open a new tab or window, do not change.

| Decision | Link | Opens |
| --- | --- | --- |
| Question | **Where asked** | Scrolls the conversation to the question; nothing moves |
| Any, a file of this task in its text | The file name | Changes, at that file; Files when the file has no change |
| Merge | **Pull request** | The page of the task for that pull request; GitHub when the task has none |
| Review comments | The file name over a thread | Changes, at that file; Files when it has no change; the thread on GitHub when the task does not have the file |
| Any, a report | Its name | The report |

A file link waits for Changes to load. If Changes cannot show the file, Files opens instead. A review thread whose file is known to be unavailable links directly to GitHub. A failed read does not prove that the file is unavailable. Files offers the GitHub link if it cannot show the file. A worktree HTML report opens rendered, even if the file changed.

This is the exception to the focus rule of §3: the focus goes to the side pane, then to the file or title when it arrives. When the pane closes, the decision returns to the place that §1 and §3 give it. If the link opened the pane, focus returns to the latest link, or to the message field when the card is gone. Closing does not interrupt work in another field.

**When the switch was off, the side pane opens for a time only.** The stored choice of the user, on or off and which tab, does not change. The user can go to another tab of the side pane meanwhile. It closes when the user closes it, when the last decision is answered, dismissed or withdrawn, when the pane no longer fits, on a change to another task and on a reload. A pending answer or a refusal keeps the pane open. A late or failed read does not settle a decision.

**Back** follows the tabs visited in the pane and then returns to the page that opened it. Reloading a temporary entry or returning to it after the pane closed shows Session instead. A copied address still opens the usual page.

When the side pane is already on, it stays on, and a link works as a tab does today: Changes and Files are stored as the tab, the page of a pull request and a report are not. With the side pane already on, a link to a worktree HTML report shows it in the pane without saving a tab; returning to that address with **Back** or reloading it shows the full-screen reader.

### 5. Keys

`]` hides and shows the column. It joins the one table of keys of shell spec §9. `J` and `K` stay the next and the previous task.

## Differences from the drawings

| The drawing | This spec | Why |
| --- | --- | --- |
| "Step 3 of 5", times for each stage | The stage only | Every real task has one step; no data has the times |
| Context "62%" | Not shown | The runners do not report one comparable number |
| "3m of 10m" | "7m left" | It answers the question in fewer words |
| Host | Not shown | The bar names a host that is offline or degraded |
| Evidence with the numbers 1 and 2 | Links that open the evidence | A card cannot name a part of the conversation |
| "Or write a different answer…" in the message field | The text of today | With several open cards a message answers none of them |
| The branch name in the column | In the header | The header is its place (shell spec §6) |
| Header in one row, tabs "Thread" and "Activity" | The header and tabs of today | Not part of this slice |
| "Next call `K`" | Not shown | `K` is the previous task; Tower has the next decision |
| Hold | Not shown | No such control exists |
| A button in the header for the column | The Activity control | The drawn icon already means the side pane |

## Decisions

The owner approved these, and the table of differences from the drawings, on 2026-12-28.

| # | Decision | Choice |
| --- | --- | --- |
| T1 | What stands beside the conversation | One thing at a time: the side pane, else a waiting decision, else the facts |
| T2 | The width of the text | 692 px at 1,440 px with the task list open, with the facts and with a decision |
| T3 | An optional item that waits for days | The user can fold a decision to a small card over the facts |
| T4 | Evidence of a decision | A link opens it in the side pane for a time; the stored choice of the pane does not change |
| T5 | Work in a card | Edits stay when the card moves |

## Plan

| Part | Content | Needs first |
| --- | --- | --- |
| a | The column with the facts, its width rules, the Activity control and `]` (§1, §2, §5) | The stage of slice 4 |
| b | The decision in the column (§3) | a |
| c | The links from a decision to its evidence, and the side pane that opens for a time (§4) | b |

`main` is usable after each part. Each part needs the owner's QA.

## Case tables

### What stands at the right of the conversation

| Page width | Side pane | Column hidden | Decision waits | At the right | The decision |
| --- | --- | --- | --- | --- | --- |
| 1,192 px | Off | No | No | Facts | None |
| 1,192 px | Off | No | Yes | Decision | Column |
| 1,192 px | Off | Yes | Yes | Nothing | Dock |
| 1,187 px | Off | No | Yes | Nothing | Dock |
| 1,192 px | On, Changes | No | Yes | Changes | Dock |
| 1,192 px | On, Changes | No | No | Changes | None |
| 1,192 px | Off | No | Yes, folded | A folded card, then the facts | A folded card in the column |
| 1,192 px | On, Needs you | No | Yes | The decision, as today | Side pane |
| A phone | None | - | Yes | Nothing | Dock |

### The facts

The rules of §2 decide each row; the table shows examples. A row that the table does not name still shows when it has content.

| Task | Its own worktree | Rows |
| --- | --- | --- |
| Running, one worker, no pull request | Yes | Stage, Workers, Branch, Agent |
| Holding for checks | Yes | Stage, Waits, Branch, Agent |
| Queued, never started | Not created yet | Its place in the queue in the first row, Agent; no Branch |
| Running, no report and no pull request | No | The start time without stages, Agent; no Branch |
| Done, cancelled or archived | Yes | The start and finish time, Branch, Agent |
| Done, cancelled or archived, no pull request | No | The start and finish time, Agent; no Branch |
| Worker in a shared workspace | No | The start time, with a stage only when it reported one or created a pull request; Waits; Branch only when it created a pull request; Agent |
| Failed | Yes | The stage in which it stopped, while the live data has the task; Branch; Agent. The error stays where it is today |
| Live data not available | Yes | All rows; the first one has the start time without a stage |

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| [Tower spec](2026-12-25-tower-page.md), Out of scope and §3: the card dock of a thread keeps its layout | Replaced by §3 where the column fits. |
| [Card views spec](2026-12-09-supervisor-card-views.md) §3: one card strip over the message field at every width | Replaced by §3 where the column fits; it stays in the dock. |
| [Supervisor Cards](2026-12-06-supervisor-cards.md) §5 "Card dock": a task draws its open cards in the dock above the composer | Replaced by §3 where the column fits; it stays in the dock. |
| Card views spec §2: form values stay in the dock, by card id | Extended by §3: they are stored for the page, so they also stay when the card moves. |
| [Needs you spec](2026-12-15-needs-you-page.md) §3: beside the Needs you tab the dock shows only its strip | Stays. |
| Shell spec §6, D21 and its case "A thread at 1440 px": the reading column is 820 px | Stays without the column. With it the box is at least 728 px and the text stays 692 px. |
| In flight spec §2: check states are read while somebody watches In flight or Tower | Gains a thread that shows the stage. |
| Card views spec, D1: a list with folded rows was not chosen | Stays in the dock; in the column the other cards, and a folded decision, are folded cards (§3). |
| Card views spec, D1: a stack with every card open and a next/previous pager were not chosen | D1 no longer lists these alternatives. Neither was chosen. |
| Card views spec, D5: the active tab of the strip is the one fold control | Stays in the dock; the column has its own fold control. |
| Shell spec §9: the table of keys and the list of bare keys | Both gain `]`. |
| [Hangar spec](2026-12-27-hangar-intake-new-task.md), Out of scope: the review and merge screens are slice 5 | Refined by "Out of scope", §3 and §4: a merge card shows in the column; the strip "Ready for review" stays where it is. |
| Shell spec, Plan row 5: "a decision card beside the evidence it refers to" | Changed there with this spec (§3, §4): beside the conversation, with links that open other evidence. |
| Doc comment of `run-activity-header.tsx`: the Activity control opens the popover at every desktop width | Replaced by §1. |
| Thread spec, Failure: while the local server is stopped and the browser is online, the last values stay | Replaced by Failure: while the server is lost, the column marks the facts "Last known facts" and omits the stage until fresh data arrives. |
| Thread spec, the Stage row: Plan, Build, Verify, Land "with the current one marked" | Replaced on 2026-12-30: the row names the mark, its own bar color and full ink. |
| Thread spec, §1 to §3: the facts and a folded decision are 288 px wide and show from 1,156 px; a folded decision is a flat row | Replaced on 2027-01-02, approved by the owner: the column is 452 px wide in every state, shows from 1,188 px, and a folded decision stays a card. |
| Thread spec, §4: below the width of the side pane the link opens the page of the evidence | Replaced by §4: below that width the link keeps its usual destination. |
| Thread spec, §4: the side pane opens for a time only | Limited by §4 to when the switch was off. An already open pane stays open. |
