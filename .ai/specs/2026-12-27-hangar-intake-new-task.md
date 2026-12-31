# Hangar, Intake and the new-task panel
Status: done

## Goal

Hangar answers "what finished, and what do I do with it?". Intake answers "what can I start?". New task opens beside the page, so an issue stays readable while the user writes.

This spec is slice 3 of [the four stations shell](2026-12-18-four-stations-shell.md). It changes two pages and the way a task starts. It does not change the bar, the unread rule or who may merge.

Visual target: `hangar` and `intake` in [`docs/mockups/cockpit-concepts/fable-easy/`](../../docs/mockups/cockpit-concepts/fable-easy/), and `new-task`, `new-task-issue` and `phone-new-task` in [`fable/`](../../docs/mockups/cockpit-concepts/fable/). Where a drawing and this spec differ, this spec wins; "Differences from the drawing" lists each case.

## Out of scope

- In flight, stages and a step ladder (slice 4). The merge card beside Session (slice 5, [Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px)). The **Ready for review** strip stays in place.
- New reads from GitHub: the number of passed checks ("7/9") and "blocked by".
- A new plugin place. Automations keep their own page.
- Swipe gestures on a phone. They stay as they are.

## Done when

- **Outcome:** Hangar shows unread results first, failed ones on top, and read results as a list. A failed task can be retried with a note, opened and archived there, and Tower has no Failed section. Intake shows issues and pull requests with the title first and one action for each row. **Start task** on an issue opens the panel beside that issue.
- **Proof:** Browser E2E with screenshots at 1440 × 900 and 390 × 844, light and dark: Hangar with one failed and three finished results; Hangar with none unread; Intake; the panel beside an issue. One E2E retries a failed task from Hangar. One E2E closes and opens the panel with text and an attachment and loses neither. One E2E starts a task from an issue and finds that task on the issue's row.
- **Failure:** A project that could not be read is named, and the page never says "No unread results". A start that fails keeps the panel, the text and the attachments.

## Evidence

Read on `main` at `ec614cf37`.

- **Finished today** is one table (`packages/web/src/routes/finished-page.tsx`). The code stands before the title. Order: pinned, unread, done, failed, cancelled. Within each, the task created last is first (`packages/web/src/lib/task-groups.ts`).
- **Unread:** a done or failed task that is not archived and was not seen since it finished (`isUnread`, `packages/contract/src/run-predicates.ts`). A cancelled task is never unread. Opening the thread marks it read.
- **Bulk archive** takes every finished task, unread ones too, except one with an open card or with a card answer that is not delivered yet (`isSweepable`, same file). It has no "read only" scope.
- **Retry with a note** exists only on Tower (`Failure`, `packages/web/src/routes/needs-you/state-decision.tsx`). It continues the last session, as the message field of a thread does. No action retries from one step.
- **A summary has** the title, code, finish time, cost, diff, runner, pull request number, error, and a report headline if the task sent a report. It has the id of the current step. **It has not** the name of the failed step or the closing summary of a finished task; both are in the task detail.
- **GitHub page:** issues and pull requests are two tabs with their own address, filters and paging. A row shows the newest live task of an issue. An open pull request row shows no review state, although a batched read for it exists (`ref-status`).
- **Two composers:** `/new`, with every setting, and the "Hand to agent" form on an issue, with fewer settings, its own draft and its own pickers. The first takes one skill or workflow; the second takes a workflow and several skills. After a start, the first opens the thread; the second stays on the page.
- **A link with a reference replaces** the saved draft text (`applyDeepLinkOverlay`, `packages/web/src/routes/new-task-controller.ts`). Attachments are not saved.
- **Automations** is a bundled plugin. Core pages may not read or name it (ADR 0084). It can add a page action; today that is "Set up automations" on the GitHub page. A phone does not draw it.

## Design

### 1. One row for a result

A state glyph, the title, a second line, and the finish time at the right ("12m ago"). The second line holds only facts that exist, in this order: the project name (All projects only), the host name (another host only), the pull request with its state, the report headline or the first line of the error, the cost. The code stands before the title, or at the start of the second line on a phone. Lines changed, runner, model and branch show in the open frame, not on the row. The headline or error shortens before the pull request or cost. On a phone the facts can wrap between items.

