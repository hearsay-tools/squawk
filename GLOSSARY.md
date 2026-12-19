# Squawk

Squawk is a local orchestrator and browser cockpit for running parallel AI coding agents in isolated git worktrees.

## Language

**Cockpit Place**:
A defined slot in the browser cockpit where a plugin attaches data-driven UI, a hosted screen or panel, settings, task controls, or transcript notes.
_Avoid_: Cockpit item, cockpit widget, UI extension

**Supervised Task**:
A task started and supervised by another task through the core `/runs*` task API, linked to its supervisor by `supervisorRunId` (ADR 0078). "Worker" remains the UI and CLI label and the legacy persisted field prefix (`delegation.role === 'worker'`, `workerAcknowledgements`), not a separate domain entity.
_Avoid_: Worker entity, delegated run, sub-task

**Task Execution**:
One execution revision of a task (`executionRevision`) backed by private per-task execution, process, and scope records (`runs/<id>.execution.json`, `.processes.json`, `.scope.json`) managed by `TaskExecutions`.
_Avoid_: Worker execution, run attempt

**Task Result**:
The bounded, redacted observation of a task's outcome, summary, Git head, diff snapshot, workspace state, and artifacts, stored canonically as `StoredTaskResult` under `runs/<runId>-results/<snapshotId>.json` via `TaskResults` and projected host-path-free as public `TaskResult`.
_Avoid_: Worker result, collected result, worker evidence
