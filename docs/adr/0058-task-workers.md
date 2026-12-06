# Gate Cezar workers and task messaging per task

> **Amended by [ADR 0078](0078-supervise-tasks-through-the-task-api-and-bundled-features.md):**
> the separate `/api/v1/delegation` worker stack, ledger-routed worker questions, and `cez worker`
> / `cez message` as the sole task-supervision API are superseded. Task supervision now runs
> through the unified `/runs*` task API, shared `task_*` MCP tools, and `hsq task`, with
> `features/workers/` and `features/conversations/` loaded as bundled feature plugins (and a thin
> `hsq worker` CLI over `/runs*`). The per-task default-on switches (now gated on their bundled
> features and hidden in the cockpit when absent), flat family, grants-as-data, worker survival
> across parent failure, shared workspaces, verified destroy, and cooperative supervision below
> remain in effect.

`CEZ_DELEGATION=1` was one process-wide switch for the private loopback listener, task messaging,
and every root task's authority to start and resume supervised tasks (hearsay-tools/cezarion#2784).
A user could not turn workers on from the cockpit, or keep them off for one task while another
used them.

Each task now carries two settings on its run record: `allowWorkers` ("Allow Squawk workers") and
`allowMessaging` ("Allow task messaging"). Both are on by default. A new task stores the explicit
value; a record without the field reads as on. The core loopback listener always starts, and
`CEZ_DELEGATION` has no effect. Each switch requires its bundled feature (`features/workers/` or
`features/conversations/`); when a feature is absent, the cockpit hides its switch while keeping
saved values intact on disk ([ADR 0078](0078-supervise-tasks-through-the-task-api-and-bundled-features.md)).

The task-actor policy (`core/task-actor-policy.ts`) and conversations service read the settings on
every call, so a change applies at once through a session's existing credential:

- Workers off refuses new task-actor starts (`POST /runs`, `task_start`, `hsq worker spawn`),
  resumes of settled tasks (`POST /runs/:id/continue`, `task_send` with `resume: true`,
  `hsq worker resume`), and host model/runner discovery (`POST /discover`). The serial queue reads
  the setting again just before acceptance, so a start that waited is refused too. A replayed
  request ID still returns its receipt. The task keeps listing, messaging, waiting on, inspecting,
  collecting, stopping and removing the supervised tasks it owns.
- Messaging off refuses new peer sends, peer discovery and new peer waits from the task, and sends
  to it are recorded as not delivered. A reply to a request accepted earlier passes in both
  directions. Messages between a task and its own supervised tasks are never gated by either
  setting.
- A root session with both off, no worker receipt (a deleted worker's receipt counts, so its
  retained result stays collectable) and no open peer request gets the endpoint (`DELEGATION_URL`)
  but no credential (`DELEGATION_TOKEN`), so `hsq discover` and inside-task `hsq task` refuse
  rather than reach the cockpit; worker sessions and roots with owned workers keep theirs. The
  session keeps the governed-session cross-session controls, whose reach is runner-specific; this
  path does not widen or narrow them.

Every task becomes a root at its first provisioned session. Rules that protect a family, such
as holding Finish or the agent's done while the parent's question is pending, apply only to a root
that has worker receipts; a lone task finishes as before, and Finish closes its question.

A session's instructions follow the settings at launch. Turning a setting on reaches the agent at
its next session; turning one off is enforced by the server at once.

Workers outlive a parent failure (hearsay-tools/squawk#3337,
[spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-12-provider-error-hold.md)). A provider error holds the parent
instead of failing it, and a parent that fails for any other reason leaves its live workers
running; only a human Stop of the parent, or a parent that ends `done` or `review`, cancels them.
`--resume` restarts a `cancelled` worker whose worktree and branch exist, in a fresh session when
none was recorded. Destroy stays the permanent end.

