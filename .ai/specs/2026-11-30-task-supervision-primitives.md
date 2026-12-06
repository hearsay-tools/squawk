# Task supervision: the core primitives behind workers
Status: done

Track: task supervision of [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md#track-task-supervision).
Builds on [ADR 0058](../../docs/adr/0058-task-workers.md),
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md),
[ADR 0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md),
[ADR 0069](../../docs/adr/0069-adopt-register-then-seal-registries-for-extension-tables.md) and the
[orchestrator MCP server](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-27-orchestrator-mcp-server.md).
Recorded in [ADR 0078](../../docs/adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md) (amending ADR 0058).
Epic: hearsay-tools/squawk#4589. E1: hearsay-tools/squawk#4590. E2: hearsay-tools/squawk#4627. E3: hearsay-tools/squawk#4702. E4: hearsay-tools/squawk#4760. E5: hearsay-tools/squawk#4774. E6: hearsay-tools/squawk#4804.
Baseline: `main` at `b546e98c4` (2026-11-30). The owner approved the direction on 2026-11-30
(task `78ea27fd`). Paths are under `packages/cezar/src/` unless noted.

This file holds the decomposition and the order of the work. Each epic below gets its own issue
when it can start (owner decision, 2026-11-30), as a child of hearsay-tools/squawk#4589. E2 to E6
each get their own spec, and the owner approves that spec before the epic starts. E1 changes no
behavior and is one task with no spec of its own. This file changes no code.

## Goal

"Worker" stops being a concept that the core knows. A worker is a task that another task
supervises. The machinery that `delegation/` built for workers becomes an ability of every task,
and the two command stacks become one.

After the track:

- The core holds seven primitives: task, workspace, actor and grants, supervisor, inbox, events
  and waits, result. [Decision 1](#1-seven-core-primitives) defines each.
- One task API serves every actor: a person in the cockpit, an outside client through
  `hsq task` or MCP, and a task. A task that supervises another task uses the same operations
  as a person does.
- Every task has the abilities that only a worker has today: a result that survives the removal
  of its worktree, a removal that proves its processes ended, and a wait that the server holds.
- `feature:workers` is two bundled feature plugins that register only through `SquawkPluginApi`:
  the agent's surface for starting tasks, and conversations between tasks.
  `lint/layer-import.baseline.json` holds no entry with a target in `delegation/` or
  `worker-scope/`.

## Out of scope

- **Supervision that crosses hosts.** A task on one Squawk server does not supervise a task on
  another one. The [multi-host cockpit](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-30-multi-host-cockpit.md) excludes work that
  crosses hosts, and this track does not add it. E6 leaves one API that such work can use later.
- **Full recursive delegation.** The flat family of ADR 0058 stays: one root holds the receipts,
  the limits and the cleanup of everything it started.
- **A change to the in-flight epics** hearsay-tools/squawk#4559 (task file store, webhooks,
  reports) and hearsay-tools/squawk#4536 (multi-host cockpit). [Order](#order-and-the-work-in-flight)
  says which epic of this track waits for which of them.
- **A general hook system** that runs shell commands or outside code on task events. Decision 6
  names the shape. No first-party feature needs the system (roadmap rule 1).
- **One mechanism for hooks that observe and hooks that refuse.** Removal slots and the done gate
  can refuse. Lifecycle listeners observe. ADR 0068 separates them, and that stays.
- **Native subagents.** They belong to the runner (ADR 0058).
- **Moving a cockpit view into a plugin:** step 6 of the roadmap.
- **A new format for saved runs.** A saved run with a `delegation` record, a worker result under
  `<parent id>-worker-results` and an open `worker` or `peer` wait must keep opening
  (VISION principle 5). The specs of E2 to E6 each list what the epic reads from older versions.
  E1 has no spec: it moves code and reads no saved data.

## Done when

- **Outcome:** Every epic of the track is closed and this spec is `Status: done`. A task started
  through `hsq task` or MCP has a result, a server-held wait and a verified removal. A task
  starts and supervises another task through the task API. An ADR records the supervisor
  relation and amends ADR 0058.
