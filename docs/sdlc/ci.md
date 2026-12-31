# Continuous integration

`.github/workflows/ci.yml` uses only `pull_request` for PR verification on
`main` and `release/**` maintenance branches. Pushes to `main` and manual
dispatch still run CI.
Gate jobs check out the base branch (`base.sha` or `base.ref`) for classification and
policy checks; PR code runs with read-only repository permissions and no publishing
credentials. Each PR has one concurrency group, so a new head cancels its predecessor.
Failed or cancelled verification never satisfies the required aggregate.
(`pr-readiness.yml` and `rerun-label-gates.yml` stay on `pull_request_target`
because they need board secrets or `actions: write` without checking out PR code.)

The PR-shape classifier checks out only one commit. Fetching every branch and
tag can consume its five-minute job budget before classification. Only the PR
baseline and patch checks read history; § CI verification says what each gate fetches.
For pull requests, the PR-shape check requires GitHub to return a patch for every file, except binary files and files with no content change, and rejects incomplete file lists.

<a id="github-patch-limits"></a>

**GitHub patch limits.** GitHub returns no API patch for a file in three cases. The check
reads the PR's local `git diff` to name the case for each file, and prints the PR's total
changed lines:

- **Per-file size.** The file's diff is over `GITHUB_PATCH_LIMITS.fileBytes` in
  [`.github/scripts/missing-patches.cjs`](../../.github/scripts/missing-patches.cjs), the
  one place the number is kept. It counts bytes, not lines: a one-line file over the bound
  gets no patch either. The value lies between the largest local diff that got a patch
  and the smallest that did not, on this repository's PRs.
- **NUL byte.** The diff contains a NUL byte. Git reads only the start of a file to find
  binary content, so a later NUL leaves the file text to Git but not to GitHub.
- **Total size.** A file under both limits that still has no patch. GitHub may drop
  patches for a very large PR, but no measured PR shows a line bound, so `npm run prepr`
  does not refuse on total size.

`npm run prepr` (§ Before the PR) refuses the first two cases on the committed branch, so
a split happens before the push. Split a file's change across PRs, or generate large data
at test time.
Pure whole-file deletions (removed files with no additions) are exempt from the per-file size and missing-patch checks because no content remains to review. NUL-byte diffs, incomplete file lists, replacements and edited renames keep the existing rules.

Main PRs start heavy verification (unit tests, build/package, Vitest shards and cockpit
browser shards) as soon as their queue proof, change classification and immutable PR
inputs are ready.
**Unit tests (package)** and **Unit tests (scripts)** run the two groups of
`npm run test:unit` in parallel. The root command still runs both in sequence.
**Build and package** runs the build,
packaged test typecheck, packaged CLI tests and release-package checks. All three jobs install
dependencies and run in parallel, including on merge groups and dispatches. A main push
with valid queue proof skips all three; otherwise all three must pass, even for docs-only changes.
Heavy jobs run beside typecheck and cheap deterministic preflight. `verify`
(**Unit, build, E2E, and package**) requires successful preflight and every heavy
job. A type error or cheap-gate failure fails the required aggregate even though
heavy jobs run. `verify` is the only required check.

