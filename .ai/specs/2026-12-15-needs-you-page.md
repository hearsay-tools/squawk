# Needs you: one tab in a task, one page in a project
Status: done

## Goal

Give every decision an agent asks for one place in a task and one place in a project.

Today the **Question** tab of a task shows one pending question and no other Supervisor Card. A merge card, a `start_task` card and a manual item live only in the card dock above the composer. The project has no list of single decisions: the Activity page lists one row per task and opens a sheet for it.

This spec adds two things and removes one:
- The **Needs you tab** of a task replaces the Question tab. It shows every open card of that task, one at a time.
- The **Needs you page** of a project, and of the workspace, lists every decision of every task. The user settles each decision on the page and does not open a task.
- The Activity pages lose the **Needs your decision** queue and its sheet.

It extends [Supervisor Card Views](2026-12-09-supervisor-card-views.md), where the Question tab was out of scope. The card record, the controller, the card routes, authority and the submit contract do not change.

## Out of scope

- **Working and Finished pages.** The owner's direction is three pages that match the sidebar groups (Needs you, Working, Finished) in place of Tasks and Activity. Only the first page is in this spec. The other two need their own design round after this work is in use.
- **Which rows the sidebar shows.** The preferred rule is recorded in D8. The sidebar task list does not change in this spec.
- **Settled cards.** The run keeps the last 16 closed cards with their outcome (`CARD_CLOSED_RETENTION_LIMIT`). No view shows them, and this spec adds none.
- **New card kinds or views.** The `pull-request` view of a `merge_pr` card belongs to [Decision Cards](2026-12-22-decision-cards.md) §1.
- **Machine names.** The `needs-you` webhook state, `hsq task wait --for attention` and the attention rungs keep their names and rules.
- **Settling several decisions in one step.** No multi-select and no bulk merge.

## Done when

- **Outcome:** A task with any open card shows a **Needs you** tab with a count; the tab shows each card with its full title, its context and its own view. The project navigation has a **Needs you** item with the count of tasks that need the user; its page lists every decision and each one can be settled there, the next one opening after it. The Activity pages show no decision queue.
- **Proof:** Unit tests for the page model, the tab rule and the action view; browser E2E with screenshots at 1440 × 1000 and 360 × 640, light and dark, for a task with a question, a merge card and two manual items, and for a page with decisions from three tasks; one E2E settles every decision of a page without a route change.
- **Failure:** `/tasks/:id/needs-you` for a task with no open card and no pending question goes to `/tasks/:id`, replacing the history entry. A decision another window settled shows "This no longer needs you" in its row and submits nothing.

## Evidence