### 2. Hangar: unread results

- **Order:** failed first, then finished. In each group the newest finish is first. A pin does not lift an unread result.
- **The first result is open in place**, on a phone too. The others are one row each. A click, or `J` and `K`, opens another one.
- **The open frame** shows the state, the finish time, the title, the text of the result, one line of facts, a message field and the actions. The text is the error of a failed task, or the report or closing summary of a finished one. With none, the frame says "No summary." A failed task of a workflow with several steps names the step: "Failed in Verify".
- **Actions:** **Open task**, **Mark read** and **Archive** on each. The message field continues the task. On a failed task it is optional and its button is **Retry**. A task that cannot be continued has no field and says why.
- **When a result becomes read:** when the user opens its thread, continues or retries it, archives it, or presses **Mark read**. Opening the frame alone does not, so reading a frame never changes the count in the bar.
- After an action the next unread result opens. Focus goes to its frame. Typed text stays with its result, as on Tower.
- **Mark all read** stands beside the heading and asks first when a failed result is among them. It marks the results in view, so a search or a filter narrows it.
- **Finished workers** are not on Hangar. Open the parent task to reach a worker. **Archive read results** takes the workers of a read parent too, and Undo restores them. Counts include only the parent.

### 3. Hangar: read results

- Newest finish first, pinned ones on top. Failed results keep the red cross. Cancelled tasks are here too, with their own glyph.
- A row is a link to the task. Its menu beside the link has Pin, Mark unread and Archive. Mark unread moves the result to the unread column without replacing the open result or its note. A cancelled task has no Mark unread, because it is never unread. A read failed task is retried in its thread.
- From a page width of 1,100 px the list is a second column. Below that it follows the unread results. Unread results come first in the reading and tab order at every width.
- **Search and Filter** stand over the list and also narrow the unread results. The filters are those of today: origin in a project; origin, host, project, tag, status and workflow on All projects. A filter never changes the heading or the count in the bar.
- **Archive read results** archives what the list shows as read, never an unread result, and offers Undo. It stands beside **Read results** on a desktop and in the menu beside search on a phone. The page sends the results in batches of at most 1,000 per project. After claiming each family, the server checks again that the task is still read and eligible. A new unread finish, an open card or a card answer not yet delivered keeps the task out of the action.
- **An action applies only to the result on the screen.** Mark read, Archive, Retry, Send and each result of a bulk action name the result that the user saw. When the task is past it, the server changes nothing. The page names the task and says why, keeps the text and reads the result again. The user must press again to act on the newer result. **Undo** takes back only its own archive: not a task that was archived again later, and not a later pin choice.
- **Archive** beside **Read results** opens the archive (`?archived=1`), with its table, grouping, columns and paging. The archive shows **Archived** with the total and a **Results** link back. A count of **200+** means that the total is not known yet.

### 4. Hangar: all projects and other hosts

The page is the same. Results of other connected hosts come after those of this host under "On other hosts", because the count in the bar leaves them out. An action goes to the host that owns the task. While that host is offline the actions are off and the row says so. **Archive read results** skips offline hosts. It sends each host and project its own requests in order. One notice names any failures and offers one Undo for all the tasks the servers confirmed, including their pins. It counts only the returned task ids, not their workers.

When a new read of the task list or the project list fails, the page keeps its last list, the open result and its note. A notice says that the list can be old and offers **Retry**. Until a read succeeds, the page does not say that nothing is unread or read, and **Mark all read** and **Archive read results** are not offered. If one of the two lists was never read, the failure replaces the page.

### 5. Tower loses its Failed section

A failed or finished task with an open card stays on Tower, because the card is a decision. Every other failed task is on Hangar only. A retry note typed on Tower stays in the open page, which does not reload itself for the update while it holds one. A manual reload loses it, as today.

### 6. Intake

- **From 1,100 px, `/github` shows two columns:** the issues, with their filters, search and paging; and the ten newest open pull requests with **All pull requests**, which opens `/github/prs`. Below that width, **Issues** and **Pull requests** are two tabs, as on a phone today.
- `/github` always opens the issues. It no longer restores the last tab.
- **Filters are chips over the list** at every width, with the names of today. The section list at the side goes, on Intake only.
- **An issue row:** number, title; then labels, assignee and age; the state of its task; one action.

