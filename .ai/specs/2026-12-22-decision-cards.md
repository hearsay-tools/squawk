# Decision cards
Status: done

## Goal

When a card asks the operator to decide, the operator can decide from the card in about a minute
without reading pages of prose. This spec adds three things on the existing card view seam
([Supervisor Card Views](2026-12-09-supervisor-card-views.md), `packages/web/src/components/card-views/registry.ts`):

1. A **decision brief** on `merge_pr` and a **`pull-request` view** that draws it with live facts
   Squawk reads itself.
2. **Typed attachments** on `squawk_action` and `squawk_ask` cards: an image, a table, a checklist,
   a short Markdown block or an artifact link.
3. A **`review_threads` card**: one card per pull request that lists the review threads needing a
   human decision, with a choice per thread, submitted once by the operator.

Why: `merge_pr` draws as the generic field grid with the agent's free-form `context` above it. The
operator reads a wall of text to learn what changed, how it was checked and what needs their
judgement. Review threads that need a person have no card; the agent asks in prose.

## Out of scope

- The task report and its Report tab: [Task brief](2026-12-22-task-brief.md).
- Progress cards. A delayed review alert is still a decision, not a progress card.
- Plugin-provided views and sandboxed frames (Supervisor Card Views, Out of scope).
- When `merge_pr` may open: [Merge card checks itself](2026-12-12-merge-card-checks-itself.md)
  stays. A PR blocked by an unresolved required thread gets a `review_threads` card, not a merge card.
- Repository policy facts such as protected paths. A repository's own scripts are never run to draw
  a card; a plugin fact provider can add them later.
- Agent authorization to write on behalf of the operator. Only the operator submits these choices.

## Done when

- **Outcome:** A new `merge_pr` card shows the agent's decision brief (summary, what to decide, how
  it was verified, risk, breaking change, open findings), then live facts (checks, size, top areas,
  reviews, unresolved threads, head), then attachments, with `context` folded under **Details**. A
  `review_threads` card lists up to 10 threads read live from GitHub, with **Resolve**, **Return to
  agent** or **Leave open** for each, and only returned threads go to the agent.
- **Proof:** contract tests for the brief, attachment and thread schemas and limits; server tests for
  the `merge_pr` refusal without a brief on `set`, for saved cards without a brief, for the thread
  checks at `set`, for `card_changed` on every view, and for every Both ends row; browser E2E screenshots of both views at
  desktop size and 360 × 640, light and dark.
- **Failure:** `squawk_action set kind: merge_pr` without `brief` or without `expectedHeadSha` is
  refused by `checkCreate` with `brief_required`. A `brief` that is present but malformed (no
  `summary`, an empty `verified`) fails the schema first with `invalid_request`, and the issue names
  the field. A thread that is not in the
  card's pull request is refused at `set` with `invalid_request`. A submit after the agent changed the
  card is refused with `card_changed`.

## Evidence

- Operator request, 2026-12-21: visual cards with artifacts or formatted output; a card for review
  threads.
- Operator decisions, 2026-12-22: one card per PR for threads; the merge card must give "most of what
  I need to decide on a PR" without pages of text.
- Reviews by `@7346.1` and `@7346.2` (task `@7346`), 2026-12-21/22: one card per thread would hit the
  5-card limit; `merge_pr` cannot hold threads that block merging; agent-supplied thread data must
  not drive operator-authority writes.
- Operator decision, 2027-01-02: Squawk acts on **Resolve** after an explicit operator choice and
  fresh GitHub checks. Only **Return to agent** requests agent work.

## 1. The `merge_pr` decision brief

`mergePrCardInputSchema` (`merge-pr-card.ts:119`) gains an optional `brief`. `checkCreate` requires
`brief` and `expectedHeadSha` (the brief is written for one head), so saved open cards without one still parse in `checkOpen` (`merge-pr-card.ts:830`) and in the
controller (`card-controller.ts:212–215, 462`), and draw without the brief section.

```ts
brief: z.object({
  summary: z.string().trim().min(1).max(280),          // what the PR does, for the user
  decide: z.array(line200).max(3).optional(),          // what needs the owner's judgement; absent = just merge
  verified: z.array(z.object({ how: line160, href: url.optional() })).min(1).max(5),
  risk: z.object({ level: z.enum(['low', 'medium', 'high']), why: line200 }).optional(),
  breaking: line200.optional(),                        // what breaks, when the PR title has `!`
  findings: z.array(line200).max(5).optional(),        // open non-blocking review findings
  followUps: z.array(line200).max(3).optional(),       // issues filed or left for later
}).strict()
```

