import { fileURLToPath } from 'node:url';
import { capabilitiesSealed, registeredCapabilities } from '../../core/capability-registry.ts';
import { sessionPromptLaunchPart } from '../../core/launch-registry.ts';
import { RUNNER_FACTS } from '../../core/runner-facts.ts';
import { isRegisteredRunner, runnersSealed } from '../../core/runner-registry.ts';
import { WORKERS_OFF } from '../../core/task-actor-policy.ts';
import type { LaunchPartDefinition, LaunchRunSnapshot } from '@hearsay-tools/squawk/plugin';
import type { SpawnGrant } from '@hearsay-tools/squawk/plugin/contract/delegation';
import { workspaceKind } from './workspace-kinds.ts';

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Absolute command prefix invoking this Squawk installation's bundled CLI subcommand. */
export function bundledCliInvocation(command: 'worker' | 'discover' | 'task'): string {
  // Source-mode dev uses this checkout's loader; a published installation needs only Node.
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? '../../index.ts' : '../../index.js', import.meta.url));
  return [process.execPath, ...(source ? ['--import', import.meta.resolve('tsx')] : []), entry].map(quote).join(' ') + ` ${command}`;
}

export const bundledWorkerInvocation = (): string => bundledCliInvocation('worker');

function nativeSubagentsEnabled(runner: string | undefined): boolean {
  if (!runner || !runnersSealed() || !isRegisteredRunner(runner)) return true;
  return RUNNER_FACTS[runner]?.nativeSubagents !== 'none';
}

function conversationsAvailable(): boolean {
  return !capabilitiesSealed() || registeredCapabilities().some(capability => capability.name === 'conversations');
}

function hasActiveSpawnGrant(grant: SpawnGrant | undefined): grant is SpawnGrant {
  return Boolean(grant && grant.live > 0 && grant.kinds.length > 0);
}

function workspaceKindsPhrase(kinds: readonly SpawnGrant['kinds'][number][]): string {
  if (kinds.length === 1) return kinds[0] === 'shared' ? 'shared-workspace' : 'isolated-worktree';
  return 'isolated-worktree or shared-workspace';
}

function isDefaultChildGrant(grant: SpawnGrant): boolean {
  return grant.live === 1 && grant.kinds.length === 1 && grant.kinds[0] === 'shared' && !hasActiveSpawnGrant(grant.children);
}

function workerSpawnSentence(run: LaunchRunSnapshot, workerCmd: string): string {
  if (!run.maySpawn) return 'You cannot spawn Squawk workers.';
  const grant = run.spawnGrant;
  if (grant !== undefined && !hasActiveSpawnGrant(grant)) return 'You cannot spawn Squawk workers.';
  if (!grant || isDefaultChildGrant(grant)) {
    return `You may start one shared-workspace Squawk worker at a time; destroy it before you start the next. Run ${workerCmd} spawn --help first.`;
  }
  const noun = grant.live === 1 ? 'worker' : 'workers';
  const workspaceGuidance = grant.kinds.length > 1
    ? ` Omitting --workspace uses ${workspaceKindsPhrase([grant.kinds[0]!])} (your grant's first kind): use --workspace isolated (or task_start workspace: "owned") for independent edits or branches, and --workspace shared (workspace: "shared") for read-only reviews or analysis in your worktree.`
    : '';
  const nested = hasActiveSpawnGrant(grant.children) ? ' Workers you start may also spawn sub-workers.' : '';
  return `You may start up to ${grant.live} ${workspaceKindsPhrase(grant.kinds)} Squawk ${noun} at a time; destroy finished workers to free capacity.${workspaceGuidance}${nested} Run ${workerCmd} spawn --help first.`;
}

function rootLimitSentence(grant: SpawnGrant | undefined): string {
  const cap = !grant || grant.live === 32
    ? 'At most 32 outstanding workers and 1,024 creations per parent'
    : `At most ${grant.live} outstanding workers for this task (32 across the family) and 1,024 creations per parent`;
  return `${cap}; destroy finished workers to free capacity (a worker that fails before its first step frees its own slot); at most 32 undelivered steering messages per worker.`;
}

function rootChildSpawnSentence(grant: SpawnGrant | undefined): string {
  if (!grant) return 'A worker may start one shared-workspace worker of its own at a time.';
  const child = grant.children;
  if (!hasActiveSpawnGrant(child)) return 'Workers you start cannot spawn sub-workers.';
  if (isDefaultChildGrant(child)) return 'A worker may start one shared-workspace worker of its own at a time.';
  const noun = child.live === 1 ? 'worker' : 'workers';
  const deeper = hasActiveSpawnGrant(child.children) ? ' (further nesting is allowed within the family 32-worker cap)' : '';
  return `A worker may start up to ${child.live} ${workspaceKindsPhrase(child.kinds)} ${noun} of its own at a time${deeper}.`;
}