| Task that names the issue | State | Action |
| --- | --- | --- |
| None, or only archived ones | None | **Start task** |
| Queued, running, holding or waiting for the user | That state, in the words of the task lists | **Open task** |
| Finished, failed or cancelled | That state | **Open task**; **Start task** is in the row menu |

- **A pull request row:** number, title; then author, draft, and the state in one word group ("Checks failing", "Waiting for review", "Ready to merge"); one action. The action is **Open task** when a task that is not finished names that pull request, **Start task** when checks fail or it has conflicts, else **Review**, which opens its page. When a finished task names it, **Open task** is in the row menu. A row never merges.
- For either kind of row, the newest unfinished task wins. With none, the newest finished task wins. While the task list is unknown, the user can open a known task but cannot start one. A failed read offers **Retry reading tasks** once on the page.
- A click on a row opens the page of that item. The summary that opens inside the list goes, because the page and the panel do its work.
- **Automations:** the page action of the plugin stays as a link under the pull requests. With the feature off there is no link.
- A project with no login or no forge behaves as today.

### 7. New task as a panel

- **New task**, ⌘N and `c` open a panel at the right of the page. It holds the whole form of `/new`, in one column.
- **From a window width of 1,280 px the panel is 640 px wide and the page beside it becomes narrower.** The page is not dimmed and stays in use: the user can scroll the issue, select text and open another issue. From 768 to 1,279 px the panel lies over the page with a dimmed background. On a phone it fills the screen.
- A thread beside the panel uses the width of the page where it used the width of the window: its task list opens from 1,404 px of page, its side pane from 1,280 px. A stored choice of the user stays.
- **Closing:** Close, Back, or Escape while the focus is in the panel. While a proposed plan is under review, Escape there discards the plan, as on `/new`, and the panel stays. Closing loses nothing. Text stays as today; attachments, a proposed plan and plugin options stay until the browser page is closed or loaded again. When the address of the page changed under the open panel, such as by a filter, Close keeps the new address.
- What replaces the text replaces the attachments, the plan and the plugin options: a link with a text, and a draft from another host unless it is appended. A notice gives the attachments back. What keeps the text keeps the attachments.
- One request at a time: the form is locked while a start or a plan is on its way. Every control that changes the draft looks off and is off. Close, **Stop waiting** and the project switch stay on. After 30 s without an answer it offers **Stop waiting**, which unlocks the form and loses nothing. A late answer changes only a form that the user has not changed. A changed skill, runner or option counts as a change too; an option that the page puts in review does not.
- Start before the workflows, the saved settings or the chosen account have loaded waits for them, and the form says so. The form is not locked. The start goes out once, and only for the form as it was at the press: a change by the user, or by an answer that lands, cancels it, and the form says so. The name of the checked-out branch, the default base, is not a change when it only appears. A default that the user's choice or a saved setting overrides is not a change either. Closing the form or leaving its page cancels it too. When the workflows do not load, the form gives the reason.
- A start takes the text, the attachments and the plugin options. A file that is read during a request, under a plan or after its task went is not added: the notice says why and offers it again.
- The page `/p/default/new` has a form while the project list is unavailable and nobody names the start project. While that list is read again, the form and the plan under review are locked, and they say why. This is not the lock of a request: no task starts, and there is no **Stop waiting**. A read that waits for the network does not lock. Named projects and the panel do not have this lock. The base branch cannot change either. **Save as chain** stays on, because it does not change the draft.
  - The text in the address is in the form from the start. What arrives later waits until the lock ends: the runner of a link, the answer that its skill is unknown, which changes the text, an automatic template, and a file whose read ends or that the user adds again from a notice. The runner comes first, because the skill is looked for in its list. Then each follows its usual rules once. A file goes only to the task that it was chosen for.
  - When the read fails, the form unlocks with its text. A start that waits then goes out by the rules above, and only when nothing changed; a file that came in is a change.
  - When the read succeeds, the start project opens with its own draft; without a start project the page says so. A start that waits does not go out. The text and the files stay with the draft of `default`; nothing moves to the start project.