- A malformed `brief` fails the schema like any malformed field (`invalid_request`, `card-controller.ts:212–215`).
- The brief is bound to `expectedHeadSha`. When the PR head differs, the view marks the brief
  "written for an older head". When the operator changes the target in **Merge target**, the brief
  is hidden.
- Callers updated in the same change: the guidance payload example (`guidance.ts:16–19`), `MERGE_HINT`
  (`pr-wait-kind.ts:44`), the auto-merge skill recipe (`.ai/skills/auto-merge/SKILL.md:71–99`), the
  campaign relay (`campaign/references/epic-mode.md:16–17, 140`), mocks and examples.
  `brief_required` and `attachment_not_found` join `squawkActionErrorCodeSchema`
  (`contract/src/cards.ts:250`). `card_changed` does not: it refuses a submit, not a
  `squawk_action` call. It is the shared constant `CARD_CHANGED_CODE`. Breaking (`!`): a call valid today is refused.
- Guidance text gains: "Fill `brief` so the owner can decide in a minute: one-sentence summary, what
  they must judge (or nothing), how you verified it, the risk, open findings. Squawk adds checks,
  size, areas and reviews; do not repeat them. Name a finding or a follow-up with
  its link or `owner/repo#N`. Put longer reasoning in `context`; it is folded."
- In the brief lines, a web address and `owner/repo#N` are links to the card's forge, behind the
  cockpit's confirm step. On a phone each is a 44 px touch target. HTML stays text and no image loads.

Live facts, read when the card draws through the forge cache, never sent by the agent:

| Fact | Read | When unavailable |
| --- | --- | --- |
| Required and optional checks, failing ones named | The forge checks read that `squawk_wait` kind `pr` uses, for the head | "Checks unavailable" |
| Size: files, +/−, top 5 areas by changed lines (first two folder levels, such as `packages/web`) | PR files API, up to 3 pages of 100 | "Size unavailable"; more files: totals from the PR, areas "from the first 300 files" |
| Reviews: approvals and changes requested by reviewer | GraphQL `latestOpinionatedReviews`, first 100: the latest approval or change request per reviewer | "Reviews unavailable" |
| Unresolved review threads: count | Review threads GraphQL, up to 3 pages of 100 | "Threads unavailable"; more: "300+ threads, N unresolved in the first 300" |
| Head SHA and whether it equals `expectedHeadSha` | PR head | "Head unavailable"; checks too, because they are read for the head |

A forge without these reads shows the brief and the checks only.

- `GET /github/prs/:number/facts` answers all facts. Each fact is read alone, has its own time limit
  of 20 seconds and says itself when it is not available. Size, reviews and threads come from one
  optional forge client member, `prOverview`, which starts one read for each; checks from
  `readChecks`; the head from `readPullRequest`.
- **Needs you row:** a `merge_pr` row has **Review**, which opens the card, when the brief has a
  `decide` line or the card has no brief. It has **Merge**, one click, when the brief has no
  `decide` line and the card still names its original pull request. The row says "Nothing to decide"
  or "1 decision for you".

## 2. Attachments

An optional `attachments` field on `squawk_action set` (any kind) and on `squawk_ask`. Max 6 items,
max 16 KiB per card in total (UTF-8, JSON-encoded), inside the existing 256 KiB action envelope.

| Type | Fields | Limits |
| --- | --- | --- |
| `image` | `artifact`, `alt` | PNG, JPEG, WebP, GIF |
| `table` | `columns`, `rows` | 6 columns, 20 rows, 200 characters a cell |
| `checklist` | `items: { text, checked }` | 12 items, 200 characters |
| `markdown` | `text` | 4 KB, block Markdown such as lists, no HTML, no images |
| `artifact` | `artifact`, `label` | Link to a published artifact |

- An artifact ref is `{ runId, artifactId }` (`contract/src/artifacts.ts:12–20`): one published
  snapshot. `runId` is the task or one of its owned workers. At `squawk_action set` and `squawk_ask`,
  Squawk checks ownership and existence; else `attachment_not_found`.
- An artifact deleted later (retention, worker history deletion) draws as "Attachment no longer
  available".
- One shared cockpit component draws attachments for every view, including the generic grid and the
  question card, between the context and the answer controls; the Session dock links to them for a
  question. No raw HTML, no external image URLs ([VISION](../../VISION.md)).