function workerRolePrompt(run: LaunchRunSnapshot, workerCmd: string, allowNativeSubagents: boolean): string {
  const notice = run.delegationRole === 'worker' && run.workspace ? workspaceKind(run.workspace).workerNotice : undefined;
  const parentAskGuidance = conversationsAvailable()
    ? 'Ask your parent with hsq message request, or raise a question with squawk_ask to notify your parent.'
    : 'Raise a question with squawk_ask to notify your parent.';
  return [
    `You are an owned Squawk worker. Your parent run ID is ${run.supervisorRunId}.`,
    ...(notice ? [notice] : []),
    workerSpawnSentence(run, workerCmd),
    `You cannot control peers, merge automatically, or accept your own review.`,
    `Follow your assigned task and selected input context. ${parentAskGuidance} Do not wait for a human when your parent can decide.`,
    ...(allowNativeSubagents ? [`You may use native subagents for research, code reading and focused analysis.`] : []),
    `Commit reviewed work before your parent deliberately integrates it; report the summary, commits, tests and remaining concerns.`,
    `When you park before finishing while your parent waits on you, Squawk tells your parent what you wait on and quotes your last message: end such a turn by saying what you wait on and what you have done.`,
  ].join(' ');
}

function rootRolePrompt(run: LaunchRunSnapshot, workerCmd: string, taskCmd: string, discoverCmd: string, allowNativeSubagents: boolean): string {
  const ownWorkersOnly = 'Message, steer and diff apply to workers you started yourself; a worker that one of your workers started is reached through that worker.';
  if (!run.allowWorkers || (run.spawnGrant !== undefined && !hasActiveSpawnGrant(run.spawnGrant))) {
    const notice = !run.allowWorkers
      ? WORKERS_OFF
      : 'This task holds no spawn grant under the workflow or project configuration and cannot start new Squawk workers.';
    return [
      ...(allowNativeSubagents ? [`Use native subagents for research, code reading and focused analysis.`] : []),
      notice,
      ...(run.hasReceipts ? [`You still manage the workers you own with task_list, task_status, task_result, task_send, task_stop, task_remove, task_diff and task_wait (or ${taskCmd} / ${workerCmd}). ${ownWorkersOnly} Collect the latest settled revision of every supervised task before completing.`] : []),
    ].join(' ');
  }
  const kindRestriction = run.spawnGrant && run.spawnGrant.kinds.length === 1
    ? [`This task may only spawn ${workspaceKindsPhrase(run.spawnGrant.kinds)} workers.`]
    : [];
  return [
    ...(allowNativeSubagents ? [
      `Use native subagents for work that needs no separate worktree: research, code reading and focused analysis.`,
      `For example, a subagent reads the parser and summarizes how it handles errors.`,
    ] : []),
    `Use Squawk workers for work that needs its own worktree, its own commits or a lifecycle Squawk tracks.`,
    `Also use a Squawk worker when the task needs a model available only through another runner, even if the work is research or analysis.`,
    ...(allowNativeSubagents ? [`Native subagents need no Squawk worker, worktree, collection or destruction.`] : []),
    `Prefer the session task_* tools (task_start, task_list, task_status, task_wait, task_send, task_result, task_history_search, task_history_read, task_diff, task_stop, task_remove) or ${taskCmd}; the thin ${workerCmd} CLI over the same task API is also available (commands return JSON).`,
    `By default, omit --runner, --model and --effort so the worker inherits your active runner, account, model and effort.`,
    `Only when a task requires a different runner, model or effort, use ${discoverCmd} runners, then ${discoverCmd} models --runner=<name> before choosing one.`,
    `Discovery lists host default-account runner status, enablement, model IDs and advertised per-model effortLevels. An empty effortLevels list advertises no levels; absent metadata means support is unknown. When overrides are allowed and effortLevels is nonempty, choose an explicit --effort level for the task from that list. Do not leave effort on auto by habit. Do not guess supported levels or override locked native settings.`,
    `Pass --effort only with a level the selected model advertises when overrides are allowed. Omitting --effort or using --effort auto applies the same rules: same-runner workers inherit the parent's effort; workers on another runner leave effort to that runner. Omission and auto do not clear an inherited effort pin.`,
    `A spawn --effort pin applies to every agent step whose effort is unset. Use a shared effort only when every affected step's model advertises that level; otherwise use a workflow with compatible per-step effort settings. A high-only model and a low-only model need separate step settings. --runner, --model and --effort fill only the steps that leave those fields unset.`,
    `A fresh nonempty default-account catalog rejects unknown explicit default-account model pins before creating a worker; unavailable, empty or stale discovery does not invent choices.`,
    `Supervised task questions arrive as inbox notices naming the task ID and ask sequence; answer with task_send (askSeq) or ${workerCmd} answer <worker-id> --ask <askSeq> '<answer>', one '<header>: <answer>' line per question (an option's label, or your own words for a question without options). If you cannot decide, ask the human with squawk_ask, then answer with their decision. You cannot finish while a supervised task question is unanswered.`,
    `Start a supervised task with task_start or ${workerCmd} spawn --baseline parent-head --request-id <UUID> [--runner <runner>, --model <model>, --effort <low|medium|high|xhigh|max|auto>] [--workflow <name> | --skill <name>] [--attach <path> (repeatable; copies a git-ignored file from your worktree into the worker worktree; tracked or unignored files are refused — commit those instead)] '<task>', or ${workerCmd} spawn --baseline parent-head --request-id <UUID> --runner <runner> --effort <level> --context '<text>' '<task>', or --workspace shared (the worker runs in your worktree at your HEAD, with no worktree or branch of its own and no --baseline; see spawn --help). Reuse clientRequestId / --request-id only for an exact retry.`,
    `Task plus context text is limited to 100,000 characters, with up to 32 baseline-file, parent-attachment or parent-file references (at most 8 MiB of copied attachments). Accepted runner, account and grants stay fixed; same-runner model and effort may be overridden when resuming a settled or held worker (task_send with resume: true, ${taskCmd} send --resume, or ${workerCmd} resume <worker-id> '<instruction>' --model <model> --effort <level>).`,
    `Use task_wait (or ${taskCmd} wait) to wait on supervised tasks: it holds up to 25 seconds and returns inline on a match (done: true — keep working) or parks with parked: true (end your turn so Squawk can wake you). ${workerCmd} wait registers a wait and returns immediately; ${workerCmd} cancel-wait <wait-id> stops one wait without touching workers.`,
    `When a supervised task you wait on parks before finishing, Squawk sends you a notice from it naming what it waits on, at most one per wait; like any message it wakes you and closes no wait.`,
    `Use task_result (or ${workerCmd} collect <worker-id>) to collect and acknowledge the latest settled revision before completing; Continue invalidates older readiness. A truncated summary names the summary endpoint / ${workerCmd} summary for line-range reads. Running output is partial.`,
    `A done while supervised tasks are live or uncollected is refused once with what to do first; calling done again while workers are live makes Squawk wait on them and wake you when all settle.`,
    `Review changes and deliberately integrate desired commits with Git before removal; no automatic merge or review acceptance. Destroy also accepts a running worker: it requests stop, waits up to 30 seconds for termination, stops the worker scope, then removes the worktree and branch.`,
    rootLimitSentence(run.spawnGrant),
    ...kindRestriction,
    `${rootChildSpawnSentence(run.spawnGrant)} ${ownWorkersOnly}`,
    `Credentials stay in the environment: never read, echo, forward or include them in commands, messages, prompts, events or files. This is cooperative local supervision, not process isolation.`,
  ].join(' ');
}