Verified against `main` at `939a8c8fe`:
- **The tab shows for a question only:** `questionWaits` (`packages/contract/src/waiting-on.ts:194-198`) is true for an open blocking `question` card with an `askSeq`, or for an open human wait that has an `askSeq` and questions. `questionCapability` reads it (`packages/web/src/routes/task-thread/preview/task-preview-layout.tsx:191-194`) and `RunTabs` draws the link (`packages/web/src/routes/task-thread/run-header.tsx:453-458`).
- **The route and its redirect:** `tasks/:id/question` (`packages/web/src/routes.tsx:457-464`); `deriveTaskPage` sets `redirect` when the route is `question` and no question waits (`packages/web/src/routes/task-thread/preview/task-page.ts:124-127`).
- **One question, no switch:** `resolveQuestionPageTarget` picks the card the dock remembers, else the first (`packages/web/src/routes/task-thread/question-tab.tsx:32-58`). The tab has no control to pick another.
- **Whole page or side pane:** the view is beside Session when the side pane is on and the viewport is 1280 px or wider (`task-page.ts:128-132`, `preview/use-media-query.ts:4`); Session portals it into the pane (`question-pane.tsx:11-30`).
- **The pinned card:** `QuestionViewLayout` scrolls the context and pins the card under it (`packages/web/src/routes/task-thread/question-view.tsx:59-100`); the card may take up to 60% of the height (`question-view.css:13-15`). Below 768 px the view is one scroller (`question-view.css:1-4`).
- **The dock model is kind-free:** `buildDockModel` orders tabs and counts items for any card (`packages/web/src/lib/card-dock-state.ts:261-345`). A pill label holds 24 characters (`TAB_LABEL_MAX_CHARS`, `:37`).
- **Beside the Question view:** `besideQuestion` stops the dock from opening the question card and moves focus to the pane (`card-dock-state.ts:570-580`; set at `task-thread.tsx:322`).
- **Links to the route:** `run-header.tsx:454`, `ask-card-parts.tsx:866` (`Show context`), `activity-triage-drawer.tsx:59-64`, `activity-task-view.tsx:69`. The server, the CLI and browser notifications build no `/question` URL.
- **The Activity queue:** `decisionFor` makes one `DecisionRecord` for each task (`packages/web/src/routes/activity/activity-queue-model.ts:175-219`); a task with several cards is one row, "N actions … (+N more)" (`:103-123`). The section is `Needs your decision` (`activity-queue.tsx:282-295`).
- **The sheet's handlers:** `DrawerContentBody` (`activity-triage-drawer.tsx:417-500`) draws the card dock for `answer` and `card`, `ReviewPanel` for `review`, `FailedDrawerBody` (`:326-408`) for `failed` and `QuickReplyFallback` (`:129-190`) for the rest. A `permission` row is a link to the task (`activity-queue.tsx:131-136`); the sheet has no permission handler.
- **Project scope without the global API scope:** the sheet reads `useProjectRun(projectId, runId)` and passes `projectId` to each mutation (`activity-triage-drawer.tsx:425`, `:140`, `:336-339`).
- **The sidebar group:** `needsYou` (`packages/contract/src/attention.ts:271-273`) is true for an unarchived run on a rung that needs a person, or with an open card. The failed rung is not such a rung (`:102`, `:261`), so a failed run is in the group only while it has an open card. `bucketOf` uses it (`packages/web/src/lib/task-groups.ts:112-117`).
- **What a list row carries:** `RunSummary` (`packages/contract/src/runs.ts:521`) has `status`, `pinned` (`:609`), `statePreview` (`:628`) and `openCards` (`:632`). A card summary has `id`, `kind`, `authority`, `blocking`, `notify`, `phase`, `title`, `pr` and no `createdAt` (`packages/contract/src/cards.ts:160-169`).
- **Navigation:** core items are `NAV_ITEMS` (`packages/web/src/components/nav-items.ts:30-37`). The `badge` field is declared and nothing reads it; the Tasks item shows a dot when `listCounts(runs).waiting > 0` (`sidebar-view-tabs.tsx:56-61`, `app-shell-container.tsx:40`). Activity is an item the Activity feature adds (`packages/cezar/src/features/activity/index.ts:40-47`).
- **A read-only transcript exists:** `ActivityTaskView` draws a task's transcript with `AskCard readOnly` and `PermissionCard readOnly` (`packages/web/src/routes/task-thread/activity-task-view.tsx:56-118`) from `useTaskThreads` (`activity-tab.tsx:23-35`).
- **The sheet width:** 576 px, set in the triage drawer only (`activity-triage-drawer.tsx:40`, `:531`).

## Design

### 1. Names and routes

- The tab, the page, the navigation item and the dock strip say **Needs you**. The words "Question tab" and "Actions" are not used for these places.
- Task tab: `/tasks/:id/needs-you`, with `?card=<card id>` for one card. `/tasks/:id/question` is removed.
- Project page: `/p/:projectId/needs-you`. Workspace page: `/needs-you`.
- State labels stay plain. Which aviation words the cockpit uses for places is set by [the four stations spec](2026-12-18-four-stations-shell.md) §3, which replaced this spec's rule that such words appear only in the page's empty state.

### 2. The action view

One component draws one decision in both places. It replaces `QuestionViewLayout`.

- **One scroller.** The context comes first and the card follows it, in one scroll area. No part is pinned. This is the phone rule of today, used at every width.
- **Header line:** the card's full title, a `ReferenceChip` when the card has a pull request, a `RelativeTime` for its age, and the words "does not block the task" for a non-blocking card. The `Required` chip marks a blocking card. The selected tab names the kind, so the line carries no kind `Pill`.
- **Context:** the context of every card, except in the `pull-request` view, which folds it under **Details**, is drawn with `AskContext`, the agent response frame with its time and copy actions. The view draws no bare Markdown for a context.
- **Body:** the card's own view from the card view registry (`question`, `task-launch`, `checklist`, the field grid). The view gets the props it gets in the dock.
- **Arrival:** when the context and the card do not fit, the view opens at the top of the context and shows one row at the bottom edge, "Go to the answer", that scrolls to the card. The row goes away while the card's first control is in view. This is the folded row of `AskCard` today, used for every kind.
- **A pending question without a card** (a run saved before `hearsay-tools/squawk#5114`, or a run whose card slots were full) is drawn in the same view from the ask, as the dock does today.
- The card summary gains `createdAt`, so that a list row can show the age without the full run.

