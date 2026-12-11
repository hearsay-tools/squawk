---
name: auto-merge
description: Auto-merge for pull requests into `main`. Use when opening a pull request, before and after each push on it, and after each CI result, review round or draft/ready change on one you opened with the `auto-merge` label.
---

# Auto-merge

The owner runs `main` on the dev channel for a while before each release, so a
merge reaches dev within minutes and the owner meets it there before users do. A
pull request that passes this decision merges on its own once its required checks
pass. Every other pull request waits for the owner, as before.

## Decide

Commit everything, then run from the repository root:

```bash
git fetch origin main
node .ai/skills/auto-merge/check.mjs --title "<PR title>"
```

Without `--head` the script reads the `HEAD` of your checkout. That is right
only before the PR opens. For an open PR, run the decision on its head:
`git fetch origin main pull/<n>/head`, then
`node .ai/skills/auto-merge/check.mjs --title "<PR title>" --head <headRefOid>`
([`references/follow.md`](references/follow.md)).

The script checks the title type, the size (at most 10 files and 400 lines) and
the never-lists of paths and diff content. Its constants are the rules. Then
confirm the rules the script cannot see:

- The owner has not paused auto-merge:
  `gh api repos/hearsay-tools/squawk --jq .allow_auto_merge` prints `true`.
- You are opening this PR in this task, from a branch of
  `hearsay-tools/squawk`, into `main`.
- The user did not ask to review the PR before it merges.
- Every issue the PR closes (`Closes #N`, `Fixes #N`) is complete with this PR.
  When part of an issue stays open or moved elsewhere, write `Refs #N`.
- Every instruction an agent session reads keeps its wording: prompt strings,
  tool descriptions and guidance text, wherever they live (for example in
  `workflows/run.ts` and `workflows/waits.ts`). The script covers only the files
  that are mostly prompt text.

