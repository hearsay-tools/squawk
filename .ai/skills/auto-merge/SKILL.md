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

Mark every open review round on GitHub (`open` / `blocked` / `clean` via `node .github/scripts/pre-pr-review.cjs <verb> --pr <n>`).

Arm `gh pr merge --auto` (no `--squash`; the merge queue squashes) ONLY when BOTH hold on the current head `<sha>`:
1. Reviewer round has no finding scored 5 or more (list <= 4 findings in PR body).
2. `node .ai/skills/auto-merge/arm-check.mjs --pr <n> --head <sha>` prints `ARM <sha>`.

Before pushing to an armed PR, run `gh pr merge --disable-auto` first; re-arm only after re-checking the new head.

## 3. Merge queue boundaries

Never enqueue or dequeue any PR except arming/dequeuing your own `auto-merge`-labeled PR on its current head (see [references/follow.md](references/follow.md)). If a push fails with `GH006` (`queued for merging cannot be updated`), the owner queued it — do not dequeue or push again; ask the parent/owner or land a follow-up PR.
