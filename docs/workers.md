# Owned workers

A worker is a task that another task starts and supervises. Each worker uses a
separate paid agent session. Worker limits cap resources, not spending.

- **For edits**, give each worker its own worktree and a separate set of files.
  It starts from a commit, not the parent’s uncommitted changes.
- **For a review of the files as they are now**, choose a [shared workspace](#shared-workspace).
  A shared worker can write to those files. Say whether it may edit them.
- **For focused analysis inside one session**, a runner’s [native subagent](#native-subagents)
  needs no Squawk worker or cleanup.

## Task settings

Both switches are on by default. Change them in the new-task form or under
**⋯ → Task settings** on the root task. They apply to the entire family, including
workers it already started. Older tasks with no saved values count as on.

| Switch | What happens when you turn it off |
| --- | --- |
| **Allow Squawk workers** | Agents cannot start or resume workers or discover host runners and models. This includes starts still awaiting acceptance. Accepted work continues. You can still inspect, wait on, collect, stop and remove existing workers. |
| **Allow task messaging** | Peer tasks cannot discover, wait on or send new messages to each other. Replies to earlier requests still arrive. A supervisor and its direct workers can still communicate. |

For a top-level `hsq task start` or `hsq run`, pass `--no-workers` / `--workers` or `--no-messaging` / `--messaging`.
For automations, set `task.allowWorkers` or `task.allowMessaging` to `true` or `false`.
To change the project defaults for new tasks, open **Settings → Workers** (default worker access and delegation layers up to 3 hops / 4 task layers: root → L1 → L2 → L3) or **Settings → Messaging** (default peer task messaging), or set `allowWorkers`, `allowMessaging`, or `spawnGrant` in `.ai/squawk/config.json` (or via `PUT /api/v1/config`). A workflow in `.ai/squawk/workflows/` (editable in **Workflows → Worker delegation & access**) may also set top-level `allowWorkers`, `allowMessaging`, and `spawnGrant` for root tasks started with that workflow; workflow settings override project defaults (and per-task flags, the new-task composer, or automations still override `allowWorkers` and `allowMessaging`). Worker spawns ignore workflow delegation fields and inherit only their supervisor's child grant.
Neither switch changes native subagents.
These settings control cooperation, not process isolation.

## From start to cleanup

1. Ask the agent to start a worker with a clear task and workspace. Supply any
   context it needs. It does not receive the parent’s conversation.
2. [Wait for the result](#wait-for-workers) and answer any worker questions.
   A timeout stops the wait, not the worker.
3. [Collect the latest settled result](#collect-and-review-results). Review the
   changes and integrate the commits you want. Collection does not merge them.
4. [Clean up](#remove-a-worker) when you no longer need the worker.
   **Discard work and clean up** deletes work that a normal cleanup protects.

## Shared workspace

`hsq worker spawn --workspace shared` starts a worker in the directory its parent works in: the
parent's worktree, or the repository root for a parent that runs in place. For a root task, the
default is `--workspace isolated`: the worker gets its own worktree and branch.

A shared worker starts at the parent's HEAD, and its record keeps that commit as `baselineSha`. With
`--workspace shared`, `--baseline parent-head` is accepted and changes nothing, because that is the
commit a shared worker starts at; any other `--baseline` value is refused. `--attach` is refused
too: the file is already in the directory the worker runs in. Text context and baseline files work;
Squawk copies each baseline file from its commit into the worker's own data directory, never into
the parent's worktree, and `hsq worker inspect` reports those paths.

A shared worker has none of the things an isolated worker owns:

| An isolated worker has | A shared worker |
| --- | --- |
| Its own worktree and branch | Has neither. Its workspace record names the parent's directory (`path`) and the task whose directory it is (`hostRunId`) |
| Autosave commits | Never: Squawk commits nothing in the parent's worktree for it |
| `worktreeSetup` and `worktreeTeardown` commands, personal agent config copied in | Never run or copied |
| A diff (`hsq worker diff`, `diff` in the collected result) | None: `diff` is `unavailable` with reason `unsupported`. Read `changes` instead |
| Commit, push, pull request and worktree removal on its task page, and a preview | Not offered. The server refuses commit, push, pull request and removal with `this worker runs in its parent's worktree`, and starts no preview |
| A worktree and a branch that destroy removes, under the worktree mutation lock | Destroy stops only the worker's own process scope and ends with `remaining: []` and `deleted: []`. It skips `worktreeTeardown`, takes no worktree mutation lock, and leaves the parent worktree's files, branch, Squeal daemon, and running test app untouched |

Squawk does not prevent a write, and the report does not say who made a change. **Two agents work in
one worktree:** an edit, a commit or a checkout by the parent, by another shared worker or by a
human during the worker's run shows as changed too. Give a shared worker a task that reads (a
review, an analysis), and say in the task text when it may write. Its session prompt tells it that
it shares the parent's worktree and must not write there unless its task says so. Do not change the
same files in the parent while it runs.

While a shared worker is queued, running, waiting or being destroyed, Squawk does not reclaim or
remove the directory it works in: retention skips its host task, and the cockpit refuses to remove
that task's worktree or delete its branch until the worker has ended or is cleaned up. The other
direction holds too: while such a removal or reclaim runs, a Continue of the shared worker is
refused and a queued one stays in the queue. The worker's own task page reads its files, changes and
transcript file links from that directory.

Launch and Continue check that the recorded directory still exists and is a worktree of this
repository. If it is not, the worker fails with the reason; Squawk creates nothing in its place.

### Change report

Squawk records the directory's state when the shared worker's first session starts and again each
time the worker settles: the HEAD commit, the checked-out branch (or a detached HEAD), the content
of the index, tracked changes and untracked files. Ignored files are not part of it; that includes
Squawk's own run files in a repository root, which the `.gitignore` in its data directory ignores.
`hsq worker collect` returns the comparison as `changes`:

- `{ "state": "unchanged" }`: nothing in the record changed.
- `{ "state": "changed", "paths": [...], "truncated": false, "headMoved": false, "branchMoved": false, "indexMoved": false }`: `paths` lists at most 100 changed paths, and `truncated` says that more changed.
- `{ "state": "unavailable", "reason": "..." }`: Squawk could not record or read a state, for example because the worker never started a session.

The comparison always starts at the first session, also after a Continue or a restart. While the
worker runs, `collect` compares with the directory as it is at that moment. A settled worker is
compared only with the state recorded when it settled; when Squawk could not record that state,
`changes` is `unavailable`, so a later edit is never reported as part of the worker's run. A worker
whose session crashed with its controller has no change report: Squawk learns of its end only later,
so `changes` is `unavailable` for it.

Squawk compares content, with these limits:

- A changed or untracked file of at most 8 MiB is compared by a hash of its content, up to 64 MiB of content for one recorded state. A file past either bound is compared by size, modification time and mode, so a same-size rewrite that restores the modification time does not show for it. Where both states hold the content hash, a change of the modification time alone does not show; a change of the executable bit does.
- Squawk reads content only inside the worker's directory and follows no link. A symbolic link is compared by its target path. A file under a directory that was replaced by a link to a place outside is compared by size, modification time and mode.
- The capture is not a security boundary. A directory that is swapped for a link while Squawk reads the state can make it hash a bounded number of bytes of another file; Squawk stores only the hash.
- A submodule, or another nested repository, is compared by its own HEAD, index, changes and untracked files, three levels deep; a deeper one by its HEAD only.
- A file that was changed and then changed back reads as unchanged.
- One recorded state keeps 5,000 changed or untracked paths with content. The rest are compared together by size, modification time and mode; a change among them reads as `changed` with `truncated: true` and no path.
- An end state belongs to one execution of the worker. After a Continue, the end state of the earlier execution is not used.

## A worker that starts a worker

A worker that a root task started may start one worker of its own, for example to review its change
before it reports. That worker always runs in a shared workspace, in the directory of the worker
that started it.

```sh
hsq worker spawn --request-id <UUID> 'Review my last commit; do not edit files'
hsq worker wait <worker-id>
# If parked, end the turn. Collect only after the worker settles.
hsq worker collect <worker-id>
hsq worker destroy <worker-id>
```

- **Default workspace kind.** A spawn that names no `--workspace` uses the first kind in the caller's grant order (`isolated` for a root task, `shared` for a worker under the default grant). When a project's `spawnGrant` allows a worker to start both `owned-isolated` and `shared` workers, omitting `--workspace` selects whichever kind is listed first (`isolated` only when `owned-isolated` is first) — pass `--workspace isolated` for independent edits or `--workspace shared` explicitly for read-only reviews in the caller's worktree. When only `shared` is allowed, `--workspace isolated` is refused and the answer names the allowed kinds. `--attach` and a `--baseline` other than `parent-head` are refused for every shared worker, so `hsq worker spawn --workspace shared --baseline parent-head ...` works from a root and from a worker alike.
- **One at a time.** A worker may have one outstanding worker. It destroys the finished one before it starts the next; destroy of a shared worker is immediate, stops only that worker's own process scope, and leaves the parent worktree's files, branch, Squeal daemon, and running test app untouched. A second spawn while the first is outstanding answers `capacity_limit` and says so. The worker that was started this way cannot start a worker.
- **The family stays flat.** The root task holds every receipt, every message and every limit: 32 outstanding workers and 1,024 creations count the workers of its workers too. Each worker record carries its top-level `supervisorRunId`, naming the task that started it.
- **Messages and questions follow the supervisor.** A worker and the worker it started message each other with `hsq message`; "your parent" in a worker's prompt is its supervisor. The root and a worker's worker cannot message each other. When a worker started by another worker calls `squawk_ask`, Squawk keeps it as a pending ask on that task and sends a `source: 'lifecycle'` inbox notice to its direct supervisor, which answers via `task_send` (`askSeq`), `hsq task send --ask-seq`, or `hsq worker answer`.
- **Waits and results follow the supervisor.** The supervisor waits on its worker (`task_wait`, `hsq task wait`, or `hsq worker wait`), and the settlement wakes the supervisor, not the root. Each task stores its own result under `runs/<id>-results/`; `task_result` / `hsq task result` / `hsq worker collect` read it and acknowledge the latest settled revision on the supervisor (`POST /runs/:id/result/acknowledge`), and both the supervisor and the root can read it. `task_list` / `hsq worker list` shows a worker the workers it started, and shows a root its whole family with each worker's `supervisorRunId`.
- **The same done gate.** A supervisor's first `squawk_done` with a live or uncollected worker is refused once with what to do. For a live worker, the second makes Squawk wait for it and wake the supervisor. An uncollected result needs `task_result` (or `hsq worker collect`); a second done does not wake on it by itself. As for a root, the gate also holds the supervisor's open requests (when `features/conversations/` is loaded), and it keeps holding them after every worker the task started is destroyed or deleted: cancel a request you no longer need, or wait for its reply.
- **Endings.** A worker that fails, is cancelled, is stopped or is destroyed gets the live workers it started cancelled, because they work in its directory. A failed root still keeps the live workers of its family, and they continue. Destroy of a worker first stops and destroys the workers it started. A worker that another worker started continues only while that worker is live: after its supervisor settles in any way, failed included, continue the supervisor first.
- **What the root still controls.** The root task may inspect, wait on, collect, stop and destroy every worker of its family, so cleanup never depends on a worker that has ended. It does not steer or message a worker it did not start. The root task's **Allow Squawk workers** setting gates every spawn in its family.
- **History.** Delete the history of the workers a worker started before you delete that worker's history; the cockpit names them when it refuses.

## Commands inside a task

Use the session `task_*` MCP tools or `hsq task` inside a task. Squawk supplies
the command path. The `hsq worker` commands use the same task API. For peer
messages, see [Task messaging](#task-messaging).

```sh
# Task commands
hsq task start --baseline parent-head 'Implement the assigned change'
hsq task start --workspace shared 'Review the committed change; do not edit files'
hsq task wait <task-id> --for settled --mode one --timeout-seconds 600
hsq task brief <task-id>
hsq task result <task-id>
hsq task send <task-id> --ask-seq <askSeq> 'Choice: Parser'
hsq task send <task-id> --resume [--model <model>] [--effort <level>] 'Correct the returned result'
hsq task remove <task-id> [--discard-work]

# Worker commands
hsq worker spawn --baseline parent-head --request-id <UUID> 'Implement the assigned change'
hsq worker spawn --baseline parent-head --request-id <UUID> --runner <runner> --effort <level> --context-file ./selected-context.txt 'Review the parser'
hsq worker spawn --baseline parent-head --request-id <UUID> --workflow review 'Review the parser change'
hsq worker spawn --workspace shared --request-id <UUID> 'Review the committed change; do not edit files'
hsq worker list                         # A root: its whole family. A worker: the workers it started. With revisions and cleanup resources (fetches pages automatically)
hsq worker inspect <worker-id>
hsq worker answer <worker-id> --ask <askSeq> 'Choice: Parser'
hsq worker steer <worker-id> 'Consider this additional constraint'
hsq worker diff <worker-id>
hsq worker collect <worker-id>
hsq worker summary <worker-id> --offset 1 --limit 500   # Read the full final message by line ranges when collect cut it
hsq worker wait <worker-id> --mode one --timeout-seconds 600
hsq worker wait <first-id> <second-id> --mode any --timeout-seconds 600
hsq worker wait <first-id> <second-id> --mode all --timeout-seconds 600
hsq worker cancel-wait <wait-id>
hsq worker resume <worker-id> 'Correct the returned result' [--model <model>] [--effort <level>]
hsq worker stop <worker-id>
hsq worker destroy <worker-id>
hsq worker destroy <worker-id> --discard-work   # Delete the work a plain destroy refused to delete
```

Use `hsq message --help` for messaging commands. Use `hsq worker --help` to list worker operations
and flags, or `hsq worker <operation> --help` for one operation. Explicit help prints human-readable
text and exits successfully without an active delegation session. Commands otherwise return bounded
JSON and a nonzero exit on failure or incomplete cleanup.

### Inputs and retries

A spawn into an isolated workspace requires a committed baseline (`parent-head` or an explicit ref)
and pins its SHA at acceptance; dirty parent edits are excluded. A spawn with `--workspace shared`
uses the parent’s HEAD (omit `--baseline` or pass `parent-head`). Optional `--context '<text>'` or
`--context-file <UTF-8-file>` supplies selected context, not the parent's conversation. The two
flags are mutually exclusive, and combined task/context text is limited to 100,000 characters. The
API also accepts up to 32 pinned-baseline file or parent-attachment references, with at most 8 MiB
of copied attachments. Inspect reports worker-local input locations.

Reuse a request ID only with the same task, baseline, context, runner, model, effort and workflow
when retrying a lost response. When a spawn's response is lost, the CLI reports
`unavailable_transport` with `effect: "unknown"`, the `requestId` and the command to retry: the
worker may exist, and the same command with the same `--request-id` returns it instead of creating
another. `--runner` and its alias `--backend` count as the same field, so a retry may switch
spelling.

### Worker limits

A root task holds at most 32 outstanding workers: accepted, live, or not yet verifiably destroyed.

A verified destroy (`hsq worker destroy`, or **Clean up** on a finished worker in the cockpit's
Workers list) frees a slot; incomplete cleanup keeps its slot until a retry completes.

A worker that fails before its first step starts (for example, when its worktree cannot be made)
holds no work, so Squawk destroys it by itself and frees its slot; `worker list` shows it as
destroyed, and `collect` still reports its failure. When that failure leaves a worktree or branch
Squawk cannot prove it made, the destroy stays incomplete, names what is left, and keeps the slot
until you remove it and the next attempt completes. A family can create at most 1,024 workers in
total; past that, start a new task. These limits bound disk resources and runaway spawning, not
spending: a worker can be resumed with Continue, and destroying it does not undo charges already
made. `maxParallel` limits concurrency, not total cost. There are at most 32 undelivered steering
messages per worker.

## Workflows, runners and accounts

Use `--workflow <name>` to select a workflow by name. The default is `quick-task`.
Put `.yaml` or `.yml` files in `.ai/squawk/workflows/`. Each step can name a [task stage](workflows.md#task-stages).
A worker runs the workflow’s agent and check steps, native `skill:` triggers and
`onFail` loops. See [Skill lists and accounts](configuration.md#skill-lists-and-accounts).

`--runner`, `--model` and `--effort` fill only the steps that leave those fields unset; a step's own
`allowedTools`/`bashAllowlist` narrow the parent's grants and never widen them. An unknown name is
refused. Agent steps may mix runners: at spawn every agent step is resolved and pinned separately,
so an implement-with-codex, review-with-claude chain runs each step under its own runner, account,
model, effort and grants. A step's optional `agentProfile` names the account it runs under (an id
the registry does not know is refused); same-runner steps otherwise inherit the parent's account and
other runners resolve their project/default one. Run-level columns show the first agent step.

Omitted `--runner` inherits the parent's active runner. Same-runner workers inherit omitted
model/account/effort; `--runner <claude|codex|opencode|pi|antigravity>` selecting another runner
resolves that runner's project/default account and model without forwarding another provider's
settings. `--backend` is a permanent alias of `--runner`; giving both with different values is
refused as `invalid_input`. Worker `inspect` and `collect` still report the selected runner in a
field named `backend`. `--model <model>` selects a supported model, subject to existing locks.
`--effort <low|medium|high|xhigh|max>` sets the effort for each agent step without its own pin.
Omitting `--effort` or passing `auto` inherits the parent’s pin for the same runner and leaves
the choice to the runner for a different one.

Accepted runner, account and grants remain fixed across queuing, restart and Continue, including
explicit empty grants; a human Continue or supervisor `hsq worker resume` may override `model` and
`effort` on the worker's existing runner (subject to model locks and host catalog checks). Changing
or deleting an account registry entry does not rebind a worker. Missing accepted identity evidence
or account homes, incompatible Claude state-file layouts, and conflicting later model locks refuse
execution explicitly. Credentials and vendor configuration are never copied; each worker receives
its own delegation credential, and unspecified native models stay unspecified.

Explicit default-account model pins are checked against a fresh, nonempty host catalog after
account/model resolution and before a worker is created. Named accounts retain existing validation
because a default-account catalog cannot disprove their model access. A miss returns
`invalid_input`, available models with advertised efforts, and other runners listing the requested
ID in `modelChoices`. Empty, stale, or unavailable discovery leaves existing selection validation in
place. Accepted retries and omitted model defaults are unchanged.

## Wait for workers

`task_wait` and inside-task `hsq task wait` hold `POST /runs/wait` briefly (up to 25 s) and return
inline on a match (`done: true`), or park the task actor (`parked: true`, `waitId`, `deadline`) when
unmatched. `hsq worker wait` sends a 1-second hold (`holdSeconds: 1`): if a target is already
settled or settles within that second it returns inline (`done: true`) without registering a parked
wait; otherwise it parks (`parked: true`, `waitId`, `deadline`) and returns immediately. End the
parent turn when parked to release scheduler capacity; Squawk resumes it on a selected settled
outcome or the finite deadline. `any` is the default, `one` requires exactly one worker, and `all`
waits for every selected worker. Review, completion, failure, cancellation with proven termination,
and destruction are outcomes. Timeout defaults to 600 seconds (1–7200 accepted). `cancel-wait`
(`POST /runs/cancel-wait`, or `squawk_cancel_wait`) is idempotent for the calling task's own wait ID
and cannot cancel another task's wait or a newer wait.

For peer waits, `for: ["message", ...]` ignores messages already delivered, claimed via inbox, or
carried by the current turn's active delivery (such as a sessionless opening wake). For open waits
and wake costs, see [Wait limits](waits.md#wait-limits).

For long waits on peer tasks, keep one long `task_wait` (up to 7,200 s) rather than polling with
timers. Timeout and wait cancellation report partial outcomes and unresolved workers, never cancel
workers, and never automatically re-wait. Steering is attributed agent input and cannot answer a
pending human question.

### Answer a worker question

When a supervised task (including a sub-worker started by another worker) raises a question with
`squawk_ask`, Squawk keeps it as a pending ask on the asking task and sends a `source: 'lifecycle'`
inbox notice to its direct supervisor (`supervisorIdOf`), without writing to the conversation ledger
(hearsay-tools/squawk#4779). The supervisor answers through `POST /runs/:id/messages` with `askSeq`
(`task_send`, `hsq task send --ask-seq <askSeq>`, or `hsq worker answer <worker-id> --ask <askSeq>
'<answer>'`), which requires only the direct supervisor relation, stays allowed while Finish is
pending, needs no `allowMessaging`, and refuses a stale `askSeq` with `stale_question`. Operators
can also answer a supervised task's pending ask directly on its own page in the cockpit. Saved
pre-E5 routed questions keep working through `hsq message reply` and direct operator answers.

## Task messaging

Root tasks can message other roots in the same project when task messaging is on.
A worker can message its direct supervisor and a worker it started, not peers.

```sh
hsq message request <recipient-run-id> 'Please check this decision' --id <message-UUID>
hsq message progress <recipient-run-id> 'Parser tests pass' --id <message-UUID>
hsq message follow-up <recipient-run-id> 'Include empty input' --id <message-UUID> --request-id <request-UUID>
hsq message reply <recipient-run-id> 'Checked; empty input is covered' --id <message-UUID> --request-id <request-UUID>
hsq message conversation <recipient-run-id>
hsq message wait --request <request-UUID> --request <another-request-UUID> --mode all
hsq message wait --peer <task-id> --timeout-seconds 1800   # Wake on that peer task's next message, or when it settles
hsq message inbox
hsq message tasks --all
hsq message cancel-wait <wait-id>
hsq message cancel-request <request-UUID>
```

`hsq message tasks` also shows `headline`, `state` and `reportUpdatedAt` from the
[report](#read-a-tasks-brief) of each task that has messaging on, finished tasks included.

`hsq message request` requires a reply. Its message ID is the request ID.
`hsq message progress` does not require a reply. Follow-ups clarify an existing request; only an explicit correlated
`reply` settles it as replied. Retry a message with the same ID and exact payload, including
deadline duration; changed payloads are rejected. Acceptance, provider delivery, reply, and task
completion are separate facts, visible in the task transcript and `conversation` JSON.

Messages allow 100,000 characters each, with at most 32 undelivered inputs per recipient, 1,024
active messages per family, and 32 pending requests. Settled history moves out of the active count,
so it never blocks a send; a message or request ID stays findable at any age. Every send result and
`hsq message tasks` carry `capacity`: `activeMessages` (with the room open requests reserve for
their replies), `openRequests`, their limits, `inboxLimit`, and on a send the recipient's used inbox
slots (`recipientInbox`). A `warning` names each bound at 75 % or more; at a limit, new messages are
refused with `capacity_limit`.

An exact retry returns its stored receipt with the capacity of now. `message tasks` reads the ledger
as last written, so settled history that a later send moves out may still count there.

### Request deadlines and waits

Request deadlines default to 600 seconds, configurable per message with `--timeout-seconds 1–7200`;
text in the message never sets one. The recipient reads a request's deadline in its `Agent
conversation` header, on live delivery, a wake turn and a worker resume. Request waits use the same
limits and `one`/`any`/`all` modes as worker waits. Several waits can be open at once; see [Wait
limits](waits.md#wait-limits). Incoming conversation can interrupt a parked wait without settling
its requests. `cancel-request` cancels an obligation; `cancel-wait` only stops waiting. Completion
without a reply, failure, cancellation, destruction, timeout, or sender closure settle obligations
distinctly. Late replies remain visible without reopening them.

### Delivery and continuation

Messages reach a live recipient as soon as they are accepted, including mid-turn: Claude, Codex, Pi,
OpenCode and Antigravity steer them into the running turn, and the model reads them at its next
step. Pending conversations go together, in order, up to 32 messages and 100,000 formatted
characters per batch; a single valid message is never split. Every message keeps its ID, sender,
delivery receipt and request outcome; receipts show queued, delivered and read (when the agent's
harness can tell) separately. A pending human question holds messages until it is answered, then
they follow right behind the answer. The thread's Details distinguish creation, delivery
confirmation and event-recording times.

Sending a message to a review, terminal or held (usage-limit/provider-error) participant reports
`not-delivered` and `continuation-required`, with the reason and next command; the CLI exits 1.

An active supervisor can use `hsq worker resume` to continue its settled
done/review/failed/cancelled or held worker with that message as the new instruction, and may pass
`--model <model>` and `--effort <level>` to switch model or effort on the
worker's existing runner. `hsq worker inspect` and `hsq worker list` report a held worker's `hold`
(`reason`, `resumeAt`, `attempts`, `error`), and a waiting supervisor receives a progress notice
when a waited-on worker enters a hold. No human Continue is needed for this supervisor-controlled
action. A retry with the same payload and ID never creates another continuation; resuming after a
rejected message requires a new ID. A destroyed worker cannot resume. Workers cannot resume parents,
and conversation never answers a pending human question.

Durable IDs deduplicate accepted queue entries and event replay, but a crash between provider
acceptance and its durable delivery checkpoint can leave transport delivery ambiguous; this is not
an exactly-once execution guarantee.

## Read a task's brief

A brief is one Markdown page about a task: the last report its agent sent with `squawk_report`, what
Squawk saw change since that report, and the facts Squawk holds. The facts are the goal, pull
requests, workers, open cards and waits, branch, artifacts, notes, time and cost. Squawk reads them
when you ask and stores nothing. A source that fails shows "unavailable" and hides no other.

Read it with `hsq task brief <task-id>`, `task_status` with `includeBrief: true`, or
`GET /api/v1/p/:projectId/runs/:id/brief`. An active task can read its own brief and the brief of a
worker it may inspect. It cannot read the brief of its parent or of a peer.

## Search and read a conversation

An agent can search and read the original messages of a task, those of earlier sessions included
(hearsay-tools/squawk#6369):

| Target | Find text | Read messages |
| --- | --- | --- |
| Its own task, no ID | `squawk_history_search` | `squawk_history_read` |
| A worker it may inspect, by ID or code | `task_history_search` | `task_history_read` |

The tools return the first prompt, user messages, the agent's replies and questions, and messages
from other agents, each once and with its speaker. Squawk's own notices stay out. With
`includeTools: true` they also return tool calls, tool results and errors. They never return
private reasoning, nested agent output or the contents of attachments. The result of a call that ran
a nested agent says only that it ran.

Each message has a number, counted from the start of the task, that never changes. Number 0 is the
first prompt. A reply of a turn that still runs can appear a moment after the agent wrote it. Search
looks for literal text in any letter case and returns short excerpts with these numbers. Read takes
`around`, `before` or `after` a number. Without one it returns the latest messages.

| Limit | Default | Maximum |
| --- | --- | --- |
| Matches in one search | 20 | 50 |
| Characters of text in one read | 8,000 | 50,000 |

Each answer has `history.state`. `incomplete` means that saved messages can be missing, and
`unavailable` that the saved history could not be read. Only with `complete` does an empty search
mean that the text was never there.

Squawk checks access at every call. A worker cannot read its parent, a peer or another family, and
a message number gives no access. The `squawk_history_*` tools also work when workers and messaging
are off. In agent sessions these tools replace `task_log`. It stays for MCP clients outside Squawk,
and as `hsq task log`.

## Collect and review results

Collection acknowledges the result. It does not accept or merge the work. Review the patch and
integrate the commits you want before cleanup.

`task_result`, `hsq task result`, and `hsq worker collect` return the public `TaskResult` shape
(`hsq worker collect` adds `workerId`, optional `backend`, and `acknowledged`): execution revision,
status/outcome, `settled` and `partial` flags, and typed availability for assistant summary, HEAD,
bounded diff and artifact descriptors. For a shared worker it also returns `changes` ([Shared
workspace](#shared-workspace)). Missing evidence is explicit; running output is partial.

### Read the full report

The `summary` text holds at most 4,000 characters of the worker's final message, and
`summary.totalLines` counts the lines of the full message. The public `TaskResult` omits
`summary.fullCommand`; when `summary.truncated` is true, read the full final message from the
summary endpoint (`GET /runs/:id/summary`). Inside a task session with `features/workers/` loaded,
`hsq worker summary <worker-id>` calls that endpoint; outside a task session it fails with
`unavailable_transport`, and the command does not exist when `features/workers/` is absent, so other
callers must use `GET /runs/:id/summary` directly. It returns `totalLines`, the lines from `offset`
(or `--offset`, counted from 1, default 1) up to `limit` (or `--limit`, default 500, at most 2,000)
lines, and `nextOffset` while lines remain. A page also ends at a line boundary before 100,000
characters. A line longer than 100,000 characters counts as several lines of at most 100,000
characters each, so every character can be read. The endpoint reads the task's event log, so it
stops working once the task's history is deleted; the stored 4,000 characters stay.

### Review the patch

The public `diff` object omits `diff.path`; when available it reports `truncated` and `bytes`, plus
an optional bounded `diff.patch` (and `diff.patchTruncated`) when requested with `includeDiff: true`
on `task_result` or `--diff` on `hsq task result <id>` (with optional `maxChars` / `--max-chars`,
default 32,000, at most 200,000). You can also read the live diff via `hsq task diff <id>` or `hsq
worker diff <worker-id>` (`GET /runs/:id/diff`). Read and review the patch before applying any
changes.

### Stored results and acknowledgment

The latest stored result lives under `runs/<id>-results/` (pre-E2 results under
`<parentId>-worker-results/` stay readable) and survives restart and worktree removal; `GET
/runs/:id/result` stays read-only, while a direct supervisor calling `task_result`, `hsq task
result`, or `hsq worker collect` acknowledges the settled revision via `POST
/runs/:id/result/acknowledge`.

Parent completion requires collection of every worker's latest settled execution revision. A worker
Continue invalidates older readiness. An early completion attempt waits for outstanding workers and
wakes the parent to inspect/collect; it does not silently finish on wake. While workers remain live,
markerless replies, completion timeouts, and repeated premature completion park the parent as
monitoring with the existing capped wakeups. Once workers settle, repeated completion without
collecting their results retains attention. Human Finish also refuses unresolved/uncollected
workers. If the parent is already under review, Continue the parent first, then Continue its worker.
Human questions remain authoritative.

## Remove a worker

Stop requests cancellation; `stopping` does not prove termination. Removal (`task_remove`, `hsq task
remove`, `hsq worker destroy` -> `DELETE /runs/:id`) checkpoints obtainable results, waits for
proof of termination, and removes only verified owned resources (`removedHistory: false`
for task actors, retaining stored results and family receipts; `removedHistory: true` for
operators). An `incomplete` response lists remaining resources; resolve the cause and retry
explicitly.

Collect results and integrate any commits you want **before** cleanup.
An operator’s Delete of a parent (`DELETE /runs/:id` from the cockpit or
`hsq task remove` outside a task) does not integrate work: it stops and destroys each worker not yet
destroyed (discarding its unlanded work unless `discardWork=0`), deletes each worker's history
(workers that other workers started first), then deletes the parent. An active parent is refused
before any worker is touched. A task actor's removal still deletes no history.

Stored summaries and bounded diff snapshots survive worktree removal and child-history deletion;
general artifact bytes are not archived. Branch/path strings and SHAs become historical descriptors
after removal, not promises of available Git objects or files.

The human cleanup endpoint `POST /api/v1/p/<projectId>/runs/<worker-id>/worker-destroy` stays
available even when `allowWorkers` is off or `features/workers/` is absent. The CLI bounds each HTTP
request to 45 seconds and rejects endpoint/auth/origin overrides and redirects.

For an isolated worker, destroy removes its worktree and owned branch. For a shared worker it leaves
the parent’s files and branch alone. By default, worker destroy refuses to remove:

- A worktree with staged, modified or untracked files. Ignored files do not count.
- A branch with unlanded commits, including commits kept only by its reflog.

### How Squawk checks for landed work

A commit counts as landed if another local branch or remote-tracking ref reaches it.
It also counts as landed when a candidate ref holds the commit's exact version of every file
it changed since the worker's baseline: a cherry-pick, a squash merge, or a squash of the parent's
branch (hearsay-tools/squawk#4659). The candidates, at most 8, are each remote's default branch, the
local branch of the same name, and then the refs that contain the baseline, such as the parent's
branch. When a candidate's tip changed one of those files again, up to 16 commits of its history
since the baseline are compared too, so a squash merge that a later commit edited still counts
(hearsay-tools/squawk#5192); a commit that changed more than 1,000 files is compared with the
candidate tips only.

A reflog entry also counts as landed when the branch's last move away from it kept its work in a
newer landed entry that changed every file it changed: an amend or a rebase (by Git's reflog
message), or a move to a descendant, such as the next commit. A commit that a reset abandoned still
refuses, even after an earlier amend, and so does an amend that removed a file from the work.

If HEAD points to another existing local branch, destroy can remove the checkout
when the other checks pass. It keeps that branch and its commits. A detached HEAD or a missing branch
still blocks worker destroy, even with `--discard-work`.

### When cleanup refuses

Fetch first when the work landed upstream. The refusal comes before the destroy starts, so the
worker is not stopped and you can still resume or collect it. The answer is `incomplete` with exit
1, a `work` field with `uncommittedFiles`, `commits` and `unreached` (up to 10 unreached commit
SHAs, each marked when only the reflog keeps it), and an error that names the counts and the short
SHAs. A refusal for a worker whose execution has ended does not list `process` in `remaining`.

Commit and integrate what you need and run destroy again, or run `hsq worker destroy <worker-id>
--discard-work` to delete the work. Destroy checks again under the worktree lock after the worker
stops, so work written after the first check refuses the same way. The pending destroy keeps the
`--discard-work` approval, so its automatic retries delete the work too. The cockpit's **Clean up**
refuses the same way and then offers **Discard work and clean up**. A worker without such work is
destroyed without a question (hearsay-tools/squawk#3553).

### Busy worktrees and retries

Destroy and worker spawn share one worktree mutation lock per repository. An explicit destroy waits
up to 30 seconds in its queue, less when stopping the worker already used part of a 40-second answer
budget (never under 1 second); when the lock stays busy, the answer names the holder (its operation,
task or worker id, and PID) and the time of the next automatic attempt. Waiting for termination and stopping the process scope can
take up to 30 seconds each, so the CLI's 45-second request bound can end first: the CLI then reports
`unavailable_transport` with `effect: "unknown"`, the `workerId` and the command to run again.

The destroy continues on the server; the same destroy command again, or `hsq worker inspect`, shows
its result. A worker that changes while its destroy collects evidence answers `incompatible_state`
with the same retry command. A worker's worktree creation waits 120 seconds plus 60 seconds for each
claim queued ahead of it, at most 10 minutes; its `git worktree add` runs for at most 120 seconds,
is retried once after its partial checkout is removed, and fails with Git's own error.

An incomplete destroy reports the remaining resources and a reason that names the check that failed.
Squawk retries that recorded request after a delay, including after the project's context recovers
on server restart. It removes the owned checkout only after it has stopped the worker's processes
and verified ownership. If the reason persists, read it, correct the blocker (a Git worktree lock,
the ownership receipt, a process the worker started that would not stop) and use `hsq worker destroy
<worker-id>` or the cockpit Destroy action to retry immediately. Squawk leaves ambiguous or replaced
resources in place for operator review.

## What destroy stops

Every process Squawk starts for any task or worker (its setup, agent sessions, `check` steps and
preview server) starts inside the task's **scope** (`task-scope/`), and removal (`worker destroy`,
task Delete, and Remove worktree) runs `worktreeTeardown` for owned worktrees and stops the scope
with proof ([ADR 0032](adr/0032-prove-process-and-workspace-ownership-before-cleanup.md)). Retention
reclaim skips any finished task whose scope is still non-empty, and task scratch stays until both
the scope and `hsq job` clear. `hsq worker inspect` reports the scope as `scope.backend` and
`scope.guarantee`:

| Host | `scope.backend` | What removal ends |
| --- | --- | --- |
| Linux where Squawk can create cgroups under its own (systemd user services usually allow it) | `cgroup` | Every process the task started and every descendant, detached ones and `hsq job` too (`guarantee: contained`) |
| Windows where Squawk can start a process inside a Job Object (a startup probe checks) | `job` | Every process the task started and every descendant (`guarantee: contained`); because the outer Job Object keeps `KILL_ON_JOB_CLOSE`, every task's processes — including a plain task's `hsq job` — also end when Squawk itself exits |
| macOS, and Linux without cgroup delegation | `groups` | The task's own process groups while their leader runs. A descendant that left them (`setsid`, Node `detached`, `hsq job`) can outlive removal, and so can a member left in a group whose leader already exited, unless Squawk reaped it when that leader exited (`guarantee: scoped`; on Linux such a group is still ended when its record is from the current boot). Stop such a service with `hsq job stop` or the project's `worktreeTeardown` commands, which removal runs first |
| Windows where that probe fails | `groups` | Windows has no process groups: a session's process tree ends (`taskkill /T`) only while the session's own process still runs, and a descendant left after it exits can outlive removal (`guarantee: scoped`). Use `worktreeTeardown` for owned worktrees, or stop the service explicitly (for example with `hsq job stop`) for shared or project tasks or when teardown fails |

A process that Squawk did not start for the task, such as an editor or a shell opened in its
worktree, is not the task's: removal neither waits for it nor signals it. On Linux and macOS it
removes the worktree anyway. On Windows, a file such a process holds open stops the removal; `worker
destroy` reports `incomplete` with the path and retries after the process lets go, while operator
Delete and Remove worktree return `409` naming the blocker for explicit retry. Operator Delete and
Remove worktree can discard uncommitted files and unlanded commits. For `worker destroy`, see [How Squawk checks for landed
work](#how-squawk-checks-for-landed-work).

## Native subagents

Provisioned root tasks and workers may use native subagents, and each mechanism has its own purpose.
Use native subagents for work that needs no separate worktree: research, code reading and focused
analysis, for example a subagent that reads the parser and summarizes its error handling. Native
subagents need no worker creation, worktree, collection or destruction. Use Squawk workers for work
that needs its own worktree, its own commits or a tracked lifecycle. Workers may use native
subagents too; a root's worker may also start one shared-workspace Squawk worker ([A worker that
starts a worker](#a-worker-that-starts-a-worker)). An agent may message its own subagents with its
runner's tools; it reaches another Squawk task only through `hsq message`. A native subagent cannot
finish the task: Squawk refuses its `squawk_done` ([Finishing a task](waits.md#finishing-a-task)).

Where a runner's native tool for reaching another session is separate from subagent messaging, a
per-run adapter control turns it off: Codex's cross-thread message board, and an OpenCode plugin
that refuses a `task` call whose `task_id` names a session outside the caller's own session tree.
Claude sessions refuse messages from other sessions on every launch.

Known limitations: a Claude session Squawk starts can still list and message Claude sessions that
Squawk did not start, and sessions on other machines; an OpenCode session that an older Squawk
created under delegation keeps its `task` deny on Continue and restart recovery, because OpenCode
cannot remove a session permission rule (new OpenCode sessions allow subagents). These controls are
cooperative same-user supervision, not isolation.

## Session access and availability

The cockpit and headless `hsq run` provide the task API locally, even in hosted
mode. Agents need no separate installation, config file, daemon or port. If the
listener cannot start, ordinary tasks still work without session supervision.
Inside a task, `hsq task` refuses `--url` and `--repo`. Never read, echo, forward
or persist the session credential.

Workers and conversations are separate bundled features. If one is absent,
Squawk hides its switch without changing saved settings. The corresponding
`hsq worker` or `hsq message` command exits with `unknown command` (exit 1).
The session API refuses the corresponding operations with `403 denied_scope`.
If both switches are off and a root has no worker receipt or open peer request,
its session gets no supervision credential. Existing worker receipts keep results
accessible even after cleanup.
See [ADR 0078](adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md)
for the listener, session permissions and API routes.

### Probe a session CLI command offline

To inspect the HTTP request a session CLI command (`hsq task`, `hsq worker`, or `hsq message`)
sends without contacting a live cockpit or messaging a real task, point it at a temporary
loopback HTTP server. Both endpoint and bearer token are validated locally in
`packages/cezar/src/core/session-http.ts`:

- `HSQ_DELEGATION_URL` must be a loopback HTTP URL (`http://127.0.0.1:<port>`) whose path is `/`,
  `/api/v1`, or `/api/v1/delegation` (`sessionEndpoint`; `delegationEndpoint` accepts only
  `/api/v1/delegation`).
- `HSQ_DELEGATION_TOKEN` must be a 43-character base64url string matching
  `SESSION_BEARER_TOKEN_RE` (`/^[A-Za-z0-9_-]{43}$/`).

```sh
node -e '
const http = require("node:http");
const { spawn } = require("node:child_process");
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    console.log({ method: req.method, url: req.url, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ tasks: [] }));
  });
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  const child = spawn("hsq", ["message", "tasks"], {
    stdio: "inherit",
    env: {
      ...process.env,
      HSQ_DELEGATION_URL: `http://127.0.0.1:${port}/api/v1`,
      HSQ_DELEGATION_TOKEN: "A".repeat(43),
    },
  });
  child.on("close", (code) => {
    server.close();
    process.exitCode = code ?? 1;
  });
});
'
```

## Work outside the host

A task or worker may move heavy work, such as a long test run, to an external sandbox when the host
operator allows it. Work that needs private credentials, private endpoints or private packages stays
on the host. Never open a tunnel, reverse proxy or port forward from an external sandbox back to a
service on the host, on localhost or on a home or private network, and never route sandbox traffic
to such a service. When a sandbox cannot reach what the work needs, run that work on the host or ask
your parent.
