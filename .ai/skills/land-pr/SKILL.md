---
name: land-pr
description: Land a reviewed pull request or check its landing gate. Use for one PR or from a campaign to verify the current head, merge authority, CI and review before merging or waiting for the owner.
---

# Land a pull request

Verify a reviewed PR at current head `H` and either land it (when authorized) or return the exact blocker. Calling this skill grants no merge authority. A check-only / readiness-only request returns the gate result without merging, even when separate merge authority exists.

## Gate at current head `H`

1. **Scope & freshness:** Diff matches approved scope; `H` equals the reviewed head (after rebase, verify unchanged semantics and check conflicts with `git merge-tree origin/main H`).
2. **CI & main:** Every required check passes on `H`, and `main` CI is green (a failure confined to `Publish npm snapshot` does not block code merges).
3. **Review & QA:** Live head equals `H`, `draft=false`, `node .github/scripts/review-apps.cjs --pr <n>` prints `SETTLED H` (zero unresolved threads, no review app pending), and `needs-qa` carries `qa-approved` when present.
4. **Owner paths:** Fetch `H` and run `TITLE=$(gh pr view <n> --json title -q .title); node .ai/skills/auto-merge/check.mjs --title "$TITLE" --head "$H"` (quote `"$TITLE"` safely — never interpolate untrusted titles inside single quotes — and never omit `--head`, or a coordinator checkout checks its own local `HEAD` instead of `H`). Any gate/test-harness or `AGENTS.md` edit requires explicit owner approval even under a campaign merge grant.
5. **Merge:** With authority, re-read head/state and run `gh pr merge <n> --match-head-commit <H>` (omit `--squash` when merge queue is active; pass `--squash` only if `gh` requires a strategy). Never promote a human draft PR. Observe `mergedAt != null` before reporting merged.

Return `ready` (check-only), `merged`, `awaiting-checks`, `awaiting-owner`, `blocked`, or `closed-unmerged` with head SHA and exact next actor.