### 3. The task tab

- **Shows when** the dock model of the run has one item or more: an open card of any kind, or a pending question without a card. The label is **Needs you** with a `Count` of the items. The pending `StatusDot` shows while a blocking item is open.
- **Navigation inside the tab** is the dock's strip: the same pills, order, labels and **To do** group. No list column. The strip ends with the barrier text when two or more blocking items are open.
- **One open item**, in the action view. The tab and the dock share the open item of the run, as the Question tab and the dock do today.
- **Only this task.** The tab has no control that opens another task. After the last item settles, the tab goes to `/tasks/:id`.
- **Beside Session** (side pane on, 1280 px or wider): the dock keeps its strip and opens no card; a pill selects the item in the pane and moves focus there. This is today's rule for the question, for every kind. `besideQuestion` becomes `besideNeedsYou`.
- **Whole page** (side pane off, below 1280 px, or a phone): the strip scrolls sideways, then the action view.
- `Show context` on a dock question card links to `/tasks/:id/needs-you?card=<id>`.

### 4. The Needs you page

- **Which tasks:** unarchived root tasks for which `needsYou` is true. This is the sidebar's Needs you group, so the two always agree. Failed root tasks with no open card follow in a last section, **Failed**; they do not count in the navigation item (D6). A failed task with an open card is in the main list and counts, as in the sidebar.
- **Data:** the run list for the project page and the runs index for the workspace page. The page does not need the Activity feature. The row model moves out of `routes/activity/activity-queue-model.ts` into `lib/needs-you-model.ts` and reads `RunSummary`.
- **Rows:** one group for each task, in the look of today's queue row. The group header has the state dot, the state label, the task title, the time in state and a small **Open task** link. Under it is one row for each decision:
  - one for each open card (title, kind `Pill`, `ReferenceChip`, age);
  - one for the task's state when the state itself asks for the user: a permission, a review, a failure, or a reply to an agent that stopped. This row shows beside the card rows of the task. It is left out only when a card is that decision (see "Rows of one task").
- **Order:** groups by today's five tiers (`task-groups.ts:67`), then oldest first. Rows in a group in dock order.
- **One open row.** A click opens the row in place: the action view for a card, `ReviewPanel` for review, the failure body for a failed task, the reply body for a stopped agent, and `PermissionCard` for a permission. The first row is open on arrival at 768 px and wider; none is open on a phone.
- **Buttons on the row:** a manual item has **Done** and a `merge_pr` card has **Merge** on the closed row when its brief leaves nothing to decide, else **Review**, which opens the card. A row whose card has required fields has **Open** instead.
- **After a settle** the next row in page order opens, wrapping to the first remaining row. A row that closes another way does not move the open row.
- **Staying on the page:** no control in the settle path changes the route. The page keeps its scroll position while rows close.
- **Filters:** `PillTab`s with a `Count`: All, Required, then one for each kind present. Required includes blocking cards, questions, permissions, reviews and replies, not optional cards or failures. The filter is in the URL (`?kind=`).
- **Workspace page:** the same view, grouped by project first, as the workspace Activity page groups today. Every read and write passes `projectId`.
- **A read that failed:** the empty state shows only after a complete read. On the project page a failed run list shows an error line with **Retry**. For the workspace page the runs index gains `unread`, the ids of the projects whose runs it could not read; today it leaves such a project out and only logs a warning (`packages/cezar/src/server/workspace-routes.ts:269-270`). While `unread` is not empty the page shows "Could not read N projects" with their names above the list, and never the empty state.
- **Empty state:** the heading "Clear skies", a radar that plots every root task of the Working group (running tasks inside the dial, all other Working tasks on the dashed holding orbit), the line "T tasks in flight: N running, M holding. You get a notification when one needs you." and a button **See what's in flight** that goes to Working.
- **A phone:** the same list; an open row takes the full width.

### 5. Peek at the session

- An open row has **Peek at session**. It opens the 576 px sheet with the task's transcript, read-only, scrolled to the end, drawn by the parts of `ActivityTaskView`.
- The sheet has **Open task** and Close. Closing it returns focus to the row. The page behind it does not change.
- The sheet's width moves into `components/ui/sheet.tsx` as a named size, because two places now use it.