Workspace kinds (hearsay-tools/squawk#3819, amended 2026-11-18). A worker's workspace has a kind.
`owned-isolated` is the worktree and branch every worker had until then. `shared` is a worker that
runs in the directory its parent works in, at the parent's HEAD: it has no worktree, no branch and
takes no worktree mutation lock, and Squawk reports whether that directory changed during its run
instead of a diff. This lifts the "shared workspaces" exclusion of the
[2026-09-06 spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-09-06-owned-workers-isolated-worktrees.md) for this one
kind. The settings above gate both kinds alike, and both count toward the same worker limits.
Squawk does not prevent a shared worker's writes; the guide
([docs/workers.md § Shared workspace](../workers.md#shared-workspace)) says so.

Destroy accepts a running worker. It requests stop, runs the project's worktree
teardown, and waits up to 30 seconds for execution termination. Once termination
is proven, it stops the worker scope, then removes the worktree and branch. If
termination or scope shutdown cannot be proven, cleanup stays incomplete and
retains the workspace for a later retry. On a scoped host, a descendant that left
the worker's process groups can survive (ADR 0032). This behavior is unchanged by
hearsay-tools/squawk#3901. A worker that fails before its first step still releases
its resources automatically.

## Consequences

AGENTS.md asks for features that widen exposure or cost to be opt-in behind an off-by-default
`CEZ_*` flag. This decision is the named exception: the owner chose workers and messaging on by
default, with a per-task off switch in every creation path (cockpit, `cez task start` and `cez run`
`--no-workers`/`--no-messaging`, automation `task.allowWorkers`/`task.allowMessaging`) and on any
existing task. The listener binds loopback only and authenticates each session with its own
rotating token, as before. Workers are paid agent sessions; the worker limits cap resources and
runaway spawning, not spending.

The settings are cooperative supervision, not process isolation. Native subagents inside one
session are not Cezar workers, and the settings do not change them (hearsay-tools/cezarion#2279).

Callers that set `CEZ_DELEGATION=1` need no change. Callers that relied on its absence turn the
settings off per task.

## Considered Options

- **Off by default for new tasks.** The issue's first proposal. Rejected by the owner: workers and
  messaging are the expected default, and each task can turn them off.
- **Keep `CEZ_DELEGATION=0` as a controller-wide kill switch.** Rejected: a second switch that
  overrides the task's own setting is a knob the per-task settings make unnecessary.
- **Write the choice into the root's delegation permissions.** Rejected: a task without a
  delegation record has nowhere to keep it, and turning workers back on would have to restore
  permissions the record never lost.
- **Gate family messages with the messaging setting.** Rejected: a worker reports and asks its
  questions through them, so existing workers would stop working.

## Amendment (2026-11-18): a flat family with supervisors, grants as data

hearsay-tools/squawk#3819. A worker may start a worker. What a task may spawn, operate and message
is data on its record and a relation read from two records
([task-rights.ts](../../packages/cezar/src/runs/task-rights.ts)); no code tests a role or a depth.

- **Spawn grant.** A root's default is both workspace kinds, 32 outstanding workers, and for each
  worker it starts: `shared` only, 1 outstanding. Squawk writes a worker's grant when it creates
  the worker, from its supervisor's grant; that worker's own workers get none. A saved worker
  record without the field has no grant. No flag and no config key changes a grant.
- **Supervisor.** Every worker's `parentRunId` stays the root, which holds every receipt, the
  conversation ledger and the family limits. A worker that another worker started also names that
  worker as `supervisorRunId`. Messages, waits, the collected result's reader, the done gate and
  the endings follow the supervisor. The root keeps inspect, wait, collect, stop and destroy for
  every worker of its family.
- **The two per-task settings are unchanged** and are read from the root for every member.

**Why not full recursion.** hearsay-tools/squawk#113 (full recursive delegation) is closed as not
planned. A tree of families would need limits, cascades and ledgers at each level, and a human
could no longer see or bound in one place what one task started. A flat family keeps one place for receipts, limits and
cleanup, and one grant level is enough for the case that asked for it: a worker that starts its
own review round.

Implementation: [task-actor-policy.ts](../../packages/cezar/src/core/task-actor-policy.ts),
[features/workers/index.ts](../../packages/cezar/src/features/workers/index.ts),
[features/conversations/conversation-send.ts](../../packages/cezar/src/features/conversations/conversation-send.ts),
[core/session-controller.ts](../../packages/cezar/src/core/session-controller.ts),
[wait-registry.ts](../../packages/cezar/src/workflows/run/wait-registry.ts).

Coverage: [task-access.test.ts](../../packages/cezar/src/features/workers/task-access.test.ts),
[provision.test.ts](../../packages/cezar/src/features/workers/provision.test.ts),
[patch-run.test.ts](../../packages/cezar/src/server/patch-run.test.ts),
[peer-waits.test.ts](../../packages/cezar/src/workflows/peer-waits.test.ts).
