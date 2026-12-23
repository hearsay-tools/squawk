# Deliver changes with workers in this repository

These procedures apply to contributions to Squawk. For the product commands and
workspace choices, see [Owned workers](../workers.md).

## Stacked and overlapping branches

Read this before you start a branch on the head of an open pull request, or before two parallel
workers or slices edit one file. Campaigns follow their own stricter rule instead:
[campaign skill](../../.ai/skills/campaign/SKILL.md) and its
[hot-file release](../../.ai/skills/campaign/references/hot-file-release.md#preserve-progress-when-patches-overlap).

**Deliver a stack from one worktree per branch** (hearsay-tools/squawk#4739). Build each slice in its own worker worktree, with one branch per worktree. Do not switch one worktree between the stack's branches: each switch makes Squeal list the whole tree again, and the test server boots cold (`test-env-up.sh --force`) and rebuilds when the build inputs changed. Open every stacked PR against `main`, not against the branch below it. CI runs on `pull_request` only for PRs into `main` and `release/**` (`.github/workflows/ci.yml`). Until the PR below is merged, a stacked PR's diff also includes that PR's commits. The PR bodies name the order: earlier slices say `Refs hearsay-tools/squawk#<issue>`, and only the last says `Fixes hearsay-tools/squawk#<issue>`. After each squash merge, restack the next branch with the command below and push it with the printed lease.

**After the base pull request is squash-merged, restack with one command**
(hearsay-tools/squawk#3970):

```sh
npm run restack -- <base PR number>             # replay only this branch's own commits onto origin/main
npm run restack -- <base PR number> --merge     # keep the history: merge commits only, no force-push
npm run restack -- <base PR number> --dry-run   # list the commits it would replay; change nothing
```

A branch older than the command has no `restack` script. Run main's copy on it; the script imports
nothing beside it:

```sh
git fetch origin main && git show origin/main:scripts/restack-after-squash.mjs > "${TMPDIR:-/tmp}/restack.mjs"
node "${TMPDIR:-/tmp}/restack.mjs" <base PR number>
```

Git reads the base's commits and the squash commit as different changes, so a plain
`git merge origin/main` or `git rebase origin/main` conflicts in files this branch never changed.
Merging the base's final head first does not help. `scripts/restack-after-squash.mjs` reads the
base's final head from GitHub (`headRefOid`, fetched from `pull/<N>/head`, so a deleted branch
works) and runs `git rebase --onto origin/main <final head>`. With `--merge` it merges the final
head, then `origin/main` with the final head as the merge base, and writes nothing on a conflict.
It refuses on an unmerged PR, a dirty tree, a detached HEAD or a branch that was not stacked on
that PR. It never pushes: it prints the push command, with a lease on the old head after a rebase,
and says whether the branch's own patch is unchanged, so that no new review round is needed.

**Two slices that edit one file**, outside a campaign, in this order of preference:

1. Cut the slices so that their file sets do not overlap.
2. One slice owns every edit to the shared file.
3. The second slice starts after the first merges.
4. Last resort: the second slice starts on the first one's head and restacks with the command above
   after the first is squash-merged.

A rebase over a shared file sends a pull request through review and every check again. With 2, 3
or 4, both pull request bodies name the shared file and the merge order.

## Record delivery evidence

Use `uv` and Apptension SDLC 1.1.0 in the delivery worktree. `T` is its
`tools/sdlc-tools` directory (set `SDLC_TOOLS_DIR` to override discovery).
The following commands replace bare `prepr` calls for delivery. Run from the
repo root with a clean committed tree. Keep body files and logs outside it.

```sh
git fetch origin main
T=$(node --input-type=module -e "import {resolveSdlcTools} from './.ai/skills/auto-merge/check.mjs'; console.log(resolveSdlcTools())")
head=$(git rev-parse HEAD)
base=$(git rev-parse origin/main)
track=direct # use the PR's actual track: micro, direct or design
gate=.ai/skills/auto-merge/evidence.mjs
uv run --project "$T" sdlc-tools evidence record verification --base origin/main --phase static -- npm run prepr -- --static
```

Stop on any failure. Commit lowered baselines and start again. On static success,
start the independent reviewer below on `$head` against `$base`, then immediately run:

```sh
uv run --project "$T" sdlc-tools evidence record verification --base origin/main --phase tests -- npm run prepr -- --tests-only
```

Do not edit, fetch, merge or switch branches during recording. After both pass,
put each `summaryLine` under `## Verification` with the complexity verdict and
`pre-PR review (<reviewer>) → pending on <sha12>` (first 12 digits of `$head`)
while the round runs. Save the draft as `$body`. Run the local publish gate
before **each push**, then again with the body before opening ready. Do not wait
for the reviewer. On an existing PR refresh the lines after the push.

```sh
git fetch origin main && node "$gate" publish "$head" "$track" && git push -u origin HEAD
node "$gate" publish "$head" "$track" "$body" # require success before gh pr create
```

After validating the round and collecting its full report, set `reviewer` to the
reviewer identity and `blockers` to the number of open findings scored 5–10.
Never record a failed or incomplete round as clean. Require the original head
and base; never credit the review to a later commit.

```sh
uv run --project "$T" sdlc-tools evidence record review --base "$base" --track "$track" \
  --reviewer "$reviewer" --reviewed-head "$head" --fixed-through "$head" --open-blockers "$blockers"
```

Exit 3 with blockers records a blocked round. Replace the pending line with the
returned `summaryLine`, list scores 0–4 under Left undone and update the live
body (`node .github/scripts/pre-pr-review.cjs body --pr <n> --repo hearsay-tools/squawk --file "$body"`). Preserve
other edits and the banner. Use `pre-pr-review.cjs` below; clear only on a valid
clean round for the live head. Invalid rounds stay open. On any new head repeat
both phases and independent review. If the fetched base moved, rerun stale steps
against that base. Do not reuse a receipt by changing its base.

Before arming or reporting ready for the owner, require no running step, no
`pre-pr-review` label, and run in the same worktree with the live PR head and
freshly downloaded body:

```sh
git fetch origin main && node "$gate" merge "$head" "$track" "$body"
```

The helper runs `sdlc-tools pr evidence --base origin/main --gate publish|merge`.
It rejects an unconfigured pass, a different head and, for merge, anything but
`current` review. Neither `fixes-after-review` nor a base-only merge warning
counts. A missing receipt means rerun the step here, not trust the PR text.
A worker reports its gate result and exact head to its parent before cleanup.
CI and queue admission still check trusted policy, not local receipts.

## Run a review round from a worker

A worker reviews its own committed change before it pushes: it starts one worker that reads the commits, and it reads that worker's report. The project's pre-PR review rule names the runner, the model, the effort and the review prompt; [Continuous integration](ci.md) says where that review stands among the gates.

1. [Record delivery evidence](#record-delivery-evidence) throughout this round. Commit the change and run `npm run prepr -- --static`. If `lint` lowered any baseline file, commit it and rerun `npm run prepr -- --static` so both phases report the same head SHA. Then start the worker with the command of the review rule and a new request id:

   ```sh
   hsq worker spawn --workspace shared --baseline parent-head --request-id <UUID> --runner <runner> --model <model> --effort <effort> --context-file <review-prompt> '<task>'
   ```

   The task text names the branch, the head SHA from `git rev-parse HEAD` and the base. It names the pull request when one exists; else it says that none exists yet. It says to read commits with `git show` and never check out, to change no file, and to send the full report to its parent and then call `squawk_done`. Always pass `--workspace shared` so the reviewer runs in the caller's worktree even when the project's `spawnGrant` allows both isolated and shared workers (`--baseline parent-head` changes nothing there; see [A worker that starts a worker](../workers.md#a-worker-that-starts-a-worker)).
2. Run `npm run prepr -- --tests-only` while the reviewer runs. With a Squeal daemon running, it runs only the read-only Squeal test wait and modifies no tracked or untracked files. Without a daemon it fails: run `squeal start` and record the tests phase again. If `--tests-only` fails only on a missing test verdict or a load timeout outside the change, run `squeal status --wait 60000 <files>` once for those files, or `squeal retry <files> --reason load` for a load timeout, and never loop a timed-out wait ([wait bound](ci.md#squeal-wait-bound)); then rerun `npm run prepr -- --tests-only` with the reviewer still running. If fixing the failure requires editing the worktree, stop the reviewer, wait for settlement, collect the result and destroy it as below before editing, then repeat from step 1. Otherwise register the wait. End the turn only if the result says `parked: true`. If it says `done: true`, proceed to collection. Do not edit the worktree while the round runs.

   ```sh
   hsq worker wait <worker-id> --mode one --timeout-seconds <1-7200>
   ```

   One round has a total time limit of one hour, counted from the spawn. The limit is a rule of this procedure, not a Squawk timeout: a wait never stops its worker. Give each wait a `--timeout-seconds` of at most the time left in the hour, and register the wait again after a wake on a message or a deadline. If the hour expires before the reviewer settles, count the round as failed.

   Stop the reviewer, then wait for cancellation to finish. A stop request alone does not prove that the reviewer has stopped.

   ```sh
   hsq worker stop <worker-id>
   hsq worker wait <worker-id> --mode one --timeout-seconds 60
   ```

   If `parked: true`, end the turn. On a deadline, wait again. Only after settlement,
   collect the result and check `settled: true` and `partial: false` before cleanup:

   ```sh
   hsq worker collect <worker-id>
   hsq worker destroy <worker-id>
   ```

   Do not use this failed round as review evidence. Follow the retry rule below.

3. Collect the result.

   ```sh
   hsq worker collect <worker-id>
   ```

   A round is valid only when all three hold:

   - **The worker has settled.** The result says `"settled": true` and `"partial": false`. A result of a running worker is partial, and its `changes` compares with the directory at that moment: wait again.
   - **The full report has arrived.** The worker sends it as a message to its parent before `squawk_done`. The collected `summary` holds at most the last assistant text, cut at 4,000 characters; it is not the report. When `summary.truncated` is true, `hsq worker summary <worker-id>` reads the whole text by line ranges.
   - **`changes` says `unchanged`** ([Change report](../workers.md#change-report)). `changed` means that a file, the index, HEAD or the branch moved during the round: read `paths` and find the cause. `unavailable` means that Squawk has no comparison, for example after a crashed session.

   The round covers the head SHA that the task names: `git rev-parse HEAD` must still print it when the round ends. A worker that failed, was cancelled, or settled with no report, and a round whose `changes` is `changed` or `unavailable`, is a failed round: destroy the worker and run the round again.
4. Destroy the worker. A worker may have one outstanding worker, so the next round starts only after this.

   ```sh
   hsq worker destroy <worker-id>
   ```

When a pull request is already open for the head under review, show the round on it: `node .github/scripts/pre-pr-review.cjs open --pr <n> --repo hearsay-tools/squawk` at the spawn, then `blocked` or `clean` with the result ([auto-merge § Show an open review round on the PR](../../.ai/skills/auto-merge/SKILL.md#show-an-open-review-round-on-the-pr)). The `pre-pr-review` label and the PR banner tell the owner not to queue the PR yet. A worker never adds a pull request to the merge queue or removes one from it; a push refused with `GH006` goes to its parent as a request.

After blocking fixes, commit and repeat both phases. Review fixes and affected behavior against the last reviewed SHA, including the open findings in the task. For never-list paths use a fresh full-diff reviewer instead. Stop after five rounds for the owner if blockers remain. Minor findings alone do not trigger another round. After a failed round, clean up and retry the same SHA and scope with `--runner pi --model zai/glm-5.4 --effort high`. When the spawn is refused (**Allow Squawk workers** is off for the task, the limit is reached, the runner is not available) or after two failed rounds, run the same prompt in a native subagent and say in the pull request body that the round ran that way.

## Work outside the host

Follow the [sandbox limits](../workers.md#work-outside-the-host). They address
hearsay-tools/squawk#3975 and hearsay-tools/squawk#4020.
