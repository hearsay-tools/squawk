---
name: auto-merge
description: Auto-merge for pull requests into `main`. Use when opening a pull request, before and after each push on it, and after each CI result, review round or draft/ready change on one you opened with the `auto-merge` label.
---

# Auto-merge

## 1. Decide

Commit everything, then run:

```bash
git fetch origin main
node .ai/skills/auto-merge/check.mjs --title "<PR title>"
```

If it prints `QUALIFIES`, confirm what the script cannot see (if unsure, do not qualify):
- `gh api repos/hearsay-tools/squawk --jq .allow_auto_merge` is `true`.
- Branch is in `hearsay-tools/squawk` targeting `main`, opened in this task, and the user did not ask to review before merge.
- Every `Closes` / `Fixes` issue is fully complete (use `Refs` for partial work).
- No agent-read prompt strings, tool descriptions, or guidance text changed inside mixed code files (e.g. `workflows/run.ts`).

When qualified: open the PR ready with the `auto-merge` label and include an `## Auto-merge` section in the PR body (`Watch in dev:` and `Disclosed:`). Otherwise open normally without the label.

## 2. Track review rounds and arm

Mark every open review round on GitHub (`open` / `blocked` / `clean` via `node .github/scripts/pre-pr-review.cjs <verb> --pr <n>`). `pre-pr-review.cjs` only updates the label and banner — merge-queue admission checks review threads, not that label, while `arm-check.mjs` refuses to arm until `clean` removes the label.

When a review round opens, reports a finding scored 5 or more, or a review thread opens on an already-armed PR:
1. Run `gh pr merge <n> --disable-auto` (clears the auto-merge request only; a PR already in the merge queue stays queued).
2. Query `isInMergeQueue` and `id` via GraphQL. If `isInMergeQueue` is `true` for a head this task armed, dequeue it via `dequeuePullRequest(input: {id: "<PR node id>"})` and verify `isInMergeQueue` is `false` before fixing or pushing. Never dequeue an entry you did not arm (leave owner-queued entries alone).

After a clean review round, run `node .github/scripts/pre-pr-review.cjs clean --pr <n>` first, then arm `gh pr merge <n> --auto --match-head-commit <sha>` (no `--squash`; the merge queue squashes) ONLY when BOTH hold on the current head `<sha>`:
1. Reviewer round has no finding scored 5 or more (list <= 4 findings in PR body).
2. `node .ai/skills/auto-merge/arm-check.mjs --pr <n> --head <sha>` prints `ARM <sha>`.

Confirm the armed request via GraphQL (`headRefOid` matches `<sha>` and `mergedAt`, `isInMergeQueue`, or `autoMergeRequest` is set), then register `squawk_wait` with `kind: "pr"` and `until: "merge_or_blocked"` until the PR merges or blocks.

Before pushing to an armed PR, run `gh pr merge <n> --disable-auto` first (and dequeue only if this task armed the queued head); re-arm only after re-checking the new head.

Leave auto-merge immediately if the owner removes the `auto-merge` label, posts a comment pausing auto-merge or requesting changes, a decision rule stops holding, or a review thread stays unresolved after the reviewer answers:
1. Run `gh pr merge <n> --disable-auto` and, if `isInMergeQueue` is `true` for a head this task armed, dequeue it via `dequeuePullRequest(input: {id: "<PR node id>"})` (leave owner-queued entries alone).
2. Remove the label if still present (`gh pr edit <n> --remove-label auto-merge`), post a PR comment naming the rule or event that stopped auto-merge, and follow the PR as an ordinary PR for owner review.

## 3. Merge queue boundaries

Never enqueue or dequeue any PR except arming/dequeuing your own `auto-merge`-labeled PR on its current head. If a push fails with `GH006` (`queued for merging cannot be updated`), the owner queued it — do not dequeue or push again; ask the parent/owner or land a follow-up PR.
