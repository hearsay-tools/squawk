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

[Record delivery evidence](../../../docs/sdlc/worker-delivery.md#record-delivery-evidence)
for every PR. Require the local publish gate before each push and PR open.
The eligibility decision below does not check receipts.

Commit everything, then run from the repository root:

```bash
git fetch origin main
node .ai/skills/auto-merge/check.mjs --title "<PR title>" --body-file <pr-body.md>
```

Without `--head` the script reads the `HEAD` of your checkout. That is right
only before the PR opens. `--base <ref>` defaults to `origin/main` and resolves
through `git merge-base <base> <head>` before diffing, so newer commits on
`origin/main` never appear as deleted files (in a shallow checkout where an
explicit 40-character `--base` SHA has no local common ancestor with `--head`,
such as CI `merge_group` `--depth=1` fetches, it falls back to that exact base
commit). For an open PR, run the decision on its head and live title and body:
`git fetch origin main pull/<n>/head`, save the PR body (`gh pr view <n> --repo hearsay-tools/squawk --json body -q .body > "$TMPDIR/pr-body.md"`), then
`node .ai/skills/auto-merge/check.mjs --title "<PR title>" --body-file "$TMPDIR/pr-body.md" --head <headRefOid>`
([`references/follow.md`](references/follow.md)).

The [SDLC overlay](../../sdlc/overlay.yaml) sets the risk ceiling (`extends`,
allowing `Composes` and `Extends` while refusing missing or `One-way door`
tiers), size limits, blocked title types, breaking-title and binary-file blocks,
extra test-file globs and static paths. `check.mjs` delegates those standard
checks to `sdlc-tools pr auto-merge check --policy-only` (keeping `Auto-merge`
`off` in `AGENTS.md` so Squawk owns the merge queue) and fails closed if
`sdlc-tools` is missing or outdated. `protected` needs owner approval;
`auto_merge.never` blocks auto-merge without requiring approval to edit. Use
`check.mjs --paths` for planned edits: it checks aliases and conditional paths
without requiring a PR body or `sdlc-tools`. Keep the quoted path layout for
the dependency-free reader. `check.mjs` adds Squawk's conditional path rules,
ratchet baseline limits and Squawk-specific content rules. The `Auto-merge`
binding disables only SDLC's own arming loop. Use this skill for Squawk's queue.

Then confirm the rules the script cannot see:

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
when the owner can merge.

The card checks the PR itself. `squawk_action` refuses it with
`pr_not_mergeable` and the reason while a check on the head is pending or
failing (optional checks included), or while it has a conflict. A cancelled run counts as failing unless a newer run of the same
workflow replaced it. When the only checks that do not pass are optional and
you read each one and it does not matter, add `"requirePassingChecks": false`
to the payload and name those checks in `brief.findings`: the card then follows the
checks GitHub requires.

The card also refuses a PR that GitHub blocks on review (changes requested, a
missing required review). It does not check the reviewer round or the review
apps. Attach it only after the [local merge gate](../../../docs/sdlc/worker-delivery.md#record-delivery-evidence)
passes on the current head in the delivery worktree and both hold:

- The reviewer round on that head has no blocking finding.
- `node .github/scripts/review-apps.cjs --pr <n>` prints `SETTLED <head>`.

Until both hold, the status alone is correct: attach no card. Then call
`squawk_action`:

- `action`: `set`, `kind`: `merge_pr`, `key`: `merge-pr-<n>`
- `title`: `Merge PR #<n>`
- `payload`: `{ "prNumber": <n>, "expectedHeadSha": "<full head SHA>", "brief": { … } }`.
  Without `branch`, the card takes the branch from the PR.
- `brief`: what the owner needs to decide in a minute, for that head:
  - `summary`: one sentence, what the PR does for the user
  - `decide`: up to 3 things only the owner can judge. Leave it out when there
    is none: the owner can then merge with one click.
  - `verified`: 1–5 items `{ "how", "href" }`, such as the tests, the browser
    check and the reviewer round, each with a link to its proof
  - `risk`: `{ "level": "low" | "medium" | "high", "why" }`
  - `breaking`: what breaks, when the PR title has `!`
  - `findings`: open non-blocking review findings
  - `followUps`: issues filed or work left for later

  Name a finding or a follow-up with its link or `owner/repo#N`: the card makes
  both a link.
- `context`: why the owner merges (the rule that failed) and longer reasoning.
  The card folds it under **Details**.

Squawk adds the checks, size, changed areas, reviews and threads. Do not repeat
them in the brief. Without `brief` or `expectedHeadSha`, `squawk_action` refuses
the card with `brief_required`. After a new head, write the brief again and set
the card with the same `key`.

A `pr_not_mergeable` refusal names its reason; read it. The reason for checks
does not say whether a check is pending or failing: read the states with
`gh pr checks <n>`. A pending check means the PR is not ready yet: wait, then
attach the card again. An `unavailable` refusal that says `Could not read PR
#<n>` means the PR could not be read or GitHub has not confirmed its state
(mergeability still computing, rules unreadable). When its reason names the
checks, treat it as a pending check. Otherwise try once more after a minute;
if it repeats, report it instead of retrying. Any other reason (merged,
closed, queued, a moved head, a failing check, a conflict, a review block)
needs a fix or a new head first, or no card at all.

Attach it from the task that reports to the owner. A worker tells its parent
instead: only the owner can submit the card, and a worker's card reaches its
parent, not the owner.

The card does not block. Squawk clears it when the PR merges. Squawk also
clears it, with a notice to your task, when two reads in a row find that the PR
can no longer merge. Clear it yourself (`action`: `clear`, the same `key`) as
soon as you learn that the owner can no longer merge that head, and attach it
again when both items above hold for the new head.

The same card applies wherever this skill or
[`references/follow.md`](references/follow.md) hands a ready PR to the owner: a
PR without the label and a PR that left auto-merge. A draft that is otherwise ready gets
it too: Merge marks the draft ready first.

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

Fetch `origin/main` and require the same local merge gate with the live PR body
before arming. `arm-check.mjs` also checks local receipts (`--track` defaults
to `direct`; pass the actual track). Require a clean changed-function quality
report and all required checks on this head: CI's `complexity-gate` job blocks complexity growth over 20, and CRAP is
reported in CI without blocking
([check-code-quality](../check-code-quality/SKILL.md)).

Before any later push to a PR with auto-merge armed, turn it off
(`gh pr merge --disable-auto`). An armed request never carries across a push:
arm it again only when the precondition holds for the new head.

Like the review round, this arming rule is an agent rule: queue admission
checks native CI and review threads only, and removes a queued PR with an open
thread. GitHub enqueues
the PR when its required checks pass.

When the local pre-PR review on a head is already clean and a post-local review
app (CodeRabbit or Codex) posts follow-up threads on that head, a fix-only round
for those threads reviews only the fix commit (and affected behavior) against
the last reviewed SHA and does not restart the never-list round count, unless a
thread scores 5 or more. A review-app thread scored 5 or more on a never-list
path still requires a fresh full-diff reviewer and counts toward the five-round
limit.

### Owner-approved arming of a non-qualifying PR

When the owner explicitly approves arming auto-merge on a PR that `check.mjs`
marks `DOES NOT QUALIFY` (for example a `feat` PR or one touching never-list
paths):

- **Do not add the `auto-merge` label.** Adding that label runs
  `pr-label-gates`, which fails a non-qualifying PR.
- Verify the arming preconditions on the live head first: a clean local pre-PR
  review, a passing local merge gate
  (`node .ai/skills/auto-merge/evidence.mjs merge <sha> <track> <body-file>`),
  and `node .ai/skills/auto-merge/arm-check.mjs --pr <n> --head <sha>` printing
  `ARM <sha>`.
- Arm only that exact head without a strategy flag:
  `gh pr merge <n> --repo hearsay-tools/squawk --auto --match-head-commit <sha>` (or
  `gh pr merge <n> --repo hearsay-tools/squawk --match-head-commit <sha>` when GitHub answers that the PR is
  already in clean status), confirm the request with the GraphQL query in
  [`references/follow.md`](references/follow.md), and register a Standing PR
  Watch.
- Before any later push, disable auto-merge first
  (`gh pr merge <n> --repo hearsay-tools/squawk --disable-auto`, and dequeue only an entry you armed for the
  current head). Do not re-arm a new head without the owner's approval.

## Show an open review round on the PR

When a reviewer round runs on an open PR, mark it on GitHub, auto-merge or
not. The owner then sees that the PR is not ready to queue:

```bash
node .github/scripts/pre-pr-review.cjs open --pr <n> --repo hearsay-tools/squawk     # the round starts
node .github/scripts/pre-pr-review.cjs blocked --pr <n> --repo hearsay-tools/squawk  # a finding scored 5 or more
node .github/scripts/pre-pr-review.cjs clean --pr <n> --repo hearsay-tools/squawk    # no finding scored 5 or more
node .github/scripts/pre-pr-review.cjs body --pr <n> --repo hearsay-tools/squawk --file <path>  # update PR body without dropping an active banner
```

`open` and `blocked` add the `pre-pr-review` label and write the matching
banner at the top of the PR body; `clean` removes both. Push, open the PR,
then run `open`. While the label is present, PR Readiness keeps the card In
progress and `arm-check.mjs` prints `DO NOT ARM`. A push keeps the label in
place until a round marks the PR `clean`. A round that ends without a result
still needs `clean` or `blocked`, or the card stays In progress.

While a round is open or blocked, update the PR body with
`node .github/scripts/pre-pr-review.cjs body --pr <n> --repo hearsay-tools/squawk --file <path>` (or
`--file -` for stdin). Raw `gh pr edit --body-file` overwrites the whole body
and drops an active `<!-- pre-pr-review:start -->...<!-- pre-pr-review:end -->`
banner while leaving the `pre-pr-review` label in place. When no banner is
present, `body` writes the file plainly.

When a round opens on a PR whose auto-merge is armed, turn the request off
first (`gh pr merge <n> --disable-auto`, and dequeue an entry you armed, as
[`references/follow.md`](references/follow.md) says): queue admission does not
read the label.

## The merge queue is not yours

Never add a PR to the merge queue or remove one from it. The two exceptions are
in this skill: a PR you opened with the `auto-merge` label, and a non-qualifying
PR the owner explicitly approved for arming without the `auto-merge` label (as
[Owner-approved arming of a non-qualifying PR](#owner-approved-arming-of-a-non-qualifying-pr)
says). In both cases, arm the request only after `arm-check.mjs` prints
`ARM <sha>`, and dequeue only an entry you armed for its current head, as
[`references/follow.md`](references/follow.md) says. Any other PR without the
`auto-merge` label, and any entry you did not arm, the owner's included, stays
as the owner left it.

A push refused with `GH006` (`queued for merging cannot be updated`) means the
owner queued the PR. Do not dequeue it and do not push again. A worker sends the
fix to its parent as a request. A root task asks the owner through `squawk_ask`,
or lands the fix as a follow-up PR.

## Labeled PRs

Before each push to a PR you opened with the `auto-merge` label, and after
each push, CI result, review round and draft/ready change on it, read
[`.ai/skills/auto-merge/references/follow.md`](references/follow.md) and act on it.
