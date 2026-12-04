# CI and local validation

Workflow mechanics live in `.github/workflows/ci.yml` and `.github/scripts/*.cjs`. This file holds only operational runbooks that scripts cannot state on their own.

## Before the PR

Commit your changes, finish any reader sweep (`node scripts/readers.mjs '<old>' '<new>'`), and run `npm run prepr`.

- `npm run prepr` checks Squeal verdicts, repository lint, typecheck, citations, clones, spec statuses, policy guards, complexity ratchet, GitHub per-file patch limits, and reports net test line budget.
- **Test line budget:** A PR adding >400 net test lines requires a `## Test budget` section in the PR body explaining why; >1,000 net test lines requires owner review.

## Squeal wait bound

Override Squeal's "wait again" loop with a bounded wait: `npm run prepr` waits at most 120 s (`--wait-ms 120000`) for direct test files; transitively affected pending files are left for CI. Use `squeal retry <file> --reason load` when host load caused a timeout on an unrelated file, never on a failure your change could cause.

## Local browser E2E

Full browser E2E runs in CI (`npm run test:e2e`). To run the full browser suite locally across four lanes, use `npm run test:e2e:local` (never add `test:e2e:local` to CI workflows). To debug one spec locally, use `squeal run browser <path> --wait 60000`.

## Review apps

- Run `node .github/scripts/review-apps.cjs --pr <n>` to check whether CodeRabbit or Codex can still review.
- **CodeRabbit rate-limit:** When CodeRabbit reports a rate limit and cannot review in time, record it rather than blocking forever.
- **Codex threads:** Reply with `@codex, is this addressed?` after pushing a fix, or resolve handled threads via `node .github/scripts/resolve-codex-thread.cjs` once verified. Do not resolve an unaddressed thread.

## Proving a `ci.yml` change

When editing `.github/workflows/ci.yml`, dispatch `gh workflow run ci.yml --ref <branch>` and confirm `git diff --quiet <dispatched-sha> HEAD -- .github/workflows/` before claiming the run proves your head.

## Diagnosing failed CI attempts

- Inspect failures with `node .github/scripts/ci-recovery.cjs`.
- For raw logs across retries, use `gh api --allow-escape-sequences repos/hearsay-tools/squawk/actions/jobs/<id>/logs`.
- Decode `.ndjson.br` failure artifacts with `brotli -dc` / `node -e "zlib.brotliDecompressSync(...)"`.
- Reproduce CPU-starvation flakes locally with `taskset -c 0 <command>`.

## Merge queue and exact-commit reuse

GitHub's merge queue merges PRs on speculative merge commits. Queue admission is not a merge: observe `mergedAt != null`. If the merge queue breaks on `main`, an admin can pause queue rulesets or revert on `main` directly.
