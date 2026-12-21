# Decision cards
Status: draft

## Goal

When a card asks the operator to decide, the operator can decide from the card in about a minute
without reading pages of prose. This spec adds three things on the existing card view seam
([Supervisor Card Views](2026-12-09-supervisor-card-views.md)):

1. A **`pull-request` view** for `merge_pr`, fed by a short **decision brief** that the agent must
   send, and by live facts that Squawk reads itself.
2. **Typed attachments** on every card kind: an image, a table, a checklist, a short Markdown block
   or an artifact link.
3. A **`review_threads` card**: one card per pull request that lists the review threads needing a
   human decision, each with its own **Resolve**, **Return to agent** or **Open on GitHub** choice.

Why: today `merge_pr` draws as the generic field grid with the agent's free-form `context` above
it. The operator reads a wall of text to learn what changed, how it was checked and what needs
their judgement. Review threads that need a person have no card at all; the agent asks in prose.

## Out of scope

- The task report and its Report tab: [Task brief](2026-12-22-task-brief.md).
- Progress cards. An open card means "needs you" and notifies.
- Plugin-provided views and sandboxed frames (Supervisor Card Views, Out of scope).
- Changing when `merge_pr` may open: [Merge card checks itself](2026-12-12-merge-card-checks-itself.md)
  stays. A PR blocked by an unresolved required thread gets a `review_threads` card, not a merge card.
- Repository rules for who may resolve a bot's thread (for example this repo's
  `.github/scripts/resolve-codex-thread.cjs`). They stay with the agent's instructions; the card
  offers **Resolve** only for threads the agent lists.

## Done when

- **Outcome:** An open `merge_pr` card shows the agent's decision brief (summary, what to decide,
  how it was verified, risk, breaking change, open findings), then the live facts (checks, size,
  areas, review state, unresolved threads, head SHA), then attachments, with the free `context`
  folded under **Details**. A `review_threads` card lists up to 10 threads with a choice per thread
  and submits them in one action.
- **Proof:** contract tests for the brief, attachment and thread schemas and limits; server tests
  for the `merge_pr` refusal without a brief and for the per-thread rechecks; browser E2E
  screenshots of both views at desktop size and 360 × 640, light and dark.
- **Failure:** `squawk_action set kind: merge_pr` without `brief.summary` or without one `verified`
  item is refused with code `brief_required` and a message that names the missing fields. A
  **Resolve** on a thread whose latest comment or PR head changed since the card opened is refused
  for that thread, which shows the reason; the other threads in the same submit still apply.

## 1. The `merge_pr` decision brief

Added to `mergePrCardInputSchema` as `brief`:

```ts
brief: z.object({
  summary: z.string().trim().min(1).max(280),          // what the PR does, for the user
  decide: z.array(line).max(3).optional(),             // what needs the owner's judgement; empty = just merge
  verified: z.array(z.object({ how: line160, href: url.optional() })).min(1).max(5),
  risk: z.object({ level: z.enum(['low', 'medium', 'high']), why: line200 }).optional(),
  breaking: line200.optional(),                        // what breaks, when the PR title has `!`
  findings: z.array(line).max(5).optional(),           // open non-blocking review findings
  followUps: z.array(line).max(3).optional(),          // issues filed or left for later
}).strict()
```

- Required on create. The limits are the point: the view has room for them and no more.
- The guidance text for `merge_pr` (`features/pull-requests/guidance.ts`) gains: "Fill `brief` so the
  owner can decide in a minute: one-sentence summary, what they must judge (or nothing), how you
  verified it, the risk, open findings. Squawk adds checks, size, areas and review state; do not
  repeat them. Put longer reasoning in `context`; it is folded."
- Live facts, read when the card draws, never sent by the agent:

| Fact | Source |
| --- | --- |
| Required and optional checks, with failures named | Existing merge readiness read |
| Size: files, +/−, and the top areas by changed lines | PR files API, areas by top-level folder |
| Review state, approvals, changes requested, unresolved threads | Existing GitHub merge requirements read |
| Head SHA and whether it equals `expectedHeadSha` | PR head |
| Protected paths touched | The project's auto-merge never-list, when the repo has one; else omitted |

## 2. Attachments on every card

A new optional `attachments` field on `squawk_action set`, valid for every kind, max 6:

| Type | Fields | Limits |
| --- | --- | --- |
| `image` | `artifact` (a published artifact of this task or its workers), `alt` | PNG, JPEG, WebP, GIF; artifact size limit applies |
| `table` | `columns`, `rows` | 6 columns, 20 rows, 200 characters a cell |
| `checklist` | `items: { text, checked }` | 12 items, 200 characters |
| `markdown` | `text` | 4 KB, inline Markdown, no HTML |
| `artifact` | `artifact`, `label` | Link to any published artifact of the task |

- Squawk checks at create that every artifact belongs to the task or its owned workers and still
  exists; a missing one refuses the call with `attachment_not_found`.
- One shared cockpit component draws attachments under every view, including the generic grid.
- No raw HTML and no external image URLs ([VISION](../../VISION.md): no untrusted UI in the page).

## 3. The `review_threads` card

- Kind `review_threads`, authority operator, non-blocking, notify `while-open`, key
  `review-threads:<pr number>`. One open card per PR; a new `set` with the same key replaces the
  thread list.
- Payload: `pr`, `expectedHeadSha`, and up to 10 `threads`:
  `{ threadId, path, line, author, excerpt (≤600), latestCommentId, proposedReply (≤600, optional),
  fixCommit (optional SHA), recommendation: 'resolve' | 'return' }`.
- The agent attaches it only for threads that need a person: a disagreement with the reviewer, a
  scope question, or a fix it is unsure about. It fixes and resolves the others itself.
- Submit: one choice per thread (`resolve`, `return`, `skip`) and an optional note per thread.
  - `resolve`: Squawk reads the thread again. It refuses that thread when the thread is already
    resolved, its latest comment is not `latestCommentId`, or the PR head is not `expectedHeadSha`.
    Otherwise it posts `proposedReply` when set, then resolves the thread.
  - `return`: the agent gets one message that lists the returned threads with the operator's notes.
  - `skip`: nothing.
- The card clears when the PR merges or closes, or when a read finds every listed thread resolved.
- The view shows each thread's file and line, the excerpt, the proposed reply and the fix commit as a
  link, with **Open on GitHub** per thread.

## Crash consistency

| Transition | Writes in order | Interruption | State left | Recovery |
| --- | --- | --- | --- | --- |
| Resolve a thread with a reply | 1. post reply 2. resolve thread 3. record outcome on card | After 1 | Reply posted, thread open | The card's next read sees a new latest comment: that thread shows "changed, check on GitHub"; no second reply is posted. |
| | | After 2 | Thread resolved, card not updated | The next read finds it resolved and marks it done. |
| Submit with several threads | Each thread as above, in list order | Between threads | Some done, some not | Card stays open with the rest; the operator submits again. |

## Plan

1. Attachments: contract, `squawk_action` validation, shared cockpit component.
2. `merge_pr` brief and the `pull-request` view, with guidance text.
3. `review_threads` kind, view and submit.

Slices 1 and 2 share the card contract; run them in order in one worker. Slice 3 can follow.

## Evidence

- Operator request, 2026-12-21: visual cards with artifacts or formatted output; a card for review
  threads.
- Operator decisions, 2026-12-22: one card per PR for threads; the merge card must give "most of what
  I need to decide on a PR" without pages of text.
- Reviews by `@7346.1` and `@7346.2` (task `@7346`, step 3): one card per thread would hit the
  5-card limit; `merge_pr` can not hold threads that block merging.
