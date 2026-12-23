# Main CI failure reporting and repair

The completion reporter handles CI runs from pushes to `main`, alongside
Release and Nightly. Pull-request and manually dispatched CI runs do not enter
this immediate reporting path. The daily recurring-failure sweep remains in place.

A cancelled run can contain completed failed jobs. Those jobs are reported;
cancellation alone is not a defect. Cancelled jobs are reported only when their
check-run annotation establishes a time limit. A failed job that starts at or
after the first cancelled job without a time limit completes is not reported:
it failed because of the cancellation. The `always()` verification gate is the
example. It reads its cancelled needs and exits 1 (hearsay-tools/cezarion#1442).

The reporter uses the existing shared Actions concurrency group and durable
signature and occurrence markers. Matching open reports receive evidence rather
than duplicate issues. A recurrence after closure creates a linked report.
Diagnostic comments contain the source commit, run attempt and failed job links;
log downloads and excerpts remain bounded and credential-redacted. Reporting runs
trusted default-branch code and never executes failed-run artifacts.

## One repair per run attempt

For main CI, the reporter first saves every eligible occurrence. It then creates
one summary issue for the repository, run ID and attempt. The summary links every
member report, including a closed report whose occurrence was already saved for
that attempt. Repeated signatures across jobs appear once in the list; their
individual occurrence comments retain the job evidence. The signature reports
remain diagnostic records shared with Release, Nightly and the daily sweep.

Only the summary receives `main-ci-failure`. The label is added after the complete
manifest is saved. A failure saving any occurrence or the summary routes nothing.
A label-write failure makes the reporter fail visibly. Rerunning the reporter
repairs partial writes, including a lost create response, using durable markers.
It does not create a second summary or duplicate occurrence comments. The label
must exist in the repository before this workflow is deployed.

The summary marker is `cez-main-ci-attempt:v1:<owner>/<repo>:<run-id>:<attempt>`.
The managed `cez-main-ci-reports` block records the source and member list. A saved
manifest that differs from the current evidence fails visibly instead of routing
a subset. The complete body has a 50,000-byte limit; exceeding it fails before
summary creation or routing. Do not remove members to fit the limit. User notes
outside the managed block survive reporter retries.

A summary lists one report per cause, not per job. A test failure groups by test file,
test name and diagnostic; another recognized error by stage, step and error line; an
unrecognized failure by workflow, job (matrix digits ignored) and step. A `Require every …`
gate job that fails beside another failed job is no member: the failed job carries the
cause ([matching](../failure-reporting.md#matching-and-duplicate-handling)).

Replaying an attempt whose summary is closed leaves it closed and does not route
it. A different attempt gets a separate summary, even when it reuses signature
reports. The reporter never reopens a closed report. It changes no Squawk run state
and adds no database or required configuration.

## Closing and escalation

The scheduled workflow `main-ci-escalation.yml` runs every 10 minutes on the default
branch (and on dispatch). It lists open issues with `main-ci-failure`.

It first reads the newest passing CI push run on `main`. A summary whose run attempt
that run follows (a later run, or a later attempt of the same run) gets a comment that
links the passing run, and closes as completed. The comment carries the marker
`<!-- cez-main-ci-green:v1 -->`, so a retry after a failed close posts no second comment. Its member reports stay open: they
record causes, and a passing run does not resolve a cause. A legacy report without the
summary marker, or a summary labeled `do-not-close`, is never closed this way.

Before closing those summaries (and for summaries auto-closed by a repair PR's
closing reference within the last 24 hours that do not yet carry
`<!-- cez-main-ci-green:v1 -->`), the workflow notifies open non-draft pull requests
targeting `main` whose latest `ci.yml` PR run (`pull_request` or `pull_request_target`)
failed during the red window (attempt start `run_started_at`, falling back to
`created_at`, at or before the green main push attempt's start and no more than 6 hours
before the earliest closing summary) and shares a failed non-gate job family with the
closing `main` failure run (shard numbers normalized, e.g. `Vitest shard 3/8` matches
`Vitest shard 5/8`, while unrelated PR-only failures such as complexity or lint checks
are skipped). Each notified PR receives at most one comment for that recovery commit,
guarded by the durable marker `<!-- cez-main-ci-recovered:v1:<green-head-sha> -->`.
Once notifications complete, `<!-- cez-main-ci-green:v1 -->` is recorded on each
handled summary so auto-closed summaries are never re-processed. The comment links the
passing main run and commit, links the merged repair PR when discoverable from the
green commit (falling back cleanly to the passing run and commit), and gives the
branch-update commands:

```sh
gh api -X PUT repos/hearsay-tools/squawk/pulls/<n>/update-branch
# or locally:
git fetch origin main && git rebase origin/main
```

Because notifications run before closing the summaries, a transient failure (including
HTTP 403/429 rate-limit responses) or hitting the per-run comment cap leaves the
summaries open for the next scheduled run to notify remaining PRs without duplicating
comments already posted. Locked PRs and permanent non-rate-limit per-PR HTTP refusals
(403, 404, 410, 422) are skipped without blocking closure. Pagination and writes stay
bounded (at most 100 open PRs fetched, 50 inspected, and 20 notified per run) so each
job finishes well inside its 5-minute timeout.

For each summary still open
60 minutes or longer, it posts one comment that mentions the repository's admins
(the collaborators with the admin role, read from the API) and carries the marker
`<!-- cez-main-ci-escalation:v1 -->`. A later run finds the marker and writes nothing, so a
summary is mentioned once. A closed summary is not listed and gets no mention. A pull
request never gets one.

- The 60 minutes count from the summary's creation, not from the label.
- With no admin to mention, the run fails before any write, and the next run tries again.
- It changes no label, closes only summaries of attempts a passing run follows, and starts no task. The repair automation runs as before.
- It holds `issues: write`, `actions: read`, `contents: read`, and `pull-requests: read`, and it runs trusted default-branch code only.
  The concurrency group `main-ci-escalation` is the write lock.

`.github/scripts/main-ci-escalation.test.cjs` pins these rules.

## Priority merge-queue path for main-CI repairs

When `main` is red, a verified main-CI repair PR can jump to the front of the `main`
merge queue instead of waiting behind unrelated queued PRs
(hearsay-tools/squawk#5761).

`.github/scripts/main-ci-repair-queue.cjs` validates the repair PR and calls GitHub's
GraphQL `enqueuePullRequest` mutation with `jump: true` and `expectedHeadOid`:

```sh
node .github/scripts/main-ci-repair-queue.cjs \
  --pr <number> \
  --head <40-char-sha> \
  --repo hearsay-tools/squawk \
  [--issue <summary-issue-number>] \
  [--dry-run]
```

Before sending the mutation, the helper verifies all of the following:

1. The PR is open, non-draft, targets `main` on the repository, and its current head
   matches `--head` (`expectedHeadOid`).
2. The `main` merge queue is active (if the PR is already queued, the helper exits 0
   without mutating the queue).
3. The PR body references an open non-PR issue with the `main-ci-failure` label (and,
   when a `cez-main-ci-attempt:v1` marker is present, that marker matches the same
   repository).
4. The latest completed native PR CI run (`ci.yml` on `pull_request` or
   `pull_request_target`) for that exact head passed the required `Unit, build, E2E, and package` gate.
5. All review threads on the PR are resolved.

### Authority boundary and fallback

GitHub's GraphQL `EnqueuePullRequestInput.jump` field moves the PR to the front of the
queue and forces subsequent queued entries to rebuild. GitHub restricts `jump: true` to
actors with repository admin access (or a custom role granted merge-queue jump
permission). On `hearsay-tools/squawk`, ruleset `Protect main` (22473654) enforces the
`merge_queue` rule (`SQUASH`, `ALLGREEN`, `max_entries_to_build: 2`,
`max_entries_to_merge: 1`, required check `Unit, build, E2E, and package`, required
review-thread resolution) with no bypass actors; `jump: true` does not bypass required
checks or review threads.

- **Who can jump:** A repository admin (the owner) running `main-ci-repair-queue.cjs`
  with an admin-authorized `gh` session. Standard write tokens and workflow
  `GITHUB_TOKEN` credentials cannot pass `jump: true`.
- **On denial:** The helper never retries a mutation and never silently downgrades to a
  non-jump enqueue. On HTTP 403 or a GraphQL permission/FORBIDDEN error, it exits with
  code `3` and prints an explicit authority-boundary error naming the fallback.
- **Fallback:** Ask a repository admin to run the jump command, or enqueue the PR at the
  back of the normal merge queue (`gh pr merge <number> --repo hearsay-tools/squawk` or
  the GitHub UI). Repair workers and automations never unilaterally enqueue PRs into the
  merge queue.

`.github/scripts/main-ci-repair-queue.test.cjs` pins these validations, the mutation
payload, and the authority-boundary error handling.

## Local automation and repair ownership

The Squawk automation **Main CI — guarded repair** polls `issue.labeled` every five
minutes and requires the live `main-ci-failure` label. New installations are
created paused and must be enabled explicitly in the cockpit. It uses one
isolated task per match, allows human questions, and generates no follow-up tasks.
With historical matching off, enabling starts from that time; earlier reports
require deliberate manual handling. Reapplying a label is not recovery for an
existing task: continue that task instead.

Each task verifies source provenance through GitHub, checks current main and
later CI attempts, and checks assignments, claims, tasks and PRs for the summary
and every member before repair. A closed member remains diagnostic evidence.
The task checks whether its defect remains; a green retry alone does not establish
a fix. It records exact fixing evidence for members already repaired and identifies
aggregate job failures caused by another failed check.

One summary owns one combined repair PR. The task repairs all remaining verified
defects in its worktree, with regression evidence for each fix. If its PR is red
only on another listed member's test, it includes that member's verified remedy
in the same PR and verifies the combined changes. It does not open a sibling PR
or wait for one to merge. The PR links the summary and all member reports, with
closing references only for defects actually fixed. An unresolved member does not
close merely because another member passed. When no defects remain, the task
records fixing evidence and closes resolved reports instead of opening an empty PR.

An active repair from an earlier attempt, a legacy task or an existing member PR
is competing work. Stop and ask the human in the same task. Do not take over,
close another PR or copy its commits without that decision. Continue recognizes
the task's own assignment and claim. Cross-attempt ownership transfer is outside
this change; routing one summary prevents competing repairs within one attempt.

Bounded repairs restore established behavior and end in a verified ready PR.
Unclear evidence, design conflicts or policy changes require a human decision in
the same task. Tasks never merge, weaken checks, quarantine tests, enable
automations or repeatedly rerun CI to obtain green. The summary groups evidence;
it does not approve every possible remedy. Human review still controls merging.

## Close resolved reports

The repair owns report cleanup as well as code changes. A summary closing does
not establish that its members are resolved. Read every report's saved occurrences
and later recurrences, then record a resolution table for the subject and every
member: issue, remaining cause, fixing evidence, and closure or open action owner.

| Case | Required action |
| --- | --- |
| Already fixed on current main | Comment with the fixing commit or merged PR and relevant passing verification, then close the report now. No new PR is needed. |
| Fixed by the new repair PR | Give every fully resolved report a repository-qualified closing reference in the PR body. Keep it open until merge. A plain link or `Refs` does not close it. |
| Aggregate report | Close or give it a closing reference only when every cause it reflects is resolved or covered by that PR. |
| Retired scenario or false report | Explain why no required work remains and close as not planned. Do not claim an unproven root cause was fixed. |
| Duplicate of an unresolved cause | Link its occurrence evidence from the canonical open issue first, verify that issue is open, and add the duplicate's `cez-failure-signature:v1` marker to that issue's body, so later occurrences go there ([refining matches](../failure-reporting.md#refining-matches)). Then close only the duplicate as not planned. The defect remains unresolved. |
| Unresolved cause, missing evidence, protected issue or competing claim | Keep it open with an explicit action owner or blocker. Respect `do-not-close` and the existing competing-work decision. |

Reconcile the summary after every cause is resolved, covered by the new PR, or
explicitly transferred with its evidence to a canonical open issue. Never close
members solely because the summary closed or a retry passed. Before finishing,
re-fetch issue states and the PR's closing references. Each report must be closed
with evidence, covered by the repair PR's closing references, or open with an
explicit action owner or blocker. Record that final table in the handoff. Failed
or protected writes remain visible blockers, not successful cleanup. Apply the
same rules to a legacy individual report without closing unrelated reports.

These instructions live in the automation's task prompt. Tasks already launched
retain their original prompt and need an explicit continuation instruction for
this cleanup.

GitHub issues retain the diagnostic evidence and summary. Squawk retains matching
receipts and the task handoff. Each reported main CI attempt adds one summary
issue. A paused automation spends no runner tokens. When enabled, each newly
routed summary can start one repair task and consume tokens.

## Flake reports from the merge queue

A merge-queue shard that fails its first test run and passes its whole-shard rerun
lets the entry merge. `report-queue-flakes.yml` files a `flake-report` issue for it
([CI § Flake reports from the merge queue](ci.md#flake-reports-from-the-merge-queue)).
These reports stay outside this repair path:

- A report never gets `main-ci-failure`, so **Main CI — guarded repair** does not take
  it. That automation accepts only a failed `main` push run.
- A report starts no task. A maintainer reads it and, when the flake is real, adds
  `flaky-test`. A queued PR can make the shard list any existing test file, so the
  label is the confirmation. The reporter adds it too, when one test file removes 2
  distinct PRs from the merge queue within 24 hours
  ([CI](ci.md#flake-reports-from-the-merge-queue), Repeat removals). The label starts a
  task only through the automation "Flaky test — fix or quarantine" when it is enabled.
  The file names come from queued code, so two queued PRs that both fail a shard could
  name any existing test file and get `flaky-test` added. The owner accepted this
  (hearsay-tools/squawk#5193): the worst case is one unneeded fix task, and only when the
  automation is enabled.
- A separate Squawk automation starts one task for each issue that gets `flaky-test`:
  a GitHub poll on `issue.labeled` with `changedLabels: ["flaky-test"]`,
  `allLabels: ["flake-report", "flaky-test"]` and `requireCurrentLabels: true`. Its task
  reproduces the flake from the report's files and either fixes the test or quarantines
  it, in a PR that links the report. Create it paused, check it with
  `hsq automation check <id>`, and enable it deliberately, as for the repair automation.
- Enable that automation before anyone adds `flaky-test`. By default an automation
  ignores events from before it was enabled, so a label added earlier starts no task.
  To recover one, remove the label and add it again, or turn on the automation's
  **Include existing items** with a lookback that covers the label event.

The labels `flake-report` and `flaky-test` must exist before a flake needs a report:
without either, the reporter fails visibly and writes nothing.

## Verification

Reporter tests cover trusted event eligibility, cancelled-run failures,
evidence before routing, multiple causes and jobs, signature reuse, expired-log
replay, interrupted writes, lost responses, complete manifests and closed-summary
replay. The workflow test pins the trigger, permissions, trusted checkout and shared
lock. Release, Nightly and sweep reporting retain their existing coverage.

Merge-group failures do not enter this push-only repair path. They remain visible
in the queue and leave the PR unmerged. Main push failures still enter it,
including full verification after missing queue proof and snapshot failures.
A failed metadata probe alone does not prevent successful full fallback or its
snapshot. See [queue CI and recovery](ci.md#merge-queue-and-exact-commit-reuse).
For fresh verification, use Re-run all jobs or bare workflow dispatch; partial
retries can retain historical successful proof for the same immutable commit.