**Done when** the script prints `QUALIFIES` and every rule above holds: read
[`.ai/skills/auto-merge/references/open.md`](references/open.md) and open the PR
as it says. A rule you are unsure of does not hold. On any other outcome, open the
PR the usual way, without the label, and follow
[The owner merges](#the-owner-merges-attach-a-card); this skill is then finished.

## The owner merges: attach a card

The task status shows what you wait for, such as CI. It does not show that the
merge is the owner's, and a sentence in your message does not reach the task
list. A `merge_pr` card does. A card is a request to act now, so attach it only
when the owner can merge:

- No check on the head is pending or failing, optional checks included: the
  card's Merge is refused while one is.
- The reviewer round on that head has no blocking finding.
- `node .github/scripts/review-apps.cjs --pr <n>` prints `SETTLED <head>`.
- The PR is not a draft and has no conflict.

Until then the status alone is correct: keep your PR watch with
`checks_settled` and `checks: "all"`, and attach no card. The default
`checks: "required"` neither waits for an optional check nor reports its failure.
When the checks are done and `review-apps.cjs` still prints `PENDING`, no check
event follows: register a 5-minute timer wait beside the watch and run the
script again. When all hold, call `squawk_action`:

- `action`: `set`, `kind`: `merge_pr`, `key`: `merge-pr-<n>`
- `title`: `Merge PR #<n>`
- `payload`: `{ "prNumber": <n>, "branch": "<PR head branch>", "expectedHeadSha": "<full head SHA>" }`.
  Always name the branch: without it the card expects your task's own branch
  and refuses a PR on any other.
- `context`: why the owner merges (the rule that failed) and the evidence that
  the head is ready

Attach it from the task that reports to the owner. A worker tells its parent
instead: only the owner can submit the card, and a worker's card reaches its
parent, not the owner.

The card does not block. While it is open, stay parked on a Standing PR Watch
with `checks: "all"` and
`wake_on: ["check_failed", "feedback", "conflict", "merge_blocked", "head_changed"]`
(`head_changed` also reports a new base branch), and do not
finish the task: a finished task has no watch, and nobody clears its card. A
wake is a reason to check the list above again, not a reason to clear. When the
PR stops being ready (a failed check, a new thread, a conflict, a removal from
the merge queue, a push), clear the card (`action`: `clear`, the same `key`),
fix the cause, and attach it again for the new head. Squawk clears the card
when the PR merges. Clear it yourself when the PR closes without a merge, or
when a later head qualifies and you arm auto-merge.

The same card applies wherever this skill or
[`references/follow.md`](references/follow.md) hands a ready PR to the owner: a
PR without the label and a PR that left auto-merge. A draft that the owner must
promote gets a `manual` card instead: the owner cannot merge it yet.

## Arm it only after the review

A qualifying PR does not merge on checks alone. Arm
`gh pr merge --auto` only when both hold for the PR's current head. Pass no
`--squash`: the merge queue on `main` squashes
([Squash, always](references/follow.md#squash-always)).

- The reviewer round has no blocking finding: no finding scored 5 or more.
  Findings scored 4 or lower do not block; list them in the PR body. Mark the
  round as [Show an open review round on the PR](#show-an-open-review-round-on-the-pr) says.
- `node .ai/skills/auto-merge/arm-check.mjs --pr <n> --head <sha>` prints
  `ARM <sha>` for the reviewed head `<sha>`: no review thread is unresolved, and
  no review app can still post on the head. The review apps post threads after
  CI and the reviewer round settle
  ([Review apps](../../../docs/sdlc/ci.md#review-apps)).

Auto-merge waits for no quality
report: CI's `complexity-gate` job blocks complexity growth over 20, and CRAP is
reported in CI without blocking
([check-code-quality](../check-code-quality/SKILL.md)).

Before any later push to a PR with auto-merge armed, turn it off
(`gh pr merge --disable-auto`). An armed request never carries across a push:
arm it again only when the precondition holds for the new head.

Like the review round, this arming rule is an agent rule: queue admission
checks native CI and review threads only, and removes a queued PR with an open
thread. GitHub enqueues
the PR when its required checks pass.

## Show an open review round on the PR

When a reviewer round runs on an open PR, mark it on GitHub, auto-merge or
not. The owner then sees that the PR is not ready to queue:

```bash
node .github/scripts/pre-pr-review.cjs open --pr <n>     # the round starts
node .github/scripts/pre-pr-review.cjs blocked --pr <n>  # a finding scored 5 or more
node .github/scripts/pre-pr-review.cjs clean --pr <n>    # no finding scored 5 or more
```

`open` and `blocked` add the `pre-pr-review` label and write the matching
banner at the top of the PR body; `clean` removes both. Push, open the PR,
then run `open`. While the label is present, PR Readiness keeps the card In
progress and `arm-check.mjs` prints `DO NOT ARM`. A push keeps the label in
place until a round marks the PR `clean`. A round that ends without a result
still needs `clean` or `blocked`, or the card stays In progress.

When a round opens on a PR whose auto-merge is armed, turn the request off
first (`gh pr merge <n> --disable-auto`, and dequeue an entry you armed, as
[`references/follow.md`](references/follow.md) says): queue admission does not
read the label.

## The merge queue is not yours

Never add a PR to the merge queue or remove one from it. The one exception is
this skill: on a PR you opened with the `auto-merge` label, arm the request,
and dequeue only an entry you armed for its current head, as
[`references/follow.md`](references/follow.md) says. A PR without that label,
and any entry you did not arm, the owner's included, stays as the owner left it.

A push refused with `GH006` (`queued for merging cannot be updated`) means the
owner queued the PR. Do not dequeue it and do not push again. A worker sends the
fix to its parent as a request. A root task asks the owner through `squawk_ask`,
or lands the fix as a follow-up PR.

## Labeled PRs

Before each push to a PR you opened with the `auto-merge` label, and after
each push, CI result, review round and draft/ready change on it, read
[`.ai/skills/auto-merge/references/follow.md`](references/follow.md) and act on it.
