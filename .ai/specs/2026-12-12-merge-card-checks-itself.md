# Merge card checks itself
Status: active

Issue: hearsay-tools/squawk#5289. Extends [Supervisor Cards](2026-12-06-supervisor-cards.md) §4 and §6.

## Goal

A `merge_pr` card is open only while the owner can merge its pull request.
Squawk refuses a card for a pull request that cannot merge, and clears an open
card when its pull request stops being mergeable. Instruction text could not
close these cases (hearsay-tools/squawk#5281: four review rounds, each found a
new one).

## Out of scope

- The standing PR watch (`squawk_wait` kind `pr`). The card and the watch do not
  read each other's state. The clear notice is an ordinary lifecycle message; the
  agent decides what to do with it.
- `manual` cards. They have no merge check; the sweep still clears them only when
  their pull request merges.
- Agent instruction text. The readiness list in the auto-merge skill shrinks in a
  later change, after hearsay-tools/squawk#5281 lands.

## Done when

- Outcome: `squawk_action set kind: merge_pr` refuses a pull request that has
  a pending or failing check, has a conflict or is otherwise blocked,
  with code `pr_not_mergeable` and the blocker text. An open merge card whose pull
  request stops being mergeable is cleared within two sweep rounds, and the task
  gets one notice with the reason.
- Proof: `merge-pr-card.test.ts`, `card-auto-clear.test.ts` and
  `github-merge-state.test.ts` cover each row of
  the case table below.
- Failure: one blocked read, or any number of failed GitHub reads, never clears a
  card; a card in `submitting` is never cleared by the sweep.

## Design

### 1. One readiness read

`merge-pr-card.ts` gets one function that reads the live PR state
(`prMergeState(n, { refresh: true })`) and returns one of:

| Result | When |
| --- | --- |
| `ready` | Every check below passes. |
| `blocked` + reason | Foreign repository; the PR's branch or head differs from the payload's `branch`/`expectedHeadRef`/`expectedHeadSha`; closed; already in the merge queue or auto-merge armed; `selectMergeStrategy` fails; `mergeBlocker` returns a blocker (a draft with `markReady: false`, missing/pending/failing checks under `requirePassingChecks`, conflict, review or rule blocker, no permitted method). |
| `merged` | The PR is merged. |
| `unknown` + reason | The read threw or returned `available: false`, or GitHub has not confirmed the state: `mergeable: 'unknown'` (still computing after a push) or a `rules-unknown` blocker (branch rules unreadable). GitHub's own `BLOCKED` status with no modeled blocker stays `blocked`. |

A draft is no blocker while the payload's `markReady` is not `false`: Merge marks
it ready first. The read then judges the PR as if it were ready
(`mergeState.whenReady`), so a draft's failing check, conflict or missing review
still blocks and is the named reason. A forge that reports no `whenReady` keeps
the draft blocker.

A cancelled check run that a later run replaced does not count. GitHub keeps
both runs on the head, for example when `cancel-in-progress` cancels an older
`signal` run. `normalizeMergeState` drops a `CANCELLED` run when the rollup holds
a run of the same check name and the same, known workflow name that is not
cancelled and started later. A cancelled run with no later run stays `failing`. This applies to every
reader of the merge state, Merge included. Merge (`execute`) keeps its own checks unchanged; it still runs
them on submit.

### 2. Create check

`checkCreate` runs the read after the existing forge checks:

| Result | `squawk_action` answer |
| --- | --- |
| `ready` | Card opens. |
| `blocked` | `pr_not_mergeable`: `PR #n cannot merge now: <reason>`. No card opens. |
| `merged` | `pr_not_mergeable`: `PR #n is already merged.` |
| `unknown` | `unavailable`: `Could not read PR #n: <reason>`. No card opens. |

`pr_not_mergeable` is a new `SquawkActionErrorCode`.

### 3. Expected branch from the PR

When neither the payload nor the submitted form names a branch, Merge expects
the PR's current head branch (read at submit), not the task's branch. A card for
a PR on another branch therefore opens and merges. When that head branch is the
task's own branch, Merge still pins the local branch head as before, also when
the operator switched the card to that PR. When that
read fails, Merge refuses with `merge_unavailable` instead of merging without
the pin. The form's
`Expected branch` field defaults to the payload's branch, else empty (placeholder
`PR branch`).

### 4. Sweep re-check

A card kind may define `checkOpen(card, { forge })`, returning `ok`, `blocked`
with a reason, or `unknown`. `merge_pr` maps the readiness read: `ready` → `ok`,
`blocked` → `blocked`, `merged` and `unknown` → `unknown` (the merged path clears
a merged PR with its own notice).