CI runs no automated reviewer. Agents run a local pre-PR review before they open a
PR, and CI cannot prove that it ran. A
root task starts a worker for it. A worker starts one too, in its own worktree, and
reads the change report of that round
([Run a review round from a worker](worker-delivery.md#run-a-review-round-from-a-worker)).
GitHub apps also review PRs, outside CI ([Review apps](#review-apps)). The
`Protect main` ruleset requires every review thread resolved, so GitHub refuses
queue entry while a thread is open.

Local typechecking starts with `pnpm install --frozen-lockfile` in the checkout being verified,
including nested task worktrees. `npm run typecheck` checks all four workspaces without
writing build output. The web config resolves the server route types from local source,
so missing or stale declarations cannot select an older parent checkout. The
nested-worktree regression runs with `npm run test:unit`. Packaged CLI tests import
built modules; the build/package job checks them with `npm run typecheck:package`
after the application build. `npm run typecheck:package:source` checks the same tests
against workspace sources with no build: `tsconfig.package-source.json` maps their
`dist/` imports to `src/` and the cockpit-kit types to `packages/web/src/plugin-kit/public.d.ts`. The root typecheck also compares tracked and untracked
TypeScript files with the files reached by those invoked compiler configs. It fails
when executable TypeScript falls outside both phases; it does not build or run the
post-build package check.

### Review apps

<a id="review-apps"></a>

Four GitHub apps can review pull requests into `main`. Neither they nor the
fallback router are part of CI, and none of their checks are required. The
stack below assumes CodeRabbit stays on auto-review while Cubic, Greptile, and
Codex have auto-review disabled in their app settings:

- **CodeRabbit** (`coderabbitai`) stays on auto-review and reviews each new head
  when quota is available. Its check suite on the head is in progress while it
  reviews and completes when it is done. A `neutral` conclusion with
  "Review rate limited" means it skipped the head.
- **Cubic** (`cubic-dev-ai`) reviews on demand (`@cubic-dev-ai`)
  when triggered by the Review Router. Its check suite completes `success` when
  it reviews or `neutral` ("AI review line limit reached") when capped.
- **Greptile** (`greptile-apps`) reviews on demand (`@greptileai review`) when
  triggered by the Review Router. Its check suite completes `success` when it
  reviews or stays `queued` with 0 runs when skipped.
- **The Codex connector** (`chatgpt-codex-connector`) reviews on demand
  (`@codex review`) as the last fallback in the stack. It posts no check run. It
  reacts 👀 on the PR while it reviews and 👍 when it finds nothing. Its summary
  comment records the reviewed commit and the status.

When CodeRabbit completes with a `neutral` rate-limit check run on an open,
non-draft, same-repo PR targeting `main`, `.github/workflows/review-router.yml`
requests a review in fallback order (`cubic -> greptile -> codex`, overridable
with repo variable `REVIEW_ROUTER_ORDER`). It waits up to 3 minutes per provider
for an acceptance signal before moving to the next provider. Trigger comments
are posted with `secrets.REVIEW_ROUTER_TOKEN` (a repo collaborator/member PAT
with `Issues: Write` and `Pull requests: Write`) because review apps ignore
`@mention` comments posted by `github-actions[bot]`. Non-CodeRabbit `check_run` completions appear
as skipped workflow runs without allocating a runner. To re-route a PR manually,
dispatch `Review Router` with `pr_number`, optional `provider` (`auto`, `cubic`,
`greptile`, `codex`), and optional `force` (`true` to bypass the already-routed
guard).

The Macroscope app also posts a check run, which it skips; it opens no threads.

Their threads block the merge like any other thread: the `Protect main` ruleset
requires every review thread resolved. A PR wait does not wake on a review, so ask
the apps' own signals instead of waiting a fixed time:

```bash
node .github/scripts/review-apps.cjs --pr <n>
```

It prints `SETTLED <head>` when no app can still post on the head and no thread is
unresolved, `PENDING <head>` while an app can still post, or `THREADS <head>` while a
thread is unresolved, then one line for each app.

- Run it when the PR's CI wait wakes, and before you arm auto-merge, settle the task or
  hand the PR off. Do not set a timer to wait for reviews before you run it.
- On `SETTLED`, stop watching for reviews: no app reviews this head. A later push can
  start a new CodeRabbit review, so run it again after the next push.
- On `PENDING`, register a 5-minute timer wait, then run it again.
- On `THREADS`, answer every thread you have not answered. A thread that repeats a
  finding of the local review, which the same fix closed, still needs its own reply. The
  owner resolves a thread, so `THREADS` with every thread answered does not stop a
  hand-off. A Codex thread is the one exception, below.
- After you push the fix for a Codex thread, wait for any running Codex head review
  to finish before asking a follow-up. Do not request another full review just to
  ask. Run `node .github/scripts/resolve-codex-thread.cjs --question`: stdout is the
  exact question, and stderr explains how to post it. Post stdout verbatim
  (`@codex, is this addressed?`) as its own standalone reply in the same thread,
  separate from the fix explanation. Appending it to a fix reply does not count.
  Codex may confirm the fix with a bare `👍` or with a free-text
  answer whose first line, after an optional heading such as `## Answer`, starts with
  "Yes": "**Yes, this is addressed in the current PR head, `<sha>`.**". Either one
  confirms the fix. Codex sometimes re-reviews the PR instead, and posts a receipt that
  says "Didn't find any major issues". A receipt is not a confirmation: in a live probe
  it said so on heads where the finding was not fixed. Even a receipt naming the
  current head does not confirm the specific finding. After a receipt, wait for the
  head review to finish and retry the question once. If confirmation is still absent,
  leave resolution to the owner. Waiting for the head review does not guarantee a reply.
  Do not add an answer format to the question: Codex then re-reviews instead of
  answering. Codex cannot resolve the thread, even when you ask it to.
- A task with merge authority resolves a Codex thread that Codex confirmed:
  an explicit owner merge grant ([land-pr](../../.ai/skills/land-pr/SKILL.md)), or a PR
  that the task opened and follows with the
  [auto-merge](../../.ai/skills/auto-merge/SKILL.md) skill. Run
  `node .github/scripts/resolve-codex-thread.cjs --pr <n> --thread <id>`. It resolves the
  thread only when Codex opened it, the question was asked after the current head was
  pushed (or force-pushed), and Codex's first answer after it is a bare `👍` or a first
  line that states the fix as done ("Yes, this is addressed", "Yes — resolved"), with no
  hedge such as "not", "partially" or "but". A promise ("will be fixed") does not count.
  Otherwise
  it prints `REFUSED` and the reason: check the original finding against your fix, and
  leave the thread for the owner. Every thread that another author
  opened, a human included, stays for the owner. An app acknowledging a documented
  accepted limit does not authorize an agent to resolve the thread. Record the link
  of Codex's answer that the script prints in the PR body or campaign state, then dispatch **PR Readiness** as
  it says. The owner can unresolve the thread on GitHub to undo it. Without merge
  authority, leave the answered thread for the owner.
- Arm auto-merge only when `node .ai/skills/auto-merge/arm-check.mjs --pr <n> --head <sha>` prints
  `ARM <sha>`. It reads the same app signals and threads, and prints `WAIT` while an app
  can still post ([auto-merge](../../.ai/skills/auto-merge/SKILL.md#arm-it-only-after-the-review)).

A review app added or removed changes `REVIEW_APPS` in `.github/scripts/review-apps.cjs`,
`PROVIDERS` in `.github/scripts/review-router.cjs`, the provider choices in
`.github/workflows/review-router.yml`, `APPS` in
`.github/scripts/classify-review-threads.cjs`, and the list above.

### Review thread groups

To measure how many review threads need a person, run this on any pull request. It only
reads GitHub:

```bash
node .github/scripts/classify-review-threads.cjs --pr <n>
```

It writes JSON to stdout and a summary to stderr. Each thread gets one group:

| Group | When |
| --- | --- |
| `verified-fix` | The last agent reply says "Fixed in `<commit>`", the commit is on the head and comes after the reviewed commit, the reply names no unfinished part, and the app has no open objection |
| `deferred-small` | The last agent reply leaves the finding undone, and the app rated it Minor, Trivial, P2 or P3 |
| `invalid` | The last agent reply declines the finding, and the app says that its finding is wrong or resolves the thread. An app that only accepts the trade-off does not count |
| `human-or-unknown` | A person opened the thread or replied, or an app that is not CodeRabbit, Cubic, Greptile or Codex opened it, replied or resolved it |
| `insufficient-evidence` | Everything else. `reason` says what is missing |

A reply counts as an agent reply only with the note `🤖 … responding on behalf of <login>`.
Without the note it counts as a person's reply. The one exception is the exact question that
`resolve-codex-thread.cjs --question` prints. The note is text, not proof of identity, so
no command that changes GitHub may trust these groups. GitHub does not say when a thread was
resolved, so the output has no blocking time.

`appResponse` says how the app answered the last agent reply. CodeRabbit reacts with 🚀 after
it reads a reply and has nothing to add (`no-objection`). Greptile's 👍 is only a `receipt`: it
comes within seconds, also on a reply that Greptile then disputes.

### Before the PR

<a id="before-the-pr"></a>

For delivery, [record both prepr phases](worker-delivery.md#record-delivery-evidence)
with Apptension SDLC 1.1.0 and check publication before each push and PR open.
A combined `npm run prepr` is diagnostic only: it writes no receipts.
It reads Squeal's results for the changed files and for
oxlint, and always runs the lint runner’s repository-only checks (design CSS,
wait discipline and stale entries). It also runs typecheck (not for a docs-only change), `npm run typecheck:package:source` (only when a non-docs file under `packages/cezar/`, `packages/contract/` or `packages/web/src/plugin-kit/`, or the root `package.json`, `pnpm-lock.yaml` or `pnpm-workspace.yaml` changed), citations, clones,
spec statuses (`check-spec-status.cjs`), Markdown links (`check-markdown-links.cjs`), the policy and anchor guards, CI's function complexity ratchet and the
[GitHub patch limits](#github-patch-limits). Its exit code
is non-zero on a failing test, a missing direct test result (below), a lint finding, a type error, a bare citation, a new clone,
a spec without a valid status, a relative Markdown link to a missing file or anchor, a failing policy or anchor guard, a changed function that grew over the complexity limit,
or a committed file diff over the per-file patch limit or with a NUL byte.

To overlap the local pre-PR review with the Squeal test wait, run the gate in two phases on the committed head:

1. `npm run prepr -- --static` runs full `npm run lint` (oxlint, repository checks and shrink-only baseline lowering), typecheck, citations, clones, spec statuses, Markdown links, policy and anchor guards, complexity, patch limits, the browser-spec note and the packaged-spec note without waiting on Squeal. The packaged-spec note names the `packages/cezar/test/e2e/*.test.ts` specs the change edits, that import a changed helper beside them, or that load a changed `packages/cezar/src/<path>.ts` as `dist/<path>.js`, with the `npm run test:package -- <specs>` command. It never fails the gate and does not see specs that reach the change only through CLI arguments. If `lint` lowered any baseline file, commit it and rerun `npm run prepr -- --static` so both modes report the same head SHA.
2. Start the pre-PR reviewer on that clean committed head, then run `npm run prepr -- --tests-only` while the reviewer runs. With a Squeal daemon running, `--tests-only` runs only the read-only Squeal test wait (ignoring Squeal lint) and modifies no file in the worktree, so it keeps a shared-workspace reviewer's `changes` check unchanged. Without a daemon it fails: run `squeal start` and record the phase again. If `--tests-only` fails only on a missing test verdict or a load timeout outside the change, run `squeal status --wait 60000 <files>` once for those files, or `squeal retry <files> --reason load` for a load timeout, without looping a timed-out wait ([wait bound](#squeal-wait-bound)), then rerun `npm run prepr -- --tests-only` while the reviewer stays running; if fixing the failure requires editing the worktree, stop, wait for settlement, collect and destroy a shared-workspace reviewer before editing ([Run a review round from a worker](worker-delivery.md#run-a-review-round-from-a-worker)). Passing both `--static` and a daemon-backed `--tests-only` on the same head SHA satisfies the local gate.

- Both `npm run prepr` and `npm run prepr -- --tests-only` stop waiting after 120 seconds
  without a new required test result or 10 minutes total, whichever comes first. `--wait-ms`
  can shorten the total. Both clocks include test discovery.
  Only a new result for a required file resets the 120 seconds. Results in the first snapshot,
  repeated results and optional checks do not reset it. The gate waits first for the edited test
  files and the test files that import or name a changed file directly, then promotes pending
  near-consumer test files in chunks within the remaining bound, then waits for the rest of
  Squeal's selection. Once discovery is complete and all required tests are current,
  near consumers and the rest of the selection share up to 5 seconds, not 5 seconds per batch.
  At that limit the gate reads the whole selection under the original deadlines. A new
  pending required test or incomplete discovery restores the required wait. Known failures
  still fail the gate. Near consumers are, in wait order: guard tests (`*-guard.test.*`,
  `*.guard.test.*`) and tests whose `squeal.config.json` `inputs` row matches a changed path; tests
  that run every runner, when a runner's `mock.ts` or a mock script changes
  (hearsay-tools/squawk#5891); then symbol-matched barrel re-exports, 1-hop `*.testkit.*` wrappers
  and companion tests of direct consumer modules. The gate has three outcomes for a test file with
  no result when the wait ends: an edited or direct test file fails the gate, and the report lists up
  to 10 missing files and gives one `squeal status --wait 60000` command with every missing
  required path; a pending near-consumer test file does not fail the gate, and a
  `pending consumers` line names up to 10 files with their causes and a copyable
  `squeal status --wait 60000` command (hearsay-tools/squawk#5711); any other selected test file is
  a `pending` line that gives the count, the host load and Squeal's causes, does not fail the gate,
  and leaves the file to CI (hearsay-tools/squawk#3940).
- The gate also fails while Squeal's selection is not proven whole, even with every named file passing.
  The `test discovery` line gives Squeal's reason and what helps (hearsay-tools/squawk#6267): `unlisted`,
  the revision's test files are not listed yet, so wait; `unsynced`, a list exists, but Squeal has not
  confirmed that nothing changed since the results, and the line names what is open when Squeal does;
  otherwise a runner cannot list its test files or the dependencies are not installed, which
  waiting does not change: `squeal status` names the cause.
- A changed path that selects no test file fails the gate, unless git reports it as deleted
  against the merge base (a deletion, or the old side of a rename): no test can read it. An
  untracked file at that path (for example after `git rm --cached`) is judged as a changed file. Such a path still
  goes to Squeal, so the tests that read it stay selected, and the report names it in a `note`
  line (hearsay-tools/squawk#5276).
- The gate reads the whole selection during a batch wait to count progress outside the batch.
  All calls, including the first and final reads, share the same deadlines. If time runs out,
  the gate uses the last whole selection. A call with no readable result fails
  the gate. The report names the command and its exit code. When a signal ended the call, it
  names the signal, the seconds and whether prepr sent it, and gives the
  `squeal status --json <paths>` command for the same paths (hearsay-tools/squawk#4658).
- The policy and anchor guards scan the repository by path, so no import reaches them and
  Squeal's result for them can still be pending. The command runs them itself on every change,
  with `node --test`: `auto-merge-gates.test.cjs` (the auto-merge never-list),
  `scripts/test-inputs.test.mjs` (`squeal.config.json` `inputs`) and `scripts/readers.test.mjs`
  (the `scripts/readers.mjs` anchors) (hearsay-tools/squawk#4364).
- When Squeal's lint has not finished for the changed files, or is off, the command runs
  `npm run lint` and takes its verdict.
- The complexity check is CI's `complexity-gate.mjs` against the base. When the branch's
  open PR has the `baseline-growth` label, the command passes `--allow-growth`, as CI does.
- With no Squeal daemon for the worktree, the command says so and runs `npm run lint`, the
  node:test files that `squeal.config.json` `inputs` select for the changed paths, and a part of
  the Vitest tests that `npm run test:changed` selects (`scripts/focused-tests.mjs`). It runs first
  the guard tests of a changed runner folder (`scripts/runner-guard-tests.mjs`) and the direct
  readers of the changed files, then the near consumers, then the rest of a selection that is not
  the full suite. No optional file starts after 6 minutes, and all of them stop at 10 minutes. A failing
  file, or a guard or direct reader without a result, fails the gate. When selected files did not run,
  the verdict is `PASS, but K of N selected Vitest test files did not run`, and a `NOT RUN` line gives
  the command that runs them. In delivery, run `squeal start` and run the gate again instead:
  `--tests-only` needs the daemon.
- Local parity, browser and coverage runs are not duties before a PR. CI runs them. To
  debug one, use `squeal run tests|browser <paths> --wait 60000`. With a daemon,
  `npm run test:parity` waits for the parity files' verdicts.
- Shared server, contract, web and harness inputs select every browser spec.
  Feature directories select [declared installations](../../packages/web/e2e/README.md#plugin-installations)
  and the default group. To compare complete selections on both revisions, run
  `squeal status --json "$path" | jq -e '.selection | select(.complete) | [.testFiles[] | select(.project=="e2e") | .path] | sort'`.
  PR CI still runs all eight shards. On failure it compares failed specs with the
  generated input rules and PR diff and warns about omissions. This diagnostic
  does not model additional imports Squeal discovers or change the shard result.
- When a changed `packages/web/src/**/*.tsx` file (not a test) has a `data-slot`,
  `data-action` or `data-testid` value on the head or the base that a browser spec uses, the
  report adds a `note` line. A use is the value in such an attribute (also by a `^=` or
  `$=` selector, or cut at `${` in a template), or a hyphenated value as a whole quoted
  string. It counts in the spec and in the `./name` helpers the spec imports, one level
  deep. A hook value built at run time has no literal to match. The line names those specs,
  most values first, and gives a `squeal run browser` command for the first 10. The line
  does not fail the gate (hearsay-tools/squawk#5275).
- The changed-function check ([`check-code-quality`](../../.ai/skills/check-code-quality/SKILL.md))
  is the complexity gate on the committed head, and the command runs it. It reads no
  coverage and takes seconds.
  CRAP is reported in CI (§ CRAP report for changed functions).
- Regression proof stays: it is part of writing the test.

### Local iteration versus final verification

When Squeal is installed and validating the worktree, use its results during
implementation. It covers unit Vitest and both fast node:test groups. Cockpit browser
E2E is the manual `browser` check: Squeal runs it only on `squeal run browser`, and PR CI
runs every browser spec. It does not run packaged CLI E2E
(`npm run test:package`): CI's package job is its verdict, and agents do not run it
locally. With no
daemon, run `squeal start`; do not run other test runners by hand
(AGENTS.md § Validation, [wait bound](#squeal-wait-bound)). `npm test` and `npm run test:watch` select only the four
unit projects; Squeal also discovers the browser project from the root config.

Squeal runs the parity and worker tests after each edit, with the other unit files. The
trial that held them until the agent paused (hearsay-tools/squawk#3551) ended in
hearsay-tools/squawk#4190: `npm run prepr` never pauses, so it failed on them.

The final six-command gate and full-suite runs belong in CI. Do not run the
complete local gate just to commit, open a PR, or complete a review. Record
revision/diff, commands or Squeal status, results, and subsequent changes in the
handoff, and read affected verdicts again after later code edits. For a requested
local browser run or a CI failure investigation, use
`squeal run browser [<spec paths>] --wait 60000`.

`npm run prepr` without a daemon reads the selection of `test:changed` (`--ci --plan`) and runs
its own bounded batches of it (`scripts/focused-tests.mjs`); agents do not run `test:changed` by
hand. It uses the merge-base against local `origin/main` (falling back to
`main`), plus staged, unstaged and untracked files; it never fetches. Override with
`npm run test:changed -- --base=<ref>`. `--plan` prints the selection without
executing it. Each changed path takes one rule from `scripts/test-inputs.mjs`;
deleted and renamed paths take the same rules:

| Changed path | Selects |
| --- | --- |
| TS/JS source in `packages/{cezar,web,api-client}/src` | Vitest's import graph. A deleted file also selects every Vitest test that reaches it through a chain of files naming it in an import or `vi.mock` path; past 300 such files, full Vitest |
| Manifests, the lockfile, `tsconfig*.json`, Vitest configuration and setup files, and the local files they import, deleted ones included | Full Vitest |
| A `__snapshots__/*.snap` file | Its test |
| A `*.baseline.json` that a test declares by its exact path | The tests that declare it |
| Any other path under `packages/`, `packages/contract` included | Full Vitest |
| A path that `squeal.config.json` `inputs` declares for a Vitest test | That test. A key may be a glob or a brace list, and it selects every test file it matches |
| `.github/{mutants,workflows,scripts}/**`, `.github/cockpit-test-durations.json`, `.ai/skills/**`, `scripts/*.test.mjs` | Nothing: no Vitest test reads them |
| Anything else | Full Vitest |

Every path also selects the Vitest tests whose declared `inputs` match it, so a source
change runs the scanner tests that read every source file. A Vitest test that reads a
path from the "Nothing" row declares it in `inputs`; `scripts/test-inputs.test.mjs`
fails when a test reads one without that declaration. It also fails when test code lists or
copies a repo directory (`readdir`, `opendir`, `cp`, `glob`) and a test that reaches that code
has no `inputs` glob for the directory's files. Squeal records such a copy as one read of the
directory, and its per-path selection does not use a listing to select a test for a new file
(hearsay-tools/squawk#5194). An unusual path, a missing base or
failed Git inspection runs full Vitest. Clean changes, and changes confined to CI's docs-only
list (`isDocsPath` in `.github/scripts/change-surface.cjs`, which includes Markdown
under `packages/` outside fixture directories but not the Markdown a test reads),
explicitly skip.
No matching tests fails rather than reporting a pass. This does not cover all runtime dependencies, Node tests, or browser tests and is
not a final gate. `.ai/agentic.config.json` records CI's complete final command list.

#### Squeal wait bound

<a id="squeal-wait-bound"></a>

**A wait for a verdict has a bound.** Squeal's skill says to wait again when
`squeal status --wait` returns on timeout. In this repo, do not loop timed-out
`squeal status --wait` calls. `npm run prepr` and its `--tests-only` mode stop after 120 seconds
without a new required test result or 10 minutes total. Once discovery and required tests
are current, the gate waits at most 5 more seconds for optional tests before a final read.
A shorter `--wait-ms`
limits the total, not the time between results. Missing required results fail
[the gate](#before-the-pr). Use the printed command once to request all missing
required files, even when the report abbreviates the list.

- **Check edited or failing test files before `npm run prepr`.** On a wide
  refactor, verify edited or failing test files first with a targeted
  `squeal status --wait 60000 <files>` before running `npm run prepr`. The
  no-loop rule forbids repeating a timed-out wait; do not avoid targeted
  `--wait` checks.
- **Never substitute long blind timers for Squeal waits.** Never replace a
  Squeal wait with long blind `squawk_wait` (`kind: "timer"`) sleeps
  (hearsay-tools/squawk#5302): a blind timer sleeps past real failures Squeal
  has already found. To break through a running batch for a specific test, run
  `squeal status --wait 60000 <file> --check '<name>'`, and confirm it lists
  passed tests, not only skipped ones (a focused pass is not the file's
  verdict). If draining a running batch is unavoidable, use a bounded process
  wait (`hsq job start` and `squawk_wait` with `kind: "process"`) instead of a
  blind timer.
- **Know the `squeal run tests <file>` batch limitation.** When `npm run prepr`
  fails on files with no result, get their verdicts, then run `npm run prepr`
  again before the push. `squeal run tests <file> --wait 60000` runs a file on
  demand, but it does not jump ahead of an existing batch that already contains
  `<file>`, such as a batch `npm run prepr` started (hearsay-tools/squeal#376).
  Until that lands, only `squeal status --wait 60000 <file> --check '<name>'`
  breaks through an active batch for that file. <!-- until: hearsay-tools/squeal#376 -->
- **Squeal's hand-run fallback does not apply here.** Step 7 of the Squeal skill
  says to run tests yourself when a result is unknown. In this repo, it does
  not. When Squeal leaves a file `unknown`, its remote is unreachable, or it
  reports `No result for <path>`, do not run `vitest`, `node --test`, `npm test`
  or `squeal exec` yourself. Run `squeal retry <file>` once. If `npm run prepr`
  then lists the file as `pending`, push and let CI decide. If it fails on an
  edited or direct test file, get that verdict through Squeal and run
  `npm run prepr` again before the push. If Squeal still has no verdict, report
  the blocker; do not run the file yourself (hearsay-tools/squawk#5484).

With no daemon, run `squeal start` first. This also covers a file Squeal
re-runs only because the change edited a document it reads, for example
`AGENT_PROTOCOL.md` prose, which re-runs
`packages/cezar/src/core/harness-parity.test.ts`.

#### Browser slot batching

<a id="browser-slot-batching"></a>

In `squeal.config.json`, the manual `browser` check sets
`"limits": { "maxParallel": 1, "maxWorkers": 1, "priority": "low" }`. Only one browser spec runs
at a time per Squeal pool or host, shared across every worktree, with single-worker Vitest and
low priority behind unit tests (in addition to the per-checkout test-environment lease).

- **Batch once, late.** Do not run browser specs one by one during early iteration. Finish edits,
  static checks, and unit verdicts first, use the `browserSpecLines` note from
  `npm run prepr -- --static` to identify affected specs, and pass all relevant specs in one
  batched `squeal run browser <spec1> <spec2> ... --wait 60000` call.
- **Plan for shared-host queueing.** When several workers share a host or remote pool, a
  multi-spec browser request can wait tens of minutes behind active unit and browser work (for
  example, eight specs waited about 40 minutes across four active workers in
  hearsay-tools/squawk#4600). Do not run the full browser suite locally through Squeal; PR CI's
  eight parallel browser shards are the full-suite gate.
- **Slot sizing.** Raising `maxParallel` in `squeal.config.json` increases concurrent Chrome and
  server CPU/memory pressure against unit tests and requires explicit owner approval
  (`squeal.config.json` is a protected path).

#### Temp directories in tasks

<a id="task-temp-directories"></a>

In a Squawk task, `TMPDIR` is `<checkout>/.ai/squawk/t/<task-id8>`. That directory is inside the
checkout's gitignored `.ai/squawk/` tree, so a tool that looks upward from it can reach the
checkout ([`HSQ_AGENT_TMPDIR`](../configuration.md)). Squawk gives `.ai/squawk/t/` an empty Git
repository and a `package.json` with no `type` (hearsay-tools/squawk#5078). These stop three
lookups there:

- Git finds `.ai/squawk/t/` as the repository, not the checkout.
- oxlint does not apply the checkout's `.gitignore` when it lists files.
- Node runs an extensionless or `.js` file as CommonJS, not by the root `"type": "module"`.

The boundary does not stop a search for a configuration file, which walks up to `/`: Vitest,
`.oxlintrc.json`, `tsconfig.json` and ESLint find the checkout's files. A fixture that runs one
of these tools in a temp directory passes its own configuration, or creates the directory under
`/tmp`. A fixture that needs a fixed module format writes its own `package.json`, as
`writeMockBins` in `.ai/scripts/cockpit-audit-screenshots/mock-bins.mjs` does. Squeal's remote
runs and CI use a temp directory outside the checkout, so they do not show these failures.

The boundary also puts every temp directory inside a repository that ignores nothing. Under
`/tmp` a temp directory is in no repository. A fixture whose result depends on that difference
(`git check-ignore`, "not a Git repository", untracked-file lists) runs `git init` and writes its
own `.gitignore`, or sets `GIT_CEILING_DIRECTORIES` to the parent of its directory. Do not add
ignore rules to the boundary repository: oxlint and ripgrep read them and would skip every file
again.

`HSQ_AGENT_TMPDIR=/absolute/path` moves task temp directories to a base outside the checkout
([configuration](../configuration.md)). Then none of the lookups in this section reaches a
checkout, and no boundary is needed.

#### Scratch worktrees for live probes

<a id="scratch-worktree"></a>

When a live lint, workspace, or script probe needs a disposable checkout without editing a
Squeal-watched worktree, create a detached worktree under `/tmp` with
[`scripts/scratch-worktree.mjs`](../../scripts/scratch-worktree.mjs):

```bash
node scripts/scratch-worktree.mjs [HEAD]
# Run probes inside the printed /tmp/squawk-scratch-* directory, then remove it:
node scripts/scratch-worktree.mjs --remove <path>
# Or remove directly with Git:
git worktree remove --force <path>
```

The underlying verified recipe is `git worktree add --detach <tmp-dir> <rev>` followed by
`pnpm install --frozen-lockfile --ignore-scripts` inside `<tmp-dir>` (hard-linking from pnpm's
store in under a second), then `git worktree remove --force <tmp-dir>` on cleanup.

- **Never symlink `node_modules` from another checkout.**
  [`scripts/check-workspace-resolution.mjs`](../../scripts/check-workspace-resolution.mjs) resolves
  `realpathSync` and refuses dependencies outside the worktree root
  (`Workspace dependencies must resolve inside <worktree>`; hearsay-tools/squawk#4360).
- **Do not rely on `.git/info/exclude` for symlinks.** Root `.gitignore` ignores `node_modules/`
  (directories only, not symlinks), so symlinked `node_modules` is staged by `git add -N .` and
  deleted by `git clean -fd packages` (hearsay-tools/squawk#5062). Moreover,
  `git rev-parse --git-path info/exclude` resolves to the shared common `.git/info/exclude`, so
  editing it mutates the live repository. A real `pnpm install --frozen-lockfile --ignore-scripts`
  avoids both traps: workspace resolution passes, `git add -N .` ignores `node_modules/`, and
  `git clean -fd packages` preserves it.
- Bug-fix regression proofs still use `squeal proof` ([Regression proofs](regression-proof.md));
  use scratch worktrees only for live probes that `squeal proof` does not run.

#### Git version differences and pseudoref rules

<a id="git-version-and-pseudorefs"></a>

GitHub Actions runners ship a newer `git` than typical agent hosts, and GitHub upgrades runner
images independently of hosts. Probed on 2026-12-22:

- **Agent host:** `git version 2.43.0`
- **CI runners (`ubuntu-24.04`, `ubuntu-latest` / `ubuntu-26.04`, `macos-26-arm64`):** `git version 2.56.1` (`2.56.1.windows.2` on `windows-2025`)

Tests and scripts must stay portable across both versions instead of relying on older-host
behaviour:

- **Strict ISO 8601 UTC dates (`+00:00` vs `Z`).** Git 2.43 formats UTC commits as
  `2025-02-01T00:00:00+00:00` under `%cI` and `%(committerdate:iso-strict)`, while Git 2.56+ emits
  `2025-02-01T00:00:00Z`. Never hardcode git's formatted UTC timestamp string in a test assertion.
  Derive the expected string from git with `gitCommitterDateIsoStrict` in
  [`packages/cezar/src/git-date.testkit.ts`](../../packages/cezar/src/git-date.testkit.ts) (or
  `git show -s --format=%cI` / `git for-each-ref --format=%(committerdate:iso-strict)`), and check
  the parsed instant with `Date.parse` when testing exact time (hearsay-tools/squawk#5714).
- **Pseudorefs (`FETCH_HEAD`, `MERGE_HEAD`).** Git 2.46+ refuses `git update-ref` (create, update,
  or `-d`) on pseudorefs (`fatal: refusing to update pseudoref 'FETCH_HEAD'`), even though Git 2.43
  accepts it. Pass `--no-write-fetch-head` to `git fetch` when a scratch checkout should not create
  `FETCH_HEAD`, and write or remove `.git/FETCH_HEAD` and `.git/MERGE_HEAD` as plain files in
  fixtures. Root refs stored in the ref backend (`CHERRY_PICK_HEAD`, `REVERT_HEAD`) still accept
  `git update-ref` (see [`packages/cezar/src/autosave-probes.test.ts`](../../packages/cezar/src/autosave-probes.test.ts)).
  `npm run lint` enforces this rule across `packages/`, `plugins/`, `scripts/`, `.github/scripts/`,
  and `.ai/scripts/` via
  [`packages/cezar/src/lint/git-pseudoref-update.ts`](../../packages/cezar/src/lint/git-pseudoref-update.ts).
- **Reftable and background maintenance.** `git init --ref-format=reftable` requires Git 2.45+, so
  reftable fixtures skip when local `git` rejects the flag. Test setups pin `gc.auto=0` and
  `maintenance.auto=false` so Git 2.54+ background maintenance does not repack loose objects while
  a fixture runs.

### Clone comparison

`node .github/scripts/check-clones.cjs --base origin/main --head HEAD` scans
committed Git trees: the merge-base and the selected head. Working-tree edits
are outside the measurement: it prints the range it scanned and, with `--head HEAD`,
warns about uncommitted or untracked source files it did not scan. Both trees use trusted installed jscpd tooling,
fixed detection options, and the same source scope and test/fixture exclusions;
candidate config, gitignore files and scripts cannot change those options.

Within a package, each unordered pair of different file paths has a ceiling:
the sum of jscpd's reported duplicated tokens at the merge-base. An equal or
smaller head total passes even when fragments split or change fingerprints.
A larger total or a new reported pair fails; reductions in other pairs cannot
offset it. Removed pairs pass. A clone that moved keeps its allowance: before the totals are
summed, each merge-base clone carries one head clone with the same fingerprint (its code with the
layout dropped, its token count and its package) out of both scans. A clone that stays in its pair is
carried first. A moved or renamed file, or a cloned pair moved into another file, therefore passes, and
a further copy of the same code finds no merge-base clone left and fails. Reported line
counts are diagnostic only: splitting a clone can count a boundary line twice.
This uses jscpd's detected pairs, not an exhaustive comparison of all file pairs.
Moving duplication within one pair can pass within its token ceiling.
jscpd counts no comment tokens, so an ordinary comment edit inside a clone
keeps the pair's total and passes. A `jscpd:ignore-start` or `jscpd:ignore-end`
marker changes which code jscpd counts, so adding, removing or moving one can
change the total.

Cross-package clones always fail, including inherited copies, except for the
named file pair in the checker's exception list. CI runs the base branch's copy of
`check-clones.cjs`, so a new `crossPackageExceptions` entry takes effect only
after it merges: land it in its own pull request before the change that needs
it. A failing run whose change edits the checker says so. Within one file, the sum of
reported same-file clone tokens has its own merge-base ceiling. Equal or smaller
totals pass, including re-cut fragments; an increase or a new same-file total
fails. A file cannot borrow allowance from another file or cross-file pair.
Scan/report errors fail the gate. The comparison saves a temporary fingerprint baseline during the
first scan and removes all temporary inputs and reports on exit; it adds no
persistent baseline file or migration.

### Runner regression coverage

A runner lifecycle, input-delivery or attention fix adds shared regression
coverage in the same PR.
`packages/cezar/src/core/harness-parity.test.ts` and
`packages/cezar/src/workflows/worker-parent-attention.testkit.ts` run every
bundled runner (`core/built-in-runner-ids.testkit.ts`) through its own offline wire. Their coverage guards reject
unaddressed new runners; unsupported wire cases carry named executable exemptions.
A focused backend test or injected normalized event supplements this coverage,
but does not replace it. Record the failing mutation and restored passing test
in the PR. These tests run in the existing `npm test` gate, with no new CI job.

### Local worker-count measurement

A local comparison on a 16-CPU host ran the unchanged 444-file / 9,283-test
Vitest inventory twice, sequentially (default first, then `--maxWorkers=4`):

| Invocation | Wall time | User + system CPU time | Result |
| --- | ---: | ---: | --- |
| `npm test` | 188.80 s | 1,360.37 s | 9,283 passed |
| `npm test -- --maxWorkers=4` | 418.22 s | 1,142.88 s | 9,283 passed |

Measured with `/usr/bin/time -p` after installing dependencies and typechecking.
These are single samples with normal host activity, not controlled repeated
benchmarks. They do not establish a universal optimum. Four workers reduced total
CPU time by about 16% but more than doubled wall time here; CI's per-VM four-worker
limit should not be assumed to improve local latency. Use `--maxWorkers=4` when
intentionally trading single-run latency for lower concurrency on a shared host.

### Selected PR tests

On `pull_request`, all eight jobs remain present, with the same required
check names and coverage artifacts. **Select PR unit tests** resolves the complete
selection once before Vitest assigns files to each shard. A small selection can leave some shards
empty; `--passWithNoTests=true` permits those empty partitions only after a
nonempty global selection. An empty global selection runs the full suite.

The planner and shards call `scripts/test-changed.mjs --ci --base=<PR base SHA>`.
They use the same immutable test commit, base fetch, Node version and install.
The planner uses `--write-inventory`. The shards use `--read-inventory` and keep
`--coverage.enabled`. The CI mode uses the path rules of `test:changed` above, then
Vitest's unsharded `list --changed` inventory for the import graph of changed source,
plus the declared readers. A path the rules send to the full suite, missing history,
a failed inventory and no matched file run full Vitest on eight shards, and the log line
`[test:changed] full: <reason>` names the rule and the first path. A change that only
touches paths no Vitest test reads passes the eight jobs without running Vitest, so those
jobs upload no coverage. A failing selected test fails its job;
it never triggers a full-suite retry. The base fetch is bounded to 100 commits.
A missing merge-base in the planner costs a full run instead of silently skipping tests.

The planner passes only test paths, compressed and encoded in one job output. It
sends no command or arguments. If the inventory contains invalid test paths or
exceeds 512 KiB of JSON or 96 KiB encoded, the planner selects full Vitest for
all eight shards. Only a successful job can make that decision. A failed planner
or missing output fails all eight shards. Otherwise a rerun of failed jobs could
mix green full-suite shards with a new, narrower selection.
Each shard still classifies its own changed paths and gives them to the duration
reporter. A checksum binds the list to the clean checkout SHA, PR base, merge base,
Node version, mode, changed paths, sources and declared tests. A shard that cannot
verify the shared list fails instead of choosing another partition: a full-suite
shard can omit files assigned to that shard by a narrower selection. Only a local
skip rule with a matching empty list can skip. The advisory Squeal shadow still
computes its own selection and supplies no input to the required jobs.

Pull request runs execute all eight cockpit browser E2E shards with every spec, as merge
groups, `main` pushes without queue proof and manual dispatches do, and `verify` requires
`TEST_E2E_STATUS=passed` on each. A PR's browser shards check out the immutable merge
commit that `pr-test-input` resolves, as its Vitest shards do. PR runs have no shard rerun:
a flaky spec fails the PR check. From 2026-11-26 to 2026-11-28 PR runs skipped the browser
shards (`hearsay-tools/squawk#3728`). In that time 27 of 29 failed merge-group runs failed
on a browser shard, and the queue removal reached no PR author, so PR runs execute them
again. The spec map stays removed: over 50 full-matrix PR runs it produced 0 genuine
browser-relevant short selections.

Docs-only, infra-only and verified release-stamp skips remain as before. Merge
groups and manual dispatches run full suites. Main pushes reuse eligible exact-SHA
queue proof or run full CI as a fallback. Merge groups retain the whole-shard
rerun, trusted flake reports and Squeal recording. The local unit selector
without `--ci` retains its iteration behavior, including an error on unmatched
unit changes.

### Plugin check

The jobs **Plugins with this Squawk** (`plugin-check`, one for each plugin) build and test plugins from other repositories
with the Squawk of the pull request. So a change that breaks a plugin fails before it merges. `Build and package` packs
the Squawk that it built together with the list [`.github/plugin-checks.json`](../../.github/plugin-checks.json), and
each job downloads both. For its plugin [`scripts/plugin-checks.mjs`](../../scripts/plugin-checks.mjs) gets the pinned commit,
installs its tools and runs `hsq plugins compat`, `npm run typecheck` and `npm run check:package` with that Squawk.

- **When.** With the Vitest shards, and also for a release bump, because a new version can leave the
  `engines.squawk` range of a plugin. `verify` accepts a skipped job only where it accepts skipped Vitest shards.
- **A download failed.** The script tries each download two times. Then the message says to run the job again. It
  does not mean that the change broke a plugin.
- **A plugin failed.** Its commit is fixed, so the usual cause is the pull request: undo the part that broke it, or
  make a planned break. If the output shows another cause, such as a time limit, run the job again.
- **Run it here.** `npm run build && node scripts/plugin-checks.mjs`. It needs access to GitHub and npm.

Each entry names a `repository` of hearsay-tools and a full `commit`. The job runs that code with
`contents: read` and no secret. Name a commit of a branch or a merged pull request of that repository: GitHub also
serves the commits of a fork by SHA. A plugin needs the scripts `build`, `test:built`, `typecheck` and
`check:package`. Pin a released plugin to the commit of its latest release. A new release does not need a new pin at
once: nightlies and releases find the newest release themselves ([The plugins](../publishing.md#the-plugins), also
for the other fields of an entry). A plugin with large files in Git sets `fetchMinutes`, the limit of one download.
Budget 11 minutes for a plugin, more with `fetchMinutes`, plus five minutes for setup. Keep the build and plugin job limits together
below the 45-minute merge queue timeout. The queue clock also includes scheduling and other jobs.
The template pin can be older than the plugin: the daily run of the
[plugin template](https://github.com/hearsay-tools/squawk-plugin-template) tests its newest commit.

**A planned break** of the template merges in this order:

1. If the template can work with the old and the new Squawk, change the template first, then move the pin. Stop here.
2. Otherwise push the change to a branch of the template repository and open its pull request. Its CI fails until
   step 5, because no published Squawk has the change.
3. Set the pin to that commit in the Squawk pull request. The job passes, and one review sees both changes.
4. Merge the Squawk pull request and wait for its `dev` build.
5. Set that build as the development dependency of the template. Its CI passes. Merge it.

The next change of the pin takes the merged commit.

### Plugin docs check

[`plugin-docs.test.ts`](../../packages/cezar/test/unit/plugin-docs.test.ts) compares the tables of
[`docs/plugins.md`](../plugins.md) and [`docs/plugin-entries.md`](../plugin-entries.md) with the code. It fails when a table
does not name a part of the plugin API, an entry, a value that a stable entry exports, a command, a check rule or an error
code, and when a table names something that does not exist. It runs in **Unit tests (package)**, also for a pull request that
changes only docs. Types are not compared, because the declarations list them.

| Change | Found by |
| --- | --- |
| A change that breaks the [plugin template](https://github.com/hearsay-tools/squawk-plugin-template), or a new major version of a cockpit library | The plugin check, in the pull request |
| A new or removed part, entry, exported value, command, check rule or error code | The plugin docs check, in the pull request |
| A plugin that uses another version of a cockpit library | `hsq plugins check`, in the repository of the plugin |
| Wrong text, a step of the [guide](../plugin-guide.md) that no longer works, or a new part that the template should show | The weekly automation **Plugin docs, weekly check** |

### CI verification

The path-filtered `Windows test environment lease` workflow also runs the worker test-app
cleanup regression on native Windows when its cleanup code changes. It checks the pre-fix
failure and the fixed result, including lease and checkout isolation.

Required verification includes the unit groups, build/package and shard jobs,
plus the complexity and clone gates. Typecheck, workflow lint, citations, classification and policy ratchets
feed the `Review preflight` gate. Heavy jobs wait only for their skip inputs:
unit tests and build/package need queue proof and immutable PR inputs; Vitest also needs
change-surface and PR-shape classification, and so do cockpit browser shards. They run beside typecheck and
preflight. The plugin check waits for build/package (§ Plugin check). `verify` requires all of them. Other events keep their existing test inventory. The eight Vitest shards and the eight cockpit browser shards use the exact Node version in
`.node-version`; typecheck, unit tests and build/package use
exactly the `engines.node` minimum (Node 24.21.0). Every job installs Node without a GitHub API call (§ Node setup without GitHub API calls):

- Eight Vitest shards on `ubuntu-24.04` each install dependencies and run `npm test -- --shard=N/8 --maxWorkers=4` for N=1..8. In merge groups the same command runs under `squeal ci record` (§ Squeal shared results), with no change to the test command or exit code.
- The required typecheck job runs on `ubuntu-24.04`. It runs pinned workflow lint, issue-citation checking and `npm run typecheck` for all change surfaces, including docs, infrastructure and release bumps. It uses the minimum-Node setup.
- Two unit jobs on `ubuntu-24.04` run package unit tests and repository script tests from source on exactly Node 24.21.0. Each installs dependencies and runs beside build/package.
- The build/package job on `ubuntu-24.04` runs on exactly Node 24.21.0. It runs the full application build, packaged CLI E2E typecheck and tests, and release-package dry-run packing. Only the packaged tests and their typecheck read build output. The packaged tests install the tarball, start the CLI and exercise the SQLite run store on the minimum supported Node version.
- Eight cockpit browser E2E shards on GitHub-hosted `ubuntu-latest` each provision the `agent-browser` provider, build and start their own test environment, and run `npm run test:e2e -- --allow-skip --shard=N/8`. In merge groups the same command runs under `squeal ci record` after `sh .ai/scripts/test-env-up.sh` (§ Squeal shared results), with no change to the test command or exit code. Every shard rejects skipped or failed `TEST_E2E_STATUS` logs.

On merge groups and manual dispatches, the full Vitest suite runs once across the eight `.node-version` shards. Main pushes reuse eligible exact-SHA queue proof or run full CI as a fallback. PRs select tests as described above. There is no second full-suite floor matrix. The build/package job checks compatibility at the minimum version; it does not claim full Vitest coverage there once `.node-version` moves on. Its Node download keeps a bounded time and retries for stalled downloads (hearsay-tools/cezarion#1214), now inside the node-dist action (§ Transient setup failures). The Vitest sequencer keeps its measured weights, upper-quartile fallback for new files and complete test inventory. Individual test timeouts remain unchanged.

The [four-shard measurement](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/docs/benchmarks/vitest-four-shards.md) records the fixed-source
comparison, runner cost, failures and coverage investigation. Four workers per shard,
coverage settings, duration weights and all required gates remain unchanged. Manual
review context still recognizes exact skipped three-shard names from older native
base workflows. Exact-SHA queue-to-main proof requires the complete current eight-shard roster; old
three- and four-shard proof falls back to full verification.

Since hearsay-tools/cezarion#3292 the Vitest and browser suites run on eight shards each,
where four ran before. The setup of a shard (install, build, server start) does not shrink,
so a queue run gets shorter and its runner-minutes rise. `node .github/scripts/queue-metrics.cjs`
reports both. The pull request for that issue records the queue run time before and after.

The required check keeps its name, **Unit, build, E2E, and package**. It requires
typecheck, both unit groups and build/package on every change surface. Full-matrix changes also
require the plugin check, all eight Vitest shards and all eight cockpit browser shards. Pull requests
and merge groups require the complexity and clone gates. Packaged CLI E2E and
cockpit browser E2E stay separate named checks. The aggregate and snapshot jobs
remain on GitHub-hosted Ubuntu. Develop snapshot publishing still waits for this aggregate. Same-repository
PRs instead run `prepare-pr-snapshot` after verification, packing snapshot
archives without publishing credentials. `publish-pr-snapshot.yml` listens for
completed CI, validates the current open PR head, authoritative run/attempt,
successful verification and preparation, and exact artifact identity. Its trusted
publisher validates package names, snapshot versions, configuration and sibling
pins, repacks validated files into canonical tarballs, then publishes with lifecycle scripts disabled from a clean
directory. Fork PRs cannot publish; no PR code executes with `NPM_TOKEN` or OIDC.
Missing `NPM_TOKEN` produces an explicit dry run. The publisher serializes each
PR's snapshots without cancelling an active publish and rechecks eligibility
after waiting.

Cockpit shards run on separate VMs, each owning its server, test-env descriptor and browser namespace. The browser sequencer uses measured durations in `.github/cockpit-test-durations.json` to select each slice; `fileParallelism: false` keeps tests sequential within each shard. The matrix uses `fail-fast: false` so a failure does not cancel evidence from the other shards. The aggregate waits on the entire matrix and requires its result to be `success` on merge groups, unproved `main` pushes and manual dispatches (pull requests accept `skipped`).

Local `npm run test:e2e:local` builds once and runs four duration-weighted shards
concurrently, with separate worktrees, app ports directories, descriptors,
and browser namespaces. It is the final local full-suite gate and retains lane logs
under `.ai/qa/local-runs/`. A skipped browser exits nonzero there, since it did not
verify the full suite. CI keeps eight separate serial shards on its matrix.
`npm run test:e2e` without arguments still runs the full sequential suite,
with the existing environment reuse. A missing browser exits 3 unless the caller
passes `--allow-skip` to permit exit 0. Agents iterate with
`squeal run browser <spec paths> --wait 60000`, never these commands
(AGENTS.md § Validation). Optional `--force` and
`--force-rebuild` go only to environment bootstrap; other arguments (including
`--shard=N/M`, spec paths and test-name filters) go to Vitest with quoting preserved.
A literal `--` ends wrapper option parsing. A filtered pass is selection-only
verification, not evidence that the complete browser gate passed.

Runs in the same checkout share one test environment. The wrapper and direct
Vitest/Squeal browser runs hold an exclusive lease through bootstrap, specs and
registry restoration. A direct Vitest run takes the lease when the test run starts
and releases it when that run ends, not when the process that hosts it exits. Another run, standalone bootstrap or shutdown waits up to
300 seconds, then fails without changing the active environment. `--force` does
not bypass a holder. Exited holders are reclaimed using PID and process-start
identity. A surviving build or clone child keeps its command group protected;
a changing or unreadable process list stays protected. The cached server runs
outside that group. On Windows, a named Job Object owns the command and its
children; closing it kills the mutators, while the cached app explicitly breaks
away. Recovery checks the named job before reclaiming its holder. Native Windows
CI verifies shell identity, arguments, overlap, crash cleanup and cache survival.
The disposable lease records
live in `.ai/qa/test-env-lease.sqlite`. Do not delete them while tests run.
Use the isolated local lanes above when parallel browser execution is needed.

The E2E bootstrap builds into the ignored `.ai/qa/build/cezar` mirror
(`.ai/scripts/build-e2e.sh`) and never writes `packages/cezar/dist` or
`packages/cezar/web/dist`, so a production `npm run build` and a browser run no
longer overwrite each other. Local E2E reuse still requires the `.cez-e2e-build`
marker emitted by the same Vite build as the cockpit bundle, which keeps the
browser suite's E2E-only scroll and idle seams present (hearsay-tools/cezarion#649).

The [sequential baseline](https://github.com/hearsay-tools/cezarion/actions/runs/34973823399/job/104396396906) took 13m16s: browser provision took about 6s, dependency install/build 15s, server startup 1s, and Vitest 764.16s (757.50s of tests across 43 files). The first four-shard CI run reduced the longest job to 6m22s; actual wall time depends on file balance and runner queueing.


The [first four-shard run](https://github.com/hearsay-tools/cezarion/actions/runs/34990192576) passed on commit `078ec9e0`:

| Shard | Files | Job wall time | Vitest time |
| --- | ---: | ---: | ---: |
| [1](https://github.com/hearsay-tools/cezarion/actions/runs/34990192576/job/104452542164) | 11 | 6m22s | 349.96s |
| [2](https://github.com/hearsay-tools/cezarion/actions/runs/34990192576/job/104452542189) | 11 | 2m49s | 142.23s |
| [3](https://github.com/hearsay-tools/cezarion/actions/runs/34990192576/job/104452542384) | 11 | 3m49s | 198.56s |
| [4](https://github.com/hearsay-tools/cezarion/actions/runs/34990192576/job/104452542407) | 10 | 2m41s | 132.75s |

Job wall time is GitHub's `startedAt` to `completedAt`, excluding queue time. The longest job fell 52% from the 13m16s sequential baseline; summed browser job time rose from 13m16s to 15m41s (18%). Each shard spent about 17–20s provisioning, building, and starting the server. Shard 1 contains both `github.e2e.ts` (164.24s) and `touch-targets.e2e.ts` (100.57s), so file imbalance limits the gain. These timings describe the initial file-hash split, before duration balancing. This is one successful CI comparison, not a repeated benchmark; a local comparison was abandoned after disposable-clone setup failures.

The balanced GitHub-hosted [run 34995104039](https://github.com/hearsay-tools/cezarion/actions/runs/34995104039) passed with browser job times of 3m51s, 3m45s, 4m00s and 3m45s. The subsequent [Blacksmith 4-vCPU run 35002322591](https://github.com/hearsay-tools/cezarion/actions/runs/35002322591) passed in 3m11s, 3m42s, 2m51s and 3m33s. The owner chose GitHub-hosted runners for browser shards because the 18-second reduction in the longest job did not justify the additional cost. These are single-run measurements with different Node versions and intervening test fixes, not a controlled hardware-only comparison. Duration balancing and the test fixes remain in place. Browser setup installs the exact `.node-version` release, so an older matching version in a runner image cannot silently replace it. The first Blacksmith attempt selected cached Node 24.13.0 instead of the GitHub run's 24.20.0 and failed on all four shards with socket errors; it is retained as a failed comparison, not timing evidence.

Browser sharding now reuses the unit sequencer's longest-first allocator with a separate duration manifest. It assigns each next file to the lightest shard, resolves ties deterministically, and gives new specs the upper-quartile known duration. The manifest never controls discovery, so removed specs are ignored and new specs remain included. The initial browser weights come from the successful run above and predict 203.48–204.95s of tests per shard, before setup; this is an allocation estimate, not a measured balanced CI result. The sequencer only overrides shard allocation, preserving Vitest's normal execution order for local full runs and within each shard.

`refresh-test-durations.yml` refreshes both manifests daily at 04:25 UTC. It reads
up to 100 recent successful `ci.yml` runs and takes the three newest measured
full eight-shard runs for each suite, from `main` pushes or `main` merge groups,
within 14 days. PR selections, skipped shards and exact-SHA proof reuse are not
samples. It reads passed per-file suite summaries, including skipped-test
annotations, and takes each current file's median available duration. Browser
keys are relative to `packages/web/e2e`; unit keys are repository-relative.
`_provenance.runs` records run IDs, commits and job IDs. A new file without a
measurement gets the measured upper quartile and appears in `estimatedFiles`.
Deleted files leave the manifest through the bounded batches below. Fewer than three measured runs leave that
suite's manifest unchanged and appear in the run summary.

The workflow opens one ready PR when the file inventory changes, or when any
median changes by at least **25% and 5 seconds**. Each manifest batch changes
at most 100 entries. It measures the actual Git patch and halves the batch until
the patch fits **40,000 bytes**, well below GitHub's omitted-patch boundary.
Inventory changes go first. Each batch records `baselineCommit`, `updatedFiles`,
its three source runs and `remainingChanges`; weights outside that batch retain
the baseline manifest's measurements. A later run proposes the next batch after
the current PR lands. An entry that cannot fit leaves that manifest unchanged
and appears in the summary. The initial unit backlog therefore converges through
normal reviewed PRs; this browser fix leaves the unit data unchanged.
An open refresh PR in the merge queue
stops the run, because that PR is landing. The run closes any other open refresh
PR that the App opened from this repository, deletes its branch and opens a new
one, so a PR that conflicts with `main` never blocks later refreshes. The
existing release App creates the PR so native PR CI runs. The run then waits up
to four minutes for CodeRabbit's check run on the head to complete (CodeRabbit
skips bot PRs), and for `.ai/skills/auto-merge/arm-check.mjs` to print `ARM`.
Then it arms auto-merge for that head (the merge queue squashes, so the command
passes no strategy flag) with a second token that needs the
App's **Contents: Read and write** grant
([release App setup](../publishing.md#release-app-setup)). Without that grant,
or when CodeRabbit is still reviewing or a thread is open, the run warns and the
PR waits for a human to queue it.
`change-surface.cjs` lists both manifests as infra-only: a PR that changes only
them skips the Vitest and browser shards. The sequencers balance shards with the
manifests and select no test by them, and `refresh-test-durations.test.cjs`
checks the committed manifests in the unconditional `Unit tests (scripts)` job.
A manual dispatch defaults to `dry_run: true`; branch dispatches and PR proofs
cannot publish. Use `gh workflow run refresh-test-durations.yml --ref <branch>`
for a read-only proof, and cite the run summary. Required checks never depend
on this maintenance workflow.
The Vitest sequencer assigns discovered tests to shards by measured duration using `.github/test-durations.json`. New files receive the upper-quartile known duration and are always included; deleted files are ignored. The manifest affects balancing and the per-file duration scaling below, never discovery. Refreshing its durations can improve balance as the suite changes. Ordinary `npm test` still runs every suite without sharding.

When a PR adds or splits a Vitest unit test file taking longer than about one
minute on CI, add or update its repository-relative path and measured duration
in milliseconds under `durationsMs` in `.github/test-durations.json`. Use the
passed per-file Vitest suite-summary line in the CI log, not an individual test
timing or total job duration; record the source run and commit in provenance.
For split files, measure each resulting file separately. Keep browser E2E weights
in their separate manifest. The paragraph above gives the
sequencer's balancing-only role and upper-quartile fallback for unlisted files.

The completed CI performance campaign is recorded in [the benchmark report](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/docs/benchmarks/ci-performance-156.md). Its temporary workflow and raw archives were removed after the measured improvements shipped.

No review model keys, commands, provider output artifacts, posting schema or PAT fallback remain. Issue intake keeps its independent model integration.

`Review preflight` requires trusted classification and applicable baseline, complexity and
clone checks, plus typecheck, workflow lint and citations. Typecheck reads local
source without building. The build/package job checks packaged test types after
the application build.

The classifier, complexity and clone jobs check out one commit. A full-depth
checkout fetches every branch and tag, about six times the size of `main`'s own
history, and took up to 5.4 minutes in queue runs. A merge group fetches only its
head, whose parent is the group base, so its gates read no other history. Pull
requests and dispatches then fetch the full history of the checked-out commit and
`main` (the classifier fetches the workflow commit), because their merge base can
be older. No gate fetches other branches or tags.

**PR Readiness** (`pr-readiness.yml`) syncs the project board and nothing else. Its one per-PR job reads the live PR, the required checks on its head and its review threads once, then decides the board status. In review needs a PR that is not a draft, every required check passing on the live head, zero unresolved review threads of any author, and no `pre-pr-review` label on the PR. An agent adds that label with `.github/scripts/pre-pr-review.cjs` while a pre-PR review round is open or has a finding scored 5 or more, and removes it when a round marks the PR clean; a push keeps the label until a round clears it. Outdated threads still count. Trusted discovery emits PR numbers before scheduling. Every trigger uses the same per-PR job lock, and every surviving job reads the live head after acquiring it. Discovery selects only the event's bounded PR targets, with independent jobs and budgets. Readiness never changes draft state (hearsay-tools/cezarion#3288): agents open PRs ready, and a human's draft stays a draft. The job makes no repository write. Under the lock it syncs the PR and closing-linked issue cards: In review when the PR is ready and its live head is verified, In progress otherwise, a draft included. The board sync has its own 15-second budget. When the core quota of the token that serves the reads is under 800 calls (`checkFloor` in `.github/scripts/api-budget.cjs`), the job skips the board sync and its remaining reads, logs why, and a later event catches up. Discovery and the per-PR job each end with one `GitHub API calls: N (core remaining R)` line per token (`GITHUB_TOKEN`, the release App read token, the board token), also when the job fails. Done cards remain protected. A new head whose checks have not passed moves the cards to In progress. Human ready/draft events request the same reevaluation. On the next trigger, a reopened thread moves a same-repository PR's cards back to In progress. GitHub Actions has no review-thread event for manual reopening or resolution; dispatch **PR Readiness** with `pr_number` after either change. Fork PRs get no board sync. Reads use a release App installation token, so they spend the App's API budget instead of the repository's `GITHUB_TOKEN` budget. The token asks for read permissions only. Without `RELEASE_APP_CLIENT_ID`, or when the App lacks one of these permissions, the token step fails quietly and reads use `GITHUB_TOKEN`. Queue admission reads the review threads itself, in addition to its native proof, rules and membership checks. Queue suites always run on full-matrix entries. Exact-push reuse keeps its existing proof and snapshot publication rules.

Bot-authored `release/v*` version-bump PRs skip Vitest and cockpit browser E2E only when all of these hold: PR author is `github-actions[bot]` or the exact bot configured in `RELEASE_APP_BOT_LOGIN`, head is `release/v*`, the live file list matches the release-finalization allowlist (`packages/*/package.json`, `pnpm-lock.yaml`), the event head SHA still matches the live PR head, the file-list fetch succeeded in full, and base→head manifests differ only by one shared old→new semver pair (optional caret; same keys/structure — no added scripts, deps, or arbitrary retargets), and the pnpm lockfile stays byte-identical except matching local workspace specifiers (including its pnpm package-manager document).

 The shared check lives in `.github/scripts/release-bump-pr.cjs` (loaded from the trusted base checkout) and feeds CI `classify-pr`. The required CI aggregate still runs `typecheck`, `unit-tests` and `build-and-package` and accepts `skipped` for Vitest/cockpit only on that verified shape. A human-authored `release/v*` PR still runs the full matrix.

Release finalization creates bump PRs with a repository-scoped GitHub App token,
which emits native `pull_request` CI. It waits for that run and never
starts a competing dispatch. The App client only creates the PR; verification
keeps read-only permissions and the required aggregate name stays unchanged.
CI and review recognize the configured `RELEASE_APP_BOT_LOGIN`
as well as legacy `github-actions[bot]` bumps, with the same file and version
checks. See [release App setup](../publishing.md#release-app-setup).

### Per-file duration limits

`.github/scripts/vitest-file-duration.mjs` owns the limits and warning threshold. Each Vitest shard step sets
`VITEST_FILE_DURATION_CAP=1`, so `vitest.config.ts` adds the reporter.

| Limit | Constant | Runs in | A file at or over it |
|---|---|---|---|
| Hard, 60,000 ms | `FILE_DURATION_LIMIT_MS` | Every Vitest shard run | Fails the shard |
| Warning, 48,000 ms (80% of the hard cap) | `FILE_DURATION_WARNING_MS` | Every Vitest shard run | Warns without failing; the PR soft limit takes precedence |
| Soft, 45,000 ms | `FILE_DURATION_SOFT_LIMIT_MS` | The selected PR run only | Fails the shard when the PR changes the test file itself; any other file gets a warning |

- The reporter compares each file's time after it divides that time by the shard's
  slowdown. The slowdown is the median of measured time / `durationsMs` weight in
  `.github/test-durations.json`, over the files of the shard run that have a weight.
  With fewer than 10 such files the slowdown is 1. It is clamped to 1–3, so a fast VM
  never makes a limit stricter and a broken VM cannot pass every file.
- The PR run learns the changed paths from `scripts/test-changed.mjs --ci`, which
  writes them to the file named by `VITEST_CHANGED_FILES`. Without that variable the
  soft limit is off, but the 80% warning still applies. A file receives only one
  duration annotation: the hard failure, PR soft-limit result, or 80% warning.
- Each failed file gets an `::error` annotation and each warning a `::warning`
  annotation, with the file path. The check summary therefore names the file. The
  failed step's log, and the job summary, carry the cap block:

  ```
  Vitest file duration cap failed:
  <path>: <ms> ms (<scaled> ms at shard slowdown x<f>); hard limit 60000 ms (FILE_DURATION_LIMIT_MS in .github/scripts/vitest-file-duration.mjs)
  ```

  `failure-diagnostics.cjs` reads each cap line as one cause per file and limit.
- The reporter also fails a file that the run planned but that never reported a result.
  Vitest's `Worker exited unexpectedly` error names neither the file nor the worker's exit
  code and signal; the reporter reads the exit from Node's `child_process` diagnostics
  channel. Vitest stops its own workers with `kill()`, so it skips those. The log, an
  `::error` annotation per file and the job summary carry the block:

  ```
  Vitest test files that did not finish:
  <path>: did not finish; the run ended before the file reported a result
  Vitest worker <pid> exited unexpectedly: exit code <code>, signal <signal>
  ```

  `SIGKILL` is a kill from outside the worker, such as the kernel's out-of-memory killer.
  `SIGABRT` after `JavaScript heap out of memory` in the log is the V8 heap limit.
  `SIGSEGV` is a crash in native code.
- A file near a limit is split or made faster. Do not raise a limit for one file.

### Pinned actions

Workflows pin each action to a full commit SHA, most with the release tag in a comment
(`uses: owner/action@<commit> # v<version>`). Dependabot (`.github/dependabot.yml`) checks
these actions weekly and opens one pull request that moves every outdated pin, and its
version comment, to a newer release. Squeal's beta pin uses a `squeal--v<version>` tag,
not a plain `v<version>` tag. Check it by hand (§ Squeal shared results).

### Node setup without GitHub API calls

`actions/setup-node` reads the `actions/node-versions` manifest through the GitHub API with
`GITHUB_TOKEN` (two core calls) whenever the requested version is not already in the runner
tool cache, and always for `lts/*` or `check-latest`. Hosted images cache only some Node 22
and 24 patches, so every job used to spend the repository's shared hourly API quota, and
`lts/*` jobs failed outright once it ran out.

The local `.github/actions/node-dist` action now runs before each `setup-node` step. It
downloads the exact release from nodejs.org, checks its SHA-256 against the release's
`SHASUMS256.txt` and unpacks it into the tool-cache layout `setup-node` looks up
(`<RUNNER_TOOL_CACHE>/node/<version>/<arch>` plus `<arch>.complete`). `setup-node` then
logs `Found in cache` and makes no network call for Node itself. Each `setup-node` step also
sets `token: ''`, so a lookup miss falls back to an unauthenticated manifest read or to
nodejs.org instead of spending the repository's quota. The action takes only exact versions:
`node-version: '24.21.0'` or `node-version-file: .node-version`. It is not cached with
`actions/cache`, so every run verifies the nodejs.org archive against `SHASUMS256.txt`
rather than trusting a cached binary.

Jobs that check out a ref that can predate the action (a rollback release candidate or the
LXC canary) first check out the action from the workflow's own
commit into `node-dist-tooling`, install Node, and then check out their ref.

Other jobs that check out a commit other than the workflow's own (the merge-group base in the
complexity and clone gates, a PR merge ref, a nightly or release candidate) keep their
checkout and run the action only under `if: hashFiles('.github/actions/node-dist/action.yml') != ''`.
When the tree lacks it, the step before this change runs instead, with its bounded retry in
the minimum-Node jobs, so a base-checkout gate never runs tooling from the queued head. A run
step that moves the workspace with `git checkout` or `git switch` counts as such a checkout. `setup-node-api-free.workflow.test.cjs` enforces both
patterns.

The only job that still follows `lts/*` is the `lts/*` leg of the release-candidate install
matrix (`release-candidate-tests.yml`, run by Nightly and Release). It keeps `check-latest`
and the token, because resolving `lts/*` needs the manifest. When it shows a newer LTS line
than `.node-version`, the maintainer who bumps `.node-version` moves the Vitest and browser
shards and the other `.node-version` jobs with it.

### Transient setup failures

A network or registry fault in a setup step used to fail or hang a job before any test ran,
and only a manual rerun cleared it (hearsay-tools/squawk#4735). `ci.yml` bounds and retries
these steps:

| Step | First attempt | Retry |
| --- | --- | --- |
| `Set up pnpm` | 2 min, `continue-on-error` | `Retry pnpm setup`, 2 min |
| `Set up Node.js` with a `cache` (it runs `pnpm store path`) | 3 min, `continue-on-error` | `Retry Node.js setup`, 3 min |
| `Install pnpm dependencies` | `timeout 4m`, in the step | A second `timeout 4m` attempt after 10 s, in the same step; the step has 10 min |
| `Install Node.js from nodejs.org` (node-dist) | 45 s per file | 2 more attempts after 5 s and 10 s, 5 min at most for both files |

The retry step runs only when the first attempt's `outcome` is not `success`, and it has no
`continue-on-error`, so a second failure fails the job. A green install takes at most about
2 min, so a 4-min attempt fails only on a hang. `full-suite.yml` runs the same install body.
`.ai/scripts/test-env-up.sh` retries the agent-browser download on every error,
refused connections included. No step caches a toolchain or binary (§ Node setup without
GitHub API calls). `.github/scripts/ci.workflow.test.cjs` checks each pair and the install body.

### Gate script parsers

<a id="gate-script-parsers"></a>

Any gate or verification script reading a standard format — Markdown, YAML, HTML, or JSONC — must
parse it with a parser library, never line-by-line regular expressions. Line-by-line regex scanners
miss grammar rules such as fenced code blocks, escapes, comments, and multiline constructs, which
causes repeated edge-case rework (hearsay-tools/squawk#5179).

Use the parser libraries already installed in root `package.json` `devDependencies`:

- **Markdown:** `mdast-util-from-markdown` with `micromark-extension-gfm`, `mdast-util-gfm`, and
  `mdast-util-to-string` (plus `github-slugger` for heading anchors and
  `decode-named-character-reference` for HTML character references), as used in
  [`.github/scripts/check-markdown-links.cjs`](../../.github/scripts/check-markdown-links.cjs).
- **YAML:** `yaml` (used across workflow and gate tests under `.github/scripts/` and `scripts/`).
- **JavaScript / TypeScript:** `@babel/parser` (used in `.github/scripts/check-citations.cjs`,
  `.github/scripts/check-clones.cjs`, `.github/scripts/mutants-functions.cjs`, and
  `scripts/move-member.mjs`).
- **HTML and JSONC:** No dedicated HTML or JSONC parser package is installed in root `package.json`
  `devDependencies`. Add a parser library when a gate script needs to parse those formats instead of
  writing line-by-line regular expressions.

When a CI gate runs in a job without `pnpm install` (such as `.ai/skills/auto-merge/check.mjs`
reading `.ai/sdlc/overlay.yaml`), either install dependencies in that job or guard the narrow
dependency-free reader with a unit test that compares its output against the real parser (as
`.github/scripts/auto-merge-gates.test.cjs` does with `yaml`).

### Checking issue citations

The build/package job's `Check issue citations` step runs
`.github/scripts/check-citations.cjs`. It fails a change that adds a bare `#N`
citation in a comment, a test title or Markdown prose, as
[AGENTS.md § Issue and PR citations](../../AGENTS.md#issue-and-pr-citations) says.
Run it before a PR, from the repository root:

```bash
node .github/scripts/check-citations.cjs               # HEAD against its merge-base with origin/main
node .github/scripts/check-citations.cjs --base <ref>  # against another base
```

It reads commits only. It prints the range it read with its commit count, warns on
stderr about uncommitted or untracked files it would read, and notes an empty range.
The warning and the note never change the exit code. After work is integrated on
`main`, `--base origin/main` gives an empty range: pass `--base <phase start SHA>`.
`check-clones.cjs` prints the same lines, and warns only when
`--head` is `HEAD`, the default. `npm run prepr` shows this output only on a failure,
so commit before it runs.

Each failure names the file, the line and the qualified forms to use. The check
counts each number's bare citations in the changed files before and after the
change, so rewording or moving a legacy citation passes. It never reads string
literals, code, JSX text, backtick spans, a `#` joined to a word or path,
test-data directories, or a file the change adds with a historical source note. A change that removes an archive's source note
fails every bare citation left in it. On a PR, the step checks the merge commit
against its first parent (`--base HEAD^1`). A push to `main` skips the step,
because every change reaches `main` through a PR that the step already checked.

### Checking function complexity

The complexity gate stops long functions from growing (hearsay-tools/cezarion#1800) and does not
change behavior at shipped defaults.

**Function complexity.** The `complexity-gate` job runs
`.ai/skills/check-code-quality/scripts/complexity-gate.mjs` on the functions a pull request
changes. It fails when a changed function has classic complexity above 20 and is new or more
complex than at the merge base. A pull request can lower a function's complexity, and it never
fails because a function it does not touch is long. A changed function that is lowered but stays
over 20 passes; the job and the pre-PR check (`check-code-quality`), which runs the same script,
list it as a notice. A moved or renamed function is compared with
the function it came from: first one with an identical body, then the one same-named function that
shares the most of its body lines, at least half of them. A function with an identical body and equal
complexity may
also come from a function whose same-named successor in the old place the change rewrote to at or
under 20, such as a delegator that now calls the moved body; a successor still over 20 keeps its
origin, so the copy is new. A copy of a long function is still new, and
so is a function that only shares a name with a removed one or has two equally close origins. When
one file holds several same-named functions that the gate cannot tell apart by their place, a changed one
is compared with the one closest by body, or with the least complex when none is closest, so an unclear
origin never hides growth. The job runs the workflow commit's own scripts and reads the pull
request head from Git objects, so no head code runs and a pull request cannot change its own gate.
It uses `github.sha`, not the event's `base.sha`, which stays at the tip from when the PR opened.
`verify` requires it on every pull request and on every merge group.

A merge group runs the same gate on the combined commit, against the base SHA it will land on, so two
pull requests that each stay at or under 20 cannot add up to growth. The scripts come from the group's
base SHA, because `github.sha` there is the combined commit and holds the pull request's own copy. The
`baseline-growth` label is read live from the one pull request that the group's ref
(`refs/heads/gh-readonly-queue/main/pr-<N>-<sha>`) names. The merge count is 1, so each group holds one
pull request at build concurrency 1 or 2. Any other ref reads no label, so growth then fails. The job's name is in the queue proof roster (`REQUIRED_QUEUE_JOBS`).

A failure names each function, both complexity values and the function's decision points at the
head. Reproduce a run from the repository root:

```bash
node .ai/skills/check-code-quality/scripts/complexity-gate.mjs --base origin/main --head HEAD
```

For an owner-approved increase, the owner adds the `baseline-growth` label. `.github/workflows/rerun-label-gates.yml` then re-runs the failed jobs automatically (waiting first if CI is still running); if it does not, re-run the failed `complexity-gate` job manually. An agent never adds the label. Auto-merge has no complexity check of its own.
CRAP is not part of this gate; CI reports it without failing (§ CRAP report for changed functions).

A PR that edits `ci.yml` does not run its own definition (see § Proving a `ci.yml` change). A bare
`workflow_dispatch` runs `complexity-gate` on the dispatched branch against `main`, so the
dispatch proves the job too.

### PR label gates

<a id="pr-label-gates"></a>

The `pr-label-gates` job (`Check baseline growth and test budget`) runs `Reject baseline growth` and `Check auto-merge qualification` on pull requests and dispatched release PRs, separate from `classify-pr` so re-running a label gate does not re-run the eight Vitest shards. Both steps run the trusted base branch's scripts (`.github/scripts/baseline-growth.cjs`, `.github/scripts/auto-merge-check.cjs`, `.ai/skills/auto-merge/check.mjs`, and `.ai/sdlc/`), evaluate standard auto-merge policy rules with a pinned checkout of `apptension/apptension-sdlc`'s `sdlc-tools pr auto-merge check --policy-only`, and read the head from Git objects, so no head code runs and a pull request cannot change its own gate. For pull requests carrying the `auto-merge` label, the qualification step prints the `check.mjs` result (including `Merge danger & rollback` tier checks under `ceiling: extends`) and fails with `check.mjs`'s reasons on anything other than `QUALIFIES` (pull requests without `auto-merge` skip that step). `preflight` and `verify` require `pr-label-gates` on pull requests. The body, title, and labels are read live. Adding `baseline-growth`, adding or removing `auto-merge`, or editing the title of an open `auto-merge` pull request triggers `.github/workflows/rerun-label-gates.yml`, which re-runs the failed jobs (or the `pr-label-gates` job for `auto-merge` label and title changes) on the PR head's latest native CI run automatically (waiting up to 20 minutes if that run is still in progress). Editing the PR body alone does not trigger a rerun: after editing `## Merge danger & rollback` without adding a label, re-run the failed `pr-label-gates` job manually.

There is no per-PR test-line budget; test quality and duplicate coverage are checked in [CODE_REVIEW.md § Test evidence](../../CODE_REVIEW.md#checklist) using the non-blocking `### New tests` note in the PR template.

### Vitest coverage artifact

Eligible pull request runs and manual dispatches collect V8 coverage in the eight required
`Vitest shard N/8` jobs (hearsay-tools/cezarion#1958). Each shard runs its tests once, with
`--coverage.enabled`; there is no separate coverage test matrix. Main pushes and merge groups
keep the command without coverage. Docs-only, infra-only, verified queue-proof and bump-PR
runs keep their existing skips.

The optional `Merge Vitest coverage` job uploads `vitest-coverage-<head SHA>`, holding
`coverage-final.json` (Istanbul, paths relative to the repository root, test files included)
and `provenance.json` (tested ref, head and base SHA, run ID and attempt), kept 14 days.
The `crap-report` job reads it (§ CRAP report for changed functions). No local step
measures coverage before a merge.

Test failures, unhandled errors, coverage startup failures and worker failures still fail the
required shard. The coverage-only reporter catches errors from report conversion and writing
on GitHub Actions, emits a warning and removes an incomplete report. It never resets a test
exit code or reruns tests. Local coverage failures remain fatal. Upload and merge steps use
`continue-on-error`; missing reports produce warning annotations and job-summary lines.
The merge job stays outside `verify.needs` and the merge-queue roster.

Coverage now adds time to the required test jobs. PR and dispatch shards have a 25-minute
hang bound, matching the former separate coverage jobs; main has a 20-minute bound, and
merge groups have 40 minutes for a rerun (§ Rerun of a failed queue shard). Removing the duplicate matrix saves three dependency installs, server builds
and test executions. It does not promise a shorter time to the required test verdict.

`.github/scripts/ci-coverage.workflow.test.cjs` pins the event selection, single test run,
optional publication and artifact shape. `.github/scripts/vitest-coverage-tests.test.cjs`
checks real Vitest exit codes when report generation or writing fails, with passing and
failing tests. Coverage remains opt-in locally and keeps test files in the report.
Like any `ci.yml` edit, prove the final workflow with a dispatch (§ Proving a `ci.yml` change).

### CRAP report for changed functions

CRAP combines complexity with missing coverage: complexity² × (1 − coverage)³ + complexity.
It needs a coverage run, so it is not a local pre-PR step (hearsay-tools/squawk#3702). CI
computes it where coverage already exists, and it never fails a check.

**On the pull request.** The optional `Report CRAP for changed functions` job (`crap-report`)
runs after `Merge Vitest coverage` on PR runs and bare dispatches. Like `complexity-gate`, it
runs code from the workflow commit and reads the tested commit as Git data. It scores each
function the change touches with `.ai/skills/check-code-quality/scripts/crap-report.mjs`
against `vitest-coverage-<head SHA>`. The job summary lists each function with its complexity,
coverage and CRAP; a function over 30 gets a warning annotation. Equality passes. The job
uploads `crap-report-<head SHA>`, kept 14 days. Every step continues on error, and the job stays
outside `verify.needs` and the merge-queue roster, so it cannot fail the required check.

**The coverage source.** The tested commit is the one the shards ran (`pr-test-input`). A PR
run can select a subset of the unit tests (`scripts/test-changed.mjs`). That subset holds the
tests that import the changed files, so it holds every in-process test that can run a changed
function, and a changed function's score matches a full run. A function in a file that the
coverage report lacks, or that `coverage.exclude` in `squeal.config.json` lists (code that only
a child process runs), shows `no coverage data` or `excluded` and gets no score. A function
whose file is in the report but never ran counts as 0% covered.

**After the merge.** `.github/workflows/crap-follow-up.yml` runs on each push to `main`. It finds
the merged pull request, reads the `crap-report-<head SHA>` artifact of that head's newest CI
run, and adds each function over 30 to the open issue labelled `crap-follow-up`, which it opens
when none is open. Each function is one checklist line, keyed by file and scope (the function and the functions around it): a later
merge that changes a listed function replaces its line. An anonymous function in the scope is
named `anonymous`, without its position, and siblings under one parent that share a name get an
ordinal (`anonymous#1`, `run#2`), so a moved line keeps the key and siblings keep their own. A pull request can merge before its report is uploaded:
while that head's CI run is unfinished, the workflow looks again every 30 seconds for up to 20
minutes. A pull request without a report (no Vitest run, the report job failed, or the run still
unfinished after the wait) files nothing, and the job summary says why and how to replay it. The workflow
runs trusted `main` code and holds the issue write behind one concurrency group. A
`workflow_dispatch` with `pr_number` replays one merged pull request; `dry_run` (the default)
prints the issue body without writing it.

To reproduce a report locally from a downloaded coverage artifact, run
`node .ai/skills/check-code-quality/scripts/crap-report.mjs --base origin/main --head HEAD --coverage <path/to/coverage-final.json>`
(see `.ai/skills/check-code-quality/SKILL.md`).
`.github/scripts/ci-coverage.workflow.test.cjs` pins the job, and
`.github/scripts/crap-follow-up.test.cjs` pins the filing and the workflow's trust.

### Squeal shared results

`squeal-export` and `squeal-ref-check` are normal, non-required shared-results jobs. They
are not trials.

Merge groups publish their Vitest, cockpit browser E2E and node:test results for Squeal,
so a new worktree at a main commit can import those passes instead of running the same test
files again (hearsay-tools/squeal spec 018, D8, D9, D13, D17 and, for node:test, D22 to
D29).

- Every job that runs Squeal sets it up with Squeal's GitHub Action after its Node setup:
  `uses: hearsay-tools/squeal/ci@<commit> # v<version>`, pinned to a full commit SHA like
  every other action, with the release version in the comment. The action puts `squeal` on the
  `PATH` and runs it with that Node. It never fails the job: when Squeal cannot run, it
  warns, `squeal ci record` runs the command alone with its exit code, and `squeal ci export`
  and `squeal ci publish` warn and exit 0. Only a usage error fails the step
  (hearsay-tools/squeal spec 018 D20).
- In a merge group, each `Vitest shard N/8` job runs its unchanged `npm test` command under
  `squeal ci record --out "$RUNNER_TEMP/squeal-parts" --`. The command's output and exit code
  are the shard's own. The part files upload as `squeal-parts-shard-N`, kept 3 days. When
  Squeal cannot run, the shard runs the plain command with a warning and uploads no parts.
  Other events run the command exactly as before.
- In a merge group, each `Cockpit browser E2E shard N/8` job boots its test environment
  with `sh .ai/scripts/test-env-up.sh` before recording so `pnpm install`, `build-e2e.sh`,
  and the detached server stay outside the recorder and `node_modules` is present when
  Squeal instruments Vitest. It then runs `npm run test:e2e -- --allow-skip --shard=N/8`
  under `squeal ci record --out "$RUNNER_TEMP/squeal-parts-browser" --`. The command's
  output, exit code and `require-e2e-passed.cjs` gate stay unchanged. The part files upload
  as `squeal-parts-browser-shard-N`, kept 3 days. When Squeal cannot run, the shard runs
  the plain command with a warning and uploads no parts. Other events run the command
  without Squeal. Chrome's binary version is not in Squeal's key (accepted in
  hearsay-tools/squawk#3980).
- In a merge group, the `Record node:test for Squeal` job (`squeal-node-test`) runs the
  package and script unit suites once more, on the `.node-version` developers use, each
  under `squeal ci record --out "$RUNNER_TEMP/squeal-parts-node-test/<suite>" --`. Each
  command is its package script's command with Squeal's node:test reporter added beside the
  default one: `--test-reporter=spec --test-reporter-destination=stdout
  --test-reporter="$SQUEAL_NODE_TEST_REPORTER" --test-reporter-destination=stderr`. Squeal's
  action sets `SQUEAL_NODE_TEST_REPORTER`, also when Squeal cannot run; the reporter then
  writes nothing. The flags before `--test` must stay equal to the `nodeTest` entries'
  `argv` in `squeal.config.json`, and neither this job nor the export job sets
  `NODE_OPTIONS`: `squeal ci export` leaves out a suite whose Node, flags or `NODE_OPTIONS`
  differ (spec 018 D26). The parts upload as `squeal-parts-node-test`, kept 3 days, also
  when tests failed (the export leaves out failed files). The `unit-tests` job on Node
  24.21.0 stays as it is; this job is not in the merge-queue roster, and `verify` waits for
  it only through `squeal-export`, which `verify` does not wait for.
- A shard that reruns after a failed first run (§ Rerun of a failed queue shard) records
  the rerun into `$RUNNER_TEMP/squeal-parts-rerun` (Vitest) or
  `$RUNNER_TEMP/squeal-parts-browser-rerun` (browser), and only those parts upload. Each
  shard so has one complete part, which `squeal ci export` needs: it refuses two parts for
  one shard or one file.
- The `Export and publish Squeal shared results` job (`squeal-export`) runs after all eight
  Vitest shards pass in a merge group (waiting for `squeal-node-test` and `cockpit-browser`,
  without requiring either to pass). It checks out `merge_group.head_sha` with full history
  and no stored credentials, installs dependencies, downloads the Vitest shards' parts, the
  node:test parts when `squeal-node-test` uploaded them, and the browser parts when
  `cockpit-browser` passed (`squeal-parts-browser-shard-*`). It passes browser parts to
  `squeal ci export` only when all eight non-empty shard directories are present, and if an
  export with browser parts writes no file, warns and retries with Vitest and node:test
  alone so a failed, skipped or refused browser shard never blocks the Vitest export. An
  export that writes no file warns and exits 0; the `Check for the Squeal results file`
  step then sets `exists` to `false`, the publish is skipped and the job passes.
- After the export, when the export with all eight browser parts wrote the file (the
  `Export Squeal results` step output `browser=true`), the `Check browser specs in the
  Squeal export` step runs `.github/scripts/squeal-e2e-coverage.cjs`. It compares the
  export's `e2e` test files with `packages/web/e2e/*.e2e.ts` and names each spec the export
  left out, as an error annotation and in the step summary. `squeal ci export` leaves out a
  spec that read a repository path the clean export checkout lacks or holds with other
  content, and prints only the first few names. The step exits 0 and has
  `continue-on-error`, so the job stays green and the publish still runs
  (hearsay-tools/squawk#4768, hearsay-tools/squawk#5100). `.github/scripts/e2e-squeal-export-patterns.test.cjs`
  keeps the three known causes out of `packages/web/e2e`: a Vite fixture folder under
  `packages/web/`, a per-run Vite fixture name, and a served data folder derived from
  the clone's `.git`.
- The job's last step, `Publish Squeal results`, runs `squeal ci publish --keep 100` on the
  export file. That pushes `refs/squeal/<sha>` and deletes refs beyond the newest 100 main
  commits. `squeal-export` is the only job with `contents: write`. It also installs and runs
  the queued code, so the token never goes on disk and reaches only that last step, as a
  git extra header in its environment; no earlier step and no action gets it
  (`setup-node` runs with `token: ''`). One job saves a second runner boot, checkout, Node
  and Squeal setup and the artifact round-trip. The trade: dependency install scripts run
  in a job that holds a write token, though never in a step that sees it. A stricter split
  (a read-only export job that uploads the file, and a write job that runs no repository
  code and only publishes) is the alternative if that trade changes.
- The `Check the Squeal shared results ref` job (`squeal-ref-check`) runs only in the push
  run for `main`, with `contents: read`. It reads `refs/squeal/<sha>` for the pushed commit
  through the Git API, and while the ref is missing, reads it again every 15 seconds for up
  to 10 minutes, since the merge group publishes it beside the merge. A ref still missing
  then shows a warning annotation and a warning in the run summary; a present ref shows a
  one-line note. An unreadable ref warns at once. The job never fails, and it is outside
  `verify.needs`.
- `verify` (`Unit, build, E2E, and package`) does not need `squeal-export`, and the job is
  not in the merge-queue roster: a merge group's `main` moves without waiting for its
  export and publish, and their failure never blocks a merge. Before, `verify` waited for
  both Squeal jobs, which cost each green merge group 127 s at p50 and 151 s at p90 between
  the last test job and `verify` (2026-12-06 to 12-10, 259 groups; hearsay-tools/squeal
  spec 018 `research/ci-runner-savings.md` 2g). For the minute or two until the ref
  appears, a worktree that fast-forwards or rebases onto the new `main` imports the nearest
  older published ref, and its daemon looks again for the new one (`shared.lookAgain`,
  every 30 s for 10 min by default). With `shared.ref` in `squeal.config.json`, developers'
  Squeal daemons fetch the nearest published ref.
- The shards and the Squeal jobs read Node from `.node-version` (one exact version), so the
  published results carry the environment developers run. Recording assumes nothing changes
  the tests' input files while the command runs.

`.github/scripts/ci-squeal-results.workflow.test.cjs` pins the event selection, the
unchanged command and exit code, the action's pin and its place after Node in each job, the
export job's permissions and token handling, and its absence from `verify.needs` and the
required checks.
`.github/scripts/main-ci-escalation.test.cjs` pins the ref check.
The pin is `v0.2.0-beta.250` (tag `squeal--v0.2.0-beta.250`). Local Squeal versions with
different adapter versions cannot reuse those results. To move the pin, update the commit and
`# v<version>` comment on every `Set up Squeal` step in `ci.yml` and in the workflow test together.

### Squeal selection in shadow

On `pull_request`, the `Squeal selection in shadow` job (`squeal-select-shadow`) plans what
`squeal ci select` (hearsay-tools/squeal spec 018 D37) would run and compares it with what runs
today. It decides nothing: the Vitest shards keep the selection of § Selected PR tests, the
browser and node:test jobs keep running every file, no job needs this one, it is no required
check and no merge-queue roster entry, and every step but the checkout and the setup retries
continues on error.

- It checks out the commit `pr-test-input` resolves, the one the shards test, with full history
  and no blobs, installs dependencies and sets up Squeal's pinned action.
- `squeal ci select --base <PR base SHA>` plans every runner and project in one manifest with the
  shards' environment (`--target-node` from `.node-version`, `--target-platform linux`,
  `--target-arch x64`). It walks at most 50 first-parent commits back from the merge-base to the
  nearest main commit with a `refs/squeal/<sha>` export and keeps a test file only when that export
  holds a pass for it and none of its recorded inputs changed. A lockfile or toolchain change, no
  export, or a Squeal that cannot run makes the plan full.
- `node scripts/test-changed.mjs --ci --plan` makes the shards' selection for the same base, and
  `vitest list --filesOnly` lists every file of the five Vitest projects; the node:test files come
  from the `nodeTest` entries of `squeal.config.json`.
- `.github/scripts/squeal-select-shadow.cjs` writes the step summary: the plan's export, each
  project's selected, kept and discovered files, the unit files only test-changed or only the plan
  would run, and every discovered file or project the plan neither selects nor keeps. A full
  project counts every file discovered in it as selected. A plan Squeal could not make (full, no
  project list) is reported as a full run: its counts are the discovered files, with no time
  estimate. The plan,
  test-changed's selection, the file list and `comparison.json` upload as `squeal-select-shadow`,
  kept 14 days.
- A file test-changed selects and the plan does not, when test-changed did not run the full
  suite, and a discovered file the plan neither selects nor keeps are possible false skips:
  examine each.
- An export recorded by Squeal before 0.1.786 carries no test-file patterns, and its file list
  leaves out files that failed. From Squeal 0.1.792 a plan over such exports runs that project in
  full (`missing-test-patterns`) instead of narrowing from that list. Merge groups now record patterns.

`.github/scripts/ci-squeal-results.workflow.test.cjs` pins the event, the checkout, the planning
flags and which steps continue on error; `.github/scripts/squeal-select-shadow.test.cjs`
pins the comparison.

### LXC canary decision

The manual LXC admission canary remains a trial. Its decision date is **2026-11-21**.
It must answer: can disposable runner replacement and restart recovery succeed, and
can a full four-shard Vitest matrix pass before either owner-PR route is enabled?

The browser matrix passed in run 41864924993. The Vitest matrix in run 41861649090
had three passing shards and one failed assertion. Runner recovery remains unproven.
Open hearsay-tools/cezarion#2682 adds disabled owner-PR routing and keeps this manual
canary separate. Keep the canary and its LXC scripts until that recovery and workload
question is decided. This trial changes no required check or merge-queue behavior.

### Diagnostic dispatch

Manual dispatch remains diagnostic verification. When `pr_number` is supplied,
both classification jobs resolve the live PR before checkout: its head must match
`github.sha`, use a same-repository `release/v*` branch, target `main` or `develop`,
and be authored by one of those trusted bots. The classifier comes from the
API-reported base SHA. Only a complete manifest-only file list with valid version
stamps allows the bump skip; dispatch never takes the docs-only shortcut.
Missing input, API errors, or mismatches keep the full matrix.

Valid PR-aware dispatch verifies `refs/pull/<N>/merge`; rejected metadata or bare
dispatch verifies `github.sha`. Dispatch shares the PR-event concurrency group,
but its job checks **do not satisfy PR required checks**, even when green on the
right SHA. The legacy helper reports those results as `verified-only` with
`mergeEligible: false`. Use native PR CI to unblock merging; see
[version-bump CI recovery](../publishing.md#recovering-missing-version-bump-ci).

The worker-wait tests are split into three scenario suites with a shared fixture, so the longest indivisible suite no longer constrains shard balance. Case-preservation evidence, the refreshed duration weights and comparative benchmark results are in the [shard-balance report](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/docs/benchmarks/shard-balance.md).

The runner selection and three updated split-suite weights were measured together against the same application revision. Three successful matched pairs reduced median queue-inclusive CI verification workflow time from 208 to 178 seconds; weights alone did not improve the GitHub median. The [Blacksmith comparison](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/docs/benchmarks/blacksmith.md) retains all runs, cache conditions and failures. These manual-dispatch measurements exclude npm publication, which keeps its GitHub-hosted runner and existing gate.

The release workflow's verification job was also benchmarked on `blacksmith-4vcpu-ubuntu-2404`, with its existing commands and default Vitest worker policy. Two successful matched release-verification pairs reduced median queue-inclusive job time from 438 to 354.5 seconds; one failure on each provider is retained in the report. All CI and release verification and publishing jobs now run on GitHub-hosted runners.

### Proving a `ci.yml` change

A `pull_request` run on a PR that edits `ci.yml` runs the PR's own `ci.yml` definition on
the PR merge commit. To prove a `ci.yml` change against the full un-selected matrix or a
bare branch before merge, push the branch and run `gh workflow run ci.yml --ref <branch>`
without `-f pr_number`, which only bot release PRs take. The dispatched run uses the
branch's `ci.yml` on the pushed head, with the full matrix. It skips both publishing
jobs, so it publishes nothing: `publish-snapshot` runs only on a push to `main`, and
`prepare-pr-snapshot` only on `pull_request`. It also skips queue admission, which runs only in a merge group. The dispatched run does not satisfy the PR's required checks (see
§ Diagnostic dispatch), so cite its run ID in the PR's
Verification section. Run `38979957113` proved the new `Lint workflows` step of
hearsay-tools/cezarion#1199.

Dispatch again after each later edit to `ci.yml` or a workflow it calls. Cite
only a successful run whose head carries the final workflow files. From the
final pushed PR head, compare the cited run's workflow files with `HEAD`:

```bash
sha=$(gh run view <run-id> --repo hearsay-tools/squawk --json headSha --jq .headSha)
git diff --quiet "$sha" HEAD -- .github/workflows/ && echo current || echo stale
```

The lookup must succeed and the run's commit must be available locally; resolve
any lookup or Git error before using the result. `current` means the workflow
files match, not that the run passed or exercised the skipped jobs above.
`stale` requires a fresh dispatch and an updated citation. This directory-wide
comparison also treats edits to unrelated workflows as stale; later commits
that leave the workflow files unchanged do not invalidate the proof.

### Re-running a failed job

CI never requests a model review or resolves findings. A flaky verification failure uses **Re-run failed jobs**, which retains successful jobs and reruns every failed job with `verify`. A rerun keeps the workflow definition of its run. An open PR whose last CI run predates a workflow change on `main` needs a new run: push a new head or update the branch.

Under GitHub degradation, CI can fail in ways that Re-run failed jobs cannot fix. Before you change the PR, diagnose its native run:

```bash
node .github/scripts/ci-recovery.cjs --pr <number>
```

The script makes read-only `gh` calls from your host, so it works while Actions is degraded. It reads the PR head's latest native PR (`pull_request` or `pull_request_target`) CI run and prints the case and its recovery command. A close and reopen starts a new event, and `cancel-in-progress` cancels every run of the PR that is still pending. GitHub can deliver events late during an incident, so close and reopen only when the table says so:

| Case | Check that confirms it | Recovery |
| --- | --- | --- |
| No CI run exists on the live head | `gh run list --workflow ci.yml --event pull_request --limit 20 --json databaseId,headSha,createdAt,status,displayTitle`: no run for another PR was created after this PR's last update (`gh pr view <number> --json updatedAt`). GitHub is delivering events late | Wait. Do not close and reopen: that cancels the late run and leaves cancelled and failed checks beside the green run. Run the script again after another PR's run starts |
| No CI run exists on the live head, and GitHub delivers events | The same list shows a run for another PR created after this PR's last update, or no run for another PR in the 60 min since that update | The event was dropped. Close and reopen once: `gh pr close <number> && gh pr reopen <number>` |
| A run on the live head failed only with `PR changed; rerun CI for the current head/base`, `The pull request changed after this run started`, `PR head or base changed during the patch check` or `PR merge input moved` | The failed jobs' annotations. The event was delivered late, and the PR's head or base moved before the run started. It is not a code defect | A rerun replays the same event and fails the same way. When GitHub delivers events (the two rows above), close and reopen once, or push a new head. Merging `main` is not necessary. While events arrive late, wait for the newer event |
| A run on an older head failed | The run's `headSha` differs from `gh pr view <number> --json headRefOid` | That run does not decide this PR. Diagnose the live head |
| A flaky job failed | The failing job's log | `gh run rerun <run-id> --failed` (Re-run failed jobs) |
| A needed job ended `abandoned` | A gate job's error names a job that `was never created (abandoned)`, or a completed run has no `Review preflight` or `Unit, build, E2E, and package` job | A full rerun, without `--failed`: `gh run rerun <run-id>`. If that attempt fails the same way, push a new head |
| `startup_failure` with 0 jobs | No GitHub API returns the cause: the run has no job and no check run, and `gh run view` says only "workflow file issue". Read the Annotations on the run page: `curl -sL https://github.com/hearsay-tools/squawk/actions/runs/<run-id> \| sed -n '/aria-label="Annotations"/,/Show more/p' \| sed 's/<[^>]*>//g'`. `node .github/scripts/ci-recovery.cjs --pr <number>` quotes it for CI. Other PRs failing at the same time show only that the cause is shared, not that it is a GitHub outage | An Actions policy message (for example "GitHub restricts `pull_request_target`" or a `pull_request_target` brownout): only a repository or organization admin can allow the trigger in the Actions policy. Ask the owner. Do not close and reopen, push or wait: every run fails the same way. Any other annotation: fix what it names; otherwise `gh pr close <number> && gh pr reopen <number>` once |
| A job queued for more than 15 minutes; the run may be marked failed and "cannot be retried" | `gh api repos/hearsay-tools/squawk/actions/runs/<run-id>/attempts/<n>/jobs`: a job still `queued` 15 minutes after its `created_at`. A job normally starts within seconds | `gh pr close <number> && gh pr reopen <number>`: the reopened event starts a fresh native run on the same head. Push a new head only if that run also stays queued. Do not push an empty commit |

A diagnostic dispatch is not a recovery: it does not produce the native required check.

### Board sync and the review signal

`pr-readiness.yml` uses default-branch code and no PR checkout. Its only secret is the optional release App key for the read and board tokens (see readiness under [CI verification](#ci-verification)), and it has no write permission on the repository. It reacts to native CI completion, completion of **Review signal** (`review-signal.yml`), and the pull-request events the board follows (opened, reopened, synchronize, ready for review, converted to draft, and labeled/unlabeled for the `pre-pr-review` label; discovery skips every other label). Review/comment events run that no-permission, no-checkout signal in PR merge-ref context. The signal debounces per PR (hearsay-tools/squawk#3453): its job has a per-PR concurrency group that cancels an earlier run and settles for 30 s, so a burst of review comments ends in one completed run; a cancelled or skipped signal run wakes nothing only when a newer signal run names the same PR, and a lone one still wakes the board sync. The trusted consumer validates official workflow identity, native event and same-repository signal association. The association selects a stable PR number; the per-PR job reads the exact live PR head. Signal success, artifacts and comment bodies grant no authority. Missing signal associations fail closed; use manual recovery.

Independent automatic discovery uses official PR associations from the verified native CI run, or the validated review signal PR number. CI run or signal merge SHAs never filter the live PR head. Old associated events still wake their PR and read its live head. At most four association rows are accepted per event; duplicates are removed. Missing/malformed CI associations and target overflow fail closed with explicit `pr_number` dispatch recovery. Trusted discovery emits only these eligible PR numbers in its matrix. Unrelated PRs receive no work. This bounds target work per event, not the repository-wide hourly token budget; four-way parallelism only bounds concurrency. Each job has its own 120-second deadline and PR-number concurrency lock, with at most four jobs running and fail-fast disabled. The admitted event is a wake hint. Only the trusted PR number enters the queue; each job reads the live head at its lock head. Manual dispatch scopes its requested PR. Fork PRs receive no board sync, including from this dispatch.

GitHub can coalesce pending jobs for one PR; each surviving job reads live evidence. A and B have independent event discovery and separate PR locks; neither discovery job shares a cross-PR pending slot. Manual `pr_number` dispatch recovers dropped or eventless changes. Delivery and scheduling still depend on GitHub, so this is not a lossless-delivery claim. GitHub Actions has no review-thread event for manual reopening or resolution, so neither change triggers readiness or the review signal. After either manual change, dispatch **PR Readiness** with `pr_number` to refresh the board.

**Validation limit:** `pr-readiness.yml` runs from `main`'s definition until merge (`pull_request_target` and `workflow_run`). Local fixtures do not prove live postmerge GitHub events or queue semantics.

### Stable release recovery

New GitHub Releases include a commit changelog from the highest preceding stable
ancestor tag to the published source commit, alongside package versions and the
install command. The first release covers all reachable history; oversized lists
show an omitted count and a full-history link. Notes record
the comparison range and are regenerated against it on retry; matching releases
are reused without appending notes or overwriting edits. Legacy metadata-only
releases remain reusable. See [release changelog](../publishing.md#release-changelog).

Stable releases keep the explicitly selected bump. When npm rejects publication,
`scripts/release.mjs` accepts an existing version only if its registry `gitHead`
matches the checkout commit. Missing or different source metadata stops the run
before GitHub finalization. Same-source retries can finish a partially published
set; a new source must wait for the original bump PR to merge before the next bump.
The workflow never overwrites an existing branch or tag. See
[release recovery](../publishing.md#retrying-an-interrupted-release) for the
organization/repository PR permission settings and historical recovery steps.

### Release and Nightly failure reporting

`report-workflow-failure.yml` listens for completed Release and Nightly failures, and for CI runs from pushes to `main` ([main CI repair](main-ci-repair.md)), and files `area-ci` issues with failed-job/step metadata and bounded sanitized diagnostics. It reads the exact failed attempt, so a later retry does not erase the original failure. A job stopped at its `timeout-minutes` is reported as a timeout: Actions records it as `cancelled`, so the listener reads cancelled runs and checks each cancelled job's check-run annotation. Success, cancellation by a person or a concurrency group, intentional skips, and unrelated workflows do not create reports. In a cancelled run, a failed job that starts after the cancellation, such as the `always()` verification gate, does not create a report either. A `Require every …` gate job reports only when no other job of the attempt failed, and a `Release refused:`, `Staging refused:` or `Promotion refused:` error in the dispatched Release workflow files nothing. Verification, publishing, finalization, and setup remain distinct in occurrence context. `main-ci-escalation.yml` closes a `main-ci-failure` summary once a later main CI push run passed, and mentions the repository's admins once on a summary still open after 60 minutes.

A recognized test and its error diagnostic can match across both workflows. Existing open reports receive deduplicated occurrence comments; failures recurring after closure create linked issues. A shared queued concurrency group serializes all issue writes, and durable issue/comment markers support retry after partial API writes. Missing logs still produce metadata reports; reporter failures surface in its own Actions job and summary without changing or retrying the source workflow.

The listener executes trusted default-branch code with Actions-read, checks-read, contents-read, and issue-write permissions. It does not use publishing credentials or depend on issue-intake being triggered. See [failure reporting](../failure-reporting.md) for matching examples, redaction, limits, marker maintenance, and manual recovery. The daily cross-CI sweep described below reuses these reporting conventions.

**Validation limit:** GitHub activates this completion listener only after merge to the default branch. Local fixtures execute the reporting helper and workflow entrypoint, including the original Release incident, Nightly failures, deduplication, partial writes, and concurrent queued deliveries. Observe the first genuine eligible failure after merge and confirm its report; do not deliberately break or rerun a publishing workflow for this check.


### Recurring CI failure sweeps

`sweep-ci-failures.yml` runs daily at 04:23 UTC and supports bounded manual replays
on the default branch. It scans all workflow runs created in a 14-day window,
including historical failed attempts hidden by later successes. Conservative
thresholds require unrelated change contexts; passing retries indicate possible
flakiness, never proof. Reports share the immediate reporter's writer, markers
and queued concurrency group, and reconcile matching remediation issues.

The sweep bounds API calls, logs, writes and runtime. Incomplete coverage fails
visibly and uploads a safe coverage/replay artifact. Overlapping scans rebuild
from GitHub and durable issue markers; missing state does not block startup.
See [failure reporting](../failure-reporting.md#daily-sweep-across-ci-workflows)
for exact thresholds, creation-window limitations, permissions, retention,
positive/negative examples and manual recovery.

Node-side browser-test API requests send `Connection: close`. The synchronous agent-browser commands can block the test process long enough for a fixture server to expire an idle connection before Node handles its close event. CI diagnostics captured reused sockets after 6–23 seconds without an event-loop tick, followed by `UND_ERR_SOCKET`. Fresh connections avoid that stale pool; the real browser and application server keep their normal connection policies. No request retries are added.
Wed Sep 16 13:50:51 CEST 2026

### Merge-queue pilot metrics

The owner reads the parallel queue-build pilot by hand, once a week
(spec `.ai/specs/2026-11-03-speculative-merge-queue.md`, from
hearsay-tools/cezarion#2622, § Rollout step 4).
This command prints its metrics and both rollback verdicts (§ Owner decisions Q3):

```bash
node .github/scripts/queue-metrics.cjs                    # the 7 days before now
node .github/scripts/queue-metrics.cjs --from 2026-11-01 --to 2026-11-03 --json
```

It only reads, through authenticated `gh api` GET and GraphQL query calls, and needs
no configuration. Without `--repo`, it reads the repository name with `gh repo view`.
A date covers its whole UTC day. A `YYYY-MM-DDTHH:MM:SSZ` time is an exact bound.
Run-list and GraphQL search queries cover at most one UTC day each, because
GitHub returns at most 1,000 results per query.

- **Runner-minutes**: the jobs of completed `merge_group` runs of `ci.yml`, each
  rounded up to a whole minute. An `ubicloud-*` label is Ubicloud. A GitHub image
  label (`ubuntu-*`, `windows-*`, `macos-*`) is hosted.
- **Per merge**: divided by the PRs merged in the window that entered the queue.
- **Queue failure rate**: the spec's counting rule. Over completed `merge_group`
  runs, `failure`, `cancelled` and `timed_out` runs divided by all runs. Excluded
  runs count in neither term:
  - **invalidated**: GitHub started a later run for the same PR on another base,
    from the `gh-readonly-queue/main/pr-<N>-<base>` ref, with no queue removal of
    that PR between the two runs;
  - **removed for another cause**: the first queue removal of the run's PR after GitHub
    created the run has a reason other than `failed_checks`, a timeout or `merged`, for
    example `manual` or `merge_conflict`.
- **Invalidated runs**: the runner-minutes of the invalidated runs above are waste.
- **Re-run attempts**: runner-minutes count every attempt. A re-run run's outcome is the
  attempt that ran when its entry ended. A fallback reason uses the attempt the proof read.
- **Main-push proof fallback**: a `main` push run whose Typecheck job ran. The API
  does not return the proof's job summary, so the command rebuilds the reason from
  the evidence `queue-ci-proof.cjs` reads. It prints the URL of each run it cannot
  explain.

### Reading PR check states

<a id="reading-pr-check-states"></a>

`Unit, build, E2E, and package` (`verify` in `CI`) is the only required check on `main`. To read
required check status in one command without tripping over non-required or cancelled checks:

```bash
gh pr checks <pr-number> --repo hearsay-tools/squawk --required --json name,state,bucket,workflow,link
```

Right after a push, GitHub can take up to several minutes to create the check runs on the new
head; when no checks are reported yet (`no required checks reported` or an empty list), treat them
as pending, not passing. In `--json` mode, `gh pr checks` exits `0` once it prints the JSON even
when checks are pending or failed, so inspect each entry's `bucket` (`pass`, `pending`, or `fail`).
Without `--json`, `gh pr checks <pr-number> --repo hearsay-tools/squawk --required` exits `0` on
pass, `8` while checks are pending, and `1` when a required check fails. Inside a Squawk task, wait
on checks with `squawk_wait` (`kind: "pr"`) instead of polling `statusCheckRollup` in a shell loop
(hearsay-tools/squawk#4825).

The following checks normally end **cancelled**, **skipped**, **neutral**, or **failed awaiting an
owner label** on a healthy pull request (verified against `.github/workflows/`):

| Workflow | Check / job | Normal non-green state on a healthy PR | Why |
| --- | --- | --- | --- |
| `Review signal` (`review-signal.yml`) | `signal` | `CANCELLED` | `concurrency: cancel-in-progress: true` per PR cancels earlier runs during a multi-comment review burst; only the last run finishes `SUCCESS`. |
| `PR Readiness` (`pr-readiness.yml`) | `discover`, `sync` | `SKIPPED` or `CANCELLED` | `discover` skips non-`pre-pr-review` label events; `sync` skips when `discover` emits `[]`, and queued `sync` runs are cancelled by GitHub when superseded in the per-PR concurrency group. |
| `Mutation report` (`mutation-report.yml`) | `Surviving mutants in changed lines` | `SKIPPED` | Opt-in; runs only while the PR carries the `mutants` label. |
| `Rerun label-gated CI checks` (`rerun-label-gates.yml`) | `Rerun failed label-gated CI checks` | `SKIPPED` | Runs only on `baseline-growth` or `auto-merge` label/title events. |
| `CI` (`ci.yml`) | `Validate reviewed queue entry`, `Publish npm snapshot`, `Record node:test for Squeal`, `Export and publish Squeal shared results`, `Check the Squeal shared results ref` (plus Vitest/browser shards, coverage, and CRAP on docs-only, infra-only, or bump PRs) | `SKIPPED` | Merge-group-only, `main`-push-only, or surface-skipped jobs; `verify` accepts these skips. |
| `CI` (`ci.yml`) | `Check baseline growth and test budget` (`pr-label-gates`), `Check function complexity` (`complexity-gate`), and downstream `Review preflight` / `Unit, build, E2E, and package` | `FAILURE` (label-gated) | Expected until the owner adds `baseline-growth` (approved baseline or complexity growth). Adding the label triggers `Rerun label-gated CI checks` automatically. |
| Review apps (outside CI) | `CodeRabbit`, `Macroscope - Approvability Check` | `NEUTRAL` / `SKIPPED` | Non-required GitHub Apps; check settled status with `node .github/scripts/review-apps.cjs --pr <n>`. |

### Investigating a CI or load failure

A Squeal or CI failure that happens only under host load can still back a PR. Record
the load average (`uptime`) and the failed files, retry them with
`squeal retry <files> --reason load`, which waits for low load, state both in the PR's
Verification, and let CI's Vitest shards decide. `squeal why <check>` output is the
same evidence. The retry is not a full pass;
green CI shards are. A failure in a file the branch touches never qualifies: fix it.

Inspect CI failure history across rerun attempts with
[`.github/scripts/count-test-ci-failures.cjs`](../../.github/scripts/count-test-ci-failures.cjs).
It supports three mutually exclusive modes, all using read-only authenticated `gh` GET requests,
bounded concurrent fetches (`--concurrency N`, 1..10, default 6), and progress updates on stderr
(`--no-progress` suppresses them):

```bash
# 1. Literal test-file failure annotations (default: latest 20 ci.yml runs):
node .github/scripts/count-test-ci-failures.cjs live-preview.e2e.ts --repo hearsay-tools/squawk --runs 20
node .github/scripts/count-test-ci-failures.cjs live-preview.e2e.ts --repo hearsay-tools/squawk --since 2026-10-22T00:00:00Z --until 2026-10-23T00:00:00Z

# 2. Failed or cancelled step names matching a regex across all attempts (skips annotation reads):
node .github/scripts/count-test-ci-failures.cjs --step 'Install pnpm|Set up pnpm' --repo hearsay-tools/squawk --since 2026-10-22T00:00:00Z --until 2026-10-23T00:00:00Z

# 3. Attempt-1 flaky-workflow & rerun (`run_attempt > 1`) measurement for any workflow:
node .github/scripts/count-test-ci-failures.cjs --reruns --workflow ci.yml --repo hearsay-tools/squawk --since 2026-10-22T00:00:00Z --until 2026-10-23T00:00:00Z
```

- **Test-file mode** scans every attempt (including runs whose latest conclusion is `success`). Use
  a literal file name or path; matching uses annotation paths and titles, not stack references in
  messages. It prints each matching failure and separate totals for failing runs, failing attempts,
  and runs scanned. No matching annotation does not prove a test ran or passed, and the count is
  not a pass rate.
- **`--step <regex>` mode** inspects job `steps[]` across every attempt for `failure`, `cancelled`,
  or `timed_out` steps without fetching check-runs or annotations (hearsay-tools/squawk#4725).
- **`--reruns` mode** measures `run_attempt > 1`, attempt-1 failure rate, and flaky recoveries
  (attempt 1 failed, later attempt succeeded) for any `--workflow <file|id>` (default `ci.yml`),
  fetching attempt-1 job details only for rerun or failed runs (hearsay-tools/squawk#5224).
- **Expected runtime and rate limits:** At default `--concurrency 6`, test-file annotation mode
  issues roughly 25–35 API calls per multi-shard `ci.yml` run (~10–25 s for `--runs 20`, ~25–60 s
  for `--runs 40`; bounded at 1,500 requests / 12 minutes). `--step <regex>` issues ~2–4 calls per
  run (~15–45 s for 100–150 runs). `--reruns` skips job reads for clean single-attempt passes
  (~5–20 s for 100+ runs). Progress lines print to stderr as runs finish. On a rate-limit response,
  missing data, unfinished attempts, changed run metadata, GitHub's 1,000-run date-query cap, or
  budget expiry, the script stops cleanly, marks the report `INCOMPLETE`, and exits 1; lower
  `--concurrency` or narrow `--since`/`--until` and repeat. This evidence does not replace the
  reproduction or before/after verification required for a changed wait.

**Cite a CI failure by run, attempt and job ID**, for example
`run 39253390769 attempt 1, job 118062500873`. "Re-run failed jobs" adds an
attempt to the same run, so a run ID alone can lead a reader to a passing
rerun. `count-test-ci-failures.cjs` prints each failure in this form.

`gh run view <run-id> --log` and `--log-failed` read the latest attempt unless
you pass `--attempt <n>`. `--job <job-id>` does not select that job's attempt:
`gh` reads the latest attempt and takes the job with the same name, so after a
rerun it can show the passing log. `gh run view --log` and `--log-failed` also
exit 1 while a run is still in progress, and `--log-failed` can print empty
output (or untagged `UNKNOWN STEP` lines) for a failed Vitest or cockpit
browser E2E shard job.

Read a completed job's raw log directly by job ID in all three cases — a
finished job in an in-progress CI run, a failed shard job where `gh run view
<run-id> --log-failed` prints nothing, or a failed attempt that a rerun
replaced:

```bash
# List failed jobs on the latest attempt (or use /attempts/<n>/jobs for an older attempt):
gh api --paginate repos/hearsay-tools/squawk/actions/runs/<run-id>/jobs --jq '.jobs[] | select(.conclusion == "failure") | {id, name, conclusion}'
gh api --paginate repos/hearsay-tools/squawk/actions/runs/<run-id>/attempts/<n>/jobs --jq '.jobs[] | {id, name, conclusion}'

# Read one completed job's raw log (gh 2.100.0+ requires --allow-escape-sequences; omit it on gh 2.96.0):
gh api --allow-escape-sequences repos/hearsay-tools/squawk/actions/jobs/<job-id>/logs > job.log
```

`gh` CLI versions split on `--allow-escape-sequences`: `gh 2.100.0+` refuses a
job log that contains ANSI escape sequences and exits 1 with 0 bytes written
(even when redirected to a file) unless you pass `--allow-escape-sequences`,
whereas older `gh` (`2.96.0`) rejects `--allow-escape-sequences` as an unknown
flag and prints the log without it. In scripts, reuse `ghRequest` in
[`.github/scripts/ci-recovery.cjs`](../../.github/scripts/ci-recovery.cjs),
which calls `gh api` without the flag first and retries with
`--allow-escape-sequences` only after that refusal. For a completed run,
`gh run view <run-id> --attempt <n> --log-failed` also reads a specific failed
attempt when its step logs resolve.

**Failed cockpit browser E2E shard logs and failure bundles.** Strip ANSI escape
codes from the raw shard job log to print the failing test and failure-bundle
path, then download the shard's `cockpit-failures-shard-<N>` artifact (or
`cockpit-failures-first-run-shard-<N>` when a merge-group shard failed its first
run before rerunning; artifacts stay available for 14 days unless `.expired` is
`true`):

```bash
# Extract failing test names and failure-bundle paths (omit --allow-escape-sequences on gh 2.96.0):
gh api --allow-escape-sequences repos/hearsay-tools/squawk/actions/jobs/<job-id>/logs \
  | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g' \
  | grep -E 'FAIL |failure bundle:'

# List and download the shard's failure-bundle artifact outside the repository:
gh api --paginate repos/hearsay-tools/squawk/actions/runs/<run-id>/artifacts \
  --jq '.artifacts[] | select(.name | startswith("cockpit-failures")) | {name, expired}'
gh run download <run-id> --repo hearsay-tools/squawk -n cockpit-failures-shard-<N> -D /tmp/e2e-failures
```

See [packages/web/e2e/README.md § Reading a failure bundle](../../packages/web/e2e/README.md#reading-a-failure-bundle)
for the files inside each bundle (`screenshot.png`, `snapshot.txt`, `probe.json`,
and optional `layout.json`).

**When filing a load-dependent test failure, preserve the diagnostic evidence.**
Quote the full error line verbatim, with nothing cut, including any list after
its `;`. Name the stack frame that throws the error, rather than an operation
named in the message. Give the full log location: the originating repo's
`.ai/squawk/runs/<runId>.ndjson` (or `.ndjson.br`), `squeal why <check>`
with the check identifier and its worktree path, or the CI run, attempt and
job IDs.

Plain text searches do not read Brotli-compressed `.ndjson.br` logs. To read one,
replace `<file.ndjson.br>` with its path:

```bash
node -e "process.stdout.write(require('node:zlib').brotliDecompressSync(require('node:fs').readFileSync(process.argv[1])))" '<file.ndjson.br>'
```

#### One-CPU load reproduction

For a failure that appears under CPU contention, use this optional diagnostic
from the repo root. It needs **Linux**, Bash, `taskset` (util-linux), and GNU
`timeout` (coreutils). Choose a focused test file and name; replace both
placeholders below. This is a controlled reproduction, not a routine test rerun
or a replacement for the failure bundle. With Squeal validating, read its failure
report first and follow its installed skill: use this command only when the
controlled-load result is needed and unknown, not to duplicate background checks.

```bash
# Select the first CPU allowed to this shell, including inside a cpuset.

cpu=$(awk '/^Cpus_allowed_list:/ { split($2, cpus, /[,-]/); print cpus[1] }' /proc/self/status)
LOOPS=2 timeout --kill-after=5s 120s taskset -c "$cpu" bash <<'BASH'
set -eu
pids=()
cleanup() {
  if ((${#pids[@]})); then
    kill "${pids[@]}" 2>/dev/null || true
    wait "${pids[@]}" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
for ((i = 0; i < LOOPS; i++)); do
  sh -c 'while :; do :; done' &
  pids+=("$!")
done
npm test -- <test-file> -t '<test-name>'
BASH
```

The shell, busy loops, test command and its children inherit the same logical
CPU affinity unless a child explicitly changes it. Together they can consume
one logical CPU, not the whole host; other sessions using that CPU still compete
with them. Start with `LOOPS=2`, then increase in small steps only as needed.
For CPU-bound work, the failing host's load average divided by its available
logical CPU count gives a rough starting point for runnable work per CPU.
Each busy loop adds one runnable competitor, and the test adds its own work.
For example, load 48 over 24 CPUs suggests roughly two runnable tasks per CPU,
not an exact prescription of two loops. Load average includes I/O waits; CPU
quotas, priorities and test parallelism also change the result. Record the CPU,
loop count, command, revision and observed outcome. Eight loops reproduced the
reported R24/R25 failures in hearsay-tools/cezarion#1392; it is no universal
threshold or guarantee of reproduction.

Normal completion or test failure runs the EXIT cleanup, which stops and reaps
only the recorded loop PIDs. Ctrl-C uses the same cleanup. The 120-second limit
sends SIGTERM to the command group, including test descendants. If Bash remains
alive five seconds later, GNU `timeout` sends SIGKILL. If Bash exits first,
`timeout` exits too: a descendant that ignores SIGTERM can survive. This bounds
the reproduction command, not every possible descendant. After an interrupted
or timed-out test, check for remaining test processes and stop those you own
before another attempt. A timeout normally returns 124 (or 137 after SIGKILL),
not a test assertion result. Do not add `--foreground`: it would exclude children
from the timeout's group handling. Increase the limit only for a known longer
focused test, and keep it finite. Traps cannot run after SIGKILL of the shell
itself; do not kill the outer timeout to stop the reproduction.

## PR CI trigger

`ci.yml` verifies PRs on `pull_request` (hearsay-tools/squawk#4789).
`pr-readiness.yml` and `rerun-label-gates.yml` still run on
`pull_request_target`, so a
GitHub Actions policy on that trigger stops them with `startup_failure`; see
[Re-running a failed job](#re-running-a-failed-job).

## Merge queue and exact-commit reuse

CI accepts `merge_group: checks_requested` for `main`. It verifies the immutable
combined commit before merge. Typecheck, citations, complexity, clones, build,
Node tests and packaged CLI tests always run on that commit. The eight Vitest
and eight browser jobs execute the full suites on every full-matrix queue entry.
A selected PR run never serves as full-suite proof for the queue.
Queue runs have no model keys, npm credentials, publishing jobs or OIDC permission.

Queue admission reads the PR's review threads and refuses an entry while any
thread is unresolved. `land-pr` reads the same threads before it enqueues. A
Codex-confirmed thread counts only after it is resolved on GitHub
([Review apps](#review-apps)), because the ruleset reads GitHub's resolution state.

### Rerun of a failed queue shard

In a merge group, a `Vitest shard N/8` or `Cockpit browser E2E shard N/8` job whose
first test run fails runs the whole shard once more, in the same job and in the same
order. The shard passes only when the rerun passes. Most failed queue entries were
flakes: 34 of 42 passed again with no new commit
(`.ai/specs/2026-11-11-one-full-run-delivery-pipeline.md` § Queue;
hearsay-tools/cezarion#3290).

- The first test step (id `record` in the Vitest job, `e2e` in the browser job)
  continues on error only in a merge group. Pull request runs, `main` pushes and
  dispatches fail on it, as before.
- When it fails, `Reset Vitest's results cache for the rerun` runs
  `.github/scripts/vitest-rerun-reset.cjs`. It writes the test files that failed in the
  first run to `$RUNNER_TEMP/failed-test-files.txt`, one repository-relative path per
  line, and deletes Vitest's results cache under the config root
  (`node_modules/.vite/vitest/`, or `packages/web/e2e/node_modules/.vite/vitest/` for the
  browser config). Vitest's sequencer runs cached failures first and orders the other
  files by cached duration, so without the cache the rerun keeps the first run's order.
  A file over a [per-file duration limit](#per-file-duration-limits) passed its tests, and
  a file whose worker died has no result, so the cache marks neither failed: the cap
  reporter (`.github/scripts/vitest-file-duration.mjs`) writes such files to
  `node_modules/.vite/vitest/file-duration-cap.txt`, and the reset adds them to the list
  and deletes that file. The browser config has no cap reporter, so a browser file whose
  worker died is not on its list.
- The rerun step (id `rerun`, `Rerun server and cockpit unit suites with Squeal
  recording`; id `e2e-rerun`, `Rerun cockpit browser E2E`) runs the first step's script
  again: the whole shard, not only the failed files, because a failure can depend on
  the state another file leaves. A failed rerun, or a failed reset, fails the entry, as
  a failure does today.
- Before the rerun, the job uploads the list as `failed-test-files-vitest-shard-N` or
  `failed-test-files-cockpit-browser-shard-N`, kept 7 days, only when the first run
  failed. The upload comes first so that a rerun that reaches the job's time limit,
  which cancels every later step, cannot lose it. A run whose failure names no test file,
  such as an unhandled error after the last file ended, leaves the list empty. The browser job also uploads the first run's
  failure bundles as
  `cockpit-failures-first-run-shard-N`, because each spec clears its old bundles when it
  runs again.
- The rerun step's conclusion in the Actions API tells the cases apart: `skipped` when
  the first run passed, `success` when the first run failed and the rerun passed (a
  flake), and `failure` when both failed. The first step's own conclusion cannot: the
  API reports a failed `continue-on-error` step as `success`. The flake reporter reads
  the rerun step (§ Flake reports from the merge queue).
- In a merge group both jobs have a 40-minute limit, room for two runs inside the queue's
  45-minute check timeout. In merge-group runs of 2026-11-11, a Vitest shard's tests took
  up to 16 minutes and a browser shard's up to 13.
- Both Vitest and browser reruns record their own Squeal parts (§ Squeal shared results).

`.github/scripts/ci-queue-rerun.workflow.test.cjs` pins the events, the conditions, the
step order, the rerun's Squeal parts, the artifacts and the time limits.
`.github/scripts/vitest-rerun-reset.test.cjs` runs Vitest on a fixture to pin the cache's
place and format and the order the reset gives back.

### Flake reports from the merge queue

A shard that passes only on its rerun lets its entry merge, so nobody would hear about
the flake. `report-queue-flakes.yml` (`Report Merge Queue Flakes`) files a report for it
(`.ai/specs/2026-11-11-one-full-run-delivery-pipeline.md` § Queue, item 6;
hearsay-tools/cezarion#3291).

- **Trusted job.** It starts on every completed `CI` run whose event is `merge_group`,
  after the entry's verdict is settled, and changes nothing in that run. It checks out
  the default branch's head (`github.sha`), never the queued commit, and runs only
  `.github/scripts/report-queue-flakes.cjs` in `actions/github-script`. Its token has
  `actions: read`, `contents: read` and `issues: write`. The shard cannot write the
  report itself: it runs queued code with a read-only token, and a queued PR could forge
  test names.
- **The signal.** It reads the run attempt's jobs through the Actions API. A
  `Vitest shard N/8` or `Cockpit browser E2E shard N/8` job is a flake when its rerun
  step concluded `success`: the rerun runs only after a failed first run (§ Rerun of a
  failed queue shard). A shard whose rerun failed is a removal, not a flake (Repeat
  removals).
- **The names.** It downloads the shard's `failed-test-files-*-shard-N` artifact through
  the Actions API, into memory, with a 64 KiB limit, and never writes it to disk. Every
  attempt of a run uploads under the same name and overwrites the last, and the API
  names no attempt, so it takes only an artifact created while the flaked job ran. It
  reads the archive as untrusted bytes: exactly one `failed-test-files.txt`, stored or
  deflated, valid UTF-8. It keeps only paths with safe characters and a `.test.*`,
  `.spec.*` or `.e2e.*` suffix that are regular files in the merge group's tree, read through the
  Git API (`git/trees/<sha>?recursive=1`). A report quotes each name as code and names
  at most 50.
- **No names.** With no artifact from the attempt, an expired or malformed one, a list emptied by the
  tree check, or a tree too large for one API read, the report says so and names no
  file.
- **One issue per merge group, keyed by test file.** The body carries
  `<!-- cez-flake-file:v1:<path> -->` per file. A file that an open report from
  `github-actions[bot]` already names gets one comment there per run attempt. Every
  other file, and every flaked shard without a name, goes into one new issue with the
  label `flake-report`. The occurrence marker
  `<!-- cez-flake-occurrence:v1:<owner>/<repo>:<run-id>:<attempt> -->` makes a rerun
  of the job write nothing twice: before any write it reads the reports and comments
  of that attempt, on open and closed reports alike. A comment also marks its files
  and shards, so a replay that lost the artifact files no report without names for a
  shard the attempt already reported. The concurrency group `queue-flake-reports` is the
  write lock.
- **Labels.** `flake-report` and `flaky-test` must exist. When a flaked shard needs a
  report and either label is missing, the job fails before any write and names the
  label.
- **Repeat removals.** A shard whose rerun failed too (rerun step `failure`) makes the
  queue remove its entry, and nothing else reports it. When one test file removes 2
  distinct pull requests within 24 hours, in independent removals, the reporter makes sure
  a bot `flake-report` issue names the file and has `flaky-test`, once. A single removal
  and every pass-on-rerun flake keep the behaviour above.
  - *Counting.* It reads the removed shard's names as for a flake, with the same tree
    check. Then one request (no pagination) lists the failed `merge_group` runs of `ci.yml`
    created in the 24 hours up to this run (never after it), at most 50. It reads the removed
    shards of each other run through the same artifact reader and compares their names with
    this run's names. It stops reading as soon as every file of this run has 2 distinct pull
    requests, and it reads at most 100 artifacts of earlier runs per delivery (the job logs
    the stop). The queued pull request is read from the run's branch name
    (`gh-readonly-queue/<base>/pr-<number>-<sha>`). The same pull request counts once, and a
    run with no pull request number counts for nothing. A run whose artifact expired or is
    malformed is not counted, and the job logs it. A file is escalated at 2 distinct pull
    requests. Below that the job writes nothing and reads no label.
  - *Independent removals.* A merge group built on the head of another group contains that
    group's commit. When both fail on the same file, the second failure repeats the first and
    counts as the removal of the first pull request only (hearsay-tools/squawk#5855). The
    commit a group was built on is the `<sha>` in its branch name. When an earlier run failed,
    one more request (no pagination) lists every `merge_group` run of `ci.yml` in the same 24
    hours, at most 100, and the reporter follows the chain of groups through that list. The
    chain passes through every group, whatever its result: a docs-only or infra-only group
    passes without running the tests. It ends at a commit that is no group in the list.
    Groups built on one group that has no result yet count once until it has one. Two groups
    built on the same commit are independent, unless a group in their shared chain failed on
    the file.
  - *Writes.* Before any write it checks both labels. A report that names the file gets the
    label `flaky-test` first, then one comment with the pull requests, the run links and the
    markers `<!-- cez-flake-escalated:v1 -->` and `<!-- cez-flake-removal:v1:<pr> -->`. With
    no open report for the file, one new issue per run attempt is filed with the title
    `Test removed 2 PRs from the merge queue: <file>`; the label is added by a separate call,
    so GitHub sends a normal `labeled` event, and the comment follows. A report that has the
    escalated marker already gets only a removal comment, once per run attempt, and no label.
    A comment or report lists at most 5 pull requests for each file, then "and N more", and
    at most 50 files. A rerun of the job reads what the attempt wrote and completes only the
    missing steps.
  - *Trust.* The file names come from queued code. Two queued pull requests that both fail a
    shard could name any existing test file and get `flaky-test` added to a report for it.
    The owner accepted this (hearsay-tools/squawk#5193): the worst case is one unneeded fix
    task, and only when the automation is enabled.
  - *Recovery.* A person who disagrees removes the label. Closing the issue means the test is
    fixed: the reporter ignores every removal from a run created before the close, so
    closing stops escalation for earlier removals and a replay of an attempt writes nothing
    to a report that was closed since. A later recurrence, 2 new distinct pull requests
    removed after the close, files a new report. The reporter does not add the label again
    to a report that has the escalated marker.
- **What a report starts.** Nothing, unless `flaky-test` is on it. A maintainer who
  confirms the flake adds `flaky-test`, and the reporter adds it at 2 distinct removals
  (Repeat removals). A Squawk automation then starts a task to fix or quarantine the test
  ([main CI repair](main-ci-repair.md#flake-reports-from-the-merge-queue)). A report never
  gets `main-ci-failure`, so the main CI repair automation does not take it.
- **Activation order.** Enable the flake automation before anyone adds `flaky-test`. A
  label added before it was enabled starts no task: remove the label and add it again, or
  turn on the automation's **Include existing items** with a lookback that covers it.

`.github/scripts/report-queue-flakes.workflow.test.cjs` pins the trigger, the token, the
trusted checkout, the absence of queued code, and that the jobs, steps and artifacts the
reporter reads are the ones `ci.yml` runs. `.github/scripts/report-queue-flakes.test.cjs`
and `.github/scripts/queue-flake-artifact.test.cjs` cover the reports, repeats, retries,
dropped names and malformed archives.

**Validation limit:** GitHub runs a `workflow_run` listener only from the default branch.
Confirm the first real flake report after the merge; do not force a flake for this check.

To reproduce a reported cockpit flake, dispatch `repeat-e2e.yml` on a branch
(`gh workflow run -R hearsay-tools/squawk repeat-e2e.yml --ref <branch> -f spec=<spec.e2e.ts>`):
it repeats one spec in parallel jobs and uploads every failure bundle.
`.github/scripts/repeat-e2e.workflow.test.cjs` pins its inputs, bounds and loop.

### Docs-only queue entries

A merge group classifies its own diff, as native PR CI classifies a PR.
`Classify pull request change surface` checks out the group's `base_sha`, fetches
`head_sha` as Git data, and passes `git diff --name-only --no-renames` between them to
the base's `change-surface.cjs`. A `docs-only` or `infra-only` entry skips the eight
Vitest and eight browser jobs, and the aggregate accepts those skips. Typecheck,
workflow lint, citations, complexity, clones, build, Node tests (including
`agents-md-budget.test.cjs` and the ledger checks) and packaged CLI tests still run
on the combined commit. The bump-PR skip stays off in the queue.

A malformed SHA, a base checkout that is not `base_sha`, a failed fetch or diff, an
empty diff, a classifier failure or an unknown verdict classifies the entry
`full-matrix`.

Native PR test matrices resolve their input once to an immutable merge commit.
For a same-repository PR that contains the trusted workflow's base and whose
head and merge trees match, they test the immutable head instead. A missing or
moved merge input fails input resolution. An unavailable optional ancestry check
keeps the immutable merge checkout.

PR Vitest matrices use the selector described in § Selected PR tests, and PR browser
shards run every spec. The queue always
runs both applicable full suites. There is no PR-suite attestation, reuse probe or
reuse receipt. This preserves full-suite proof on the combined commit when a PR
selection misses a runtime dependency.

Queue admission (`Validate reviewed queue entry`, `merge-queue-admission.cjs`) runs
after every verification job, and `verify` requires its success in a merge group.
It calls no model. The helper comes from the group's immutable base SHA. It reads
the first 100 live queue entries and requires exactly one entry whose head and
base equal the group SHAs. Every position ahead of that entry must appear once.
GitHub skips an entry it cannot build, such as one with a merge conflict, and
reports it with a null `headCommit` (hearsay-tools/squawk#4370). Every entry ahead
must be such an unbuilt entry, except at most one built entry, because the
admitted build concurrency is at most 2. When a built entry is ahead, its head
must equal the group base, so the build sits on the chain GitHub reports. With no
built entry ahead, the build sits on `main`, as at position 1. An entry that moves
forward during its build, because the entries ahead merged or left, passes the
final reread. The evidence of a refusal lists the first 10 entries with their
`state`. It also requires the reviewed queue rules (build concurrency 1
or 2, every other setting exact), an unchanged open non-draft main PR (and when the PR carries `auto-merge`, `.ai/skills/auto-merge/check.mjs` with the pinned SDLC evaluator must return `QUALIFIES` on the queue diff with the PR's current title and body, and neither the `auto-merge` label, the title, nor the body may change before the final reread), a successful
`Unit, build, E2E, and package` job in the newest native PR (`pull_request` or `pull_request_target`) run of
this repository's `ci.yml` on the PR head, and no unresolved review thread. That run
must be complete, and its conclusion may be `success` or `failure`: the job is the
gate, so a failed job outside it, such as `Prepare PR snapshot archives`, does not
refuse the entry (hearsay-tools/squawk#4363). A running, `cancelled` or other run is
not proof. Dispatches
and unrelated same-name checks cannot supply that proof. Missing or changing evidence
fails closed. GitHub owns queue persistence; no cockpit session is required.

A main push probes official Actions metadata for at most 60 seconds (each request
at most 10 seconds; at most seven pending reads; complete lists limited to 200
records). It reuses only the newest same-repository queue run's latest attempt for
the **exact pushed SHA**, after every classifier, verification leaf, aggregate and
queue admission job succeeds. A final reread checks for races.

The probe reads only these queue-run jobs (`REQUIRED_QUEUE_JOBS` in
`.github/scripts/queue-ci-proof.cjs`): `Classify pull request change surface`,
`Classify PR shape`, `Check function complexity`, `Check new code clones`,
`Review preflight`, `Typecheck`, `Unit tests (package)`, `Unit tests (scripts)`,
`Build and package`, `Vitest shard 1/8` to `8/8`, `Cockpit browser E2E shard 1/8`
to `8/8`, `Unit, build, E2E, and package` and `Validate reviewed queue entry`.
Each must appear once and succeed. The run's conclusion may be `success` or
`failure`: a failed job outside this list, such as `Export and publish Squeal shared results`,
does not cost `main` a full run (hearsay-tools/squawk#3701). A `cancelled` or other
conclusion is not proof.
The queue run does not have to be complete. The merge, and so the `main` push run,
starts when `Unit, build, E2E, and package` passes, which does not wait for `Export and
publish Squeal shared results`. While the run is
still running (no conclusion yet), the probe reads its jobs on each poll and reuses it
as soon as every job in the list above has succeeded (hearsay-tools/squawk#3754). It does not wait
for jobs outside the list. A failed, missing or running gate job keeps the probe
polling until its 60 seconds end, and then `main` runs its full verification. The
final reread requires the same run and the same attempt: a new attempt invalidates the
proof. A run that completes between the reads stays proof only with a `success` or
`failure` conclusion.
A queue run of a docs-only entry lists each skipped suite once, under its unexpanded
name (`Vitest shard ${{ matrix.shard }}/8`). The probe accepts those two skipped jobs in
place of the sixteen shards only when the pushed commit is docs-only or infra-only by
this check: the queue ref (`gh-readonly-queue/main/pr-<N>-<base SHA>`) names the group
base, the pushed commit's first parent is that base, and the base's `change-surface.cjs`,
run on the diff between them, says `docs-only` or `infra-only`. The checkout fetches
depth 2 for the parent. The pushed commit never supplies the classifier. Any other
parent, a missing base SHA or a classifier failure requires all eight shards, so main
runs its full verification.
Equal trees, ancestors, PR runs, dispatches, artifacts and an older success behind
a newer failure are not proof. With two speculative builds, a group's ref base can
be the previous group head, and one push can advance `main` over two group heads.
The pushed SHA is then the later head, and only its own queue run is proof; the
earlier head's run is not read. Unknown evidence or probe infrastructure failure
runs full main CI. The aggregate records the source run and attempt when it reuses
verification. Snapshot publishing still builds after successful verification and
checks out the immutable pushed SHA, even if the branch has moved.

A full rerun refreshes proof. Re-run failed jobs can retain a prior successful
proof job, just as it retains successful test jobs. That is historical evidence
for the same immutable commit, not a fresh read of a later queue attempt. Use
Re-run all jobs or a bare diagnostic dispatch to demand current verification.
Deleted Actions history loses the optimization and causes full fallback.

### Maintainer activation and rollback

The maintainer enabled the merge queue for normal use on 2026-11-01 after the
live pilot in hearsay-tools/cezarion#2404. Current ruleset `22473654` is active:
squash, two concurrent queue builds, minimum/maximum merge count 1, `ALLGREEN`,
and a 45-minute check timeout (verified 2026-11-05). Queue admission is pending
work, not a completed merge. An agent that requests a merge follows it with
`squawk_wait` using `kind: "pr"` and `watch: { wake_on: ["merge_blocked", "feedback", "conflict"] }`. A rejection that leaves
neither queue membership nor enabled auto-merge (or a persistent `BLOCKED` state) wakes it with `blocked` and any
known removal/disable reason. It inspects the PR before retrying under its existing
authority. Dependency agents can keep an ordinary `until: "merge"` wait; queue
removal does not end that wait.

Activation or rollback remains a maintainer action. Before changing the mechanism,
verify that queue head/base semantics match the helper, a failing combined guard
blocks merge, no model calls occur, squash lands the tested SHA, reuse succeeds,
and absent proof forces full fallback. Fixtures do not prove live queue semantics
or equal cost.

The admitted settings are squash, build concurrency 1 or 2 (§ Two speculative builds), minimum/maximum merge count 1, only passing
entries (`ALLGREEN`), and a 45-minute check timeout. Keep the required check
(`Unit, build, E2E, and package`) bound to GitHub Actions,
review-thread resolution, strict checks false, all other protections, and no
bypass actors. The admission helper rejects other queue settings, including
build concurrency 3 or more and any merge count above 1. Enable the
queue requirement only after required checks can run. Do not auto-enqueue a
backlog or jump the queue. Confirm external merge tools distinguish enqueueing
from actual merging before adoption; documentation here does not update them.

Normal eligible merges replace main's full matrix with queue verification
before merge plus a metadata probe. Every full-matrix entry runs the full unit/browser suites and the remaining checks fresh. This is a
cost goal, not a guarantee. Rebuilds,
failed groups, retries and fallback add work. Measure queue
wait, verification job-seconds, source attempts, reuse hits and fallback reasons.
If squash does not preserve the SHA, keep full fallback and return to design
review. Do not accept tree equivalence to make the metric pass.

Queue failure, timeout, changed head or removal leaves the PR open. Fix the PR
and pass native checks before re-entry, or explicitly requeue a transient failure.
There is no automatic requeue or paid-review loop. Recovery works without a local
session because GitHub owns both the queue and Actions records.

| State | Trigger | Who fires it | Behavior with proposed defaults |
| --- | --- | --- | --- |
| Queued/building | Combined gate and admission succeed | GitHub | Merge tested entry |
| Queued/building | Failure, timeout, conflict or changed head | GitHub | Remove/rebuild; PR stays open |
| Queued/building | Removal/reorder | Authorized human | Stale group cannot authorize current entry |
| Removed | Fix and enqueue, or explicit transient retry | Human | No automatic retry |
| Main proof pending | Exact complete evidence arrives | Actions API probe | Reuse recorded source attempt |
| Main proof pending | Error, missing history, timeout or mismatch | Probe/job deadline | Full main verification, without a session |
| Main verification | Successful proof or full gate | Actions | Permit snapshot of pushed SHA |
| Main verification | Failure/cancellation | Actions | No publication; normal push reporting |

For an incident, bare workflow dispatch forces full CI without publication.
Reverting reuse restores full verification on future pushes. Queue rollback is
maintainer-owned: inspect active entries, remove only the queue requirement and
restore the behind-main policy. Retain full main CI, the required check,
review-thread resolution and no-bypass protection.

#### Two speculative builds

The speculative merge-queue spec, `.ai/specs/2026-11-03-speculative-merge-queue.md`
(hearsay-tools/cezarion#2622; on `main` after merge),
lets the queue build two entries at once. Entry 2 is built on entry 1's group
head, and each PR still lands as its own tested commit. Admission accepts build
concurrency 1 or 2, so the code lands before the ruleset change and behaves as
before at 1. The owner changes only `max_entries_to_build` in ruleset 22473654,
after the pre-activation exercise in the spec. Rollback sets it back to 1; it
needs no code revert, because admission accepts both values at every read.

Each group ref names one PR, because the merge count is 1. A group whose entry
is gone, for example after a failure ahead invalidated it, finds no entry with
its head SHA and fails closed.

| # | State / case | Trigger | Who or what fires it | Behavior at k=2 | At rollback (k=1) |
| --- | --- | --- | --- | --- | --- |
| 1 | Two entries building; entry 1 finishes first and passes | Required checks succeed | GitHub | Entry 1 merges; `main` = its group head; main-push proof reuses its run. Entry 2 keeps building on that commit | As today |
| 2 | Entry 2 passes before entry 1 | Entry 2 checks succeed first | GitHub | Entry 2 waits. It merges after entry 1 merges | Cannot happen: one build |
| 3 | Both pass; GitHub pushes `main` straight to entry 2's head | Both green | GitHub | One push. Proof reuses entry 2's run (exact SHA). Entry 1's head gets no own `main` push run. Snapshot publishing covers entry 2's SHA, which contains entry 1 | Cannot happen |
| 4 | Entry 1 fails (flaky or real) | A required check fails | GitHub | Entry 1 removed; PR stays open. Entry 2's group is invalidated and built again on `main`. The old entry-2 run keeps running (Q4) and authorizes nothing | Entry 1 removed; next entry builds |
| 5 | Entry 1 removed by a human | Manual removal | Authorized human | As row 4 | As today |
| 6 | Entry 1 times out (45 min) | Check timeout | GitHub | As row 4 | As today |
| 7 | Entry 1's PR head changes | Push to the PR | Author, then GitHub | GitHub removes entry 1; as row 4 | As today |
| 8 | Entry 2 fails while entry 1 builds | A required check fails | GitHub | Entry 2 removed; entry 1 unaffected. The next queued entry builds on entry 1's group head | Cannot happen |
| 9 | Entry 2's PR head changes, or a human removes it | Push or removal | Author or human | Entry 2 removed; entry 1 unaffected | Not building yet: removed from the queue |
| 10 | Queue reordered or an entry jumps ahead | Human action | Authorized human | GitHub builds again with new groups. A stale group's admission finds no matching entry and fails closed. GitHub does not remove the PR for that failure: its current group decides (8 stale failures, none removed a PR, 2026-11-17 to 2026-11-26; hearsay-tools/squawk#4363) | As today |
| 11 | Entry 2 conflicts with entry 1 | Group commit cannot be built | GitHub | Entry 2 removed with `merge_conflict`; PR stays open | Conflict found when it reaches the head |
| 11a | Entry 3 is built while the conflicted entry 2 is still listed | GitHub skips the unbuildable entry | GitHub | Entry 2 shows a null `headCommit` until GitHub removes it. Entry 3 is built on entry 1's head. Admission skips the unbuilt entry and checks entry 3's base against entry 1's head (seen 2026-11-12, run 43320840742; hearsay-tools/squawk#4370) | Entry 3 builds after entry 1 merges. An unbuilt entry 2 still listed ahead does not block its admission |
| 12 | Entry 1 changes `ci.yml` | PR content | Author | Entry 2's run uses its group head's workflow, which holds entry 1's change. Entry 2 runs full suites, as every full-matrix entry does | As today: the next entry runs the merged workflow |
| 13 | Entry 1 changes the admission or proof helpers | PR content | Author | Entry 2 runs entry 1's helpers from its base (G3). If entry 1 fails, entry 2 is built again on `main`'s helpers | Entry 2 runs them after entry 1 merges |
| 14 | Entry 2 changes `ci.yml` | PR content | Author | Its own run uses the group head's workflow; helpers come from its base; full suites run. Same as today | As today |
| 15 | Ruleset set back to 1 with two entries in flight | Owner edits ruleset 22473654 | Owner | Admission accepts 1 or 2 at every read, so in-flight builds stay valid. If GitHub invalidates entry 2, it is built again later | — |
| 16 | Ruleset set to 3 or more, or batching enabled, without a spec change | Owner edits ruleset | Owner | Admission rejects every entry. The queue fails every build until the owner reverts the setting or this spec and the allowlist change | Same |
| 17 | `main` moves outside the queue | Push with bypass | Nobody: the ruleset has no bypass actors | Cannot happen. If it did, GitHub rebuilds every group on the new `main` | Same |
| 18 | Admission API error, deadline or changing evidence | GitHub API | Actions | Entry fails closed and is removed, so it counts as a queue failure. The PR stays open | As today |
| 19 | Docs-only entry at position 2 | PR content | Classifier | The group diff `base..head` is that PR's own diff, so the skip is valid. Main proof: first parent = ref base | As today |
| 20 | Entry at position 2, native suites passed | — | CI | Full suites run; PR selections are never queue proof | Cannot happen |
| 21 | Entry at position 1 on `main`, PR up to date, entries behind it | — | CI | Full suites run; PR selections are never queue proof | Full suites run |
| 22 | An invalidated run finishes later | Old run completes | Actions | Green or red, it decides nothing: its group never merges, its SHA never reaches `main`, and its failure removes no PR (row 10). It is counted as waste in the pilot metric | Cannot happen |
| 23 | Manual re-run of a failed queue run | Human | Human | The entry was already removed; the run proves nothing for a new group. Requeue the PR | As today |
| 24 | GitHub reports entry 2's `baseCommit` as `main`, not entry 1's head (S5 false) | GitHub data model | GitHub | Entry 2's admission fails closed on every build. The pre-activation exercise catches this before the pilot. Then the lookup changes to: base = the position-1 head, checked through the ref name | — |
| 25 | GitHub cancels invalidated runs itself | GitHub behavior | GitHub | Less waste than the model; no correctness change | — |

Rows that "cannot happen" at k=1 are why the serial queue never needed them.

### Conflict-free ratchet records

GitHub's merge queue runs no custom merge driver, so a record two pull requests both change must not
share a file, or a line next to another record. Equivalent mutants are stored one file per source file
under `.github/mutants/equivalent/<source path>.json` (hearsay-tools/squawk#4362). Two pull requests
then conflict only when they change the record of the same source file.

The `*.baseline.json` ratchets stay single files checked by `.github/scripts/baseline-growth.cjs`.

A clone that registered the removed `cezar-ratchet` merge driver can drop it with
`git config --local --unset-all merge.cezar-ratchet.driver`.
