# Task page: every view is a tab, one switch keeps Session beside it
Status: draft

> Mockups, with a clickable prototype: [mockups.html](assets/2026-12-02-task-page-tabs-and-side-pane/mockups.html).
> Open the file in a browser. Proposal A on that page is this spec. Where the two differ,
> this spec wins.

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
   Preview and each linked PR and issue. An open report is a tab too.
2. **Side pane off: the selected tab takes the whole page.** This is how the tabs work today.
3. **Side pane on, from 1280 px: Session stays on the left and the selected tab shows on the
   right.** The browser remembers the switch and the tab, so the next task opens the same way.
4. **The title row holds the status and the run actions menu.** Archive keeps its slot. Hand
   off moves into the menu on every width; a task that notifies shows a mark beside the status.
5. **The status pill opens the Activity popover at every desktop width**, wherever Session is
   on screen. The Activity tab holds the same content when the user wants it to stay.

The `Split view` button, the `Preview` button, the pane's `Changes ×` bar, the preview
toolbar's `Session` button on desktop, and the 1600 px Activity sidebar go away.

## Terms

- **View**: what one tab shows. A view has one route.
- **Side pane**: the right-hand pane of the task page. It exists from 1280 px.
- **Side-pane switch**: the one control at the end of the tab row. It turns the side pane on
  and off.
- **Side tab**: the tab that the side pane shows. Session is never a side tab.
- **Fixed tab**: Activity, Changes, Commits, Files or Preview. Every task has the first four;
  Preview shows where the host can preview and the task has a worktree. A linked PR, a
  linked issue and a report are not fixed tabs.

## Behavior

### Tabs

The order is Session, Activity, Changes, Commits, Files, Preview, then the linked items and
the `+N` menu. A tab is a link to its route, as today.

| View | Route | State |
| --- | --- | --- |
| Session | `/tasks/:id` | exists |
| Activity | `/tasks/:id/activity` | new |
| Changes | `/tasks/:id/changes` | exists |
| Commits | `/tasks/:id/commits`, `/tasks/:id/commits/:sha` | exists |
| Files | `/tasks/:id/files` | exists |
| Preview | `/tasks/:id/preview` | new |
| PR, issue | `/tasks/:id/pr/:n`, `/tasks/:id/issue/:n` | exists |
| Report | `/tasks/:id/report` | exists as a full-screen reader |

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

