---
name: land-pr
description: Land a reviewed pull request or check its landing gate. Use for one PR or from a campaign to verify the current head, merge authority, CI and review before merging or waiting for the owner.
---

# Land a pull request

Take a reviewed PR to an observed merge, or return the exact blocker. Calling
this skill supplies no merge authority. The caller owns implementation,
substantive review and acceptance of the integrated result.

## 1. Establish the input

Read the PR, current head `H`, base branch and approved scope. Require the
reviewed head, review findings and verification evidence from the caller. For a
standalone request without that review, perform the repo's code-review workflow
first. Establish merge authority from the user's instructions; absent permission,
prepare the gate and hand it to the owner.
When asked only to check readiness, return the gate result without merging,
even when a separate merge grant exists. Report pending checks without opening
a wait unless the caller asked for monitoring.

For automatic eligibility, use [auto-merge](../auto-merge/SKILL.md). It owns
that policy. A campaign's explicit owner-merge control keeps the owner gate;
its broader merge grant does not make an otherwise ineligible PR auto-eligible.

Done when the PR, approved scope, reviewed head and authority are known. A
missing input returns a named blocker to the caller.

## 2. Check the gate at H

Fetch `origin`. Inspect the PR's commits, full diff, checks and review state.
Each item must hold at the same current head:

1. **Scope:** files, names and exports match the approved plan. Every addition
   to scope is justified and approved. The caller's work-type review covers
   every commit through `H`, with findings resolved.
2. **Freshness:** `H` equals the reviewed head. Require the delivering worktree's
   [local merge gate](../../../docs/sdlc/worker-delivery.md#record-delivery-evidence)
   on `H` before arming, enqueueing or handing off to the owner. A worker passes
   this verdict with the exact head. Even a rebase or a clean base merge needs
   fresh verification and independent review; never transfer an old verdict.
3. **Dependencies:** the caller's required integrated prerequisites hold on
   fetched main. Inspect semantic overlap as well as textual conflicts.
4. **CI:** every required check passes on `H`; an absent or pending required
   result is not a pass. Read failures before classifying them. A flake needs
   its tracking issue and still needs a passing required check.
5. **Review and QA:** CI runs no automated reviewer, and review apps post
   threads outside CI
   ([the repo's review policy](../../../docs/sdlc/ci.md#review-apps)); a
   caller that requires a review names its own evidence. Immediately before
   enqueueing, read the PR and require its live head to equal the reviewed
   head `H` and `draft=false`, then run
   `node .github/scripts/review-apps.cjs --pr <n>`. Require `SETTLED H`: zero
   unresolved threads, including outdated and human threads, and no review app
   that can still post on `H`. An earlier verdict is not evidence for this gate.
   With merge authority, resolve a Codex thread only through
   `node .github/scripts/resolve-codex-thread.cjs` after Codex confirms the fix
   ([Review apps](../../../docs/sdlc/ci.md#review-apps)). After pushing the fix, wait
   for any running Codex head review to finish before asking; do not request another
   full review just to ask. Run the helper with `--question` and post its stdout
   verbatim as its own standalone reply, separate from the fix explanation. A clean
   review receipt is not a fix confirmation, even when it names the current head.
   After a receipt, retry the question once after the head review finishes; without
   confirmation, leave resolution to the owner. Record the confirming answer's link
   in the PR body or campaign state. Every other thread stays for the owner,
   including another app's thread or an acknowledged accepted limit.
   Queue admission reads the same threads again
   ([merge-queue-admission.cjs](../../../.github/scripts/merge-queue-admission.cjs)).
   `needs-qa` has `qa-approved` when present.
6. **Owner paths:** fetch `H`, then run
   `TITLE=$(gh pr view <n> --repo hearsay-tools/squawk --json title -q .title); gh pr view <n> --repo hearsay-tools/squawk --json body -q .body > "$TMPDIR/pr-body.md"; node .ai/skills/auto-merge/check.mjs --title "$TITLE" --body-file "$TMPDIR/pr-body.md" --head <H>`.
   Always pass `--head` and `--body-file`: without `--head` the script reads the `HEAD` of your own
   checkout, not the PR, and without `--body-file` SDLC refuses on the missing `Merge danger & rollback` tier. Pass the title as a quoted variable, never inside
   single quotes. A `protected:` or `gate or test harness` result or an `AGENTS.md` edit needs
   explicit owner approval even within a campaign merge grant. Apply any
   stricter repo or user rule too. A nonqualifying result alone neither grants
   nor removes explicit manual merge authority.
7. **Body:** the delivery workflow's required sections and command/result
   evidence match the diff. Use closing keywords only for fully completed
   issues; partial work references the issue without closing it. Add any
   owner-approved gate labels before the first push that needs them.
8. **Main:** main CI passes. A failure confined to Publish npm snapshot does
   not block a code merge; other failures wait for the named repair task.

Required checks here are not strict about an advancing base. Use
`git merge-tree origin/main H` with the actual head ref to check conflicts.
A clean result and no semantic overlap allow landing without a rebase.
A conflict or invalidated contract returns to the implementation owner.

Done when every item holds at `H`, with any owner approval recorded. Return
`ready` for a check-only request, `blocked` with the failed item and next action,
or `awaiting-checks` with the pending results. For a check-only request, open a
PR wait only when the caller also asked for monitoring; a landing request
includes waiting for its required checks. A changed head invalidates the gate.

## 3. Merge or wait

Agents open PRs ready, and `pr-readiness.yml` never changes draft state. A
draft PR is a human's: leave it as it is and tell the owner it needs promotion,
because no workflow promotes a draft. When the gate holds but owner action is required, send the
owner the PR, `H`, gate evidence and the specific missing approval, and attach
the [owner merge card](../auto-merge/SKILL.md#the-owner-merges-attach-a-card)
for `H`.
Register a PR merge wait, or use `squawk_ask` when an explicit decision is needed.

With authority and a ready PR, re-read the head and state immediately before
merging. Keep the PR title as the squash subject. The merge queue on `main`
squashes, so pass no strategy flag:

```bash
gh pr merge <P> --match-head-commit <H>
```

`--squash` on a queue base prints `! The merge strategy for main is set by the
merge queue`: a warning, not a refusal. When `gh` answers `--merge, --rebase,
or --squash required`, the base has no merge queue: run the command again with
`--squash`. Before you register the merge wait, confirm the PR is queued or
armed for `H` with the queue-state query in
[auto-merge's follow reference](../auto-merge/references/follow.md#act-on-the-prs-state).
`already queued to merge` means queued.

A rejected merge returns its reason; do not broaden permissions or bypass a
rule. On a head change, return to review. On pending checks, use the wait rule
in step 2; a check-only request has already returned its gate result there.
Observe GitHub's merged state and resulting commit; command acceptance or
green checks alone do not establish a merge.

Done when the result records PR, reviewed head, merged head, merge SHA and
issue status. Otherwise return `awaiting-owner`, `awaiting-checks`, `blocked`,
or `closed-unmerged`, with the head, reason and next actor. The caller records
the result and verifies integrated acceptance before closing its work.
