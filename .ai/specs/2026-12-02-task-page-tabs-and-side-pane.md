# Task page: every view is a tab, one switch keeps Session beside it
Status: done

> Mockups, with a clickable prototype: [mockups.html](assets/2026-12-02-task-page-tabs-and-side-pane/mockups.html).
> Open the file in a browser. Proposal A on that page is this spec. Where the two differ,
> this spec wins.
>
> Questions, agents and the phone: [mockups-round-2.html](assets/2026-12-02-task-page-tabs-and-side-pane/mockups-round-2.html).
> Its frames carry the names this spec uses (Q1 to Q4, G1 to G3, P1 to P7).

## Goal

The desktop task page opens a view in five ways today. This spec replaces them with one
rule: a tab picks the view, and one switch decides if Session stays beside it.

| View | Control today | Where it shows today |
| --- | --- | --- |
| Session, Commits, Files, a linked PR or issue | Tab | Whole page |
| Changes | Tab, and also the `Split view` button | Whole page, and also beside Session from 1280 px |
| Preview | `Preview` button | Beside Session from 1180 px; in place of the transcript below that; the whole screen on a phone. It has no tab. |
| Activity | Status pill | A popover below 1600 px. A sidebar beside Session from 1600 px, and a popover again while another pane is open. |
| Report | Card in the transcript | Beside Session. It covers the other panes until it closes. |

After this work:

1. **Every view is a tab.** The tab row holds Session, Activity, Changes, Commits, Files,
   Preview, each linked PR and issue, and each report that the task published.
2. **Side pane off: the selected tab takes the whole page.** This is how the tabs work today.
3. **Side pane on, from 1280 px: Session stays on the left and the selected tab shows on the
   right.** The browser remembers the switch and the tab, so the next task opens the same way.
4. **The title row holds the status and the run actions menu.** Archive keeps its slot. Hand
   off moves into the menu on every width; a task that notifies shows a mark beside the status.
5. **The status pill opens the Activity popover at every desktop width**, wherever Session is
   on screen. The Activity tab holds the same content when the user wants it to stay.

The `Split view` button, the `Preview` button, the pane's `Changes ×` bar, the preview
toolbar's `Session` button on desktop, and the 1600 px Activity sidebar go away.

Three more surfaces open from the right today, each as a modal sheet with its own width:

| Surface | Opens from | Shape today |
| --- | --- | --- |
| Question context (`AskContextSheet`) | `Show context` on the pending question in Session | 540 px. It holds the context only; the answer controls stay behind the overlay. |
| Triage drawer (`ActivityTriageDrawer`) | `Answer` on the project and global Activity pages | 512 px. It holds the context, the question and the answer controls in one scroll. |
| Subagent transcript (`SubagentSheet`) | A subagent row | 576 px. It holds a transcript. |

The same rule covers them:

6. **Inside a task, a view is a tab.** A pending question is a tab. A subagent or a supervised task
   opens inside the Activity tab, where its row is.
7. **Outside a task, one sheet.** The Activity pages keep the triage drawer, because no task
   page is under it. It has one width.
8. **A question has one layout.** The context scrolls. The question and the answer controls
   stay pinned under it.

`AskContextSheet` and `SubagentSheet` go away. The task page then opens no sheet.

## Terms

- **View**: what one tab shows. A view has one route.
- **Side pane**: the right-hand pane of the task page. It exists from 1280 px.
- **Side-pane switch**: the one control at the end of the tab row. It turns the side pane on
  and off.
- **Side tab**: the tab that the side pane shows. Session is never a side tab.
- **Fixed tab**: Activity, Changes, Commits, Files or Preview. Every task has the first four;
  Preview shows where the host can preview and the task has a worktree. A linked PR, a
  linked issue and a report are not fixed tabs.
- **Open tab**: Question. It shows only while a question waits. It is not a fixed tab, so the
  side pane does not remember it.
- **Report tab**: the tab of one report that the task published. It is not a fixed tab and
  not an open tab. It behaves like a linked PR.
- **Supervised task**: a task that this task supervises, however it started. A worker is one
  today.
- **Agent**: a subagent of the task, or a supervised task. An agent is a row of Activity. It
  is never a tab.
- **Question view**: what the Question tab and the triage drawer show for one pending
  question. The question is for the user or routed to this task's supervisor; the view is
  the same for both, and only its card differs.
- **Routed question**: a question that this task routed to its supervisor, such as a
  worker's question to its parent. The supervisor answers it, not the user here.

## Behavior

### Tabs

The order has three groups: Session and the fixed tabs (Activity, Changes, Commits, Files,
Preview); the open tab (Question); the linked items and the `+N` menu. The linked items are
the linked PRs and issues in today's order, then the report tabs, newest first. A fixed tab
never moves when the open tab or a report tab appears. When the row runs out of room, the
linked items, report tabs included, fold into `+N` first, as today. If the row still does
not fit, it scrolls sideways on one line, as on a phone, and the active tab scrolls into view.
A tab is a link to its route, as today.

| View | Route | State |
| --- | --- | --- |
| Session | `/tasks/:id` | exists |
| Activity | `/tasks/:id/activity` | new |
| Activity, on one agent | `/tasks/:id/activity/agent/:agentId`, `/tasks/:id/activity/task/:taskId` | new |
| Changes | `/tasks/:id/changes` | exists |
| Commits | `/tasks/:id/commits`, `/tasks/:id/commits/:sha` | exists |
| Files | `/tasks/:id/files` | exists |
| Preview | `/tasks/:id/preview` | new |
| PR, issue | `/tasks/:id/pr/:n`, `/tasks/:id/issue/:n` | exists |
| Question | `/tasks/:id/question` | new |
| Report | `/tasks/:id/report/:reportId` | new |
| An HTML file of the worktree | `/tasks/:id/report?path=…` | exists as a full-screen reader |