### 6. Navigation

- A core item **Needs you** is added to `NAV_ITEMS` after Tasks (order 15), for the project, and to `WORKSPACE_ITEMS` for the workspace. It is a navigation item like the others; the sidebar group headings stay fold toggles (D8).
- The item shows a `Count` of the tasks that need the user, in the pending tint. The dot on the Tasks item is removed: one fact, one place. The `badge` field of `NavItem` carries this count and is read by the desktop and phone navigation.
- On a phone the item is a tab and carries the attention badge that Tasks carries today.

### 7. Activity

- `ActivityQueue`, `ActivityTriageDrawer` and the attention half of `partitionActivity` are removed. The Activity pages keep the summary, the working rows, the flow and the peer views.
- The summary's **Needs you** cell stays and links to the Needs you page.
- A task whose state asks for the user (permission, a question, a review, a reply, a blocking card) is not listed on Activity.
- One case is on both pages: a task that is in the Needs you group only because of an open non-blocking card. Its agent still runs, waits outside or is done, so it stays in Activity's working rows with its "N actions" badge, and the badge links to the Needs you page.
- A failed task is not listed on Activity; it is on the Needs you page (§4).

## Plan

Four slices. Each keeps `main` green and usable.

1. **The action view and the tab.** `createdAt` on the card summary; the action view with one scroller and the header line; the tab rule, label, count and route; the redirect; the side-pane rule for every kind; the links of Evidence. Removes the Question tab.
2. **The page.** `lib/needs-you-model.ts`; the project page with groups, rows, in-place open for cards, review, failure and reply; filters; the empty state; the navigation item and its count.
3. **Permission in place and Peek.** `PermissionCard` on the page; the read-only session sheet; the named sheet size.
4. **The workspace page and Activity.** `/needs-you`; `unread` on the runs index; the queue and the triage drawer leave the Activity pages; the summary cell and the badges link to the page.

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| [Supervisor Card Views](2026-12-09-supervisor-card-views.md) "Out of scope": "**The Question tab and the side-pane Question view.** They behave as today…" | Dropped because this spec replaces both. Slice 1 edits the line to point here. |
| Supervisor Card Views §3: "**Beside the Question view:** while the side pane shows the Question view, the **Question** link moves focus to that view instead of opening the card" | Moved to this spec §3 "Beside Session", for every kind. Slice 1. |
| Supervisor Card Views §3 and D5: "`AskCard` omits its internal fold chevron inside the dock while keeping it in the Question tab and side-pane Question view" | Dropped because the action view has no pinned card to fold (§2). The dock rule stays. Slice 1. |
| Supervisor Card Views §3 "Arrival": "In the Activity drawer the first card is open at every width." | Moved to this spec §4 "One open row". Slice 4 removes the drawer. |
| [Supervisor Cards](2026-12-06-supervisor-cards.md) §5 "Card dock": "…above the composer and in the Activity drawer…" | Kept for the composer: one task, one dock. "and in the Activity drawer" is dropped because the drawer goes. The Needs you page is not a dock: it draws one row for each decision (§4). Slice 4. |
| Supervisor Cards §6 "Activity read model": "…update `isAttentionTask`…" | Dropped because the Activity pages list no attention tasks (§7). `openCards` stays on `activityRunSchema` for the badge. Slice 4. |
| Supervisor Card Views "Done when", Outcome: "In the task thread and in the Activity drawer, a task with open cards shows one strip…" | Kept for the task thread; "and in the Activity drawer" is dropped because the drawer goes and the page draws one row for each decision (§4). Slice 4. |
| Supervisor Card Views §2 "Host data": "The Activity drawer loads the ask from the run's history context… and passes no `replyDelivery`." | Moved to this spec §4: an open question row loads the ask the same way and passes the reply delivery, so **Write a reply** works on the page (D3). Slice 2. |
| Supervisor Card Views §2, `question` view: "In the drawer: `surface="question"`, no **Write a reply**, context above the card, as its `QuestionView` shows a question today." | Dropped because the drawer goes. The page and the tab draw the question in the action view (§2), with **Write a reply**. Slice 2. |
| Supervisor Card Views, State restore cases: "…first card in the drawer." (row 1) | Moved to this spec, State restore cases, "Open the Needs you page". Slice 4. |
| Supervisor Card Views, State restore cases: "The recorded card is a question and the side pane shows the Question view…" | Moved to this spec §3 "Beside Session": the rule holds for every kind. Slice 1 edits the row. |
| `question-view.tsx` doc comment: "the context scrolls, and the card slot stays pinned under it" | Dropped because of §2 "One scroller". Slice 1. |
| `activity-triage-drawer.tsx` doc comment: "It is 576 px wide, the cockpit's one sheet width" | Moved to the named size in `components/ui/sheet.tsx`. Slice 3. |