- Native questions (a runner's own ask tool) take no attachments.

## 3. The `review_threads` card

Squawk executes the operator’s **Resolve** on GitHub through the project’s cockpit account.
**Return to agent** sends a private request to the task. **Leave open** writes nothing and does
not change whether an unresolved thread blocks merge. A standing PR watch still observes GitHub
changes independently of card delivery.

### Create

- Kind `review_threads`, authority operator, non-blocking, notify `always`.
- Key: `review-threads:` plus the first 16 hex characters of the SHA-256 of `pullRequestKey(pr)`;
  unique per run, like every card key (max 128 characters). The kind gives the key (`cardKey`), so a
  task has one open card for each pull request. When the agent sends another key, the answer to the
  `set` says which key Squawk uses.
- The agent sends `pr`, `expectedHeadSha` and up to 10 `threads`:
  `{ threadId, recommendation: 'resolve' | 'return', proposedReply?: (≤600), fixCommit?: SHA, answeredAt?: ISO timestamp }`.
- `checkCreate` reads each thread from GitHub (read-only) and refuses with `invalid_request` when a
  thread is not in that PR or is already resolved, or when the PR is closed. The refusal names each
  thread id. A thread that GitHub did not answer about refuses the `set` with `unavailable`. The card
  stores no comment text.
- `follows` names the card that a second card comes from. Squawk sets it; an agent that sends it is
  refused with `invalid_request`.
- A forge without the thread read refuses `set` with `unsupported_forge`.
- The agent attaches it only for threads that need a person: a disagreement with the reviewer, a
  scope question, a fix it is unsure about, or a thread it has answered but may not resolve itself.
- To allow an app to close a routine finding first, the agent sends `answeredAt` equal to its latest
  GitHub reply’s `createdAt` instead of a draft. Only an app opening, a matching non-app reply, a
  current head and a `resolve` recommendation qualify. A mixed card with any immediate decision shows now.
  The earliest reply plus five minutes sets `attentionAfter` on the card and summary. A repeated `set`
  never extends this time or hides a visible card. The card stays open for sweeps and archive guards.
  No blocking wait, check, merge readiness or review-app status gates this deadline.
- Squawk refuses unchanged threads the operator left open while their decisions are retained. It also
  refuses to overwrite an open resolution-only retry with a new proposal. After a push, the sweep updates
  the retry head and invalidates earlier choices without permitting a second reply.

### Draw

- The view (`review-threads`) reads every listed thread through a read-only route
  (`GET /runs/:id/cards/:cardId/threads`, forge cache; `?refresh=1` reads GitHub now): path, line,
  the comments with their authors, resolved state, and the PR head. An outdated thread shows the line
  it was written on. It reads when it opens and on **Read again** or **Retry**; it does not poll a
  fresh answer.
- It reads the first comment and the last 5, each up to 4,000 characters, and says how many comments
  it does not show. HTML tags, hidden HTML comments and images are taken out; a comment without other
  text says so. Comment text is untrusted: no HTML, no image, and a link asks first.
- Each thread and each shown comment has its own visible link to its address on GitHub. The link of
  each comment is an icon with a spoken name. The link of a thread shows words; on a phone it is an
  icon with the same name. The address comes from GitHub's answer, not from the agent. The link of a
  thread is the address of its first comment. The pull request and the fix commit are links too. Each
  of these links is at least 44 px high on a phone. A link inside the text of a comment or a reply
  keeps the height of its line.
- No choice is preselected for an open thread. **Resolve** shows the GitHub login and an editable
  optional public reply initialized from the proposal. Empty means no reply. **Return to agent**
  shows separate private instructions. Switching choices preserves drafts but sends only the active one.
  The footer counts the GitHub writes. The operator must choose again after an account change.
- The view marks a PR that is not open, a head that is not `expectedHeadSha`, a resolved thread and a
  thread that the PR no longer has. **Resolve** requires a matching open PR, a verified account and permission to resolve. A resolved thread
  and a deleted one need no click: the view sends `leave` for them.
- When a thread on the screen changes, the view says what changed, takes the choice back and keeps the
  note and the other choices.
- A view that Squawk cannot draw falls back to the `fields` view. Its required `seen` fields are
  empty there, so nothing can be sent by accident.

### Submit

- One submit carries for each thread `choice:<id>` (`resolve`, `return` or `leave`), an optional
  private `note:<id>` on return, the displayed `actor:<id>` and optional `reply:<id>` on resolve, and `seen:<id>`. A thread that the operator saw as deleted needs no choice.
- `seen` is what the view showed: open or resolved, the id of the latest comment, the time of the
  latest edit of a shown comment, and the number of comments. An edit of a comment that is not shown
  (between the first one and the last 5) is not noticed.
- `execute` reads each thread again, past the cache. It compares `seen` first. A thread that differs
  gets the outcome `changed` with the reason (`new_comment`, `edited`, `comment_deleted`,
  `resolved`, `reopened` or `deleted`) instead of the choice and the note. A thread that the
  operator saw as deleted gets the outcome `deleted`. Squawk validates the whole submission before the first write.
- Before each write Squawk rereads the PR and thread, checks the head, account, permission and
  submission claim. A public reply is a separate write. Squawk checks its id and author and looks
  for other changes before resolving. It rereads after resolving. These GitHub operations are not atomic.
- A stale choice or a failed write on an open thread can leave a **Look again** card (`follows`) in
  the same local transaction. An attempted reply that may already be public makes this a resolution-only
  retry (`retryResolution`). Squawk does not automatically retry a write with an unknown result.
- Initial read failures refuse submission with `threads_unavailable`. Missing required answers refuse
  it with `invalid_request`. Failures after dispatch stay in the per-thread outcome with a message.
- The saved outcome includes every choice. Only `return` entries, with thread addresses and optional
  `operatorNote`, reach the agent. Without one there is no delivery, continuation or manual confirmation.

### Stale display (every card kind)

An agent can replace a card's content with a new `set` after the operator read it. Submit therefore
carries the card's `updatedAt` as the operator saw it. The controller refuses a submit whose value
differs with `card_changed`, and the cockpit redraws the card. This applies to every card kind; the
generic grid, the question card and the new views all send it.

- **Content version.** `updatedAt` is the version of an open card's content: title, context,
  attachments, payload, `blocking`, `notify` and `pr`. Only a `set` with other content moves it, and
  always forward, also within one millisecond. A `set` with the same content is accepted and keeps
  it. A write that changes only the card's state keeps it: a submit that starts or ends open, a
  restart, a native question that becomes an ordinary one. So a person can submit an unchanged card
  again after any of these.
- **Check.** `updatedAt` is required on every submit. The controller compares it before it validates
  the values, and again after the kind's own reads, before the card turns `submitting`. A refusal
  writes nothing. A dismiss carries no version.
- **A parent task** that submits its worker's card follows the same rule. Its notice names the
  version. The refusal does not name the new version: the parent must read the card again. An answer
  by question number (`hsq worker answer`, `askSeq`) names one question and carries no version.
- **Pull request sweep.** `touchedAt` says when Squawk last wrote an open card without new content.
  The sweep ([Merge card checks itself](2026-12-12-merge-card-checks-itself.md)) compares both
  values, so a read that began before a submit cannot clear the card after it, and the streak still
  restarts.
- **Lists.** A card summary carries `updatedAt`; a summary saved before it has none. The one-click
  button in a list names the older of the row's version and the full card's version. After a change
  or a refusal, and when the two versions differ, the row shows the notice and a merge button becomes
  **Review**, which opens the card. **Done** on a `manual` card stays.
- **Notice.** The cockpit says "This card changed. Check it before you submit." after a refusal, and
  also when the content of a card on the screen changes. It does not show on the first draw or for a
  state change, it does not block the submit, and it does not move the focus. A screen reader hears
  it once. It goes away when the person edits an answer, submits or leaves the card.
- **One source.** A question card draws the question and the context that the card holds. The
  transcript keeps the text that was asked first, and gives only the place and the time.
- **What the person entered.** Typed text stays while a text field with the same id exists. A choice,
  a toggle or an engine pick stays only while its label, description and options are the same; else the field
  takes the new default. A field that the person did not edit always takes the new default, such as
  **Expected head SHA** on a merge card. An answer to a question follows that question when the
  agent adds, removes or moves questions.

### Clear

- The PR card sweep (`features/pull-requests/card-sweep.ts`) links `review_threads` cards and clears
  them when the PR merges.
- The sweep rechecks the PR independently of agent work. Before alerting, one confirmed read of
  closure or all threads settled clears the delayed card. For ordinary cards two blocked reads are
  required. A new objection, head change or unreadable thread releases the alert early. The time
  limit also applies to saved summaries, even if a sweep cannot contact the forge.

## Crash consistency

The card uses the existing submit machinery: `submitting` with a `submitToken`, then
`execute`, then `submitted`, then delivery (`card-controller.ts`). Only the live operator submission can write to GitHub.
The second card is a part of write 2, so there is no state with the outcome and without that card.

| Transition | Persisted writes in order | Interruption | State left | Recovery |
| --- | --- | --- | --- | --- |
| Submit | 1. card `submitting`, token, values 2. card `submitted`, outcome, optional `deliveryPending` and any follow-up 3. agent input or Continue | Before 1 | Card open | None needed; the operator submits again. |
| | | After 1, before 2 | `submitting` | Recovery reads GitHub without replaying any write. Uncertain replies get a resolution-only retry. Already settled threads need no further decision. |
| | | After 2, before 3 | `submitted`, `deliveryPending` set | The existing delivery retry on `run.updated` and at recovery. |
| Repeated recovery | Same | During recovery | As above | Idempotent: notice ids are derived from run and card ids (`cardOutcomeNoticeId`, `card-delivery.ts:184`). |
| No live session | Same | Any | As above | Delivery continues the task (notify `always`) or reports `no_session` (row below). |

## Both ends

Card on task T, submitted by the operator. Only **Return to agent** uses this delivery table. Delivery follows `deliverCardOutcome` (`card-delivery.ts:74–102`).

| T's state | Submit | Outcome delivery |
| --- | --- | --- |
| queued | Allowed | Agent input, delivered when T runs. |
| running | Allowed | Agent input. |
| waiting | Allowed | Agent input; wakes T. |
| Finish pending | Allowed | Agent input; the finish is withdrawn as for any new input. |
| stopping | Allowed | Not delivered: the notice path skips a stopping run (`card-delivery.ts:105–107, 171–177`); the outcome stays on the card. |
| review | Allowed | T is continued with the outcome. |
| done | Allowed | T is continued with the outcome. |
| failed | Allowed | T is continued; a refusal (`no_session`, `unavailable`) is shown to the operator with the submit answer. |
| cancelled | Allowed | Not continued; the submit answer carries `resumeRefusal: 'cancelled'`, and the cockpit says so. |
| Archived | Refused, `incompatible_state` | None. An archive closes the open cards of T. |
| A worker whose parent is live | Allowed for the operator only (authority operator) | As above for the worker's state. |
| A worker whose parent is settled | Allowed | Continue is refused ("continue the parent before its worker", `continuation-admission.ts:66–67`); the answer says so and the outcome stays on the card. |
| Worker destroyed, deleted, history deletion pending | Refused, `card_not_found` | None. |
| Restart | As the Crash consistency table | As the Crash consistency table. |
| Other process owns T | Refused by the run-family fence | None. |
| Unreadable record | Refused, `unavailable` | None. |

A submit whose initial read GitHub does not answer is refused in every state above with `threads_unavailable`.

## Transitions out

The card adds no run state and no exit. Its outcome uses the existing exits only: an agent input
for a live run, and the existing Continue (`continueRun` from `deliverContinueOutcome`,
`card-delivery.ts:189–225`) for a settled one, with the refusals listed in Both ends.

## Resume cases

| Case | What resumes it, and the step, session and runner | Behavior at shipped defaults |
| --- | --- | --- |
| Queued continuation across a restart | A submitted card with `deliveryPending` is delivered again at recovery; the Continue resumes the run's current step and its session on that step's runner | The outcome text arrives once: notice ids and the accepted-continuation check (`hasAcceptedCardContinuation`) prevent a second copy. |
| Continuation with no session | `deliverContinueOutcome` gets `no_session` | The refusal is returned with the submit answer and shown; the outcome stays on the card. |
| Mixed-runner workflow step | The Continue resumes the current step on its runner; a new step's session is fresh | A fresh session also gets the task brief ([Task brief](2026-12-22-task-brief.md) §5). |
| Multi-step workflow resumed mid-way | The Continue resumes the held step | As above. |
| Human Continue racing the delivery | Whichever Continue is accepted first launches; the other sees an active run | `activeContinueRace` turns the card's Continue into an agent input for the now-live run (`card-delivery.ts:209–212`), so the outcome is not lost. |

## Plan

1. Attachments: contract, validation on `squawk_action` and `squawk_ask`, shared cockpit component.
2. `merge_pr` brief, live facts and the `pull-request` view; callers, skills and guidance.
3. Stale-display check on submit for every card kind.
4. `review_threads`: forge thread read, the read route, kind, view, guidance.

Slices 1–3 share the card contract and controller; one worker runs them in order. Slice 4 follows.