- While `default` stands for a project whose name has not loaded, the panel shows "Loading…" and takes no content. When it does not load, the panel says so and offers **Try again**.
- A link with a text during a request starts another task: the form is open at once, and the end of the first request gives only a notice. A link with only a skill waits for the request; a start that succeeds then takes the sent text away and leaves the skill.
- After a refusal the form says "Your draft is kept." When the connection failed, the task may be there: the form says that the start could not be confirmed, and names In flight. This stays when the host is back.
- Bare keys work while the focus is on the page beside the panel, and type letters inside it. They do not count the panel as unsaved input, because a closed panel keeps its content.
- The panel stays open while the user goes to another page of the same project. Another project or host closes it. The project picker and **Run on** in the form open the full page `/new` of that project or host, as today.
- On All projects the panel opens for the project that **New task** uses today and names it. It stays open while the user goes between All projects and that project.
- `/new` remains a full page for a direct link, a link from another host and a reload. There is never more than one composer: on `/new`, **New task** puts the focus in the form.

### 8. Start from an issue or a pull request

- **Start task** opens the same panel, filled with the reference of the item, in the wording that links the task to it. It never starts a task by itself.
- **One draft for each item, and one general draft for each project.** Text for an issue never replaces other text. The panel names its item at the top, with a way back to the general draft.
- **This replaces the "Hand to agent" form** on the issue page, the pull request page and the GitHub tab of a task. Those places get the button. Its drafts move to the panel. **Run agent on this PR**, which the merge box shows for a conflict, opens the panel too.
- **The panel takes one skill or one workflow**, as `/new` does. The last chosen workflow of the old form moves to the panel; with none, the skill when only one was chosen. Several skills in one start go: a workflow does that.
- From a row, the panel opens on the list page. From the page of an issue, the issue stays beside it.
- When the open panel makes the page too narrow for two columns, the tab of the row that opened it shows.

### 9. After the start

The panel closes, the page stays, and a notice says "Task started" with **Open task**. The issue's row shows the task. On the full page `/new` the thread opens, as today, because there is no page to return to.

### 10. Keys

`J` and `K` open the next and the previous result on Hangar, and move focus between rows on Intake. `Enter` opens the focused row or presses the focused button. `E` archives the open result on Hangar, with Undo; it joins the one table of keys and has no other meaning.

On Intake the order is the open rows, **Found on GitHub**, then the pull requests beside the issues. Only rows of the visible tab count on a narrow page. With no row in focus, `J` takes the first and `K` the last. A row action counts as its row. At the end of a page with more rows to load, `J` stops on **Load more**. After loading, `J` goes to the first new row. If a row disappears, the keys continue from its place.

## Differences from the drawing

| The drawing | This spec | Why |
| --- | --- | --- |
| "4 unread results" with one failed | "1 failed result to read" | The heading uses the number of the bar (Tower spec §1). |
| "Retry from Verify" | **Retry** | No action starts from one step. Retry continues the session. |
| Four steps with times | "Failed in Verify" | Stages come in slice 4. |
| "ran 1h 12m" | Not shown | The time includes waits; no field holds the working time. |
| "checks 9/9 · approved" | One state | The list read has one merged state. |
| "3 diff images", "report attached", "retried as a new task" | Not shown | No list data says it. |
| "12 issues are ready for a task", chip "Ready" | "Issues and pull requests", chip "No task yet" | No data says that an issue is ready. |
| "Blocked", with the number of the other issue | Not shown | Squawk does not read it. |
| **Merge** on a pull request row | **Review** | The merge box checks more than a row can show. |
| "2 on, 1 paused" for Automations | A link | A core page may not read a plugin's data. |
| A dimmed page behind a 760 px panel | A page in use beside a 640 px panel | An issue under a dimmed layer cannot be scrolled. |

## Plan