A tab that has no side-pane layout yet takes the whole page in both modes, and the switch
does not render on it. This is today's rule for `Split view` on Commits and Files. The
[plan](#plan) removes the case slice by slice.

### What opens a view from the transcript

One rule: an action that opens a view goes to the view's route. The side pane then shows it
beside Session when it is on; otherwise the view takes the whole page.

| Action | Today | After |
| --- | --- | --- |
| A server card's `Open`, `View`, `Run and open` or `Start again` | Opens the preview pane. Only the card sends `run`. | Goes to `/tasks/:id/preview` with the same request. Only the card sends `run`. |
| A link to a changed file, while the side pane shows Changes | Reveals the file in the pane. | No change. |
| Any other file link | Opens Files. | Opens Files. |
| `Read report` on a report card | Opens the report in the pane, on top of what the pane shows. | Slice 6: opens the report as a tab. Until then, no change; see [Report until slice 6](#report-until-slice-6). |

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

Slices 2 to 5 do not change the report. `Read report` opens the report in the right-hand
pane through `?report=`, as today:

- From 1180 px (`PREVIEW_DOCK_QUERY`) the report shows beside Session. This holds with the
  side pane off too. With the side pane on, the report covers the side tab until it closes.
- Below 1180 px the report takes the page under the header, and `Conversation` leads back.
  On a phone it fills the screen.

`PREVIEW_DOCK_QUERY` and the report's takeover stay in the code until slice 6, which removes
both.

### Activity

- The Activity tab shows `RunActivityDock` in its `panel` presentation: as a reading column
  on the whole page, and as the side pane's content.
- Where Session is on screen (the Session tab, or any tab with the side pane on), the status
  pill opens the same popover at every desktop width. The sidebar that showed from 1600 px
  and its rule (`ULTRAWIDE_ACTIVITY_QUERY`) are removed.
- On another tab with the side pane off, the status is the static chip, as today.
- The side pane keeps its own width for Activity and starts at the pane's minimum width.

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

### Other surfaces that open from the right

The side pane is for a view of the task. Three other surfaces open over the page from the
right as a modal `Sheet`. This spec does not change them:

| Surface | Opens from | Shape today |
| --- | --- | --- |
| Question context (`AskContextSheet`) | `Show context` on a pending question in Session | 540 px wide. It holds the context only; the answer controls stay in the dock, under the overlay. |
| Triage drawer (`ActivityTriageDrawer`) | `Answer` on the project and global Activity pages | 512 px wide. It holds the question, its context and the answer controls together. |
| Subagent transcript (`SubagentSheet`) | A subagent row | 576 px wide. It holds a transcript. |

The first two show one question in two layouts. A later design gives the sheets one shape
and the question one layout, and decides if question context opens in the side pane from
1280 px, where the user can read it and answer at the same time. The owner raised this on
2026-12-02; it is not part of the six slices.

## Out of scope

- Other changes to the phone task header: its two rows, its status line and its menu stay.
- The modal sheets: question context, the Activity pages' triage drawer and the subagent
  transcript ([Other surfaces that open from the right](#other-surfaces-that-open-from-the-right)).
- New content in any view. Activity, Preview and the git views show what they show today.
- A change to the review strip, the composer or the decision zone.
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
  bar has no Preview icon, and the Preview tab shows the preview under the header.
- Proof: a browser spec walks every tab in both modes at 1440 px, and with no side pane at
  1024 px and 390 px. It reads the panes, the pressed state and the URL. Unit tests pin the
  case tables below.
- Failure: at 1024 px with the saved choice on, the switch does not render and `/tasks/:id/changes`
  shows Changes on the whole page with no Session pane.

## Evidence

- The owner chose direction A, "Activity is a tab" and "write the spec and issues" on
  2026-12-02 from the mockups linked above. The same day the owner chose tabs on the phone
  too, with no Preview icon in the top bar, and one breakpoint at 1280 px.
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
other; all need slice 2. Slices that touch `run-header.tsx` do not run in parallel.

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
6. **Report as a tab.** `Read report` goes to the report's route. A `Report` tab shows while
   a report is open. With the side pane on it shows beside Session; with it off it takes the
   whole page. The report no longer covers another pane. Remove the report's takeover and
   `PREVIEW_DOCK_QUERY`.

Each slice that changes a rule in `docs/areas/web-ui.md` edits that rule in the same pull
request.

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
| Side pane on, open a tab with no side-pane layout yet (before slices 4 to 6) | on | That tab on the whole page. No switch. The saved tab stays. |
| Open `/tasks/:id/preview`; the task has no worktree | any | The page goes to `/tasks/:id` with a replaced history entry. With the side pane on and saved tab Preview: Session and Changes. |
| Open `/tasks/:id/preview`; the host cannot preview (for example under a host prefix) | any | The same: `/tasks/:id`. No Preview tab shows. |
| The worktree is removed while `/tasks/:id/preview` shows | any | The same: `/tasks/:id`. The saved target stays, for a Continue that restores the worktree. |
| Open a report (`?report=`) with the side pane on, before slice 6 | on, saved tab | Session and the report. The side tab shows again when the report closes. |
| A saved preview target names a server that is no longer registered | the target | The Preview chooser. Nothing starts: a restored target never carries `run`. |
| An old `cez-preview-tasks` entry has `open: true` | the entry | The field is not read. The route decides if Preview shows. |
| `cez-split-workbench` is `on` from an older version | not read | Side pane off. |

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
| "Split workbench": Session drops its inline review diff while the pane shows Changes; a transcript link to a changed file reveals it in the pane; a pane that scrolls on its own marks itself `data-scroll-root`. | Moved to the "Side pane" paragraph in slice 2. The behavior stays. |
