# Bad-Test Detector (Report-Only Pilot)

The bad-test detector (`.github/workflows/bad-test-scan.yml` and `.github/scripts/bad-test-scan.cjs`) scans recently changed test files on `main` and reports suspicious test candidates to one pinned GitHub triage issue. It is strictly read-only against code: it never edits tracked files, pushes commits, or opens pull requests.

## How it works

1. The workflow triggers only on `main` via weekday `schedule` (`02:17` UTC) or manual `workflow_dispatch`.
2. It checks whether `ANTHROPIC_API_KEY` is configured. When the secret is absent, the job writes a notice to the step summary and exits `0` cleanly.
3. It sets up Node from `.node-version` without installing `pnpm` dependencies or importing Squeal results.
4. `.github/scripts/bad-test-scan.cjs` reads the cursor comment from the pinned `Bad-test detector triage` issue, runs up to 30 bounded batches of changed test files, sends each batch to the Anthropic Messages API with strict untrusted-data delimiters, and writes the report to `GITHUB_STEP_SUMMARY` (and to the triage issue when `dry_run` is `false`).

## Scan order and input

- **New test files go first.** A new file is one that a commit added since the `newFiles` cursor. Edited files get the batches that are left. Files are selected from the commit history, not from a net diff, so an edit that is later reverted still counts.
- **Edited files wait in the order of their last edit, oldest first.** A file that changes again while it waits moves to the end, so one scan covers all its edits. A file is scanned again only after another edit. The one exception is a new file that is edited before its first scan: each of the two queues can scan it once.
- **Files are read at `HEAD`.** A problem that `main` already fixed is not reported. The diff in the request starts at the cursor, so it can leave out an edit that the cursor passed while the file waited; the file content still shows it, up to the size limit of a file.
- **Each batch is one API call** and saves its own cursor. When a batch fails, the run stops with an error, keeps the earlier batches, and the next run starts at the failed one.
- **The model gets more than the diff.** For an edited file it gets the diff, the full file and the companion implementation. For a new file it gets the full file and the companion; a diff would repeat the file. It does not get imported helpers or neighbouring tests, so check a `pure-duplicate` or `mock-echo` candidate against them.
- **A finding names its test.** The script looks the name up in the file and reports the line where that test starts. It leaves the line out when the name is not in the file.

## Setup

1. Add the repository secret `ANTHROPIC_API_KEY` in GitHub Settings → Secrets and variables → Actions.
2. Optionally set the repository variable `BAD_TEST_SCAN_MODEL` to override the default model (`claude-sonnet-5-6`).
3. Optionally set the repository variable `BAD_TEST_SCAN_MAX_BATCHES` (1 to 100) to change the 30 batches of a run. One batch uses about 45,000 input tokens, so a full run uses about 1.4 million. In December 2026, `main` changed enough test files to need 30 batches on most weekdays; with 10, the queue never stopped growing.

## Running by hand

Dispatch `Bad-test detector (report-only)` on `main` from the Actions tab or with `gh`. A manual run writes to the triage issue and moves the cursor, like a scheduled run, unless you set `dry_run`:

```sh
gh workflow run bad-test-scan.yml --repo hearsay-tools/squawk --ref main \
  -f dry_run=true -f max_files=15
```

`max_files` limits one batch; a run still has up to 30 batches. A run with `target_sha` or `resume_after` has one batch.

Pass `-f base_sha=<commit>` to restart both cursors from that commit without bypassing saved-state safety checks (malformed cursor state, active overlap lease, and stale `HEAD` checks still apply).

For historical positive-control calibration, pass `-f dry_run=true -f target_sha=<commit>` (optionally paired with `-f base_sha=<ancestor-commit>`). The script validates `target_sha` as a commit, scans `base_sha..target_sha` (or `target_sha~25..target_sha` when `base_sha` is omitted or not an ancestor of `target_sha`), and skips reading or editing the triage issue. Passing `target_sha` with `dry_run=false` fails closed immediately before touching GitHub.

To paginate across a large dry-run range, pass `-f dry_run=true -f resume_after=<path>` to scan only sorted test files strictly after `<path>`. When a dry run with `target_sha` leaves files in the range, the step summary prints `- **Next \`resume_after\`:** \`<path>\` (pin range: \`base_sha=<sha>\`, \`target_sha=<sha>\`)` so the next dispatch stays pinned to the exact range even if `main` or the saved cursor advances. Passing `resume_after` with `dry_run=false` fails closed immediately before touching GitHub.