`CardAutoClearCoordinator`, after its merged-PR pass on a tick, calls
`checkOpen` on open cards of the collected runs whose kind defines it, except
cards whose PR is the run's Pending Finish PR. Each read is a refreshed merge
state (several GitHub calls), so a tick reads at most 8 cards: cards one blocked
read from a clear first, then the least recently read. The read time is recorded
before the read, so a read that outlasts the tick still rotates the card back. A
card whose clear write was refused gets no priority. It keeps an in-memory streak per
card (run id, card id, and the card's `updatedAt` and `touchedAt`):

| Read or round | Streak |
| --- | --- |
| `blocked` | +1. At 2, clear the card at once, before the next read. |
| `ok` or `unknown` | Reset this card to 0. The round goes on, so one card that keeps failing cannot stop others from clearing. |
| The merged-PR lookup fails or is rate-limited (a GitHub outage) | Every streak in the project resets. |
| The tick goes stale (30 s budget) | Reading stops. The card whose read outlasted the tick resets to 0, so it loses its priority; no other count changes. |
| Card written again (`updatedAt` or `touchedAt` changed) | Restart at this read. |

So "two in a row" means two reads of the card with no `ok` or `unknown` read, no
read of it that outlasted a tick, and no outage between them, and a clear already earned in a round is written even
when a later read fails. State of a card that left the sweep is dropped after
24 hours without a read. A restart loses the streaks: the first round after a
restart cannot clear.

Clearing reuses the merged-clear write: `phase: 'cleared'`,
`resolvedBy: 'auto-clear'`, `outcomeSummary: <reason>`, the same barrier
reconciliation for a blocking card, and the same notice rule (`notify:
'while-open'` on a `running`/`waiting` run, deterministic notice id, never
`Continue`). The notice text names the reason:
`Pull request <key> can no longer merge: <reason> Its supervisor card "<title>" (merge_pr, id: <id>) was auto-cleared.`
A delayed redelivery reads the reason from `outcomeSummary`.

## Case tables

### Card cases

| Case | Behavior at shipped defaults |
| --- | --- |
| Create on a PR with a pending check | `pr_not_mergeable`, names the wait for checks; no card. |
| Create on a PR with a failing check | `pr_not_mergeable`; no card. |
| Create on a PR whose only non-passing run is a cancelled run replaced by a later passing run of the same check | Card opens. |
| Create on a PR with a cancelled run and no later run of that check | `pr_not_mergeable`; no card. |
| Create on a conflicting PR | `pr_not_mergeable` with the forge's blocker text; no card. |
| Create on a draft, nothing else blocks | Card opens; the sweep keeps it. |
| Create on a draft with another blocker | `pr_not_mergeable`, names that blocker; no card. |
| Create on a draft with `markReady: false` | `pr_not_mergeable`, names draft; no card. |
| Create on a merged PR | `pr_not_mergeable`, already merged; no card. |
| Create, GitHub read fails | `unavailable`; no card. |
| Create without `branch` on another branch's PR | Card opens; Merge expects the PR's branch. |
| Open card, two blocked rounds in a row | Cleared at round 2 with one notice. |
| Open card, blocked then ok (flap) | Stays open; streak resets. |
| Open card, blocked then GitHub error, then blocked | Stays open after round 3 (streak 1). |
| Open card, blocked, then a round whose merged lookup fails, then blocked | Stays open (streak 1). |
| Two cards at streak 1; the first reaches 2, the second's read fails | The first is cleared; the second resets to 0. |
| More than 8 open merge cards in a project | 8 reads per tick; cards one blocked read from a clear first, then the least recently read. A card whose clear was refused has no priority. |
| PR with unreadable branch rules (`rules-unknown`) or mergeability still computing (`mergeable: 'unknown'`) | Create: `unavailable`. Sweep: `unknown`, resets that card. |
| One card's read fails every round | That card never counts; the other cards still clear. |
| Submit without a branch; the branch read fails | `merge_unavailable`; no merge. |
| Open card in `submitting` | Not read, not counted, never cleared by the sweep. |
| Card turns `submitting` during the read | Clear is skipped: the write re-reads the card under the family claim and requires `phase: 'open'` and the same `updatedAt` and `touchedAt`. |
| Agent updates the card (same key) between rounds | Streak restarts. |
| PR merged | Merged pass clears it with the merged notice; the re-check does not count it. |
| PR is the run's Pending Finish PR | Skipped, as in the merged pass. |
| Run settled (`done`/`review`/`failed`) | Card cleared, no notice, no `Continue`. |
| Card `notify: 'never'` or `'always'` | Cleared; notice only for `while-open` (same rule as the merged clear). |

### Lock and ownership cases

| Path | Locks or claims taken, in order | Owner check, missing or unreadable record |
| --- | --- | --- |
| Sweep re-check read | None; reads the run record, then the forge. | Missing or archived run: skipped. |
| Sweep clear | `claimFamilies([familyOf(run)])`, then re-read the run and the card. | Foreign-claimed, missing, archived run, card not `open`, or `updatedAt` or `touchedAt` changed: no write. A refused write keeps the streak, so the next blocked read retries. |
| `squawk_action set` | Unchanged (forge read before the family revalidation). | Unchanged. |
