# Supervisor Card Views
Status: draft

## Goal

Give each Supervisor Card kind its own view in the cockpit, and show the cards of a task in a dock that takes little room.

Since `hearsay-tools/squawk#5114` one generic field grid draws every card kind. A question lost the question card (step pills, option cards, **Show context**, **Write a reply**). A `start_task` card has the New Task controls in another layout. All cards are open at the same time: a task with five cards has a stack 1,282 px high in a 544 px scroll box.

This spec adds two things:
- A **card view**: a card kind names a view, and the cockpit draws the card with the first-party component registered under that name. The generic field grid stays as the fallback.
- A **card dock**: one strip of links and at most one open card. The dock never stacks cards.

It extends [Supervisor Cards](2026-12-06-supervisor-cards.md) §5. The card record, the controller, the routes, authority and the submit contract do not change.

## Out of scope

- **Views from outside the cockpit bundle.** A plugin kind picks a shipped view by id or gets the generic field grid. A sandboxed frame view stays deferred, as in Supervisor Cards "Out of scope" (`VISION.md`: no untrusted UI code in the cockpit page).
- **New submit values.** The `task-launch` view submits the values `start_task` accepts today. A skill pick, **Plan first**, attachments and completion controls are not added to the card.
- **The Needs you tab and side pane.** [Needs you §2–3](2026-12-15-needs-you-page.md#3-the-task-tab) defines the action view, tab and pane.
- **Sidebar, Tasks and Activity rows.** Card badges and Needs you ordering do not change.

## Done when

- **Outcome:** In the task thread, the dock shows one strip with a link for each card that has a form and one **To do** link for its manual items, and at most one open card. An open `question` card is the question card of before `hearsay-tools/squawk#5114`. An open `start_task` card is the Composer with the New Task pickers and Execution settings. On a 360 × 640 phone a task arrives with the strip only.
- **Proof:** Contract and cockpit unit tests for the descriptor, the registry and its fallback; browser E2E screenshots of the dock at desktop size and at 360 × 640, in light and dark, for a task with a question, a `start_task` card and three manual items.
- **Failure:** A descriptor that names an unknown view id, or whose `props` fail the view's schema, draws the generic field grid for that card and the card still submits. A submit from any view with values that fail the kind's `submitSchema` is refused by the server as today.

## Evidence

Verified against `main` at `a0a43df25`:
- **One generic renderer:** `packages/web/src/components/supervisor-card-stack.tsx:361-482` (`SupervisorCardItem`) draws every kind from `CardField[]` through `CardFieldsGrid` (`:490-552`) and `packages/web/src/components/supervisor-card-fields.tsx:15` (`CardFieldControl`).
- **Kind checks in the generic code:** `supervisor-card-stack.tsx:92-95` (`isLinkedAskCard`), `:436` (context clamp); `packages/web/src/lib/supervisor-cards.ts:44,55,253` (question lookups and `questionPayloadFields`).
- **The question card still exists:** `packages/web/src/routes/task-thread/ask-card.tsx:110` (`AskCard`). `packages/web/src/routes/task-thread/decision-zone.tsx:153-166` (`resolveQuestionStackBinding`) draws it in the dock only when the run has no open `question` card; `question-view.tsx:185` draws it in the Question tab.
- **Two answer paths:** the card route runs `commitAndFinishAskQuestionCard` (`packages/cezar/src/workflows/run/question-card-bridge.ts:345-373`) and holds the wake while another blocking card is open; for a live native ask it answers at once through `commitDirectAskCard` (`:365-372`). The ask seam (`packages/web/src/routes/task-thread/ask-answer.ts:178-187`) posts a message or a Continue; `settleQuestionCardOnAskClose` (`question-card-bridge.ts:176`) then closes the card.
- **What `AskCard` needs:** a `ThreadAsk`, the run and an `AskAnswerDelivery` (`ask-card.tsx:110-168`). The Activity drawer loads no ask while the run has a `question` card (`packages/web/src/routes/activity/activity-triage-drawer.tsx:192-204`).
- **A question card without an ask:** `askSeq` and `askRequestId` are optional on the `question` input (`packages/cezar/src/core/question-card.ts:31-36`); `squawk_action` can create such a card.
- **Submit label:** `submitButtonLabel` (`packages/web/src/lib/supervisor-cards.ts:150-158`) adds ` & continue` (Supervisor Cards §5, D1).
- **Descriptor:** `packages/contract/src/cards.ts:113-118` (`cardUiDescriptorSchema`: `fields`, `submitLabel`, `dismissLabel`). Kinds return it from `describeUi`: `packages/cezar/src/core/question-card.ts:222`, `packages/cezar/src/core/manual-card.ts:36`, `packages/cezar/src/server/start-task-card.ts:165`, `packages/cezar/src/server/merge-pr-card.ts:799`. `packages/cezar/src/server/runs-routes-helpers.ts:71-94` projects it as `cardUis` on the run.
- **New Task parts:** `packages/web/src/components/composer/composer.tsx` (`Composer`, used by `packages/web/src/routes/new-task.tsx:214`), `packages/web/src/components/engine-pills.tsx:187` (`EnginePills`), `packages/web/src/routes/new-task-sections.tsx:209` (`ExecutionSettings`), `packages/web/src/components/switch-row.tsx:12` (`SwitchRow`).
- **Fold memory for the question:** `decision-zone.tsx:74-116` (`askFolds`, `usePendingAskFold`): per run and question id, for the page's life; folded on arrival on a phone.
- **Phone layout of `start_task`:** `supervisor-card-stack.tsx:560-629` (`CardDetailSheet`, `hearsay-tools/squawk#5197`).
- **Measured in a scratch cockpit (dry run, 1440 × 1000):** a task with a blocking manual card, a question, a `start_task` card and two manual cards has a stack with `scrollHeight` 1,282 px in a 544 px box.

## Design

### 1. Descriptor: the kind names its view

`cardUiDescriptorSchema` gains two optional keys:

```ts
export const cardViewSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(64),
  props: z.record(z.string(), z.unknown()).optional(),
}).strict();

export const cardUiDescriptorSchema = z.object({
  fields: z.array(cardFieldSchema),               // unchanged
  view: cardViewSchema.optional(),                // the view that draws the open card
  tabLabel: z.string().min(1).max(24).optional(), // the card's link in the dock strip
  advancedLabel: z.string().min(1).max(60).optional(), // the `fields` view's disclosure for `advanced` fields
  submitLabel, dismissLabel,                      // unchanged
}).strict();
```

- `fields` stays required. It is the submit contract and the fallback view.
- A view may export `cardName(card, values)`. When it does, the dock link and the card heading show that name instead of `tabLabel` and the card title; the stack passes the live form values.
- Built-in kinds: `question` returns `tabLabel: 'Question'`, and `view: { id: 'question' }` only for a card linked to an ask (`askRequestId` is set); `start_task` returns `view: { id: 'task-launch' }` and `tabLabel: 'Start task'`, and from slice 3 `submitLabel: 'Start task'`; `manual` returns `view: { id: 'checklist' }`; `merge_pr` returns `tabLabel: 'Merge PR'`, `advancedLabel: 'Merge target'` and `view: { id: 'pull-request' }` with the pull request, the expected head and the brief as props.
- A plugin kind may name any view id the cockpit ships and must fill that view's `props`. `CardKindDefinition` does not change: `describeUi` already returns the descriptor.
- The server does not check that a view id exists. The cockpit owns the views.

### 2. Cockpit: the card view registry

New folder `packages/web/src/components/card-views/`:

```ts
export interface CardViewProps<P = unknown> {
  run: ApiRun
  projectId: string | undefined   // the card's project, when it is not the active one
  card: SupervisorCard
  fields: readonly CardField[]
  advancedLabel?: string          // ui.advancedLabel
  values: Record<string, unknown>
  setValue(fieldId: string, next: unknown): void
  submit(values?: Record<string, unknown>): void   // default: the dock's values for the card
  submitLabel: string         // submitButtonLabel(card, run.status, ui): carries "& continue"
  dismiss(): void
  busy: boolean
  error: string | undefined
  surface: 'thread' | 'drawer'
  compact: boolean            // phone
  viewProps: P                // parsed with the view's propsSchema
}

export interface CardViewDefinition<P = unknown> {
  id: string
  propsSchema: z.ZodType<P>
  group?: 'todo'              // cards of a grouped view share one link and one list
  frame: 'dock' | 'own'       // 'own': the view draws its own header and footer
  drawsContent?: boolean      // a 'dock' view that places the context and the attachments itself
  Open: ComponentType<CardViewProps<P>>
}
```

- The registry is a static map built into the bundle: `fields`, `question`, `task-launch`, `checklist`.
- `cardViewFor(card, ui)` returns the `fields` view when `ui.view` is absent, its id is unknown, or its `props` fail `propsSchema`. An error boundary around `Open` draws the `fields` view when a view throws.
- The dock owns submit and dismiss calls, in-flight state, errors and resume-refusal notices. A view calls `submit()`; the dock sends the card's `values`, or the values the view passes, to `POST /runs/:id/cards/:cardId/submit`, with the `updatedAt` of the card it drew. A view adds no route and no authority.
- Form edits and engine choices stay for the page by task and card id. They survive a switch to another card or a move between the column, dock and Needs you tab ([Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px)).
- **Errors:** the error boundary covers render errors only. A failed submit or dismiss is caught by the dock, as `handleSubmit` and `handleDismiss` do today: it clears `busy`, sets `error` and keeps the card's `values`. After `card_changed` it shows the changed-card notice instead of `error` ([Decision cards](2026-12-22-decision-cards.md) §3 "Stale display"). An error thrown in a view's own event handler is not caught and does not switch the card to the `fields` view.
- **Submit label:** every view labels its submit button with `submitLabel`. The `& continue` rule of Supervisor Cards §5 and D1 holds in every view; in the `question` view it replaces `Send answer`.
- **Host data:** a surface gives the dock what a view needs beyond the card through one typed `CardViewHost` value: `{ ask?: ThreadAsk; replyDelivery?: AskAnswerDelivery; onShowOrigin?; stop?; finish? }`. The thread passes its pinned ask and its reply delivery. The [Needs you page](2026-12-15-needs-you-page.md) loads the ask from the run's history context and passes the project's reply delivery.
- **A view that cannot draw:** `cardViewFor` also returns the `fields` view while the `question` view has no `host.ask` for the card's `askRequestId` (the ask is still loading, or the history holds none).

Views:

| View | Kind | Drawn with | Notes |
| --- | --- | --- | --- |
| `pull-request` | `merge_pr` | The `fields` view, `CardAttachments`, `DisclosureSummary` | `frame: 'dock'` with `drawsContent: true`: the decision brief, the live facts, the attachments, the `context` folded under **Details**, then the fields ([Decision Cards](2026-12-22-decision-cards.md) §1). |
| `review-threads` | `review_threads` | `SegmentedControl`, `CardFieldControl`, `Markdown`, `GithubSync` | `frame: 'dock'`: the live review threads, each with the agent's part, a choice and a note ([Decision Cards](2026-12-22-decision-cards.md) §3). |
| `fields` | fallback, plugin kinds | `CardFieldsGrid`, `CardFieldControl`, `CardOptions`, `OptionSelect` | The card's fields in descriptor order. A plain `single_select` is the shared select. Fields marked `advanced` fold behind one disclosure after the others ([Supervisor Cards](2026-12-06-supervisor-cards.md) §5). |
| `question` | `question` linked to an ask | `AskCard` | `frame: 'own'`. Keeps the answer draft (`useAnswerDraft`). `AskCard` gains two optional props: `optionsDelivery`, which replaces `delivery.send` for an **Options** answer, and `sendLabel`, which replaces `Send answer`. `optionsDelivery(answers)` receives the structured answers of the current action, including a one-tap option that the draft does not hold (`ask-card.tsx:390-394`). The view maps them to card values and calls `submit(values)`; it sets `sendLabel` to `submitLabel`. So an **Options** answer goes through the card route, and the barrier rule of Supervisor Cards §2 holds (a live native ask is answered at once, as today). **Write a reply** uses `host.replyDelivery`, the ask seam, as before `hearsay-tools/squawk#5114`. In the thread: `surface="decision-zone"`. The Needs you tab and page show the context before the card and offer **Write a reply**. |
| `task-launch` | `start_task` | `Composer`, `EnginePills`, `DisclosureSummary`, `SwitchRow`, `Button` | `Composer` edits `task`; it gains a prop that refuses attachments: no button, and paste and drop stage no file. `EnginePills` edits `engine`. One **Execution settings** disclosure holds text inputs for `title` and `workflow` and `SwitchRow`s for `worktree` and `autonomous`; it is a new small component, not `ExecutionSettings`, which carries base-branch, webhook, completion and access controls the card cannot submit. The pickers are the one pill row of New Task (`engine-row.css`, one shared rule): Runner, Model and Effort on one line when the box is 550px or wider and the viewport is over 767px; otherwise one full-width pill per line in that order, each with its icon and its field label (`hearsay-tools/squawk#4839`). DOM order is Runner, Model, Effort at every width. The disclosure holds `title` and `workflow` side by side from `sm` up and stacked below it, and the two `SwitchRow`s (dense) side by side from `sm` up and stacked below it. The view names the card: the heading and the dock link show the `title` field's live value when it holds text, else the card title without a leading `Start: `, once each. **Dismiss** and the submit button. Dictation and **Template** stay. No skill pick or **Plan first**. On a phone it keeps the layout of `hearsay-tools/squawk#5197`: the preview row, the pickers and the submit button, with the editor in the bottom sheet. |
| `checklist` | `manual` | Today's checklist row | `group: 'todo'`. |

The kind checks of §Evidence leave the generic code: the question draft binding, the context clamp and `questionPayloadFields` move into the `question` view. `resolveQuestionStackBinding` goes; the dock draws the `AskCard` through the view.

**A pending ask without a card.** A run can hold a pending ask and no `question` card: a run saved before `hearsay-tools/squawk#5114`, or a run whose five card slots were full when the ask arrived (`syncQuestionCardForAsk` skips the card at `CARD_OPEN_LIMIT`). The thread keeps today's guarantee that such an ask has its answer controls: the stack shows it as a **Question** entry drawn with `AskCard` and the ask seam for both modes, with no card route. A test covers a pending ask without a card, including a restored run from before the cards.

### 3. Card dock: one strip, one card

On Session, [Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px) puts the decision in the column where it fits. The column shares the dock’s selection, order, arrival and fold memory. The following layout applies in the dock:

1. **The strip.** **Needs you · N**, then one link per card that has a form, then one **To do** link with a count for the cards of the `todo` group. A dot marks a link that holds a blocking card. On desktop the strip ends with the barrier text (`2 required before the task resumes`) when 2 or more blocking cards are open across all kinds (D4); the barrier header of Supervisor Cards §5 goes. The links are a `tablist`; arrow keys move between them. The link is the pill of `DesktopStepPills` (`ask-card-parts.tsx`), extracted as the shared `PillTab` (`packages/web/src/components/pill-tab.tsx`). On a phone the strip scrolls sideways.
2. **At most one open card**, in its view. The **To do** link opens one checklist with every manual item, blocking items first.

Rules:
- **Link label:** the view's `cardName` when it has one (`task-launch`: the task name, with no kind prefix), else `tabLabel`, else the card title cut to 24 characters. A label is cut to 24 characters. Two cards with the same label get `tabLabel` and a short title.
- **Order:** blocking cards, then non-blocking `operator` cards, then other non-blocking cards outside the `todo` group, then **To do**. A blocking card of the `todo` group counts under **To do** and gives that link its dot.
- **Arrival:** in the thread on desktop the first blocking card is open; with no blocking card the first card is open. In the thread on a phone no card is open.
- **Fold:** a click on the active link folds the card; the strip stays. Clicking the active strip tab is the single fold control for every open card in the dock, including `question` (`AskCard` omits its internal fold chevron inside the dock; D5).
- **After a submit or dismiss (general tab-level rule, D3):** card-type-agnostic across every ungrouped card and grouped view: (1) if the active tab still exists and still holds a blocking card, keep it open; (2) else if any tab holds a blocking card, open the first blocking tab in strip order; (3) else if the active tab still exists (a grouped tab with remaining items), keep it open; (4) else, when the user submitted or dismissed the open card, open the next tab in strip order, or the first tab when the settled one was last; a card that closes another way (the agent clears it, another window settles it) follows rules 1–3 and else folds to the strip. With no open card left the dock is not drawn, except while a resume-refusal notice is pending: the notice stays until the user dismisses it, as today (`supervisor-card-stack.tsx`).
- **Memory:** the dock keeps the open card per run for the page's life, as `askFolds` does today (see State restore cases).
- **Beside Needs you:** the dock shows only the strip. Selecting any item opens it in the pane and moves focus there ([Needs you §3](2026-12-15-needs-you-page.md#3-the-task-tab)).
- **Composer:** the thread composer below the dock stays visible as a plain composer (sending no `askSeq`, spec R4 of `.ai/specs/2026-12-10-questions-as-cards.md`) regardless of which card kind is open or folded; **Write a reply** lives inside the `question` card with its own per-card draft and submits only that card (full card uniformity, `hearsay-tools/squawk#5232`).
- **Height:** the 60dvh / 64dvh cap of the thread stack stays as the cap of the open card.

## Plan

Three slices. Each keeps `main` green and usable.

1. **The seam and the `question` view.** `view` and `tabLabel` on the descriptor; the registry with `fields` and `question`; `CardViewHost`; the fallback and the error boundary; the kind checks move into the `question` view; the thread and the Activity drawer draw an open `question` card with `AskCard`. The stack keeps today's grouping. Supervisor Cards §5 gains the view rule.
2. **The card dock.** The strip, one open card, the **To do** group with the `checklist` view, arrival and fold rules, open-card memory, the shared pill tab, phone and drawer rules. Supervisor Cards §5 loses the grouped-stack rule and the barrier header.
3. **The `task-launch` view.** The Composer view for `start_task`, the phone layout, and the removal of the `detail` field flag if no kind uses it after the move.

## Removed rule text

Paragraphs of [Supervisor Cards](2026-12-06-supervisor-cards.md) §5 that the slices change. Each slice edits the paragraph in its own pull request.

| Paragraph | Disposition |
| --- | --- |
| "Every card renders inside one shared cockpit card shell (header, optional Markdown `context`, body `fields`, controller-derived footer buttons)…" | Moved to this spec §2: the `fields` view keeps that shell; a view with `frame: 'own'` draws its own. Slice 1. |
| "**`question`:** Agent dynamically supplies 1–4 questions…" | Kept, and gains a pointer to the `question` view. Slice 1. |
| "**Grouped card stack:** One task renders all open cards in one ordered stack… (showing a barrier counter…)" | Moved to this spec §3: the card dock. The barrier counter text moves to the strip. Slice 2. |
| "**Phone context:** For every card kind except `question`, a `context` longer than three lines shows three lines on a phone…" | Kept for the `fields` and `checklist` views (the `pull-request` view folds the context at every size), and for `task-launch` from slice 3; the kind exception becomes "a view with `frame: 'own'`". Slice 2. |
| "**`start_task` / `merge_pr` / plugins:** The kind owns the fixed `fields` list (`start_task`: `task`, `title`, `workflow` as detail text fields…)" | Kept; loses "as detail text fields" if `detail` is dropped. Slice 3. |
| "**`detail` on `text`:** On a phone a detail field is not drawn inline…" | Dropped in slice 3 if no kind uses `detail` after `start_task` moves to the `task-launch` view; else kept. |
| "**Button copy safety:** …explicit resume label (`Done & continue`, `Start & continue`, …)" | Kept. Enforced by `submitLabel` in `CardViewProps` (§2). `Start & continue` becomes `Start task & continue` in slice 3. |

## Structural checks

- No file under `packages/web/src/components/card-views/` other than the `question` and `task-launch` views reads `card.kind`; a guard test pins it.
- Every view id a built-in kind returns is in the registry; a test checks the containment (the registry also holds `fields`, which no kind names).

## Case tables

### State restore cases: the open card of a run

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Open a task with cards, no card opened before | None | Arrival rule: first blocking card on desktop, strip only on a phone. |
| Session remounts (history reload, Jump to latest) | The card id recorded for the run | That card, open or folded as the user left it. |
| Switch between two tasks that each have a recorded card | The card id recorded for each run | Each task shows its own card. |
| The recorded card closed meanwhile (submitted, dismissed, cleared, auto-cleared) | A card id that is no longer open | Rule "after a submit or dismiss": the next blocking card, else the strip. |
| The recorded card is open and the side pane shows Needs you | The card id | The dock shows the strip only. The card is selected in the pane; selecting its pill focuses the pane. |
| Page reload | None: the memory lasts for the page's life | Arrival rule. |

## Recorded decisions

Approved by the owner on 2026-12-09 (D1–D2) and 2026-12-10 (D3–D5, aligned with `hearsay-tools/squawk#5226` "questions are ordinary cards"):

| # | Decision | Accepted choice |
| --- | --- | --- |
| D1 | How several cards on one task show | The dock shows one strip with a link per card kind and one open card. It has no folded rows. The column uses rows for other cards and for a folded decision ([Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px)). |
| D2 | Where a card gets its view | The kind names the view in its descriptor; the cockpit registry draws it; the generic field grid is the fallback. |
| D3 | After-settle progression across card types | General tab-level rule with zero `card.kind` checks: keep the active tab if it still holds a blocking card; else open the first blocking tab in strip order; else keep the active tab if it still exists (e.g. a grouped tab with remaining items); else open the next tab in strip order when the user settled the open card (owner, 2026-12-12), and fold to the strip when the card closed another way (rules 1–3 hold for both). |
| D4 | Strip barrier counter threshold | Count all blocking cards equally regardless of kind; show `<N> required before the task resumes` on desktop only when 2 or more blocking cards are open (1 blocking card shows only the blocking dot on its tab). |
| D5 | Fold control inside the dock | Clicking the active strip tab is the single fold control for every open card in the dock (including `question`; `AskCard` omits its internal fold chevron inside the dock). The column has a **Fold** button ([Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px)). |
