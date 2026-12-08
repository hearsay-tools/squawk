# Waiting for PR checks, merges and timers

An agent waits on something outside its turn with `squawk_wait`. With `kind: "pr"` and
a PR URL in `pr`, Squawk watches the PR outside the model: its checks
(`until: "checks"`, the default), its eventual merge (`until: "merge"`), or a merge
the agent has requested (`until: "merge_or_blocked"`). The last target wakes when
the PR merges, closes, conflicts, or is neither queued nor scheduled for auto-merge.
It includes any known queue-removal or auto-merge-disable reason. A pending queue
slot or enabled auto-merge keeps it open. A queue removal because the PR merged also
keeps it open: GitHub can read the PR as open for a moment after the queue merges it,
so while the PR still reads as open, Squawk reads it again after 1, 5 and 15 seconds,
then every 30 seconds. The wait still ends on `merged`, a closure, a conflict or its
deadline, whichever comes first. The ordinary merge target ignores queue
removal; use `wake_on_conflict: false` for a dependency wait that also ignores
conflicts. Only `merged` confirms success. The optional
`timeout_seconds` defaults to 1,800 and accepts 1–7,200. With `kind: "timer"`,
`seconds` (60–7,200) and an optional `note`, Squawk wakes the agent at that time and
hands the note back. No authored configuration or worker delegation permission is
needed. A PR wait reads the PR through the forge that serves the URL's host: the
bundled GitHub forge serves `github.com` and needs `gh` and access to the repository;
a forge plugin can add another host, with `/pull/N` or `/pulls/N` URLs. A host that no
forge serves is refused with `unsupported_host`. `until: "merge"` works on every forge.
`until: "checks"` needs a forge that reports checks, and `until: "merge_or_blocked"`
one that reports merge progress; a forge without them refuses the wait with
`unsupported_host` and names itself. A forge read that fails is retried inside the
deadline. Tool startup itself makes no forge request. With **Monitoring
wake-up** turned off in **Settings → Resources**, `squawk_wait` refuses a timer
(`timers_disabled`); once the automatic-wake budget of 40 is spent, it refuses one
with `wake_budget_spent`, and a run with nothing else to wait on waits for you. The
budget is kept on the task, so a cockpit restart keeps it; a message from you or a
Continue starts it again.

A checks wait waits on the checks GitHub requires for the PR (`checks:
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

The agent asks you with `squawk_ask`, a card of one to four questions in the ask
format. A question with two to four options shows them as choices; a question without
options is open, and the card shows a text box for your answer. The task reads Needs
you once the turn ends, and your next message answers it. `squawk_wait` takes PR, request,
process and timer waits only, and points an agent that asks it for a human wait to `squawk_ask`. Tasks wait on supervised workers or peer tasks with `task_wait` (or `hsq task wait`), which holds `POST /api/v1/p/:projectId/runs/wait` briefly and parks a task actor (`timeoutSeconds` 1–7,200, default 600) when the hold ends unmatched; external clients use the same route (`for`: `attention` and/or `settled`; `mode`: `one`, `any` or `all`), which evaluates targets with the same `matchTaskWait` rules and never parks. Supervised-worker waits, request waits, PR waits, and empty peer-wait or process-wait deadlines (timeout/deadline with no match) cost 0 automatic wakes; substantive peer-wait outcomes, peer messages that open a wake turn, non-deadline process-wait outcomes, timers, and no-wait nudges cost 1 wake each against the 40-wake budget. A run
has one question to you at a time, and the agent cannot cancel it once you have seen
it. A native question opens the same kind of wait. When the work is
done and verified, the agent calls `squawk_done` (an optional `summary`), and the task
finishes at the end of that turn: its open waits are cancelled and the summary is
written as a note. In a workflow step that is not the last, `squawk_done` finishes that step
and Squawk starts the next one. `squawk_done` refuses while owned workers are live or uncollected,
a worker question is unanswered or a question to you is still pending, and says what to do first. It
also refuses while a result or a message for the agent is still to be delivered (`input_pending`), returning ready wait results and queued messages directly in `delivered` to handle in the current turn while keeping any items already handed to the harness in `owed`.
A result or a progress message that arrives after an accepted `squawk_done` is delivered first, and the
task finishes when that turn ends, without spending the automatic-wake budget. A message from you, a
new request from another task, a failed result, or a wait or question the agent opens withdraws the
done, and the agent must call it again. An
autonomous task does not wait for you until its automatic-wake budget is spent. When the
agent's harness neither acknowledges nor answers an autonomous nudge within 5 minutes, Squawk
writes a note that names the nudge and closes the session. The task then waits for a Continue,
with no question to you.

A run can have several waits open at once, up to 16. Each answer carries the
wait's id, its absolute deadline and the list of waits still open, and
`squawk_cancel_wait` closes one by its id. The agent ends its turn to wait, with no
marker required. The run is then `waiting`, and the pill reads **waiting for CI**,
**waiting for merge** or **monitoring** rather than Needs you. The header lists every open wait: **Waiting
for CI — owner/repo#N** or **Waiting for merge — owner/repo#N** with a PR link and the deadline, or **Next automatic check**
with its time and note. **CI result ready — waiting for capacity** means the
observation is owed to the agent and its wake turn has not started yet. A run parked
on CI or a timer keeps its agent slot, a monitoring slot when one is free, so the
wake usually starts at once. Claude's `ScheduleWakeup` opens a timer in the same list.

Every agent session needs these tools. Squawk starts a private local socket for them,
in the system temporary directory, when the first session of a cockpit launches. If it
cannot start, for example because that directory is full or not writable, the task fails
before the agent starts. The error names the cause and the fix: free space or fix the
permissions, then Continue the task. A task woken by a wait retries with the usual backoff.
The cockpit and other tasks keep working, and the next launch tries again.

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
  `failure` makes the outcome `failed`, even when every check passed. Four watchers run concurrently;
queued waits retain their original deadline. Results are bounded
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

The deprecated `cezar_wait_for_ci` tool was removed (hearsay-tools/cezarion#1236):
call `squawk_wait` with `kind: "pr"` instead. `kind: "ci"` itself was replaced by
`kind: "pr"` (hearsay-tools/cezarion#1425) and is refused with a message that names
the new spelling.

The adapters are bundled for Claude (including `claude-cli`), Codex, OpenCode,
Pi, OMP and Antigravity (through its private `squawk` MCP bridge). Internal socket/capability environment values are runtime wiring,
not settings to create or share. If the tool is unavailable or denied, its error
is surfaced while ordinary tasks continue.