| Part | Content | Needs first |
| --- | --- | --- |
| a | Hangar: the row, the unread column, the open frame, actions for failed tasks; Tower loses its Failed section (§1, §2, §4, §5) | Slice 2 |
| b | Hangar: read results, search and filters, the archive, **Archive read results** (§3) | a |
| c | The panel with the whole form, its keys and its closing rules (§7, §9) | Slice 2 |
| d | Start from an issue or a pull request in the panel; the "Hand to agent" form goes (§8) | c |
| e | Intake: rows, chips, the two columns (§6) | d |

Parts a and c share no page and run in parallel. `main` is usable after each part. Parts a to e change the look of a page, so each needs the owner's QA.

## Case tables

### A result

| Status | Open card | Seen since it finished | Archived | Place |
| --- | --- | --- | --- | --- |
| Failed, done or cancelled | Yes | Any | No | Tower |
| Failed | No | No | No | Hangar, unread, first |
| Done | No | No | No | Hangar, unread |
| Failed or done | No | Yes | No | Hangar, read |
| Cancelled | No | Any | No | Hangar, read |
| Waiting after a usage limit, with a time to continue | Any | Any | No | As today: In flight or Tower, never Hangar |
| Any | Any | Any | Yes | The archive |

### The panel

| State | Trigger | Result |
| --- | --- | --- |
| Closed | **New task** | The general draft of the project |
| Closed | **Start task** on issue A | The draft of A, or the reference of A |
| Open with text for A | **Start task** on issue B | The draft of B; the text for A is kept |
| Closed, with a draft of issue A | **Start task** on A after A was closed on GitHub | The draft of A, as for an open issue |
| Closed, with a draft that has a workflow | The draft opens after the workflow was removed | The text; no workflow is chosen, as on `/new` today |
| Open with text | Escape in an open menu of the form | The menu closes; the panel stays |
| A dialog or a menu of the page is open | ⌘N, or **New task** in the palette | No panel opens behind it: the dialog or menu stays, and the palette closes |
| Open with text | Another project | The panel closes; the text stays with the first project |
| Open with an attachment | Close, then open | The same text and attachment |
| Open with an attachment | Reload | The text; the attachment is gone, as today |
| Start pressed, the workflows still load | The workflows arrive | The task starts once, if the form did not change |
| Start pressed, the workflows still load | A change of the form | Nothing starts; the form says so |
| Start pressed | The server refuses | The panel stays open with everything in it and the reason |

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| [Tower spec](2026-12-25-tower-page.md) §7, T2 and the rows with failed tasks of its "Page state" table: failed tasks stay on Tower | Replaced by §5. |
| [Needs you spec](2026-12-15-needs-you-page.md) D6, §4 "Which tasks" and the case row "Failed, with no open card": failed tasks on the page | Replaced by §5. |
| [Shell spec](2026-12-18-four-stations-shell.md) §5 and its structural check of page sections: `/github` has a section list as the first column from about 900 px | Replaced by the chips of §6, for `/github` only. |
| Shell spec §1: **New task** is a link to `/new` | Replaced by §7. |
| Shell spec §9, D17 and the case row "A bare key while a menu, panel or dialog is open": bare keys do nothing while a panel is open | Replaced by §7 for the new-task panel, while the focus is on the page beside it. The rule stays for every other menu, panel and dialog. |
| [Cockpit redesign spec](2026-07-14-cockpit-ui-redesign.md), GitHub: "Hand to agent" has separate pickers for a workflow and for skills | Replaced by §8 and S7: one skill or one workflow. |
| Shell spec, Plan row 3: "automations as sources" | Replaced by the link of §6. |
| This spec before hearsay-tools/squawk#6301, §1: "The code ends the line." | Moved to rule 5 of the [shell spec](2026-12-18-four-stations-shell.md). |

## Decisions

The owner approved these, and the table of differences from the drawing, on 2026-12-27.

| # | Decision | Choice |
| --- | --- | --- |
| S1 | When a result becomes read | Only on an action of the user, not when its frame opens |
| S2 | The panel | Beside a page that stays in use |
| S3 | "Hand to agent" | Replaced by the panel |
| S4 | After a start from the panel | The page stays; a notice links to the task |
| S5 | Automations on Intake | A link, no new plugin place |
| S6 | The table of Finished | Kept for the archive only |
| S7 | Several skills in one start | Removed; a workflow does that |