The Preview tab shows under the rule of today's Preview button: the run has a worktree and
`previewAvailable` holds. Its label is today's `previewToggleLabel` (`Preview`,
`Preview :5173`, `Preview :5173 +1`, `Preview · agent`); the port uses the quiet count slot
of `TabLink`. A `StatusDot` in the success tone shows while frames flow.

### The side-pane switch

The switch is a `Button` (`ghost`, `icon-sm`, `aria-pressed`) at the end of the tab row. It is
the only control there. It renders from 1280 px on every tab that can show in the side pane.
It is pressed while the side pane is on.

| The user clicks | Side pane off | Side pane on |
| --- | --- | --- |
| Session | Session, whole page. | No change. Session is always on the left. |
| Another tab | That tab, whole page. | That tab on the right. Session stays mounted on the left: its scroll position, composer draft and live stream do not change. |
| The switch | The side pane turns on. From Session, it shows the saved side tab. From another tab, Session comes in on the left and that tab moves to the right. The URL does not change. | The side pane turns off and the page goes to `/tasks/:id`: Session, whole page. |
| The status pill | On Session: the Activity popover. On another tab: a static chip, as today, because Session is not mounted. | The Activity popover. While the side pane shows Activity, the pill is a static chip and opens nothing. |

With the side pane on:

- The header (title row and tab row) spans both panes, because the tab row controls both.
- The Session tab and the side tab are both marked: the side tab with the accent underline
  and `aria-current="page"`, Session with a neutral underline.
- At `/tasks/:id` the side pane shows the saved side tab. A click on a side tab goes to that
  tab's route. Both URLs show the same screen.
- A view has the same content and actions in the side pane as on the whole page. Its layout
  may fold: the Changes tree stacks above the diff in a narrow pane, as today.
- The side pane scrolls on its own and marks itself `data-scroll-root`. The shell's main does
  not scroll.
- The divider between the panes resizes them, as today.
- The review strip stays pinned under both panes.

Below 1280 px the switch does not render and the side pane does not show. The saved choice
stays as it is. Every tab takes the whole page.

