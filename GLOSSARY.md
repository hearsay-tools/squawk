# Squawk

Squawk is a local orchestrator and browser cockpit for running parallel AI coding agents in isolated git worktrees.

## Language

**Active Run**:
The live in-memory runtime state (`ActiveRun`, constructed solely by `createActiveRun` in `workflows/active-run.ts` and owned in `RunManager.#active` via `#activate`/`#dropActive`) spanning workflow steps within one **Task Execution**, partitioned into its eight owner-scoped state groups (ADR 0053, ADR 0064).
_Avoid_: Live run state, active session, run context

**Cockpit Place**:
A defined slot in the browser cockpit where a plugin attaches data-driven UI, a hosted screen or panel, settings, task controls, or transcript notes.
_Avoid_: Cockpit item, cockpit widget, UI extension

**Execution Generation**:
The unique identity (`generation`) issued for a single **Task Execution** attempt so tool calls, process-exit proof, and orphan cleanup can distinguish the live execution from any earlier or crashed one.
_Avoid_: Run generation, execution epoch, attempt token

**Operator**:
A human using the browser cockpit, outside `hsq` CLI, or outside MCP client, represented as `{ kind: 'operator' }` (`OPERATOR_ACTOR`) and served by the operator `/runs*` router (`runs-routes.ts`) without a task session credential (ADR 0078).
_Avoid_: Human actor, cockpit user, admin caller

**Supervised Task**:
A task started and supervised by another task through the core `/runs*` task API, linked to its supervisor by `supervisorRunId` (ADR 0078). "Worker" remains the UI and CLI label and the legacy persisted field prefix (`delegation.role === 'worker'`, `workerAcknowledgements`), not a separate domain entity.
_Avoid_: Worker entity, delegated run, sub-task

**Task Actor**:
A running task calling the loopback session `/runs*` router (`task-actor-routes.ts`) with a WeakSet-branded bearer credential (`TaskSessionActor = { kind: 'task'; projectId; runId; generation }`), scoped strictly to its granted operations and 21-route allowlist (ADR 0078).
_Avoid_: Session caller, worker actor, agent client

**Task Execution**:
One execution revision of a task (`executionRevision`) backed by private per-task execution, process, and scope records (`runs/<id>.execution.json`, `.processes.json`, `.scope.json`) managed by `TaskExecutions`.
_Avoid_: Worker execution, run attempt

**Task Result**:
The bounded, redacted observation of a task's outcome, summary, Git head, diff snapshot, workspace state, and artifacts, stored canonically as `StoredTaskResult` under `runs/<runId>-results/<snapshotId>.json` via `TaskResults` and projected host-path-free as public `TaskResult`.
_Avoid_: Worker result, collected result, worker evidence

**Turn**:
One bounded agent inference cycle within a live session, from the opening prompt, human message, wake, or nudge to its turn boundary, where Squawk settles waits, questions, nudges, or accepted completion before handing over or parking.
_Avoid_: Step, round, exchange, agent tick
