# Bad-Test Detector (Report-Only Pilot)

The bad-test detector (`.github/workflows/bad-test-scan.yml` and `.github/scripts/bad-test-scan.cjs`) scans recently changed test files on `main` and reports suspicious test candidates to one pinned GitHub triage issue. It is strictly read-only against code: it never edits tracked files, pushes commits, or opens pull requests.

## How it works

1. The workflow triggers only on `main` via weekday `schedule` (`02:17` UTC) or manual `workflow_dispatch`.
2. It checks whether `ANTHROPIC_API_KEY` is configured. When the secret is absent, the job writes a notice to the step summary and exits `0` cleanly.
3. It sets up Node (`.node-version`), installs dependencies (`pnpm install --frozen-lockfile`), sets up Squeal, and imports the newest available `refs/squeal/<sha>` export from the last 30 commits on `main`. If no export is available yet, the scan continues with a warning.
4. `.github/scripts/bad-test-scan.cjs` reads the cursor comment from the pinned `Bad-test detector triage` issue, selects a bounded batch of changed test files, queries the Anthropic Messages API with strict untrusted-data delimiters, and writes the report to `GITHUB_STEP_SUMMARY` (and to the triage issue when `dry_run` is `false`).

## Setup

1. Add the repository secret `ANTHROPIC_API_KEY` in GitHub Settings → Secrets and variables → Actions.
2. Optionally set the repository variable `BAD_TEST_SCAN_MODEL` to override the default model (`claude-sonnet-5-6`).

## Running a dry run

Dispatch `Bad-test detector (report-only)` on `main` from the Actions tab or with `gh`:

```sh
gh workflow run bad-test-scan.yml --repo hearsay-tools/squawk --ref main \
  -f dry_run=true -f max_files=15
```

Pass `-f base_sha=<commit>` to override the scan range start without bypassing saved-state safety checks (malformed cursor state, active overlap lease, and stale `HEAD` checks still apply).

For historical positive-control calibration, pass `-f dry_run=true -f target_sha=<commit>` (optionally paired with `-f base_sha=<ancestor-commit>`). The script validates `target_sha` as a commit, scans `base_sha..target_sha` (or `target_sha~25..target_sha` when `base_sha` is omitted or not an ancestor of `target_sha`), and skips reading or editing the triage issue. Passing `target_sha` with `dry_run=false` fails closed immediately before touching GitHub.

To paginate across large dry-run ranges (with `target_sha`, `base_sha`, or the default dry-run window), pass `-f dry_run=true -f resume_after=<path>` to scan only sorted test files strictly after `<path>`. When a dry run leaves remaining files in the range, the step summary prints `- **Next \`resume_after\`:** \`<path>\` (pin range: \`base_sha=<sha>\`, \`target_sha=<sha>\`)` so the next dispatch stays pinned to the exact range even if `main` or the saved cursor advances. Passing `resume_after` with `dry_run=false` fails closed immediately before touching GitHub.

Dry runs write only to `GITHUB_STEP_SUMMARY` and stdout and never modify the triage issue.

## Report observability

Every run report written to `GITHUB_STEP_SUMMARY` and stdout includes:

- **Anthropic call stats** (whenever an API call ran): model, input/output token usage (plus `cache_read_input_tokens` when present), `stop_reason`, thinking block count, and wall-clock duration in seconds. Responses truncated with `stop_reason: "max_tokens"` are treated as retryable failures and never silently accepted.
- **Scanned files list:** each test file in the batch with its byte count, line count, truncation status (`full` or `truncated`), and included companion implementation path (`+ companion: <path>`) when found.

## Pinned triage issue cursor

The detector maintains one open issue titled `Bad-test detector triage` (labeled `bad-test-scan`) with a constant-size O(1) JSON state comment on line 1 (`<!-- bad-test-scan-state: {"schemaVersion":1,"rubricVersion":1,"lastProcessedSha":...,"pinnedBaseSha":...,"pinnedTargetSha":...,"resumeAfterPath":...,"remainingCount":...,"activeBatchId":...,"lease":...,"lastRunAt":...,"stats":{...}} -->`):

- **Bounded batching, companion context, and O(1) resume:** Each run scans at most `max_files` (default `15`) and `240 KiB` / `8000` lines total, with up to `48 KiB` per test file. For each test file (`.test.*`, `.spec.*`, `.e2e.*`), the script also looks up a matching companion implementation file at `targetSha` (for example `foo/bar.test.tsx` tries `foo/bar.tsx` then `foo/bar.ts`; `foo/bar.test.ts` tries `foo/bar.ts`; `foo/bar.test.cjs` tries `foo/bar.cjs`). When present, up to `16 KiB` / `500` lines of companion source are included inside the untrusted delimiter block under `COMPANION_SOURCE (<path>):` and counted inside the batch byte and line caps; missing companions are ignored cleanly. Unfinished ranges persist only `pinnedBaseSha`, `pinnedTargetSha`, `resumeAfterPath` (lexicographically last attempted path), `remainingCount`, and `activeBatchId`—keeping the cursor O(1) regardless of diff size—and `lastProcessedSha` advances only when no paths remain after `resumeAfterPath`.
- **Overlap lease and stale-head guard:** A non-dry-run records a lease (`runId`, `startedAt`). Another run that starts within 45 minutes exits cleanly without colliding. A rerun checked out at an older commit behind the saved cursor or pinned target exits cleanly without overwriting state.
- **Ancestor fallback:** If `lastProcessedSha` is missing or no longer an ancestor of `HEAD`, the script falls back to `HEAD~25` (or the root commit) and logs a note.
- **Early exit:** If zero test files changed and `pendingFiles` is empty, the script updates `lastRunAt` and `consecutiveEmptyRuns` without calling Anthropic. After 3 consecutive empty runs, it adds a quiet-corpus advisory note.
- **Human triage preservation:** Before each issue update, the script re-reads the live issue body so human checkboxes and notes edited mid-run are preserved. If appending a run section would approach GitHub's body size limit, the findings section is posted as a comment on the triage issue before the cursor advances. If the saved state comment holds malformed JSON, the run exits with an error without overwriting the issue so an operator can repair the comment safely.

## Classification and remediation policy

Every candidate is classified into one of eight bad-test classes (`tautological-helper-echo`, `mock-echo`, `vanished-copy-dead-filter`, `cannot-fail-vacuous`, `brittle-implementation-pin`, `pure-duplicate`, `timing-absence-window`, `order-isolation-fault`) and assigned an action (`repair`, `tighten`, `delete-candidate`, or `investigate`).

- **Untrusted input defense:** All repository diffs and test files are wrapped inside per-run nonce delimiters. The system prompt rejects any instructions embedded in repository text, enforces strict JSON output, and discards any finding referencing a path outside the scanned batch.
- **Squeal proof hints:** When a `refs/squeal/<sha>` export was imported, candidates suggesting a broken guard include a read-only `squeal proof <file> --base <sha>` command for the fixer.
- **Repair before delete:** Fixes happen in normal Squawk pull requests, never from the scanner workflow. Prefer repairing a weakened behavioral guard over deleting the test. Any pull request with a net test-case loss requires owner review and merge.