## Case tables

### Rows of one task

| Task | Rows on the page | Counted in the navigation item |
| --- | --- | --- |
| Waits on a question that a blocking `question` card holds | The card row only: the card is the question. | Yes |
| Waits on a question with no card (older run, or card slots full) | One state row, drawn from the ask. | Yes |
| Waits on a card barrier with two blocking cards | Two card rows; no state row. | Yes |
| Needs review, and has one manual card | The review row and the card row. | Yes |
| Agent stopped and waits for a reply, and has one `merge_pr` card | The reply row and the card row. | Yes |
| Needs permission, and has one card | The permission row first, then the card row. | Yes |
| Running, with one non-blocking card | The card row only. The task is also in Activity's working rows (§7). | Yes |
| Done, with one non-blocking card | The card row only. | Yes |
| Failed, with one open card | In the main list: the failure row and the card row. | Yes |
| Failed, with no open card | In the **Failed** section: the failure row. | No |

### State restore cases: the open decision

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Open the task tab with no `?card` | The item the dock remembers for the run, if any | That item; else the dock's arrival rule (first blocking item, else the first). |
| Open the task tab with `?card=<id>` of an open card | The card id | That card, and the dock memory takes it. |
| `?card=<id>` of a card that is closed or unknown | None | The arrival rule, and the parameter is removed from the URL. |
| Switch between two tasks that each remember an item | The item of each run | Each task shows its own item. |
| The open item closes in another window | An item id that is no longer open | The dock's after-settle rule for a card that closed another way: the next blocking item, else the strip with no open item. |
| The last item closes while the tab is open | None | The route goes to `/tasks/:id`. |
| Open the Needs you page | None: the page keeps no memory of the open row | First row open at 768 px and wider; none on a phone. |
| Reload the Needs you page with a filter | `?kind=` | The filter applies. At 768 px and wider the first row of the filtered list is open; on a phone none is, as on arrival. |
| A filter whose kind has no row any more | `?kind=` | All rows show and the parameter is removed. |
| The open row's task leaves the page (answered elsewhere, archived) | None | The row shows "This no longer needs you" until the user moves on; no other row opens. |

## Recorded decisions

Approved by the owner on 2026-12-15, in the design rounds of this spec's task:

| # | Decision | Accepted choice |
| --- | --- | --- |
| D1 | Name | **Needs you** for the tab and the page. "Actions" and an aviation label ("Holding") were not chosen: clarity first. The label of the page is now set by [the four stations spec](2026-12-18-four-stations-shell.md) §3; the route keeps this name. |
| D2 | Scope of the task tab | Inside a task the user handles that task only. No control goes to the next task. |
| D3 | The page as a mode | Every decision is settled on the page, in place, without opening a task. The next one opens after a settle. A sheet for the decision and a list with a detail column were not chosen. |
| D4 | Peek | A read-only session sheet is part of the first build. |
| D5 | The card is not pinned | One scroller: the context, then the card. The owner asked for it on 2026-12-15. The "Go to the answer" row of §2 is the author's proposal and is open for review. |
| D6 | Failed tasks | A failed task with no open card is listed on the page in a last section and not counted; with an open card it is in the main list and counted, as in the sidebar. Approved on 2026-12-16. |
| D7 | Order of work | Staged: the tab and the page first. Working and Finished pages are decided after use. |
| D8 | Sidebar | Preferred rule for a later change: every task that needs the user, and from Working and Finished only pinned tasks; no separate Pinned section. Pages are reached by navigation items, not by the group headings. Replaced by D3 of [the four stations spec](2026-12-18-four-stations-shell.md), which removes the sidebar. |
| D9 | Aviation theme | In copy that cannot be misread: "Clear skies", "See what's in flight". Replaced by §3 of [the four stations spec](2026-12-18-four-stations-shell.md). |