- **Proof:** `npm run lint` passes with no `delegation/` or `worker-scope/` target in
  `lint/layer-import.baseline.json` (53 at the baseline) and with `cez/bundled-feature-import`
  at zero for the two feature folders. `hsq plugins` lists both as `bundled`. With both folders
  absent, a boot test passes, a task completes, and a browser spec finds no worker surface. In a
  live cockpit on a real runner CLI, a task starts a second task, waits for it, reads its result
  and removes it, and an MCP client does the same four operations with the same result shape.
- **Failure:** With the agent surface feature absent, `hsq worker` fails with
  `unknown command: worker`, and a task's credential cannot start a task. A task that calls a
  task operation on a task it does not supervise is refused by the same check on every surface.

## Evidence

### The plan and the code disagree

The [core layer map spec](2026-11-16-core-layer-map.md) puts `delegation/` and `worker-scope/` in
`feature:workers`. The code has worker logic on both sides of that line.

`lint/layer-import.baseline.json` holds 70 entries. 53 of them are core files that import
`delegation/` or `worker-scope/`:

| Target | Entries | What the core takes from it |
| --- | --- | --- |
| `delegation/execution-identity.ts` | 10 | The runner, account, model and effort that a worker's step is pinned to |
| `delegation/input.ts` | 10 | The input queue of a run: enqueue, claim, batch. Its one worker rule refuses input for a worker under destroy |
| `delegation/policy.ts` | 6 | One error class and the text of a refusal |
| `delegation/conversations.ts` | 6 | Family queries, the ledger write, inbox slot counts |
| `worker-scope/scope.ts` | 4 | The type `SpawnScope`, a parameter of process containment |
| `delegation/provision.ts` | 4 | The types of the session credential and its instructions |
| `delegation/retry-backoff.ts` | 3 | A delay function and its constants. It has no worker rule |
| `delegation/scratch-cleanup.ts` | 3 | Cleanup of a worker's scratch directory |
| `delegation/questions.ts` | 2 | Inbox and ledger limits, the format of a question message |
| `delegation/execution-settings.ts`, `delegation/readiness.ts`, `delegation/wait.ts`, `delegation/effort.ts`, `delegation/park-notice.ts` | 1 each | Launch settings, the done gate's blocker list, the rule that matches a wait to outcomes, an effort parser, notice text |