Dry runs write only to `GITHUB_STEP_SUMMARY` and stdout and never modify the triage issue.

## Report observability

Every run report written to `GITHUB_STEP_SUMMARY` and stdout includes:

- **Anthropic call stats** (whenever an API call ran): model, input/output token usage (plus `cache_read_input_tokens` when present), `stop_reason`, thinking block count, and wall-clock duration in seconds. Responses truncated with `stop_reason: "max_tokens"` are treated as retryable failures and never silently accepted.
- **Scanned files list:** each test file in the batch with its byte count, line count, truncation status (`full` or `truncated`), and included companion implementation path (`+ companion: <path>`) when found.

## Pinned triage issue cursor

The detector maintains one open issue titled `Bad-test detector triage` (labeled `bad-test-scan`) with a constant-size O(1) JSON state comment on line 1 (`<!-- bad-test-scan-state: {"schemaVersion":1,"rubricVersion":1,"lastProcessedSha":...,"resumeAfterPath":...,"remainingCount":...,"newFiles":{...},"activeBatchId":...,"lease":...,"lastRunAt":...,"stats":{...}} -->`):

- **Bounded batching, companion context, and O(1) resume:** Each batch holds at most `max_files` (default `15`) and `120 KiB` / `8000` lines total, with up to `48 KiB` per test file. For each test file (`.test.*`, `.spec.*`, `.e2e.*`), the script also looks up a matching companion implementation file at the same commit (for example `foo/bar.test.tsx` tries `foo/bar.tsx` then `foo/bar.ts`; `foo/bar.test.ts` tries `foo/bar.ts`; `foo/bar.test.cjs` tries `foo/bar.cjs`). When present, up to `16 KiB` / `500` lines of companion source are included inside the untrusted delimiter block under `COMPANION_SOURCE (<path>):` and counted inside the batch byte and line caps; missing companions are ignored cleanly. `newFiles` holds the same cursor fields for new files. A cursor has two fields, whatever the size of the queue: every file last edited up to `lastProcessedSha` is done, and in the commit after it every path up to `resumeAfterPath`.
- **Overlap lease and stale-head guard:** A non-dry-run records a lease (`runId`, `startedAt`). Another run that starts within 45 minutes exits cleanly without colliding. A rerun checked out at an older commit behind the saved cursor exits cleanly without overwriting state.
- **Ancestor fallback:** If `lastProcessedSha` is missing or no longer an ancestor of `HEAD`, the script falls back to `HEAD~25` (or the root commit) and logs a note.
- **Early exit:** If zero test files changed and no file waits, the script updates `lastRunAt` and `consecutiveEmptyRuns` without calling Anthropic. After 3 consecutive empty runs, it adds a quiet-corpus advisory note.
- **Human triage preservation:** Before each issue update, the script re-reads the live issue body so human checkboxes and notes edited mid-run are preserved. If appending a run section would approach GitHub's body size limit, the findings section is posted as a comment on the triage issue before the cursor advances. If the saved state comment holds malformed JSON, the run exits with an error without overwriting the issue so an operator can repair the comment safely.
- **A new issue when everything is ticked:** At its start, a run that writes checks the issue body and the comments of the bot and of trusted authors. When they hold items and all are ticked, the run opens a new issue with the saved cursor and closes the old one. One unticked item keeps the issue open. Find the current issue by its label, not by a fixed number: `gh issue list --repo hearsay-tools/squawk --label bad-test-scan --state open`.

## Classification and remediation policy

Every candidate is classified into one of eight bad-test classes (`tautological-helper-echo`, `mock-echo`, `vanished-copy-dead-filter`, `cannot-fail-vacuous`, `brittle-implementation-pin`, `pure-duplicate`, `timing-absence-window`, `order-isolation-fault`) and assigned an action (`repair`, `tighten`, `delete-candidate`, or `investigate`).

- **Untrusted input defense:** All repository diffs and test files are wrapped inside per-run nonce delimiters. The system prompt rejects any instructions embedded in repository text, enforces strict JSON output, and discards any finding referencing a path outside the scanned batch.
- **Repair before delete:** Fixes happen in normal Squawk pull requests, never from the scanner workflow. Prefer repairing a weakened behavioral guard over deleting the test. Any pull request with a net test-case loss requires owner review and merge.