Until slice 6, a tab that had no side-pane layout yet took the whole page in both modes, and
the switch did not render on it. The [plan](#plan) removed the case slice by slice; after
slice 6 (hearsay-tools/squawk#4744) every tab has a side-pane layout. The full-screen reader of
a worktree HTML file (`/tasks/:id/report?path=…`) is not a tab and shows alone.

### What opens a view from the transcript

One rule: an action that opens a view goes to the view's route. The side pane then shows it
beside Session when it is on; otherwise the view takes the whole page.

| Action | Today | After |
| --- | --- | --- |
| A server card's `Open`, `View`, `Run and open` or `Start again` | Opens the preview pane. Only the card sends `run`. | Goes to `/tasks/:id/preview` with the same request. Only the card sends `run`. |
| A link to a changed file, while the side pane shows Changes | Reveals the file in the pane. | No change. |
| Any other file link | Opens Files. | Opens Files. |
| `Show context` on the pending question (`Context` on a phone) | Opens the context in a sheet. | Slice 7: goes to `/tasks/:id/question`. |
| A subagent row in the Activity tab or in the Activity popover | Opens the subagent sheet. | Slice 8: goes to `/tasks/:id/activity/agent/:agentId`. The popover closes. No transcript row opens a subagent. |
| `Read report` on a report card | Opens the report in the pane, on top of what the pane shows. | Slice 6: goes to `/tasks/:id/report/:reportId`, the report's tab. Before slice 6 nothing changed; see [Report until slice 6](#report-until-slice-6). |

### Preview

- Preview is a view like the others. Leaving the tab closes the stream, as closing the pane
  does today. A registered server keeps its own lifetime.
- `cez-preview-tasks` keeps each task's target and pane width. Its `open` field is no longer
  read: the route says if Preview shows.
- A restored target never carries `run`, as today.
- The toolbar loses `Close preview` and `Session` at every width. The tabs and the switch do
  both jobs.
- Below 1280 px Preview takes the whole page under the header. Preview's
  takeover state, where the pane replaced the transcript and a `Session` button led back, is
  removed.
- `/tasks/:id/preview` on a task where Preview cannot show (no worktree, or the host cannot
  preview) goes to `/tasks/:id` and replaces the history entry. It waits until the run and
  the health payload have loaded.

### Report until slice 6

This rule ended with slice 6 (hearsay-tools/squawk#4744), which made each report a tab and
removed `?report=`, the report's pane, its takeover, its `Conversation` back control and
`PREVIEW_DOCK_QUERY`. Until then, slices 2 to 5 did not change the report: `Read report`
opened the report in the right-hand pane through `?report=`:

- From 1180 px (`PREVIEW_DOCK_QUERY`) the report showed beside Session. This held with the
  side pane off too. With the side pane on, the report covered the side tab until it closed.
- Below 1180 px the report took the page under the header, and `Conversation` led back.
  On a phone it filled the screen.

### Reports

A report is not ephemeral. The user comes back to it, so each report is a tab like any other.

- Each report that the task published is its own tab. The tab shows while the report exists.
  Its label is the report title.
- The tabs come from the task's published report artifacts: the rows that the Reports page
  lists for this task (`reportSchema` in `packages/contract/src/reports.ts`: id, runId, title,
  createdAt). The tab row and the Reports page have the same members. Slice 6 reads them from
  the Reports page's source, not from the raw artifact list (`/runs/:id/artifacts`): that list
  is empty when the scan of the run's files fails or hits its limits, and the Reports page
  then keeps its cached rows.
- The route is `/tasks/:id/report/:reportId`. `reportId` is the report's `id`. It is the
  artifact id that `?report=` and `?artifact=` carry today, so the identifier does not change;
  only its place moves from the query to the path. The Reports page links to this route.
- `/tasks/:id/report?path=…` stays the full-screen reader for an HTML file of the worktree,
  opened from Files. Such a file is not a published report and gets no tab.
- A report tab behaves like a linked PR. With the side pane off it takes the whole page. With
  the side pane on it shows on the right, beside Session. It never becomes the saved side tab
  (`cez-side-tab`).
- `Read report` on a card goes to the report's tab. The report no longer covers another pane.
- A route that names a report the task does not have goes to `/tasks/:id` and replaces the
  history entry. It waits until the report list has loaded. A failed read of the list does
  not count as loaded, and the page does not move.
- After that redirect, one notice (the cockpit's toast, default tone) says "Report missing or
  deleted". It adds the report's title when the link knew it: `Read report` on a card and a
  Reports page link carry the title; a typed, pasted or bookmarked URL does not. The notice
  shows once for each history entry, and never without the redirect: not while the list
  loads, not after a failed read and not with the Reports feature absent
  (hearsay-tools/squawk#4800).
- When the Reports feature is absent, the list never loads: no report tab shows, no reports
  request is sent, and the route does not move. The report's own read decides what shows
  (coordinator decision of 2026-12-03 on hearsay-tools/squawk#4744).
- An old publication link (`/tasks/:id/report?artifact=…`) goes to the report's tab when the
  artifact is a report by the Reports index's rule (its name ends in `.html` or `.htm`), and
  to Files otherwise. Each replaces the history entry.
- `/tasks/:id/files?artifact=…` for a report goes to its tab and replaces the history entry,
  from any source (a pasted link or a row in Files); another artifact stays in Files. The
  report rule is the same as for `/report?artifact=…` (`usePublicationKind`). A failed read
  of the artifact's metadata stays in Files, which shows the artifact's own read, so the two
  links never send each other back and forth. With the side pane on and Files the saved side
  tab, `/tasks/:id?artifact=…` follows the same rule.

### Activity

- The Activity tab shows `ActivityBoard` on the whole page and as the side pane's content: a
  status card over the run's work and the session's facts, in two columns where the tab is at
  least `56rem` wide and in one column below (docs/areas/web-ui.md, Task Activity tab). The
  status popover keeps `RunActivityDock` in its `panel` presentation.
- Where Session is on screen (the Session tab, or any tab with the side pane on), the status
  pill opens the same popover at every desktop width. The sidebar that showed from 1600 px
  and its rule (`ULTRAWIDE_ACTIVITY_QUERY`) are removed.
- On another tab with the side pane off, the status is the static chip, as today.
- The side pane keeps its own width for Activity and starts at the pane's minimum width.

### Question

Frames Q1 to Q4 show this section.

- The Question tab shows while the task has a pending question, whoever answers it. There
  are two kinds, and one Question tab serves both:
  - A question for the user: the run record has an open human wait that an agent opened,
    the wait carries at least one parsable question, and the transcript shows its card (the
    wait has its `askSeq`).
  - A routed question: this task routed the question to its supervisor.
  One predicate, `questionWaits(run)` (`packages/contract/src/waiting-on.ts`), names both:
  an open human wait that carries a question whose card the transcript shows. A routed
  question keeps that wait open until the supervisor's reply delivers it, or until the question
  closes unanswered (hearsay-tools/squawk#4797). The tab, its dot, the `/tasks/:id/question` route, `Show context` on the pinned card and the answer-draft
  drop all read it. These waits ask no question: a monitoring-line wait, a schedule gate, a
  native ask with no parsable questions, and a `cezar_ask` wait before its turn end shows the
  card. A recovered or legacy ask carries its card on its wait, as a live ask does
  (hearsay-tools/squawk#4798): restart recovery reads the pending ask's questions and context
  onto the wait it opens or surfaces. For a wait without a card the task still needs the user and its status says Needs you
  (`asksQuestion` is unchanged), but no Question tab shows; Session's composer answers it.
  The cockpit reads the rule from the run record, never from events. Later links to
  `/tasks/:id/question`, such as `Open task` in the Activity drawer (slices 9 and 10), use
  the same predicate.
- The tab carries a `StatusDot` in the pending tone. It shows on every tab of the task, so a
  question is visible from Changes or Preview too. A permission request is not a question
  and adds no tab.
- The Question view has two parts. The context (`AskContext`) scrolls. The question and the
  answer controls (`AskCard`) stay pinned under it. A question with no context shows the
  card alone, at the top of the view.
- For a question for the user, the view's card has the same controls as the pinned card in
  Session: the options, `Write a reply`, the comment, Stop and Finish. In place of `Show
  context` it has `Show where it was asked`, which goes to Session and reveals the question's
  place in the transcript.
- For a routed question, the view's card is the read-only `RoutedAsk` body: the questions,
  the line that it is answered in the parent task, and a link to the parent. It has no
  answer controls. The rules below on the answer draft and the folded row apply to a
  question for the user only.
- Only the card differs between the two kinds. The tab, the view and its layout are the same.
  E5 of hearsay-tools/squawk#4589 makes a routed question an ordinary pending ask whose answer
  controls follow the actor and its grants. That change then touches only the card.
  `RoutedAsk` stays until E5.
- Session keeps its pinned card for a quick answer. `Show context` on the pinned card goes to
  `/tasks/:id/question` for both kinds; no sheet opens.
- One answer form shows at a time. While the side pane shows the Question view, the pinned
  card in Session is the folded row (`FoldedAskRow`). A click on the row moves focus to the
  first option in the side pane.
- The answer draft belongs to the question id, not to the place that shows it: the chosen
  options, the typed other answers, the comment, the mode (`Options` or `Write a reply`) and
  the step of a stepped question. A move between Session and the Question tab, in either
  direction, keeps all of them. `useUnsentDraft` reports the draft once.
- The reply text is the task's composer draft, as in Session today. `Write a reply` in the
  Question view shows that draft: text typed in Session is there, and text typed there is in
  Session's composer afterwards.
- After the answer is delivered, the tab goes away. The page then follows the rule of the
  side-pane switch for a tab that no longer exists; see the
  [state restore cases](#state-restore-cases).
- A new question changes no route and no pane. The tab appears with its dot.

| The user clicks | Side pane off | Side pane on |
| --- | --- | --- |
| `Show context`, or the Question tab | The Question view, whole page. | The Question view on the right. Session stays mounted on the left with the folded row. For a routed question Session keeps its read-only card, because it holds no answer form. |
| The switch, on the Question tab | The side pane turns on: Session on the left, the Question view on the right. The saved side tab does not change. | The side pane turns off and the page goes to `/tasks/:id`: Session with its pinned card. |
| Send, or an option that sends | The page goes to `/tasks/:id` and replaces the history entry. | The side pane shows the saved side tab. The URL becomes `/tasks/:id`. |

### Subagents and workers in Activity

Frames G1 to G3 show this section. A subagent and a supervised task are the same kind of
thing: an agent that works for this task. Both are rows of Activity today, and they behave
in two ways: a subagent row opens a sheet, and a worker row is a link that leaves the task.

- Activity lists every task that this task supervises, however it started. The cockpit reads
  that list through the server read model `RunRelationships`
  (`packages/cezar/src/server/run-relationships.ts`). The contract helper `listsWorkers`
  (`packages/contract/src/delegation.ts`) decides if the section shows. The cockpit never
  reads the list from `delegation` fields. E5 of hearsay-tools/squawk#4589 then changes the
  source behind the read model; the cockpit does not change for it.
- New routes and components carry the name "task", not "worker". The section label stays
  "Workers" until E6 of hearsay-tools/squawk#4589 decides the words.
- A click on a subagent row or a supervised task's row opens that agent inside the Activity
  view. The
  list gives way to the agent's transcript under a back row. The back row holds `Activity`
  (back to the list), the agent's name and its state.
- The agent view is part of the Activity tab. The Activity tab stays marked, and the tab row
  gets no tab for an agent. The side pane shows the agent view beside Session when it is on;
  the saved side tab is Activity.
- A subagent's transcript is `SessionTranscript` over `subagentEntries`, as in today's sheet.
  It keeps what the sheet does: a pending question or permission request of the subagent
  renders in place, and a report card goes to the report's tab.
- A supervised task's row goes to `/tasks/:id/activity/task/:taskId`. It shows a read-only
  transcript of that task: `SessionTranscript` over the task's own events, with no composer
  and no answer controls. Every supervised task gets the same view, however it started. The
  back row holds `Open task`, which goes to that task's own page.
- A question that the supervised task asked its supervisor shows as it does on that task's
  page. Until E5 of hearsay-tools/squawk#4589 it is a ledger request, and the read-only
  `RoutedAsk` card shows it. After E5 it is an ordinary pending ask on the asking task.
- The same click from another place goes to the same route: an agent row in the Session
  transcript, and a subagent row or a supervised task's row in the Activity popover. The
  popover closes.
- The browser's Back returns from the agent view to the list. A route that names an agent the
  task does not have shows the list.
- The Activity pages (project and global) do not change here. Their rows still open the task.

### The sheet on the Activity pages

Frame Q4 shows this section.

- `ActivityTriageDrawer` stays a modal `Sheet`, because the Activity pages have no task page
  to show a tab on. It is 576 px wide, the one width for a sheet that shows a task's item.
- For a `Needs answer` row the drawer body is the Question view: the context scrolls and the
  card stays pinned. Its other bodies (review, failure, quick reply) keep their content.
- The drawer's card keeps today's controls. It has no `Write a reply` mode, because the
  Activity pages do not hold the task's composer. `Open task` leads to the Question tab,
  where the mode exists.
- `Open task` in the drawer goes to `/tasks/:id/question` for a `Needs answer` row. For the
  other rows it goes to `/tasks/:id`, as today.

### Title row

- Desktop shows the status slot, Archive (where it shows today) and the run actions menu.
- `HandoffMenuItems` shows in the run actions menu at every width. The `Hand off` button and
  the `Notifying` chip leave the title row.
- `NotifyingStatus` shows after the status at every width while the run notifies.

### Phone

Below 768 px the header keeps its two rows from `hearsay-tools/squawk#4581`: the shell's top
bar and the tab row. The tabs work on a phone as they do on desktop with the side pane off.

- The tab row lists the same tabs in the same order. It scrolls sideways, as today, and
  brings the active tab into view.
- The top bar's Preview icon is removed. The Preview tab carries its label and its live dot.
- The Preview tab shows the preview under the two header rows, as every other tab shows its
  view. The preview no longer covers the header. The phone toolbar loses `Session`, and its
  More menu loses `Close preview`.
- The Activity tab shows the Activity content as a page. On the Session tab the status line's
  Activity trigger keeps its popover.
- The phone has no side pane and no switch.
- A pending question adds the Question tab, as on desktop. The pinned card keeps its fold
  (hearsay-tools/squawk#4584). Its `Context` button goes to the Question tab; no sheet opens.
  The Question view's card does not fold: the context scrolls above it.
- A subagent row or a supervised task's row opens the agent view as a page under the header, with the
  back row.

Frames P1 to P7 show the phone. P3 shows the cost of the Preview tab: on a 760 px screen the
preview loses 100 px of height to the two header rows.

## Out of scope

- Other changes to the phone task header: its two rows, its status line and its menu stay.
- A permission request. It keeps its card and gets no tab.
- The triage drawer's review, failure and quick-reply bodies, beyond the drawer's width.
- An agent that a plugin adds. The round 2 mockups sketch one as a row of Activity (frame
  C1), and the [plugin plan](2026-11-18-plugin-core-roadmap.md) names a task tab as a cockpit
  slot. This spec adds no slot and no plugin API.
- A full-screen control for the preview on a phone.
- New content in any view. Activity, Preview and the git views show what they show today.
- A change to the review strip.
- A change to the composer or the decision zone, other than slice 7's: on desktop the pinned
  card is the folded row while the side pane shows the Question view, and the answer draft
  moves from the card to one holder per question id.
- A change to how a preview server starts, stops or is approved.
- A second side pane, or a pane for a view without Session.
- A migration of the saved `Split view` choice (`cez-split-workbench`). The new key starts
  off. Squawk keeps saved runs, transcripts and home configuration across upgrades; a
  browser's layout choice is none of these.

## Done when

- Outcome: on a 1440 px screen the tab row lists Session, Activity, Changes, Commits, Files,
  Preview and the linked items, and ends with one switch. With the switch on, each tab except
  Session shows beside Session; with it off, each tab takes the whole page. The title row
  holds the status, Archive and the menu. At 390 px the tab row lists the same tabs, the top
  bar has no Preview icon, and the Preview tab shows the preview under the header. While a
  question waits, a Question tab shows the context above the answer controls, on the whole
  page or beside Session. Each report of the task is a tab. A subagent row and a supervised
  task's row open inside Activity. No sheet opens on the task page, and the Activity pages'
  drawer is 576 px wide.
- Proof: `task-side-pane.e2e.ts` walks every fixed tab and the PR, issue and report tabs in
  both modes at 1440 px, and with no side pane at 1024 px and 390 px. It reads the panes, the
  pressed state and the URL. `question-tab.e2e.ts` walks the Question tab and answers a
  question from the Question view in both modes, after it chose an option in Session.
  `task-side-pane.e2e.ts` and `agents-dock.e2e.ts` open a subagent from its row, and
  `supervised-task-activity.e2e.ts` opens a supervised task from its row. Unit tests pin the
  case tables below.
- Failure: at 1024 px with the saved choice on, the switch does not render and `/tasks/:id/changes`
  shows Changes on the whole page with no Session pane.

## Evidence

- The owner chose direction A, "Activity is a tab" and "write the spec and issues" on
  2026-12-02 from the mockups linked above. The same day the owner chose tabs on the phone
  too, with no Preview icon in the top bar, and one breakpoint at 1280 px.
- The owner chose a mockup round for the three sheets on 2026-12-02 and gave three inputs:
  the triage drawer's shape is the better one, because the decision is possible there; the
  question beside Session helps when more detail is needed before the answer; a plugin may
  later add an agent that reads the session. From the round 2 mockups the owner chose: the
  question takes the whole page when the side pane is off; the phone frames as drawn; the
  work goes in this spec and epic. The owner rejected a tab for each subagent ("subagents
  are more like workers than other tabs") and chose that subagents and workers both open
  inside Activity.
- On 2026-12-03 the owner decided that each report is a tab: "reports are not ephemeral",
  the user comes back to a report, and the project Reports list made a task's report hard to
  find. A report tab "should be treated as anything else that's a tab".
- On 2026-12-03 the owner asked to align Activity with hearsay-tools/squawk#4589
  (`2026-11-30-task-supervision-primitives.md`). Its planner gave the rules: Activity lists
  every supervised task through `RunRelationships` and `listsWorkers`, the route is
  `/tasks/:id/activity/task/:taskId`, the view is the same read-only transcript for every
  supervised task, and the "Workers" label waits for E6.
- On 2026-12-03 the owner answered the planner task 11490112 ("Slice 7b: may a question
  routed to the supervisor use the same Question tab and view, with a read-only card until
  E5?") with "One Question tab for both". A routed question shows in the same tab and view
  with the read-only `RoutedAsk` card. `AskContextSheet` goes away for it too.
- Planner decision 2026-12-03 on PR hearsay-tools/squawk#4759: a monitoring-line wait has no
  card; the tab shows while its content exists, as a report tab does.
- Planner decision 2026-12-03 on hearsay-tools/squawk#4799: when the desktop tab row does not
  fit after the fold, it scrolls sideways as the phone row does. Measured with the sidebar open
  and a task with Preview, the Question tab and three linked items: Session through Question
  take about 500 px, and the row is 404 px wide at an 800 px window, 504 px at 900 px and
  628 px at 1024 px. So from 768 px to about 900 px the row does not fit even with every linked
  item folded, and at 1024 px the fixed tabs, the active linked item and `+N` do not fit.
- Planner decision 2026-12-03 on hearsay-tools/squawk#4801: the URL rule. A
  `/tasks/:id/files?artifact=…` link for a report goes to the report's tab and replaces the
  history entry, from any source, so links that agents already pasted keep working; another
  artifact stays in Files. `artifact publish` keeps printing the Files link. A report is what
  the Reports index counts: a published artifact whose name ends in `.html` or `.htm`.
- Planner decision 2026-12-04 on the phase exit of epic hearsay-tools/squawk#4693: the last
  slice (hearsay-tools/squawk#4800) carries the phase-exit edits. The Proof names the browser
  specs that exist, and no one spec walks every tab. Unit tests pin the rows "Open
  `/tasks/:id/question`; no question waits" (no endless `Loading the question…`) and "A
  routed question waits" (the Question tab's dot). The tab row scrolls the active tab, the
  one with `aria-current`, into view. The spec's status is done.
- The sheets and the question, read on `main` at `c5e8f785e`:
  - `AskCard` has two surfaces. `transcript` renders the context inline above the card.
    `decision-zone` leaves the context out and opens `AskContextSheet` (`ask-card.tsx`,
    `ask-card-parts.tsx`).
  - The triage drawer builds the same card from `getRunHistoryContext`, `pendingAskOf` and
    `askCardOf`, with the `transcript` surface (`activity/activity-triage-drawer.tsx`). So a
    place that does not hold the Session's thread state can show the question.
  - The card keeps its draft in component state (`usePendingAskState` in `ask-card.tsx`:
    selections, other answers, comment, step). Two mounted cards hold two drafts.
  - In Session, `Write a reply` shows the task's persistent composer under the card
    (`hideReplyBody`, `ThreadDecisionZone`). The triage drawer's card has no `Write a reply`
    mode: the mode switch shows only on the `decision-zone` surface or with
    `renderFreeTextReply` (`showModeSwitch` in `ask-card.tsx`).
  - `asksQuestion(run)` (`packages/contract/src/waiting-on.ts`) reads the run record's open
    human wait. The Activity pages name a `Needs answer` row from the same wait: the server
    derives `detail.reason === 'question'` (`packages/cezar/src/activity/wait.ts`,
    `activity/activity-queue-model.ts`). No event stream is read for either.
  - A subagent row sets one id in the Session route's state, and `SubagentSheet` renders
    `SessionTranscript` over `subagentEntries` (`task-thread.tsx`, `subagent-sheet.tsx`). The
    spec `2026-07-20-grouped-subagent-display.md` chose no route for it.
  - A worker row is a link to `/tasks/<worker id>` (`WorkerActivitySection` in
    `run-relationships.tsx`).
- Today's mechanics, read on `main` at `72fef02a7`:
  - `TaskPreviewLayout` wraps every `/tasks/:id` child route (`routes.tsx`). Each route
    component renders its own `RunHeader`, inside the split's left pane.
  - `splitPaneKind` (`preview/preview-state.ts`) picks one of report, preview and changes for
    the one right pane. Four controls fill it.
  - The Activity sidebar is a second right column inside Session (`task-thread.tsx`,
    `thread-activity-sidebar`, 320 px). It hides while a split pane is open.
  - The shell's main scrolls on every tab except Session (`app-shell.tsx`). The diff
    virtualizer already accepts `[data-scroll-root]` (`components/diff/diff-view.tsx`); the
    commit list, the commit detail and the Files scroll memory read `[data-slot="main"]` only.
  - `TaskGithubItemRoute` has no sticky chrome and reads no scroller.
  - The phone run actions menu already holds Hand off (`HandoffMenuItems`), and the phone
    status line already shows `NotifyingStatus`.
- [ADR 0034](../../docs/adr/0034-bound-large-views-and-keep-one-scroll-owner.md): a page has
  one vertical scroll owner. With the side pane on, each pane is one scroll owner for its own
  view, as Session and the Changes pane are today.

## Plan

Each slice is one pull request and leaves `main` usable. Slices 3 to 6 do not depend on each
other; all need slice 2. Slice 7 needs slice 2. Slices 8 and 9 need slice 3, and slice 9
needs slice 8. Slice 10 needs slice 7. Slices that touch `run-header.tsx` do not run in
parallel.

1. **Title row.** Hand off moves into the run actions menu at every width. The notifying
   mark shows after the status. Update the header rules in `docs/areas/web-ui.md`.
2. **Side pane and Preview tab.** The layout owns the header and renders it above the split.
   Add `/tasks/:id/preview` and the Preview tab. Add the side-pane switch and its two saved
   values. Changes and Preview show in the side pane. Remove the `Split view` button, the
   `Preview` button, the pane's `Changes ×` bar and Preview's takeover state. The report keeps
   its pane, its takeover and `PREVIEW_DOCK_QUERY` ([Report until slice 6](#report-until-slice-6)).
   On a phone the Preview tab replaces the top bar's Preview icon. Replace the "Split workbench" rule in
   `docs/areas/web-ui.md` with a "Side pane" rule.
3. **Activity tab.** Add `/tasks/:id/activity` and the Activity tab, on the whole page, on a
   phone and in the side pane. The pill opens the popover at every width. Remove the 1600 px sidebar.
4. **PR and issue tabs in the side pane.**
5. **Commits and Files in the side pane.** Their lists, sticky chrome and scroll memory
   accept `[data-scroll-root]`. The Changes toolbar (`GitToolbar`) shows in the side pane.
   After this slice the switch renders on every tab.
6. **Report tabs.** Add `/tasks/:id/report/:reportId` and one tab for each report that the
   task published, labelled with the report title, newest first, after the linked PRs and
   issues. `Read report` and the Reports page go to that route. With the side pane on the
   report shows beside Session; with it off it takes the whole page. It never becomes the
   saved side tab. The report no longer covers another pane. Remove `?report=`, the report's
   takeover and `PREVIEW_DOCK_QUERY`.

7. **Question tab.** Add `/tasks/:id/question`, the Question tab and the Question view, on
   the whole page, in the side pane and on a phone. Move the answer draft from the card to
   one holder per question id. `Show context` goes to the route. Session's pinned card is the
   folded row while the side pane shows the Question view. A routed question shows the same
   tab and view, with the read-only `RoutedAsk` body as its card; read it from the run record
   or the server read model. Build the view so that only the card changes at E5. Remove
   `AskContextSheet`, also for the routed card. Keep `RoutedAsk`.
8. **Subagents inside Activity.** Add `/tasks/:id/activity/agent/:agentId`. The subagent rows
   in the Activity tab and in the Activity popover go to it; no transcript row opens a
   subagent. Remove `SubagentSheet`.
9. **Supervised tasks inside Activity.** Add `/tasks/:id/activity/task/:taskId` with the
   read-only transcript of the supervised task and `Open task`. The list comes from
   `RunRelationships`, and `listsWorkers` decides if the section shows; no component reads
   `delegation` fields. Every supervised task's row goes to the route. The "Workers" label
   stays.
10. **One sheet on the Activity pages.** The triage drawer is 576 px wide. Its `Needs answer`
    body is the Question view. `Open task` goes to the Question tab for that row.

Each slice that changes a rule in `docs/areas/web-ui.md` edits that rule in the same pull
request. Slice 8 also edits the "Drill-down sheet" rule of
`2026-07-20-grouped-subagent-display.md`.

## Case tables

### State restore cases

Two values are saved per browser: `cez-side-pane` (`on`, or absent) and `cez-side-tab` (a
fixed tab that has a side-pane layout). `cez-preview-tasks` keeps a target and a width per
task. One function derives what the page shows from the route, the two values, the viewport
and the run; no component masks the result.

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Open `/tasks/:id`, nothing saved | side pane off | Session, whole page. Switch not pressed. |
| Open `/tasks/:id`, side pane on, no saved side tab | on, no tab | Session and Changes. |
| Open `/tasks/:id`, side pane on, saved tab Activity | on, Activity | Session and Activity. |
| Open `/tasks/:id/files`, side pane on, saved tab Changes (after slice 5) | on, Changes | Session and Files. The saved tab becomes Files. |
| Open `/tasks/:id/pr/12`, side pane on, saved tab Changes (after slice 4) | on, Changes | Session and the PR. The saved tab stays Changes. |
| Go from task A to task B at `/tasks/:id`, side pane on, saved tab Preview | on, Preview | Session and Preview for B, on B's own saved target; with no target, the chooser. |
| Saved tab Preview; the task has no worktree, or the host cannot preview | on, Preview | Session and Changes. The saved tab stays Preview. |
| Saved tab is a string that names no fixed tab | on, unknown | Session and Changes. |
| Side pane on, viewport below 1280 px | on | The route's tab on the whole page. No switch. The saved values stay. |
| The viewport grows past 1280 px at `/tasks/:id/changes`, side pane on | on | Session and Changes, with no navigation. |
| Open `/tasks/:id/preview`; the task has no worktree | any | The page goes to `/tasks/:id` with a replaced history entry. With the side pane on and saved tab Preview: Session and Changes. |
| Open `/tasks/:id/preview`; the host cannot preview (for example under a host prefix) | any | The same: `/tasks/:id`. No Preview tab shows. |
| The worktree is removed while `/tasks/:id/preview` shows | any | The same: `/tasks/:id`. The saved target stays, for a Continue that restores the worktree. |
| Open `/tasks/:id/report/:reportId`, side pane off | any | The report, whole page. |
| Open `/tasks/:id/report/:reportId`, side pane on, saved tab Changes | on, Changes | Session and the report. The saved tab stays Changes. |
| Open `/tasks/:id/report/:reportId`; the task has no report with that id | any | The page goes to `/tasks/:id` with a replaced history entry, once a read of the whole report list that started after the route named the report has answered without it. A list read earlier never answers; a miss asks the server once. One notice says "Report missing or deleted", with the report's title when the link carried it. |
| Open `/tasks/:id/report/:reportId` for a new report; a list loaded earlier (cached, or read before the route named it) lacks it | any | No move. The list is read once more; it has the report, so its tab shows. Offline, after a failed read or while the read runs, nothing moves. |
| Open `/tasks/:id/report/:reportId`; the read of the report list fails | any | No move and no notice. The report's own read decides what shows. |
| Open `/tasks/:id/report/:reportId`; the Reports feature is absent | any | No move, no notice, no report tab, no reports request. The report's own read decides what shows. |
| A saved preview target names a server that is no longer registered | the target | The Preview chooser. Nothing starts: a restored target never carries `run`. |
| An old `cez-preview-tasks` entry has `open: true` | the entry | The field is not read. The route decides if Preview shows. |
| `cez-split-workbench` is `on` from an older version | not read | Side pane off. |
| Open `/tasks/:id/question`, a question waits, side pane off | off | The Question view, whole page. |
| Open `/tasks/:id/question`, a question waits, side pane on, saved tab Changes | on, Changes | Session with the folded row, and the Question view. The saved tab stays Changes. |
| Open `/tasks/:id/question`; no question waits: `questionWaits(run)` is false (answered here, answered in another browser, the run ended, or the open wait has no card) | any | The page goes to `/tasks/:id` with a replaced history entry. It waits until the run has loaded. With the side pane on: Session and the saved side tab. `Loading the question…` shows only while the run loads, never after a card-less wait has loaded. |
| The question is answered while `/tasks/:id/question` shows | any | The same: `/tasks/:id`. |
| A second question arrives while `/tasks/:id/question` shows the first, now answered | any | The Question view shows the new question with an empty draft. No navigation. |
| Options chosen in Session's pinned card; then `Show context` | the draft of that question id | The Question view shows the same chosen options, comment, mode and step. |
| Reply text typed in Session's composer in `Write a reply` mode; then `Show context` | the task's composer draft | The Question view's reply field shows the text. |
| A draft exists for question A; question A is answered elsewhere and question B arrives | the draft of A | B opens with an empty draft. A's draft is dropped. |
| Open `/tasks/:id/question` below 1280 px, side pane on | on | The Question view, whole page. Session is not mounted, so no folded row shows. |
| A routed question waits | any | The Question tab shows with its dot. The Question view shows the context above the read-only `RoutedAsk` card: no answer controls. |
| `Show context` on a routed question's pinned card in Session | any | The page goes to `/tasks/:id/question`. No sheet opens. |
| Open `/tasks/:id/activity/agent/:agentId`, side pane on | on, any saved tab | Session and the agent view. The saved tab becomes Activity. |
| Open `/tasks/:id` after that, side pane on | on, Activity | Session and the Activity list. The agent is not remembered. |
| Open `/tasks/:id/activity/agent/:agentId` of a settled agent that a later turn pruned from the current state | any | The agent view, once a loaded page holds the agent. Older pages load one at a time while the history can keep them without dropping its newest page; past that, the Activity list. The URL does not change. |
| Open `/tasks/:id/activity/agent/:agentId`; the id names no agent of the task (also while the history still loads older events) | any | The Activity list, once the history that can hold the agent has loaded. Until then, a loading row. The URL does not change. |
| Open `/tasks/:id/activity/task/:taskId`; `RunRelationships` does not list the task as supervised by this task | any | The Activity list. |
| Open `/tasks/:id/activity/task/:taskId`; the supervised task's history was deleted | any | The back row with `Open task` hidden, and a line that says the task's history is gone. |

### Removed rule text

All paragraphs are in `docs/areas/web-ui.md`.

| Paragraph | Disposition |
| --- | --- |
| "Task header title row", last sentence: a control that only some tabs show (`Split view`, Preview) goes at the end of the tab row (`run-tab-actions`). | Dropped because slice 2 removes both controls. Replaced in the same paragraph: the end of the tab row holds the side-pane switch and nothing else. |
| "Phone task header": the top bar holds "the Preview icon (`PreviewToggle` with `icon`, named by `previewToggleLabel`)". | Dropped because slice 2 makes Preview a tab on the phone. The Preview tab carries the label of `previewToggleLabel` and the live dot. |
| "Phone task header": "Rename, Hand off, Send a note and Stop notifying are run-actions-menu items on a phone." | Moved to the "Task header title row" paragraph in slice 1: Hand off, Send a note and Stop notifying are menu items at every width. Rename stays a phone-only item. |
| "Phone task header": the notifying mark (`NotifyingStatus`) follows the status. | Moved to the "Task header title row" paragraph in slice 1: the mark shows at every width. |
| "Task header title row": "On the other tabs the status is a static chip in the Activity trigger's box". | Moved to the same paragraph, reworded in slice 2: the static chip shows where Session is not mounted, on another tab with the side pane off. With the side pane on, every tab shows the Activity trigger. |
| "Review strip": the strip is pinned to "every task tab except the report reader". | Moved to the same paragraph, reworded in slice 6: the strip does not show while a report takes the whole page. It shows under both panes while a report is the side tab, as it does under a report in the pane today. |
| "Split workbench": the `Split view` toggle, `splitPaneKind` and the `cez-split-workbench` choice. | Dropped because slice 2 removes the toggle and the three-way pane choice. Slice 2 writes a "Side pane" paragraph in their place, with the [Behavior](#behavior) rules: the switch and the two saved values. |
| "Split workbench": "the Activity sidebar moves to its popover" while the pane shows. | Dropped because slice 3 removes the sidebar. |
| "Phone question card": the header row holds "Context", which opens `AskContextSheet` today. | Moved to the same paragraph, reworded in slice 7: "Context" goes to the Question tab. Slice 7 removes `AskContextSheet`. |
| "Phone question card": "Only the decision zone passes `fold` to `AskCard`; the transcript card and desktop never fold." | Moved to the same paragraph, reworded in slice 7: on desktop the pinned card is the folded row while the side pane shows the Question view, and only then. The Question view's card never folds. |
| "Two-tier supervision layout": the right-hand triage drawer (`ActivityTriageDrawer`). | Moved to the same paragraph, extended in slice 10: the drawer is 576 px wide and shows the Question view for a `Needs answer` row. |
| `.ai/specs/2026-07-20-grouped-subagent-display.md`, "Drill-down sheet": one agent's stream in a right-side sheet, with "no new persistence, route, or deep link". | Dropped because slice 8 opens the subagent inside Activity at a route. Slice 8 edits that section to point here. The transcript's content rules in that section stay. |
| "Split workbench": Session drops its inline review diff while the pane shows Changes; a transcript link to a changed file reveals it in the pane; a pane that scrolls on its own marks itself `data-scroll-root`. | Moved to the "Side pane" paragraph in slice 2. The behavior stays. |