After E1 (hearsay-tools/squawk#4590), `lint/layer-import.baseline.json` holds 47 entries, 30 with a
target in `delegation/`.

17 core files exist for workers, families and their messages, in 2,583 lines. Ten of them import nothing
from `delegation/`, so the rule does not see them. The other seven, all under `workflows/`, are
in the baseline, where the rule counts their import lines and not their logic. The files:
`runs/task-rights.ts`,
`runs/owned-run-create.ts`, `runs/worker-results.ts`, `runs/worker-result-commit.ts`,
`runs/worker-execution.ts`, five `runs/conversation-*.ts` files,
`workflows/run/family-reconciler.ts`, `workflows/run/worker-questions.ts`,
`workflows/run/worker-orphans.ts`, `workflows/run/completion-gate.ts`,
`workflows/question-routing.ts`, `workflows/completion-policy.ts` and `workflows/wait-scope.ts`.
`packages/contract/src/delegation.ts` and `conversations.ts` add 760 lines.

Workers also decide what the core holds. The task file store is core because worker collect
reads it (owner decision, 2026-11-30, in the roadmap).

### A worker is a task

A worker uses the run record, the store, the queue, the step loop, the sessions and the session
credential of a task. `store.createOwnedRun` and `store.createRun` share `buildRun`
(`runs/store.ts`). The difference is one field of the record, `delegation`
(`packages/contract/src/delegation.ts`), which holds four kinds of data:

| Kind | Fields |
| --- | --- |
| Relation | `parentRunId`, `supervisorRunId`, `receipts`, `permissions`, `spawnGrant` |
| Workspace | `workspace` (kind `owned-isolated` or `shared`, baseline, ownership proof) |
| Ledger | `conversation`, `results` |
| Cleanup state | `destroy`, `receipts[].deletion`, `historyDeletion`, `finishRequestedAt` |

`runs/task-rights.ts` already states the relation and the grants as data: "no code tests a role
or a depth" (ADR 0058, amendment of 2026-11-18).

### Two stacks for one idea

`hsq worker` and `hsq message` call `DelegationService` on a private loopback listener
(`delegation/transport.ts:11`, `delegation/routes.ts`). `hsq task` and the MCP tools call the
run routes through `task-cli/operations.ts`, "shared typed task operations behind both
`hsq task` and `hsq mcp`". The two stacks share `RunManager.continueRun` and the worker cleanup
code. Every other row is two implementations.

| Ability | Task to task | Person or outside client to task |
| --- | --- | --- |
| Start | `worker spawn` | `task start`, `task_start`, `POST /runs` |
| Send input | `worker steer`, `message progress` | `task send`, `task_send` |
| Request with a reply | `message request`, `reply`, `follow-up` | Absent |
| Status | `worker inspect` | `task status`, `task_status` |
| Wait | The server holds it and wakes the session (`delegation/wait-kinds.ts`) | The client reads `GET /run-summaries` every 1.5 s (`task-cli/watch.ts:21`) |
| Result | `worker collect`: summary, head SHA, a stored diff snapshot, files (`delegation/results.ts`). It survives the removal of the worker | Absent. The diff is read from the worktree and is lost with it |
| Diff, stop, resume | Yes | Yes |
| Remove | `worker destroy`: the project's `worktreeTeardown` commands, a process stop with proof, a refusal to lose unlanded work, phases with retries (`delegation/worker-cleanup.ts`) | `DELETE /runs/:id` and `POST /runs/:id/remove-worktree` call `releaseThenRemoveWorktree` with no option (`server/runs-routes.ts`). No teardown command runs |
| Notices | A question and a park or hold notice go to the supervisor's inbox (`workflows/run/worker-questions.ts`) | A webhook, the attention state in the cockpit |
| Workspace | `owned-isolated` or `shared`, from any baseline | Own worktree, or the project directory with `--no-worktree` |
| Finish, archive | Absent | `task finish`, `task archive` |

`runWorktreeTeardown` has one caller, the worker destroy path (`delegation/workspace-kinds.ts:108`).
A deleted task therefore leaves running whatever its `worktreeSetup` started.

### One fact, six deliveries

"The state of task T changed" reaches its receivers through six mechanisms:

| Delivery | Receiver | Mechanism | Layer today |
| --- | --- | --- | --- |
| `worker` wait | Supervisor session | Wake | `feature:workers` kind on the core engine |
| `peer` wait | Peer session | Wake | `feature:workers` kind on the core engine |
| Park or hold notice | Supervisor | A message in its inbox | Core file that imports `delegation/` |
| Webhook `task.status`, `task.question` | Outside system | HTTP POST (`features/webhooks/webhook.ts`) | `feature:webhooks` |
| `task wait`, `task_wait` | Outside client | Poll | `feature:task-cli`, `feature:mcp` |
| Cockpit | Person | SSE | `shell` |

The webhook and the poll each derive the state again from the run record, through the rung of
`deriveAttention` (`packages/contract/src/attention.ts`). The `worker` wait reads a private execution record
(`runs/worker-execution.ts`), because a public final status can come before the process exits.

## Decisions

The owner approved decision 1 as the direction on 2026-11-30. Decisions 2 to 8 are this spec's
proposals for how to reach it. The spec of the epic that builds a decision confirms or changes
it, and the owner approves that spec.

### 1. Seven core primitives

| Primitive | What the core owns | Today |
| --- | --- | --- |
| **Task** | The record, the steps, the sessions, the launch settings (runner, account, model, effort, pinned or free) | Core. A worker's pinned settings live in `delegation/execution-identity.ts` |
| **Workspace** | The directory a task works in, by kind; proof that Squawk owns it; verified removal; process containment for the life of the task | Split: `git-worktree*.ts` for tasks, `delegation/workspace*.ts` and `worker-scope/` for workers |
| **Actor and grants** | Who calls an operation, the relation of the caller to the target, and what the caller may do | `runs/task-rights.ts` for tasks; cockpit authority (ADR 0046, ADR 0055) and MCP tokens for the others |
| **Supervisor** | The relation "this task answers to that one": where its questions and notices go, who reads its result, and what the end of the supervisor does to it | The `delegation` record. 28 non-test files under `workflows/`, `core/` and `ci-wait/` test the role or the family of a run |
| **Inbox** | Input to a task from any actor, with an id that makes a retry exact | `delegation/input.ts`, imported by 10 core files |
| **Events and waits** | The typed lifecycle, two derived facts (attention changed, execution ended), and the wait as a held subscription to them | The lifecycle and the wait engine are core. The two facts are derived by each consumer |
| **Result** | The outcome of a task that outlives its worktree: summary, head, a bounded diff snapshot, files | Workers only, stored on the parent |

Two things are not primitives and stay features:

- **The agent's surface for starting tasks:** the `hsq worker` command, the prompt text that
  teaches an agent to delegate, the default spawn limits, runner and model discovery, the
  context and attachment recipes.
- **Conversations:** request, reply, follow-up and progress between two tasks, the ledger with
  its deadlines and limits, `hsq message`, peer discovery, and the `request` wait.

### 2. The supervisor is a task, or the operator

A task has at most one supervisor, and it is another task. A task with no supervisor answers to
**the operator**: whoever holds the authority of the cockpit, of `hsq task` on the host, or of
an MCP token. An outside orchestrator is an operator. It gets no supervisor identity of its own
until a feature needs one.

The two kinds of supervisor have the same abilities and different deliveries:

| Duty | Supervisor is the operator | Supervisor is a task |
| --- | --- | --- |
| Answers a question (`cezar_ask`) | The ask card; attention `needs-you`; webhook `task.question`; `task_status` shows it, and `task_send` sends the answer | The same pending ask on the asking task; a notice in the supervisor's inbox; the supervisor answers through the task API (decision 7) |
| Learns of a park, a hold or a settle | Attention, SSE, a webhook, a held wait (decision 6) | An inbox notice and a held wait |
| Reads the result | `task result`, `task_result`, the cockpit (decision 5) | The same operation |
| Its own finish is blocked | Not applicable: the operator has no finish | Until each task it supervises has ended with proof and its latest result is read (today's done gate) |
| Its end | Not applicable | Stops the live tasks it supervises (ADR 0058: a human Stop, or an end in `done` or `review`) |
| The task closes its session idle | The task parks for the operator, as today | The task settles `done` or `review`, as a worker does today |

The flat family stays. The root of a family is the task whose supervisor is the operator. It
holds the receipts and the limits of every task under it, as the family record does today.

### 3. One task API and one check

The operations of `task-cli/operations.ts` are the task API. Each surface is a transport over
it: the cockpit, `hsq task`, the MCP tools and the task credential.

- **A task is an actor of that API.** Its session credential names the task. The check reads
  the relation and the grants from `runs/task-rights.ts`: a task starts a task only with itself
  as the supervisor and inside its spawn grant, and it reads, steers, waits on, stops and
  removes only a task it supervises or one in a family it roots.
- **The API gains what only workers have:** a supervisor and a workspace kind on start, a
  result, a held wait, a verified removal.
- **The credential stays a core mechanism.** The private listener exists with no cockpit server
  (`hsq run`), so the task API must answer there too. The credential becomes a launch part
  (ADR 0072) in place of `RunManager.setDelegationProvisioner`.
- **The operator's check does not change.** ADR 0046, ADR 0055 and the MCP token rules stand.

### 4. One workspace model and one verified removal

| Kind | Meaning | Today |
| --- | --- | --- |
| `owned` | The task's own worktree and branch, with the ownership proof of `delegation/workspace.ts` | A task's worktree (no proof); a worker's `owned-isolated` |
| `shared` | The directory of another task, at that task's HEAD | A worker's `shared` |
| `project` | The project directory | A task started with `--no-worktree` |

One removal serves every `owned` workspace: the phases of `delegation/worker-cleanup.ts` with
the teardown commands, the process stop with proof and the retries. The removal of a `shared`
or `project` workspace removes nothing and stops the task's processes.

Two behaviors change at shipped defaults, and E4's spec decides each with a case table:

- Deleting a task, or removing its worktree, runs `worktreeTeardown` and stops its processes
  first.
- One process container covers the life of a task. Today a worker has one for its life
  (`worker-scope/`) and a task has one for each session (`core/session-containment.ts`). A
  command started with `hsq job` must still outlive its session.

The operator keeps the right to delete a task with unlanded work. A task that removes a task it
supervises keeps today's refusal and `--discard-work`.

### 5. Every task has a result

The result is what `collectWorkerEvidence` builds today: status and outcome, a bounded summary
of the last message, the verified head, a stored diff snapshot, the published files, and the
change report for a `shared` workspace.

- The result belongs to the task and is stored with the task's own data. The supervisor's "I
  read revision N" is a fact of the relation, kept where the receipt is.
- The result is built when an actor asks for it and before the workspace is removed (today's
  removal slot for worker evidence, for every task).
- `task result` and `task_result` read it. The cockpit shows the stored diff when the worktree
  is gone. These are the first-party users that roadmap rule 1 asks for.
- A result saved under `<parent id>-worker-results` keeps reading.

### 6. Events, one wait on tasks, and deliveries

The core publishes two derived facts beside the lifecycle of ADR 0068, each derived once:

- **Attention changed:** the rung of `deriveAttention` for a task changed.
- **Execution ended:** the processes of a task's execution are gone. This is the worker's
  private execution record, for every task.

A wait is a subscription to these facts that the server holds and that fires once. One core
kind waits on tasks:

| Field | Values | Replaces |
| --- | --- | --- |
| `ids` | 1 to 32 tasks the caller may wait on | `worker_ids`, `peer_ids`, MCP `ids` |
| `mode` | `one`, `any`, `all` | The modes of the `worker` wait and of `task_wait` |
| `for` | `settled` (execution ended), `attention` (the task needs its supervisor), `message` (the task wrote to the caller) | `worker` is `settled`; `peer` is `message` or `settled`; `task_wait` has `attention` and `settled` |

The `worker` and `peer` kinds differ today in more than these fields. The epic's spec maps each
difference:

| Difference today | In the one kind |
| --- | --- |
| A message never resolves a `worker` wait | `for` does not include `message` |
| "Settled" for a worker is the execution record, not the status | The execution-ended fact, for every task |
| A wait follows the revision of a worker that runs again | The wait records each task's revision when it opens |
| A `worker` wait reads the kept result of a deleted worker | The result outlives the task (decision 5) |
| The `worker` kind also serves `request` waits | `request` is a kind of the conversations feature |
| Squawk's own completion wait has no deadline | A wait with source `cezar` keeps that rule |
| A `worker` wake is free and a `peer` wake is charged | The charge follows the relation: free for a task the caller supervises, charged for a peer |

The delivery is the part that a feature brings:

| Delivery | Owner |
| --- | --- |
| Wake a session | Core (the wait engine) |
| Put a notice in a supervisor's inbox | Core (the supervisor relation) |
| Answer a held `task wait` or `task_wait` call | The transport: `task-cli`, `feature:mcp` |
| HTTP POST | `feature:webhooks`, on the attention fact in place of its own derivation |
| Push to a live topic | The shell and the features with a topic |

The field is `for`, not `until`, because the `pr` kind of `cezar_wait` already owns `until`
(E3 spec). One core function decides whether a task matches `for`, and every surface calls it:
`cezar_wait`, `POST /runs/wait`, `hsq task wait` and MCP `task_wait` (owner, 2026-12-02).

**One tool surface (owner, 2026-12-02; E6 does it):** sessions inside Squawk and outside MCP
clients use the same `task_*` tools. Every MCP tool call has a timeout, inside Squawk or not, so
`task_wait` always returns within a bound: matched, or "not yet, call again". When the caller is
a Squawk task, `task_wait` can also park it: the agent ends its turn and Squawk wakes it when the
wait resolves. Only Squawk tasks can park, because Squawk can wake only the sessions it runs.
`cezar_wait` then keeps only the waits that are not on tasks: timers, processes and PR checks.
The agent tools `cezar_*` take the name `squawk_*` in the same change.

A webhook, a wait and a notice are then three deliveries of one event. `worktreeSetup` and
`worktreeTeardown` have the same shape with a shell command as the action. They stay workspace
settings.

### 7. The supervisor answers questions, and obligations block a finish

Two engine decisions read worker state directly today. Both become rules of the relation.

- **Who answers.** A question goes to the supervisor. For the operator this is today's ask card.
  For a task, the pending ask stays on the asking task, the supervisor gets a notice in its
  inbox, and the supervisor answers with the operation that the operator uses. Today the
  question travels as a request in the conversation ledger
  (`workflows/question-routing.ts`, `workflows/run/worker-questions.ts`), so a worker's question
  needs the ledger.
- **What blocks a finish.** A supervisor cannot finish while a task it supervises is live, has
  an unanswered question, or has a latest result that the supervisor did not read. This is the
  rule of `workflows/run/completion-gate.ts` on the relation. A feature adds obligations through
  one registration; open requests of the conversations feature are its first user.

This decision carries the most risk. The other choice keeps the ledger in the core as the
durable record of every obligation between two tasks, and leaves only `hsq message`, peer
discovery and the prompt text in the feature. E5's spec decides with the **Both ends** table for
a question in each state of each end.

### 8. Two bundled features replace `feature:workers`

| Folder | Holds | Registers |
| --- | --- | --- |
| `features/workers/` | `hsq worker` over the task API, the delegation prompt text, the default spawn grant, runner and model discovery, context and attachment recipes | A CLI command, a launch part, routes |
| `features/conversations/` | The ledger, `hsq message`, peer discovery, request deadlines, the `request` wait | A CLI command, a wait kind, a launch part, a completion obligation, routes |

The per-task settings of ADR 0058 stay: `allowWorkers` gates a task's spawn grant and
`allowMessaging` gates peer messages. With a folder absent, its setting has no effect and the
cockpit hides it (owner decision, 2026-11-26).

## Plan

Six epics. Each leaves `main` usable at shipped defaults and reports what Squeal selects before
and after (roadmap rule 5). Each removes baseline entries (roadmap rule 3), with one exception:
E2 removes none, because no core file imports `delegation/results.ts` and the rest of the result
code is in core files already. The track as a whole removes all 53. A file name in the third
column is under `delegation/` unless it has a folder.

| Epic | What | Baseline entries removed | Case tables its spec needs |
| --- | --- | --- | --- |
| E1, hearsay-tools/squawk#4590 | Done. Move the shared helper code into the core: the input queue, the retry delay, the `SpawnScope` type, the refusal error. The queue's refusal for a worker under destroy stays | 23: `input.ts` 10, `policy.ts` 6, `worker-scope/scope.ts` 4, `retry-backoff.ts` 3 | None: no behavior changes |
| E2, hearsay-tools/squawk#4627 ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-01-task-results.md)) | Done. A result for every task; `task result`, `task_result`; the cockpit shows the stored diff | 0 | Lock and ownership cases; Worktree cases |
| E3, hearsay-tools/squawk#4702 ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-02-task-waits.md)) | Done. The execution-ended and attention facts; one wait on tasks with one match function; `task wait` and `task_wait` held by the server | 3: `wait.ts` 1, `conversations.ts` 2 (from `run-settlement.ts` and `wake-admission.ts`) | Both ends; Transitions out; Resume cases |
| E4, hearsay-tools/squawk#4760 ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-03-task-workspaces.md)) | Done. Workspace kinds for every task; one verified removal; one process container for the life of a task | `scratch-cleanup.ts` 3 | Lock and ownership cases; Process exits; Worktree cases |
| E5, hearsay-tools/squawk#4774 ([spec](2026-12-03-task-supervisor.md)) | Done. Top-level `supervisorRunId` on records; pinned launch settings and session credentials in core; core done gate and `CompletionObligationRegistry`; relation-based question routing (`hsq worker answer`) and lifecycle park/hold notices; `delegation/conversation-reconciler.ts` behind core `FamilyReconcileParticipant` (`41 -> 17` total baseline, `24 -> 0` `delegation/`, no schema bump by E5; main is at `17` because of hearsay-tools/squawk#4879) | 24: `execution-identity.ts` 10, `provision.ts` 4, `conversations.ts` 4, `questions.ts` 2, `execution-settings.ts` 1, `effort.ts` 1, `readiness.ts` 1, `park-notice.ts` 1 | Both ends; Transitions out; Resume cases |
| E6, hearsay-tools/squawk#4804 ([spec](2026-12-03-task-actors.md)) | Done. Task actors on the one `/runs*` task API (`core/task-actor-policy.ts`, `core/session-controller.ts`); inside-task `hsq task` credential binding and `remove`; `cezar_*` -> `squawk_*` rename with saved-run codec (no E6 schema bump; `main` is at schema `17` due to unrelated hearsay-tools/squawk#4879, confirmed for S7); shared `task_*` MCP surface with credential-decided `task_wait` parking; `features/workers/` and `features/conversations/` as bundled features with `delegation/` deleted; cockpit capability gating; [ADR 0078](../../docs/adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md) amending ADR 0058 | 0 left (`17` non-worker / `0` `delegation/` or `worker-scope/` entries); `cez/bundled-feature-import` at zero | Both ends; Removed rule text |

E2, E3 and E4 each give the operator's surfaces an ability and are useful with no later epic.
E5 needs the facts of E3 and the removal of E4. E6 needs all of them.

### Order and the work in flight

| Epic | Waits for | Reason |
| --- | --- | --- |
| E1 | Nothing | Its files are `delegation/input.ts`, `policy.ts`, `retry-backoff.ts`, `worker-scope/scope.ts` and their core importers under `workflows/` and `core/`. Neither in-flight epic edits them |
| E2 | hearsay-tools/squawk#4559 closed; not beside hearsay-tools/squawk#4572 | `delegation/results.ts` reads the artifact kind of the task file store, and the attachments follow-up edits the same file. E2's cockpit slice no longer waits for hearsay-tools/squawk#4536 S4 to S6, because it edits only the task detail and diff view files (multi-host coordinator, 2026-12-01) |
| E3 | hearsay-tools/squawk#4559 closed | `features/webhooks/webhook.ts` moves onto the attention fact |
| E6 (cockpit changes only) | The `main` that holds hearsay-tools/squawk#4536 S4 to S6 | Those slices edit `packages/web/src/main.tsx`, `app.tsx`, the task list pages and the composer. No service file of this track is in that epic's list of shared files |
| E4, E5 | Nothing outside the track | |

The multi-host epic excludes a host parameter on `hsq task` and the MCP tools. When that work
is planned, it extends the one API of decision 3, not a second worker stack.

## Open decisions

The owner decides each one in the spec of the epic named.

| Decision | Epic | Proposal |
| --- | --- | --- |
| One vocabulary or two: `spawn`, `collect`, `destroy` beside `start`, `result`, `remove` | E6 | One vocabulary, the task API's. `hsq worker` stays a command of the feature only if the prompt text needs a shorter form. Decided in part (2026-12-02): one `task_*` tool surface for sessions and outside clients, and `cezar_*` becomes `squawk_*` (decision 6) |
| Does a question to a task supervisor need the ledger | E5 | No (decision 7) |
| Does an operator's delete refuse unlanded work | E4 | No: keep today's behavior for the operator |
| Does an outside client get a supervisor identity | After E6 | No, until a feature needs one |
| Does `feature:workers` become one folder or two | E6 | Two (decision 8) |

## Case tables

This spec changes no code. The spec of each epic from E2 to E6 carries the tables that the Plan
names, with every required case, and the owner reviews them before the epic starts. E1 needs
no table and has no spec.

### Removed rule text

This change retires two paragraphs in active specs.

| Paragraph | Disposition |
| --- | --- |
| [Core layer map spec](2026-11-16-core-layer-map.md), product decision 1: "The rule stops new ties. No removal is planned: it is the deepest feature." | Dropped because the owner approved this decomposition on 2026-11-30. The decision now links this spec. The layer of `delegation/` and `worker-scope/` stays `feature:workers` until E6 |
| [Plugin core roadmap](2026-11-18-plugin-core-roadmap.md), step 5: "`feature:workers` is the deepest; the layer map spec plans no removal for it." | Dropped because of the same decision. The roadmap section "Track: task supervision" replaces it |
