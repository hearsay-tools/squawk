# Decision cards
Status: draft

## Goal

When a card asks the operator to decide, the operator can decide from the card in about a minute
without reading pages of prose. This spec adds three things on the existing card view seam
([Supervisor Card Views](2026-12-09-supervisor-card-views.md), `packages/web/src/components/card-views/registry.ts`):

1. A **decision brief** on `merge_pr` and a **`pull-request` view** that draws it with live facts
   Squawk reads itself.
2. **Typed attachments** on `squawk_action` and `squawk_ask` cards: an image, a table, a checklist,
   a short Markdown block or an artifact link.
3. A **`review_threads` card**: one card per pull request that lists the review threads needing a
   human decision, with a choice per thread, submitted once.

Why: `merge_pr` draws as the generic field grid with the agent's free-form `context` above it. The
operator reads a wall of text to learn what changed, how it was checked and what needs their
judgement. Review threads that need a person have no card; the agent asks in prose.

## Out of scope

- The task report and its Report tab: [Task brief](2026-12-22-task-brief.md).
- Progress cards. An open card means "needs you" and notifies.
- Plugin-provided views and sandboxed frames (Supervisor Card Views, Out of scope).
- When `merge_pr` may open: [Merge card checks itself](2026-12-12-merge-card-checks-itself.md)
  stays. A PR blocked by an unresolved required thread gets a `review_threads` card, not a merge card.
- Repository policy facts such as protected paths. A repository's own scripts are never run to draw
  a card; a plugin fact provider can add them later.
- Repository rules for who may resolve a bot's thread (for example
  `.github/scripts/resolve-codex-thread.cjs`). They stay in the agent's instructions; the card
  offers **Resolve** only for threads the agent lists.

## Done when

- **Outcome:** A new `merge_pr` card shows the agent's decision brief (summary, what to decide, how
  it was verified, risk, breaking change, open findings), then live facts (checks, size, top areas,
  reviews, unresolved threads, head), then attachments, with `context` folded under **Details**. A
  `review_threads` card lists up to 10 threads read from GitHub, with **Resolve**, **Return to
  agent** or **Leave open** for each, and submits them in one action whose outcome lists each thread.
- **Proof:** contract tests for the brief, attachment and thread schemas and limits; server tests for
  the `merge_pr` refusal without a brief on `set`, for saved cards without a brief, for the thread
  reads and rechecks, and for every Crash consistency row; browser E2E screenshots of both views at
  desktop size and 360 × 640, light and dark.
- **Failure:** `squawk_action set kind: merge_pr` without `brief.summary` or without one `verified`
  item is refused with `brief_required`, naming the missing fields. A thread that is not in the
  card's pull request is refused at `set` with `invalid_request`. **Resolve** on a thread whose latest
  comment changed since the card opened is not applied; the outcome names it and the others still apply.

## Evidence

- Operator request, 2026-12-21: visual cards with artifacts or formatted output; a card for review
  threads.
- Operator decisions, 2026-12-22: one card per PR for threads; the merge card must give "most of what
  I need to decide on a PR" without pages of text.
- Reviews by `@7346.1` and `@7346.2` (task `@7346`), 2026-12-21/22: one card per thread would hit the
  5-card limit; `merge_pr` cannot hold threads that block merging; agent-supplied thread data must
  not drive operator-authority writes.

## 1. The `merge_pr` decision brief

`mergePrCardInputSchema` (`merge-pr-card.ts:119`) gains an optional `brief`. `checkCreate` requires
it, so saved open cards without one still parse in `checkOpen` (`merge-pr-card.ts:830`) and in the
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

- The brief is bound to `expectedHeadSha`. When the PR head differs, the view marks the brief
  "written for an older head". When the operator changes the target in **Merge target**, the brief
  is hidden.
- Callers updated in the same change: the guidance payload example (`guidance.ts:16–19`), `MERGE_HINT`
  (`pr-wait-kind.ts:44`), the auto-merge skill recipe (`.ai/skills/auto-merge/SKILL.md:71–99`), the
  campaign relay (`campaign/references/epic-mode.md:16–17, 140`), mocks and examples.
  `brief_required` and `attachment_not_found` join `squawkActionErrorCodeSchema`
  (`contract/src/cards.ts:250`). Breaking (`!`): a call valid today is refused.
- Guidance text gains: "Fill `brief` so the owner can decide in a minute: one-sentence summary, what
  they must judge (or nothing), how you verified it, the risk, open findings. Squawk adds checks,
  size, areas and reviews; do not repeat them. Put longer reasoning in `context`; it is folded."

Live facts, read when the card draws through the forge cache, never sent by the agent:

| Fact | Read | When unavailable |
| --- | --- | --- |
| Required and optional checks, failures named | Existing merge readiness read | "Checks unavailable" |
| Size: files, +/−, top 5 areas by changed lines (top-level folder) | PR files API, first 300 files | "Size unavailable"; over 300 files: "300+ files" |
| Reviews: approvals and changes requested by reviewer | PR reviews API, latest per reviewer | "Reviews unavailable" |
| Unresolved review threads: count | Review threads GraphQL, first 100 | "Threads unavailable" |
| Head SHA and whether it equals `expectedHeadSha` | PR head | — |

A forge without these reads shows the brief and the checks only.

## 2. Attachments

An optional `attachments` field on `squawk_action set` (any kind) and on `squawk_ask`. Max 6 items,
max 16 KiB per card in total (UTF-8, JSON-encoded), inside the existing 256 KiB action envelope.

