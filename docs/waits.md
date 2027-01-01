# Waiting for PR checks, merges, GitHub Actions and timers

Use `squawk_wait` for a pull request, [GitHub Actions](#github-actions-without-a-pr),
a [timer](#timers), a [message request](workers.md#request-deadlines-and-waits)
or a [background job](task-files.md#long-commands). For other tasks and user input,
see [Wait limits](#wait-limits) and [Questions for you](#questions-for-you).

## Notes and repeats

Every kind takes an optional `note` of at most 512 characters, including a kind that a plugin
adds. The wake gives the note back to the agent, also after a cockpit restart. A standing watch
gives it back at each wake.

A call that names the same target as an open wait repeats it: Squawk returns that wait and opens
no second one. The target is the pull request, the requests, the workflow run or the process.

- The note does not count when Squawk looks for a repeat.
- A repeat with another `note` replaces the note. After an empty `note` the wake gives none back.
- A repeat without a `note` keeps the note.
- A repeat with another deadline is refused (`duplicate_deadline`) and changes nothing. A standing
  watch takes a new `timeout_seconds` instead.

A timer has no target. Its `seconds`, `close_session` and `note` together say what it is for, so
only a call with the same three values in the same turn repeats it. A timer with another `note`, or
without one, is another timer, and each wake gives back its own note.

A refusal of invalid arguments (`invalid_request`) names the field and its rule, or the rule
between fields that the call breaks. It does not repeat the value that the agent sent.

## Choose a PR wait

With `kind: "pr"` and a PR URL in `pr`, Squawk watches the PR in one of two modes:

- **[Standing PR Watch](#standing-pr-watch) (`watch`):** For a PR this task owns, pass `watch: { wake_on, checks?, seen? }`.
  Squawk maintains one chained, poll-only subscription per `(task, PR)` across turns. Calling
  `squawk_wait` again for the same PR updates `wake_on`, `checks`, `seen`, `head_sha`, `note` or
  `timeout_seconds` in place via `WaitEngine.refresh`, keeping the same `watchId`, cursor, and
  wake counter. `squawk_cancel_wait` withdraws the chain.
- **One-shot wait (`until`):** For an external or dependency PR this task does not own, pass
  [`until: "checks"`](#one-shot-checks-waits) (the default) or [`until: "merge"`](#one-shot-merge-waits). The ordinary merge target ignores queue
  removal; use `wake_on_conflict: false` to ignore conflicts too. (`until: "merge_or_blocked"`
  was removed in hearsay-tools/squawk#5189; use Standing PR Watch with `merge_blocked` instead.
  Saved runs written by earlier versions still load cleanly.)

Only `merged` confirms success. The optional `timeout_seconds` defaults to 1,800 and accepts
1–7,200. For a one-shot PR wait (`until: "checks" | "merge"`), `timeout_seconds` is the total wait
deadline: when it passes, the wait ends with `deadline`. For a Standing PR Watch (`watch`),
`timeout_seconds` sets the rolling entry deadline value renewed on a poll at or after the current
entry deadline (capped by `watchExpiresAt`), not on every poll; it does not
bound when an idle 3-minute poll wakes or how long the run stays parked, and it never wakes the
agent. The 7-day `watchExpiresAt` lifetime and 20-delivery `wake_cap` bound a standing watch, so
the `deadline` that `squawk_wait`, `open_waits` and the cockpit report for it is `watchExpiresAt`.

A PR wait reads the PR through the forge that serves
the URL's host: the bundled GitHub forge serves `github.com` and needs `gh` and access to the
repository; a forge plugin can add another host, with `/pull/N` or `/pulls/N` URLs. A host that
no forge serves is refused with `unsupported_host`. `until: "merge"` works on every forge.
`until: "checks"` (or a standing watch with `checks_settled` / `check_failed`) needs a forge
that reports checks (`readChecks`), a standing watch needs `readLifecycle`, and `feedback` needs
`readFeedback`; a forge without them refuses the wait with `unsupported_host` and names itself.
A forge read that fails is retried inside the deadline or watch lifetime. Tool startup itself
makes no forge request.

## Timers

With `kind: "timer"`, set `seconds` (60–604,800, which is 7 days) and an optional
[`note`](#notes-and-repeats). Squawk wakes the agent after that interval. No configuration or
worker permission is needed. A timer whose time passed while Squawk was stopped or the computer
slept fires once: after a restart, or at the next check. Squawk checks timers over 2 hours every hour.

A timer of up to 2 hours keeps the agent's session and its slot. Pass `close_session: true` to
release both. A timer over 2 hours always releases them. The session then closes after 15 minutes
without activity, and the wake-up reopens the same conversation. Another open wait or timer that
keeps the session, or a native subagent that still runs, keeps it open. A command that the agent
left running in a session that closes may stop, so the answer to such a timer tells the agent to
start it with `hsq job start`.

A job can outlive the agent session. On Linux, stopping or restarting the Squawk service
ends the processes its sessions started. With `KillMode=control-group`, systemd stops every
process in the service's control group, including `hsq job` commands and Squeal daemons.
Detaching a process does not take it out of that group. Squawk keeps the job's files
while the task is live, not the running command. After a restart, run the original `hsq job start`
command again or restart the Squeal daemon with `squeal start` in the affected worktree.

A timer lets one task do periodic work in one conversation, for example "check the error log every
morning and report what is new". For a new task at each occurrence, use an automation instead.

With **Monitoring wake-up** turned off in **Settings → Resources**,
`squawk_wait` refuses a timer (`timers_disabled`). Once the automatic-wake budget is spent,
it refuses one with `wake_budget_spent`, and a run with nothing else to wait on waits for you.
The budget is kept on the task, so a cockpit restart keeps it; a message from you or a Continue
starts it again.

### Timer wake-up limit

A task gets 40 automatic turns, and timers share them with the other
[automatic turns](#wait-limits). To let timers wake a task more often, set its timer wake-up limit:
a number from 1 to 10,000, or no limit. Squawk uses the first value it finds:

1. The task: **New task**, **Task settings**, or `hsq task start --wake-limit <n|none>`.
2. The workflow: the **Workflows** builder, or `wakeLimit: 100` or `wakeLimit: none` in its file.
3. The project: **Settings → Agent defaults**, or `wakeLimit` in `.ai/squawk/config.json`. Tasks that
   automations start use it too.

With a limit set, timers have their own count. The other automatic turns keep their limit of 40,
and each timer wake-up starts that count again. When a task reaches its timer limit, it waits for
you. Your message starts the count again. A higher limit applies from the next timer, and does not
restart a task that already waits.

With no limit, timers can wake the task again and again until the agent finishes or you stop it,
and each wake-up uses tokens. Only you can set the limit: an agent cannot change its own or set one
for a task it starts, and workers always keep the 40 shared automatic turns.

## GitHub Actions without a PR

Use `kind: "workflow_run"` with the bundled GitHub feature and `gh` access to the
repository on github.com. No PR URL or timer is needed. Supply `repository` and one target:

```json
{ "kind": "workflow_run", "repository": "owner/repo", "run_id": 12345, "run_attempt": 2 }
```

- `run_id` follows the latest attempt. When requesting a rerun, set `run_attempt` to
  the minimum attempt to accept. Otherwise the previous completed attempt can wake you.
- `branch` pins the branch's commit on the first successful read. `head_sha` selects a
  full 40-digit commit directly. Squawk waits for matching runs to appear and then for
  all matching runs it sees. Use `workflow` (file name or numeric workflow ID) to narrow
  the set, but not with `run_id`. A later push does not move the pinned commit.
- For the **next** run, give `branch`, `workflow` and one exclusive lower bound:
  `after_run_id` (a run in the repository) or `after_timestamp` (UTC, for example
  `2026-03-01T10:00:00Z`). Squawk selects the first new run, not another attempt of
  the old run. Use this mode for a dispatch that does not yet have a run ID.

```json
{ "kind": "workflow_run", "repository": "owner/repo", "branch": "main", "workflow": "nightly.yml", "after_run_id": 12345 }
```

`until: "completed"` (default) waits through an early failed shard. `until: "fail_fast"`
can wake on a failed job before the run completes. The observation lists each run's ID,
commit, attempt, status, conclusion and failed job names. A pending run has no final
conclusion. A workflow result does not approve a PR or confirm a merge.

`timeout_seconds` is 1–7,200 (default 1,800). Squawk retries temporary GitHub
failures and inconsistent page counts or duplicate IDs across pages until that deadline.
Expiry returns `deadline`, not success. A permanent failure, malformed response or
output over the limit returns `error`. The cockpit and `hsq task status`
show the GitHub Actions target. The wait and its deadline survive a restart, settlement
costs no automatic wakes, and `squawk_cancel_wait` stops the wait without cancelling CI.

## Standing PR Watch

A Standing PR Watch uses chained one-shot wait entries sharing a stable `watchId`. When a
non-terminal trigger fires, Squawk atomically resolves the current entry (producing its unique
lifecycle input `id === entry.id`) and inserts a successor `open` entry with the same `watchId`,
updated cursor/fingerprint state, and incremented `watchWakeCount`. The chain ends only on
`merged`, `closed`, `squawk_cancel_wait`, the 20-delivery safety cap (`wake_cap`), the 7-day
lifetime limit (`watchExpiresAt`), a fatal forge error, or run Stop/Cancel.

Supported `watch.wake_on` triggers (`merged`, `closed`, `deadline`, and `error` are always active):

- `checks_settled`: Checks in scope (`required` or `all`) finish on the current head (pass, fail,
  cancel, stuck, `startup_failure` with the run URL, or `no_checks`).
- `check_failed`: A deciding check fails, cancels, sticks, or hits `startup_failure`; stays
  asleep on pass. Suppressed while `isInMergeQueue` is true so merge-group re-grouping never
  causes false wakes.
- `feedback`: New submitted review, review dismissal, `reviewDecision` change, new review thread,
  new thread reply, thread resolved/reopened, or new PR conversation comment absent from
  `seenCursor`. Comment edits never wake. Feedback deliveries coalesce across a 60-second quiet
  window (capped at 120 seconds from the first unseen event) so multi-comment reviews produce one
  wake.
- `merge_blocked`: Edge-triggered by blocker fingerprint; fires immediately on non-merge
  `RemovedFromMergeQueueEvent`, `AutoMergeDisabledEvent`, draft state, or conflict, and after
  two consecutive `mergeStateStatus === BLOCKED` reads at least 30 seconds apart (including when
  auto-merge is armed). The watch reads the checks in its `checks` scope for this trigger. Outside
  the merge queue, only deciding checks count: the required checks when the head has any,
  otherwise every check in scope. A `BLOCKED` read with a deciding check still running is no
  blocker: the debounce does not start, until a check stays queued for 15 observed minutes. A required check that has not appeared counts as running
  only while a workflow run is active on the head or within 60 seconds of the head appearing. A
  `BLOCKED` read with a failed or cancelled deciding check, or with a workflow run that ended in
  `startup_failure`, fires at once with `mergeBlock.reason: "checks_failed"`, a diagnostic that
  names the checks or the workflow, and the check rows in the result. When `check_failed` is armed, that
  trigger owns the failure and `merge_blocked` does not wake for it again. `RemovedFromMergeQueueEvent` and `AutoMergeDisabledEvent` are suppressed
  while either merge-queue membership (`isInMergeQueue`) or auto-merge (`autoMergeEnabled`) remains
  active, and historical pre-watch events from before the watch started are ignored unless the watch
  has observed a pending merge. A queue removal with `reason: "merged"` keeps the watch open and
  retries after 1, 5, and 15 seconds until GitHub reports `MERGED`.
- `conflict`: `mergeable === CONFLICTING`.
- `head_changed`: Unadopted remote `headSha` change or `baseRefName` change. When the PR is not a
  fork and `git merge-base --is-ancestor <remote> HEAD` succeeds in the task worktree (without a
  worktree, when a push was recorded via `branchPushed`), Squawk adopts the new head, resets check
  tracking and writes a run note, without firing `head_changed`. The branch name does not matter.
  A head change Squawk cannot adopt always fires `head_changed`, even when `wake_on` does not list
  it, and the watch then follows the new head.

Every standing watch wake delivers a bounded PR snapshot (counts, review decision, queue/auto-merge
state, new feedback IDs and author logins — never comment bodies) and a compact `cursor` token.
Pass `watch.seen` with that `cursor` token (and comma-separated node IDs of replies/comments/threads
you wrote or resolved) on the next `squawk_wait` upsert to acknowledge seen items without
self-echoing or losing mid-turn arrivals (`C2`). If you replied after `C2` on a thread and
acknowledged your reply ID, the answered-thread check advances past `C2` silently.

Resource and budget guarantees:

- **Non-blocking input:** Standing watches do not hold queued peer, parent, worker, or Supervisor
  Card inputs (`holdsConversationInput: false`).
- **Slotless park:** Standing watches always park slotless via `park-release` (`keepsSlot: false`),
  holding no agent slot past the 15-minute idle timeout and reopening cleanly on wake.
- **Poll-only:** Standing watches never consume a `CI_WATCHER_LIMIT = 4` permit and never spawn
  `gh pr checks --watch`. They poll through the shared GitHub request gate (30 seconds during
  active checks/queue/auto-merge, 3 minutes when idle/feedback-only, backing off on rate limits),
  capped at 16 concurrent standing watches per cockpit process.
- **Wake accounting:** First delivery of each trigger kind per `headSha`, plus terminal `merged`
  and `closed`, costs `0` automatic wakes. Repeat deliveries of the same trigger on the same
  `headSha` charge `1` wake against the 40-wake budget. Each chain allows at most 20 deliveries
  and 7 days total lifetime.

### Pending Finish on merge and synchronous `squawk_done` gates

When the task is on its final workflow step and holds one open Standing PR Watch whose latest
observed PR state is `OPEN` with merge already in flight (`isInMergeQueue` or `autoMergeEnabled`),
calling `squawk_done` enters **Pending Finish** (`finishes: "on_merge"`, `completes: "task"`):

- The turn parks slotless (`waiting`, `park-release`) with `pendingFinish` recorded on the run,
  keeping the standing PR watch armed and the task worktree alive (`archiveWhenDone`,
  `archiveFinished`, `archiveOnMerge`, and worktree retention all skip `waiting` runs).
- When GitHub reports `MERGED`, Squawk atomically runs the guarded `succeed-merged` exit
  (`waiting -> done`) with **zero extra LLM turns**: matching open `merge_pr` and PR-linked
  `manual` Supervisor Cards are cleared silently (`resolvedBy: "auto-clear"`, no `deliveryPending`),
  moot undelivered PR-card lifecycle notices are marked consumed, the watch chain is cancelled,
  `pendingFinish` is retired, and `archiveWhenDone` is evaluated in the same commit. Non-PR
  non-blocking cards (`start_task`, unlinked `manual`) stay open and preserve the worktree via
  `hasCardArchiveBlocker`. The background 60-second `card-auto-clear` sweep skips runs whose
  `pendingFinish.prKey` matches the merged PR so it never wakes a Pending Finish task.
- A concurrent operator **Stop** (`cancelled`) always wins over `succeed-merged` — the exit guard
  fails and writes nothing.
- Any non-merge event (`CLOSED`, `merge_blocked` including draft change, `check_failed`, `feedback`,
  `conflict`, `head_changed` including base change, fatal forge error, 7-day expiry `deadline`,
  `wake_cap`, or a human message / Continue) clears `pendingFinish` and wakes the agent.
- Pending Finish is restricted to the final workflow step; intermediate steps still settle
  `completes: "step"` immediately.

Two synchronous, zero-network completion obligations guard `squawk_done` on the final workflow step
(both set `bypassOnHumanFinish: true` so operator **Finish** is never blocked, while open
`blocking: true` Supervisor Cards still refuse both `squawk_done` and operator Finish with
`blocking_card_pending`):

- `pr_watch_active` (core): refuses while an open Standing PR Watch has no observed merge in
  flight — including before its first poll (`lastObservationSummary` absent) — or while more than
  one unmerged Standing PR Watch is open. Passes once merge-in-flight is observed (entering Pending
  Finish) or after the watch is withdrawn with `squawk_cancel_wait`.
- `pr_unwatched_open` (GitHub feature plugin): refuses at most once per completion cycle
  (`oncePerCycle: true`) when the task created a GitHub PR with no open PR wait and no cached merge
  observation in `mergedPullRequestObservations`. Calling `squawk_done` a second time in the same
  cycle succeeds. Because `mergedPullRequestObservations` is an in-memory per-process cache, after
  a server restart the cache starts empty and the gate refuses once more until repeated or observed
  merged.

Tasks started with `autoMergePr: true` receive session guidance (`launch-context.ts`) reminding the
agent to supervise its PR with a standing PR watch and use Pending Finish once merge is in flight.

## One-shot checks waits

A checks wait tracks the checks GitHub requires for the PR (`checks:
"required"`, the default), as branch protection or rulesets mark them. A check
that is not required, a check run or a commit status, neither keeps the wait open
nor decides its outcome; the result's `diagnostic` names each one still pending or
failed. A PR with no required check has every check in scope, and the result says
so. `checks: "all"` waits on every check (hearsay-tools/squawk#4392).

GitHub marks a check as required only once it exists, so before CI starts a head
shows no required check. A checks wait therefore also reads, once, the check names
the base branch's rulesets and branch protection require. While no check that GitHub
marks required carries one of those names on the head, the wait does not report `passed`, `skipped` or `no_checks`,
for `checks: "required"` and `"all"` alike. It reads again every 30 seconds. At its
deadline it ends as `deadline`, and the `diagnostic` names each required check the
head never reported. A failed or cancelled check still ends it at once. A repository whose base
branch requires no check, or whose rules the token cannot read, keeps the 60-second
`no_checks` result (hearsay-tools/squawk#4736).

A CI wait stays pending while any check in scope is pending. With every check in
scope, it also stays pending while any GitHub Actions workflow run on its captured
head commit is incomplete, even when a rerun temporarily hides that run's checks.
It checks again every 30 seconds within the original deadline. Once those runs
complete, it reads the checks again to decide the result. A result describes what
GitHub reported; it does not predict workflows that have not appeared yet or grant
merge approval.

### Check results and retries

Squawk reports passed, failed, cancelled or skipped checks, no checks, a workflow
that never started (`startup_failure`), changed head, timeout or an operational
error. It watches the registered commit: a new PR head is reported separately, and
the agent decides whether to wait again. Right after a push, the agent passes the
pushed commit as `head_sha`; for up to 60 seconds, a different head then means that
GitHub has not caught up yet, and the wait keeps watching the pushed commit. The
first observation runs immediately. Later polls read the PR head and the checks
together every 30 seconds, and no setting changes that interval.

The checks decide the outcome as follows (hearsay-tools/squawk#3972):

- Only the newest run of each check counts. A check that has a conclusion is
  settled, even when GitHub still shows it as running; a timeout names such stale
  records.
- Required checks decide a cancellation and an early failure. A failed required
  check ends the wait at once. A cancelled check that is not required, such as a
  superseded review signal, never makes the outcome `cancelled`. When no check of
  the head is required, every check counts as required.
- When the checks have settled, Squawk reads the head's workflow runs once. A
  workflow whose newest run ended `startup_failure` created no job and no check: the
  wait reports `startup_failure` and names the run. A newest run that concluded
  `failure` makes the outcome `failed`, even when every check passed.

Four watchers run concurrently; queued waits retain their original deadline. Results are bounded
observations, not merge approval or evidence that every expected workflow appeared.
The agent still decides its next action; CI success never completes the task or
accepts review. A wait ends only when its own result arrives, its deadline passes,
or someone cancels it: the agent with `squawk_cancel_wait`, or Squawk when the task
is stopped, finished, cancelled or deleted. A human message wakes the agent without
closing any wait, and every delivered turn ends with a list of the waits still open.
CI never answers a pending human question. If the agent's session fails or closes while a
result is owed, Squawk retries the delivery after 15 and then 30 seconds; a third
failure marks the task failed and keeps the result. Continue delivers it, and Stop
discards it and leaves the task failed.
Controller recovery can replay an
observation after an ambiguous delivery checkpoint, identified by its stable
lifecycle input ID.

## One-shot merge waits

A merge wait (`until: "merge"`, hearsay-tools/cezarion#1425) reads the PR's state at
once and then every 30 seconds within its deadline. It ends as `merged` only when
GitHub reports the PR merged, with the merge time and merge commit when GitHub gives
them, and as `closed` when the PR closed without merge. Green checks keep it open,
and so does a new head commit. A merge wait holds none of the four watcher slots, so
long merge waits never delay a checks wait. By default both targets also end as
`conflicting` when the PR has merge conflicts. Set `wake_on_conflict: false` when the
agent watches a PR it does not own, such as another agent's PR its work depends on:
it cannot resolve those conflicts. With `until: "checks"`, GitHub often runs no
workflows on a conflicting PR, so such a wait usually ends as `no_checks` or at its
deadline. A checks wait and a merge wait on the same PR are two waits.

## Questions for you

`squawk_ask` opens a blocking question card with one to four questions. Select
an option or type an answer. A task can have up to five open agent-created
cards, including questions and other Supervisor Cards. One live native runner
question can appear in addition to those five.

Squawk returns `squawk_ask` answers together once all blocking cards have been
answered or cleared. An answer to a live native question goes straight to the
runner, even when other cards are still open.

An agent can attach evidence to a question or another card: a picture, a table,
a checklist, a short Markdown note or a link to a published file. It publishes a
picture or file first with `hsq artifact publish`. A card takes at most six
attachments and 16 KiB in total. If the file is deleted later, the card shows
"Attachment no longer available" and you can still answer it.

An agent can withdraw its own question with `squawk_action` (clear) or by
passing the card ID to `squawk_cancel_wait`. It can use the shared wait ID only
if that question is the only open blocking card. A native runner question that
you already see cannot be withdrawn. Only your answer ends it.

### Restart and MCP-reconnect ask continuity

Open `squawk_ask` cards live durably on the run (`run.cards`) behind its `kind: "card"` barrier
wait, so they survive cockpit restarts and MCP server reconnects even when the session's MCP
server identifier changes. On cockpit restart, saved legacy human-wait asks convert once into
open `question` cards, recovered native runner asks demote to ordinary blocking `question` cards
on the barrier, and asks interrupted between `ask.requested` and `run.cards` restore from the
event log.

Repeating the same `squawk_ask` payload (same `context`, `questions`, and `attachments`) returns
the existing open card (`card_id` and barrier `wait_id`) instead of creating a duplicate card.
When a live runner reconnects only its MCP server (`createCiMcpServer` -> `GET /api/v1/tools`),
Squawk reads open human waits and open blocking `question` cards live via `openHumanWaitsNotice`
(`packages/cezar/src/workflows/run/launch-context.ts`) and appends them to the MCP `initialize`
instructions as a point-in-time snapshot with their card/wait IDs, question headers, and
guidance to follow any newer answer delivered in the conversation. When a session relaunches or
resumes (`launchOpening`), Squawk reads the same point-in-time notice at delivery time and
appends it to that opening message (not to the persistent session system prompt, so answered
questions never stay stale in later turns).

### Reply-format readers

Structured question answers are formatted as `<header>: <answer>` lines with an optional trailing
`\n\nAdditional comments:\n` block. Changes to that reply format must stay in sync across all four
readers:

- `packages/cezar/src/runners/opencode/opencode-questions.ts` (`questionAnswers`)
- `packages/cezar/src/runners/codex/codex-questions.ts` (`userInputAnswers`)
- `packages/cezar/src/runners/antigravity/ask-question.ts` (`antigravityAnswer`)
- `packages/web/src/routes/task-thread/ask-answers.tsx` (`AskAnswers`, `splitAnswers`, `splitComment`)

## Finishing a task

When the work is done and verified, the agent calls `squawk_done` with an optional
`summary`. Unless [Pending Finish](#pending-finish-on-merge-and-synchronous-squawk_done-gates)
applies, the task finishes at the end of that turn: its open waits are cancelled and the summary is
written as a note. In a workflow step that is not the last, `squawk_done` finishes that step
and Squawk starts the next one. `squawk_done` refuses while owned workers are live or uncollected,
a worker question is unanswered or a question to you is still pending, and says what to do first.

It also refuses with `process_wait_active` while a command the agent waits for (`kind: "process"`) is
still running, in every workflow step and each time the agent calls it (hearsay-tools/squawk#5846). To
get the result, the agent ends its turn, and Squawk wakes it when the command ends. If the agent does
not need the result, it cancels the wait with `squawk_cancel_wait` and calls `squawk_done` again. Your
own **Finish** still works, and cancels the wait. Open timers and
one-shot PR waits do not refuse it.

It also refuses with `native_subagent` when a native subagent calls it, each time
(hearsay-tools/squawk#5865). Only the agent that Squawk started can finish the task; a subagent
returns its result to the agent that started it. The refusal changes nothing in the task: its waits,
its messages and a `squawk_done` that was already accepted stay as they are. Squawk identifies the
caller from data that the runner gives, never from the text of the call, and a caller that the data
does not identify counts as the task's own agent:

| Runner | What identifies a subagent |
| --- | --- |
| Codex | `parent_thread_id` in the MCP request's `x-codex-turn-metadata` |
| Claude | The MCP request has only the tool call's ID. Squawk refuses it when the session's stream has already shown that ID in a subagent's message. Claude writes that message first, but nothing makes Squawk read it first, so a call that arrives earlier is accepted. A typed command that runs as a fork is the only agent of its turn, so it can finish the task |
| Antigravity | `antigravity.google/parent_conversation_id` in the MCP request |
| OMP (plugin) | `agent.parentId` in the tool call's context |
| OpenCode | The MCP request has no caller. Squawk's OpenCode plugin refuses the call before the request when the calling session has a parent session. If OpenCode cannot look that session up, the call is accepted |
| Pi | Pi starts no native subagents. A Pi extension can add them, and Pi does not tell Squawk about those |

It also refuses while a result or a message for the agent is still to be delivered (`input_pending`), returning ready wait results and queued messages directly in `delivered` to handle in the current turn while keeping any items already handed to the harness in `owed`.
A result or a progress message that arrives after an accepted `squawk_done` is delivered first, and the
task finishes when that turn ends, without spending the automatic-wake budget. A message from you, a
new request from another task, a failed result, or a wait or question the agent opens withdraws the
done, and the agent must call it again.

At milestones the agent calls `squawk_report` with a short report: a headline, where the task
stands, what is done, what is next, decisions with their reasons, risks and links. Squawk keeps the
last report with the task. The call ends no turn and changes no wait, card or task state. When a
root task that sent no report calls `squawk_done`, the answer is still an acceptance, and its
`reminder` asks for the report before the turn ends.

The optional `stage` says what the agent is doing: `plan` the work, `build` the change,
`verify` it or `deliver` it. For example, an agent can report `stage: verify` before it opens a
pull request. This stage stays until the next declaration or a change in the stage Squawk
[derives from the task](workflows.md#task-stages). Omitting `stage` does not clear it.

Squawk checks the worktree before it records a stage. It uses the last known pull request checks
without asking GitHub. If git takes more than three seconds, Squawk accepts the report without
the new file count. The end of the turn can then record that change after the report.

Read the report in the task's [brief](workers.md#read-a-tasks-brief).

An autonomous task does not wait for you until its automatic-wake budget is spent. When the
agent's harness neither acknowledges nor answers an autonomous nudge within 5 minutes, Squawk
writes a note that names the nudge and closes the session. The task then waits for a Continue,
with no question to you.

## Wait limits

A run can have up to **16 open waits**. `squawk_wait` handles PRs, GitHub Actions,
requests, processes and timers. Use `squawk_ask` for questions. For supervised workers
and peer tasks, use [`task_wait` or `hsq task wait`](workers.md#wait-for-workers).
Inside a task the call holds briefly, then parks if nothing matches (timeout
1–7,200 seconds, default 600). External clients use the same route,
`POST /api/v1/p/:projectId/runs/wait`, without parking the task. They select
`attention` or `settled` or both, and mode `one`, `any` or `all`.

The automatic-wake budget is separate from the open-wait limit:

- Supervised-worker waits, request waits, one-shot PR waits, GitHub Actions waits and unmatched
  peer or process deadlines cost no automatic wakes.
- A peer match, a peer message that starts a turn, a non-deadline process result,
  a timer, a no-wait nudge or a native subagent safety timeout costs one wake. With a
  [timer wake-up limit](#timer-wake-up-limit) on the task, a timer costs one timer wake-up instead.
- [Standing PR Watch](#standing-pr-watch) counts repeat deliveries per head.

`squawk_wait` returns the wait ID, deadline and open waits. Use
`squawk_cancel_wait` to close one by ID. The agent ends its turn to wait, with no
marker required. The run is then `waiting`, and the pill reads **waiting for CI**,
**waiting for merge** or **monitoring** rather than Needs you. The Overview and the Session activity
popover list every open wait in one list: **Waiting for CI — owner/repo#N** or **Waiting for merge —
owner/repo#N** with a PR link and the deadline, or **Next automatic check** with its time and note.
A row that offers an action, such as **Stop watching PR** on a Standing PR Watch, has a `⋯` menu.
**CI result ready — resuming** means Squawk will deliver the result automatically.
The agent may already have started its next turn. You do not need to send a message. A run parked
on CI or a timer keeps its agent slot, a monitoring slot when one is free, so the
wake usually starts at once. Claude's `ScheduleWakeup` opens a timer in the same list.

## Tool availability

Every agent session needs these tools. Squawk starts a private local socket for them,
in the system temporary directory, when the first session of a cockpit launches. If it
cannot start, for example because that directory is full or not writable, the task fails
before the agent starts. The error names the cause and the fix: free space or fix the
permissions, then Continue the task. A task woken by a wait retries with the usual backoff.
The cockpit and other tasks keep working, and the next launch tries again.

The deprecated `cezar_wait_for_ci` tool was removed (hearsay-tools/cezarion#1236):
call `squawk_wait` with `kind: "pr"` instead. `kind: "ci"` itself was replaced by
`kind: "pr"` (hearsay-tools/cezarion#1425) and is refused with a message that names
the new spelling.

The adapters are bundled for Claude (including `claude-cli`), Codex, OpenCode,
Pi and Antigravity (through its private `squawk` MCP bridge). Internal socket/capability environment values are runtime wiring,
not settings to create or share. If the tool is unavailable or denied, its error
is surfaced while ordinary tasks continue.
