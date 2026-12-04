# Regression proof and mutation checks

Use `squeal proof` (or `scripts/regression-proof.mjs`) to prove a regression test fails without the fix.

## Using `squeal proof`

- **Single/multi-commit source fix:** Run `squeal proof <test-file> --base <base-commit>` (use `--base origin/main` for multi-commit branches so the proof reverts the whole fix, not just the last commit).
- **New export / syntax break:** If reverting the source breaks compilation of the test, use a named break or `scripts/regression-proof.mjs --patch` to disable only the fix behavior while keeping the export signature.
- **Browser specs:** Inspect failure text carefully; a timeout on setup is `red for another reason`, not a valid regression proof.
- **Test-only / flake / hidden dependency:** Use `--case test --repeat` for flakes or `--case dependency --without <file>` for hidden dependencies.

## Mutation reports (`mutants` label)

A PR mutation report (`.github/scripts/mutants-file.cjs`) may stand in for `squeal proof` only when:
1. It covers the exact changed source file(s),
2. The target mutant(s) on the changed logic are killed by real behavioral assertions (not dead-code/trivial checks),
3. No new exclusions hide live branches, and
4. You never run Stryker inside a linked git worktree (use a standalone checkout as `mutants-file.cjs` does).

## Judgment rules for surviving mutants

- Boundary comparisons (`<` vs `<=`, `=== 0`, off-by-one) are almost never equivalent — write a real boundary test.
- Before deleting code as "dead", test against empty/absent inputs, boundary values, error/retry paths, concurrency/re-entry, legacy persisted rows, malformed inputs, partial failures, and cancellation.