| Type | Fields | Limits |
| --- | --- | --- |
| `image` | `artifact` (id and version), `alt` | PNG, JPEG, WebP, GIF |
| `table` | `columns`, `rows` | 6 columns, 20 rows, 200 characters a cell |
| `checklist` | `items: { text, checked }` | 12 items, 200 characters |
| `markdown` | `text` | 4 KB, inline Markdown, no HTML |
| `artifact` | `artifact` (id and version), `label` | Link to a published artifact |

- An artifact ref names one published version. At `set`, Squawk checks that it belongs to the task or
  one of its owned workers and exists; else `attachment_not_found`.
- An artifact deleted later (retention, worker history deletion) draws as "Attachment no longer
  available".
- One shared cockpit component draws attachments under every view, including the generic grid and the
  question card. No raw HTML, no external image URLs ([VISION](../../VISION.md)).
- Native questions (a runner's own ask tool) take no attachments.

## 3. The `review_threads` card

### Create

- Kind `review_threads`, authority operator, non-blocking, notify `always`.
- Key: `review-threads:` plus `pullRequestKey(pr)` (host, repository, number).
- The agent sends `pr`, `expectedHeadSha` and up to 10 `threads`:
  `{ threadId, recommendation: 'resolve' | 'return', proposedReply?: (≤600), fixCommit?: SHA }`.
- At `set`, Squawk reads every thread from GitHub. It refuses with `invalid_request` when a thread
  is not in that PR or is already resolved. It stores what it read: path, line, author, the first
  comment's excerpt (≤600), and `latestCommentId`. The agent's own words are only the recommendation
  and the proposed reply.
- A new `set` with the same key replaces the thread list while the card is open; during `submitting`
  it is refused with `card_submitting`, as today.
- The agent attaches it only for threads that need a person: a disagreement with the reviewer, a
  scope question, or a fix it is unsure about. It fixes and resolves the others itself.

### Submit

One submit carries a choice for every thread: `resolve`, `return` or `leave` (leave open, no action),
each with an optional note. The existing controller runs it once: `submitting` with a
`submitToken`, then `execute`, then `submitted` (`card-controller.ts:497–537`).

`execute` handles threads in list order. For each `resolve`:
1. Read the thread. Skip it with outcome `changed` when it is resolved or its latest comment is not
   `latestCommentId`.
2. When `proposedReply` is set, post it with a hidden marker `<!-- squawk:<submitToken>:<threadId> -->`.
3. Read the thread again. Skip with outcome `changed` when a comment other than Squawk's marked reply
   is newer than `latestCommentId`.
4. Resolve the thread.

GitHub's resolve mutation takes only the thread id, so a comment posted between steps 3 and 4 is not
caught. The outcome says "resolved; check for comments after <time>".

The card's outcome lists every thread with `resolved`, `changed`, `returned`, `left` or `failed`
(with the error). The task is continued (notify `always`) with one message that lists returned
threads with the operator's notes, and changed or failed ones. The agent may set a new card for
those.

### Reconcile and clear

- `reconcile` after a restart reads each `resolve` thread: a reply with this `submitToken`'s marker
  counts as Squawk's own, not as a new comment; a resolved thread counts as done. It then finishes
  the remaining steps once.
- The PR card sweep (`features/pull-requests/card-sweep.ts`) links `review_threads` cards and clears
  them when the PR merges. A closed PR, or threads resolved elsewhere, are found when the card draws:
  the view marks them, and **Resolve** is disabled for them.
- Reply, resolve and thread reads are added to the forge client. A forge without them refuses `set`
  with `unsupported_forge`.

## Crash consistency

| Transition | Persisted writes in order | Interruption | State left | Recovery |
| --- | --- | --- | --- | --- |
| Submit | 1. card `submitting` + token + values 2. GitHub writes per thread 3. card `submitted` + outcome 4. continuation message | Before 1 | Card open | Nothing to recover; the operator submits again. |
| | | After 1, before any GitHub write | `submitting` | `reconcile` at restart reads each thread and runs every step. |
| | | After a reply, before resolve | Reply posted, thread open | `reconcile` sees the marked reply as Squawk's, rechecks, resolves. |
| | | After resolve, before 3 | Thread resolved, card `submitting` | `reconcile` counts it done. |
| | | After 3, before 4 | Card `submitted`, no message | The existing delivery of submitted cards (`card-delivery.ts`) sends it on the next sweep. |
| Repeated recovery | Same | Crash during `reconcile` | As above | `reconcile` is idempotent: markers and resolved state are read, never assumed. |
| No live session | Same | Any | As above | Recovery needs no session; the continuation message starts one (notify `always`). |

## Both ends

Card on task T, submitted by the operator; delivery of the outcome to T.

| T's state | Submit | Outcome delivery |
| --- | --- | --- |
| running, waiting | Allowed | Delivered as input. |
| queued, Finish pending, stopping | Allowed | Queued; delivered when T runs. |
| review, done, failed, cancelled | Allowed | T is continued (notify `always`). |
| A worker | Allowed for the operator; the parent cannot submit (authority operator) | Delivered to the worker; the parent sees its result as usual. |
| Worker destroyed, deleted, history deletion pending | Card cleared with T's history; submit refused with `card_not_found` | None. |
| Restart | As the Crash consistency table | As the Crash consistency table. |
| Other process owns T | Refused by the existing run-family fence | None. |
| Unreadable record | Refused with `unavailable` | None. |

## Plan

1. Attachments: contract, validation on `squawk_action` and `squawk_ask`, shared cockpit component.
2. `merge_pr` brief, live facts and the `pull-request` view; callers, skills and guidance.
3. `review_threads`: forge reads and writes, kind, execute and reconcile, view.

Slices 1 and 2 share the card contract; one worker runs them in order. Slice 3 follows.