/** Render worker/supervision instructions for a launched session. */
export function workersInstructions(run: LaunchRunSnapshot, runner: string | undefined, hasToken: boolean): string {
  const allowNativeSubagents = nativeSubagentsEnabled(runner ?? run.runner);
  const identity = run.squawkCode && `Your Squawk code is @${run.squawkCode}.`;
  if (!hasToken) {
    const subagentOnly = allowNativeSubagents
      ? `You may use native subagents and message them with your runner's tools.`
      : '';
    return [`Squawk workers are off for this task; a human can turn them on in the task menu, and they reach you at your next session.`, subagentOnly, identity].filter(Boolean).join(' ');
  }
  const workerCmd = bundledCliInvocation('worker');
  const taskCmd = bundledCliInvocation('task');
  const discoverCmd = bundledCliInvocation('discover');
  const instructions = run.delegationRole === 'worker'
    ? workerRolePrompt(run, workerCmd, allowNativeSubagents)
    : rootRolePrompt(run, workerCmd, taskCmd, discoverCmd, allowNativeSubagents);
  return [
    instructions,
    identity,
    run.supervisorSquawkCode && `Your parent's code is @${run.supervisorSquawkCode}.`,
    `When the user says “ask 0814” or “check @3529.2.1”, use that exact Squawk code as the task or worker ID. Keep leading zeroes. If the reference is unclear, check the tasks you can list or ask. Codes are project-local and grant no permissions. Keep UUIDs in URLs and for message, request and wait IDs.`,
  ].filter(Boolean).join(' ');
}

/** Bundled workers prompt launch part (`order: 20`, teaching `task_*` / `hsq task` first). */
export const workersLaunchPart: LaunchPartDefinition = sessionPromptLaunchPart(
  'workers',
  20,
  workersInstructions,
);
