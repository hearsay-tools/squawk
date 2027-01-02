import {
  delegationStateSchema,
  WORKSPACE_CHOICES,
  type WorkerOperation,
  type WorkerWorkspace,
} from '@open-mercato/cezar-contract/delegation';
import { messagingAllowed, workersAllowed } from '@open-mercato/cezar-contract/task-options';
import type { StoredTaskResult, SupervisorCard, TaskWaitFor, TaskWaitRelation } from '@open-mercato/cezar-contract';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import type { RunRecord } from '../runs/store.ts';
import { NO_SPAWN_GRANT, spawnCapacityRefusal } from '../runs/task-capacity.ts';
export { NO_SPAWN_GRANT };
import {
  familyRecordOf,
  finishing,
  grantsOf,
  historyDeleting,
  holdsOperation,
  inspectableReceipts,
  mayOperate,
  maySpawn,
  receiptsOf,
  receiptSupervisorId,
  supervisorIdOf,
  type Lookup,
} from '../runs/task-rights.ts';
import { resolveTaskWaitScope, type ResolvedTaskWaitScope } from '../workflows/wait-scope.ts';
import { DelegationPolicyError, MessagingOffError } from './delegation-error.ts';
import { isAuthenticatedCaller, type Caller } from './session-credentials.ts';
import { evaluateTaskSpawnGate, hasTaskSpawnGate } from './task-spawn-registry.ts';

/** Unified actor model for `/runs*` routes (spec 2026-12-03-task-actors Decision 1). */
export type TaskSessionActor = {
  readonly kind: 'task';
  readonly projectId: string;
  readonly runId: string;
  readonly generation: string;
};

export type TaskActor =
  | { readonly kind: 'operator' }
  | TaskSessionActor;

export const OPERATOR_ACTOR: TaskActor = { kind: 'operator' };
const TASK_ACTOR_KIND = 'task' as const;

/** Narrow `actor` to an authenticated task session actor. */
export function isTaskActor(actor: TaskActor | undefined): actor is TaskSessionActor {
  return actor?.kind === TASK_ACTOR_KIND;
}

/** Task access (hearsay-tools/cezarion#2784): the human's per-task switch, read at every call. */
export const WORKERS_OFF = 'Squawk workers are off for this task. A human can turn them on in the task menu.';

/** `family` is the task that holds the family record: its human's switch gates every member. */
export function requireWorkersAllowed(family: RunRecord): void {
  if (!workersAllowed(family)) throw new DelegationPolicyError('incompatible_state', WORKERS_OFF);
}

/** Gate peer messaging on the task's per-task switch. */
export function requireMessagingAllowed(run: RunRecord): void {
  if (!messagingAllowed(run)) throw new MessagingOffError();
}

type WorkspaceChoice = keyof typeof WORKSPACE_CHOICES;

/** The `--workspace` word of a stored kind. */
export function workspaceChoiceOf(kind: WorkerWorkspace['kind']): WorkspaceChoice {
  return (Object.keys(WORKSPACE_CHOICES) as WorkspaceChoice[]).find(choice => WORKSPACE_CHOICES[choice] === kind)!;
}

/** The refusal of a workspace kind the caller's spawn grant does not hold, naming the kinds it does. */
export function kindRefusal(actor: RunRecord, kind: WorkerWorkspace['kind']): string {
  return `This task cannot spawn a worker with --workspace ${workspaceChoiceOf(kind)}. Allowed: ${(grantsOf(actor).spawn?.kinds ?? []).map(id => `--workspace ${workspaceChoiceOf(id)}`).join(', ')}`;
}

/** Uniform scope refusal for absent, unreadable, malformed, wrong-project, and unrelated targets. */
export function denyTaskScope(): never {
  throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
}

/** Build a task actor from a WeakSet-branded session credential. */
export function taskActorFromCaller(caller: Caller): TaskSessionActor {
  if (!isAuthenticatedCaller(caller)) denyTaskScope();
  return {
    kind: TASK_ACTOR_KIND,
    projectId: caller.projectId,
    runId: caller.runId,
    generation: caller.generation,
  };
}

export type TaskActorHttpMethod = 'GET' | 'POST' | 'DELETE';

export interface TaskActorRouteSpec {
  readonly method: TaskActorHttpMethod;
  readonly path: `/${string}`;
}

/**
 * Default-deny route allowlist for task actors on `/runs*` (spec 2026-12-03-task-actors Decision 1
 * Verification). Every non-allowlisted route returns `403 denied_scope`.
 */
export const TASK_ACTOR_ALLOWED_ROUTES: readonly TaskActorRouteSpec[] = [
  { method: 'GET', path: '/runs' },
  { method: 'GET', path: '/run-summaries' },
  { method: 'GET', path: '/runs/:id' },
  { method: 'GET', path: '/runs/:id/resolve' },
  { method: 'GET', path: '/runs/:id/history' },
  { method: 'GET', path: '/runs/:id/history-context' },
  { method: 'GET', path: '/runs/:id/result' },
  { method: 'GET', path: '/runs/:id/summary' },
  { method: 'GET', path: '/runs/:id/diff' },
  { method: 'GET', path: '/runs/:id/changes' },
  { method: 'GET', path: '/runs/:id/brief' },
  { method: 'GET', path: '/runs/:id/conversation' },
  { method: 'GET', path: '/runs/:id/conversation/search' },
  { method: 'POST', path: '/runs' },
  { method: 'POST', path: '/runs/wait' },
  { method: 'POST', path: '/runs/cancel-wait' },
  { method: 'POST', path: '/runs/:id/cancel' },
  { method: 'POST', path: '/runs/:id/messages' },
  { method: 'POST', path: '/runs/:id/continue' },
  { method: 'POST', path: '/runs/:id/result/acknowledge' },
  { method: 'POST', path: '/runs/:id/cards/:cardId/submit' },
  { method: 'POST', path: '/runs/:id/cards/:cardId/dismiss' },
  { method: 'POST', path: '/discover' },
  { method: 'DELETE', path: '/runs/:id' },
] as const;

function compileTaskActorRoutePath(path: `/${string}`): RegExp {
  const segments = path.split('/').map(segment => (
    segment.startsWith(':')
      ? '[^/]+'
      : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  ));
  return new RegExp(`^${segments.join('/')}$`);
}

const TASK_ACTOR_ROUTE_MATCHERS: Readonly<Record<string, readonly RegExp[]>> = (() => {
  const matchers: Record<string, RegExp[]> = {};
  for (const route of TASK_ACTOR_ALLOWED_ROUTES) {
    (matchers[route.method] ??= []).push(compileTaskActorRoutePath(route.path));
  }
  return matchers;
})();

function projectRelativePath(path: string): string {
  return path.replace(/^\/api\/v1(?:\/p\/[^/]+)?/, '') || '/';
}

/** True only when `(method, path)` is explicitly on the task-actor `/runs*` allowlist. */
export function isTaskActorRouteAllowed(method: string, path: string): boolean {
  const patterns = TASK_ACTOR_ROUTE_MATCHERS[method.toUpperCase()];
  if (!patterns) return false;
  const relative = projectRelativePath(path);
  return patterns.some(pattern => pattern.test(relative));
}

function requireActorRecord(
  caller: Caller,
  actorRun: RunRecord | undefined,
  projectId: string,
  operation?: WorkerOperation,
): asserts actorRun is RunRecord {
  if (!isAuthenticatedCaller(caller) || caller.projectId !== projectId || !actorRun || caller.runId !== actorRun.id) {
    denyTaskScope();
  }
  if (!delegationStateSchema.safeParse(actorRun.delegation).success) denyTaskScope();
  if (operation !== undefined && !holdsOperation(actorRun, operation)) denyTaskScope();
}

function requireActiveActor(actorRun: RunRecord): void {
  if (historyDeleting(actorRun)) {
    throw new DelegationPolicyError('incompatible_state', 'Parent history deletion is pending; retry deletion');
  }
  if (actorRun.status !== 'running' && actorRun.status !== 'waiting') {
    throw new DelegationPolicyError('incompatible_state', 'Parent session is not active');
  }
}

/** List (`GET /runs`, `GET /run-summaries`): active actor holding `inspect`. */
export function authorizeTaskList(caller: Caller, actorRun: RunRecord | undefined, projectId: string): asserts actorRun is RunRecord {
  requireActorRecord(caller, actorRun, projectId, 'inspect');
  requireActiveActor(actorRun);
}

/** Single-target operation (`inspect`, `diff`, `steer`, `stop`, `destroy`, `wait`). */
export function authorizeTaskOperation(
  caller: Caller,
  actorRun: RunRecord | undefined,
  target: RunRecord | undefined,
  projectId: string,
  operation: WorkerOperation,
  options: { legacySteerHint?: boolean; resolveOnly?: boolean } = {},
): asserts actorRun is RunRecord {
  requireActorRecord(caller, actorRun, projectId, operation);
  const parsed = delegationStateSchema.safeParse(target?.delegation);
  if (operation === 'spawn' || !target || !parsed.success || !mayOperate(actorRun, target, operation)) denyTaskScope();
  requireActiveActor(actorRun);
  if (finishing(actorRun) && (operation === 'steer' || operation === 'wait')) {
    throw new DelegationPolicyError('incompatible_state', 'Parent finish is pending');
  }
  const destroy = parsed.data.role === 'worker' ? parsed.data.destroy : undefined;
  // Address resolution checks the grant. The write checks state, including live resume fallback.
  if (!options.resolveOnly && operation === 'steer' && (destroy || !['queued', 'running', 'waiting'].includes(target.status))) {
    const instruction = !destroy && !target.stopping && ['review', 'done', 'failed'].includes(target.status)
      ? (options.legacySteerHint
          ? ` To resume it with a new instruction, run worker resume ${target.id} "<instruction>".`
          : ` To resume it with a new instruction, use continue on ${target.id}.`)
      : '';
    throw new DelegationPolicyError('incompatible_state', `Worker no longer accepts steering.${instruction}`);
  }
}

/** Brief (`GET /runs/:id/brief`): the actor's own, or one it may `inspect`. A target with no record passes
 *  only when the actor holds its receipt, so the caller's `404` tells nothing about other tasks. */
export function authorizeTaskBrief(
  caller: Caller,
  actorRun: RunRecord | undefined,
  target: { id: string; run: RunRecord | undefined },
  projectId: string,
  getRun: Lookup,
): asserts actorRun is RunRecord {
  if (target.id === caller.runId) {
    requireActorRecord(caller, actorRun, projectId);
    return requireActiveActor(actorRun);
  }
  if (target.run) return authorizeTaskOperation(caller, actorRun, target.run, projectId, 'inspect');
  requireActorRecord(caller, actorRun, projectId, 'inspect');
  if (!inspectableReceipts(actorRun, familyRecordOf(actorRun, getRun)).some(receipt => receipt.workerId === target.id)) denyTaskScope();
  requireActiveActor(actorRun);
}

/** Another task's conversation (`GET /runs/:id/conversation`, `/conversation/search`): a target the
 *  actor may `inspect`, checked at every read. A task reads its own through its live session, so
 *  this route refuses it. */
export function authorizeTaskConversation(
  caller: Caller,
  actorRun: RunRecord | undefined,
  target: { id: string; run: RunRecord | undefined },
  projectId: string,
  getRun: Lookup,
): asserts actorRun is RunRecord {
  if (target.id === caller.runId) denyTaskScope();
  authorizeTaskBrief(caller, actorRun, target, projectId, getRun);
}

/** Direct-supervisor answer to a supervised task's open `pendingAsk` (`POST /runs/:id/messages` with `askSeq`). */
export function authorizeTaskAnswer(
  caller: Caller,
  actorRun: RunRecord | undefined,
  target: RunRecord | undefined,
  projectId: string,
): asserts actorRun is RunRecord {
  authorizeTaskCardTarget(caller, actorRun, target, projectId);
  requireActiveActor(actorRun);
  const destroy = target!.delegation?.role === 'worker' ? target!.delegation.destroy : undefined;
  if (destroy || target!.stopping || !['queued', 'running', 'waiting'].includes(target!.status)) {
    throw new DelegationPolicyError('incompatible_state', 'Supervised task is no longer accepting answers');
  }
}

const CARD_SUBMIT_STATUSES: ReadonlySet<RunRecord['status']> = new Set(['queued', 'running', 'waiting', 'review', 'done', 'failed']);
const CARD_DISMISS_STATUSES: ReadonlySet<RunRecord['status']> = new Set(['queued', 'running', 'waiting', 'review', 'done', 'failed', 'cancelled']);

/** Verify a task actor directly supervises `target` before revealing card existence. */
export function authorizeTaskCardTarget(
  caller: Caller,
  actorRun: RunRecord | undefined,
  target: RunRecord | undefined,
  projectId: string,
): asserts actorRun is RunRecord {
  if (!isAuthenticatedCaller(caller) || caller.projectId !== projectId || !actorRun || caller.runId !== actorRun.id) {
    denyTaskScope();
  }
  if (actorRun.delegation?.role === 'invalid') denyTaskScope();
  if (!target || target.delegation?.role === 'invalid' || supervisorIdOf(target) !== actorRun.id) denyTaskScope();
}

/** Direct-supervisor submit or dismiss of a supervised task's card (`POST /runs/:id/cards/:cardId/submit|dismiss`). */
export function authorizeTaskCardAction(
  caller: Caller,
  actorRun: RunRecord | undefined,
  target: RunRecord | undefined,
  projectId: string,
  card: Pick<SupervisorCard, 'authority' | 'blocking'>,
  action: 'submit' | 'dismiss',
): asserts actorRun is RunRecord {
  authorizeTaskCardTarget(caller, actorRun, target, projectId);
  if (card.authority === 'operator') denyTaskScope();
  requireActiveActor(actorRun);
  if (finishing(actorRun)) {
    throw new DelegationPolicyError('incompatible_state', 'Parent finish is pending');
  }
  const destroy = target!.delegation?.role === 'worker' ? target!.delegation.destroy : undefined;
  if (destroy || target!.stopping || historyDeleting(target!)) {
    throw new DelegationPolicyError('incompatible_state', 'Supervised task cannot accept card actions right now');
  }
  const allowedStatuses = action === 'submit' ? CARD_SUBMIT_STATUSES : CARD_DISMISS_STATUSES;
  if (!allowedStatuses.has(target!.status)) {
    throw new DelegationPolicyError('incompatible_state', `Supervised task in status "${target!.status}" cannot ${action} this card`);
  }
  if (action === 'dismiss' && card.blocking) {
    throw new DelegationPolicyError('incompatible_state', 'Blocking cards cannot be dismissed');
  }
}

/** Task-actor resume (`POST /runs/:id/continue`): requires `steer`, `!finishing`, `allowWorkers`, and a settled/held target. */
export function authorizeTaskContinue(
  caller: Caller,
  actorRun: RunRecord | undefined,
  target: RunRecord | undefined,
  projectId: string,
  getRun: Lookup,
): asserts actorRun is RunRecord {
  requireActorRecord(caller, actorRun, projectId, 'steer');
  const parsed = delegationStateSchema.safeParse(target?.delegation);
  if (!target || !parsed.success || !mayOperate(actorRun, target, 'steer')) denyTaskScope();
  requireActiveActor(actorRun);
  if (finishing(actorRun)) {
    throw new DelegationPolicyError('incompatible_state', 'Parent finish is pending');
  }
  const family = familyRecordOf(actorRun, getRun);
  if (!family) denyTaskScope();
  if (!workersAllowed(family)) throw new DelegationPolicyError('incompatible_state', WORKERS_OFF);
  const destroy = parsed.data.role === 'worker' ? parsed.data.destroy : undefined;
  const resumable = ['review', 'done', 'failed', 'cancelled'].includes(target.status)
    || (target.status === 'waiting' && isUsageLimitHold(target));
  if (destroy || target.stopping || !resumable) {
    throw new DelegationPolicyError('incompatible_state', 'Worker is not in a resumable state');
  }
}

/** Deleted target's retained result read (`GET /runs/:id/result` or `POST /runs/:id/result/acknowledge`). */
export function authorizeTaskRetainedResult(
  caller: Caller,
  actorRun: RunRecord | undefined,
  projectId: string,
  targetId: string,
  result: StoredTaskResult | undefined,
  family: RunRecord | undefined,
): asserts actorRun is RunRecord {
  requireActorRecord(caller, actorRun, projectId, 'inspect');
  const receipt = receiptsOf(family).find(entry => entry.workerId === targetId);
  const started = Boolean(family && receipt && receiptSupervisorId(family, receipt) === actorRun.id);
  const holdsRecord = family?.id === actorRun.id && grantsOf(actorRun).operateFamily.includes('inspect');
  if (!family || !receipt || !(started || holdsRecord) ||
    !result || result.parentRunId !== family.id || result.taskId !== targetId) {
    denyTaskScope();
  }
  requireActiveActor(actorRun);
}

/** Check before `clientRequestId` replay lookup: requires spawn gate, `spawn` grant, active actor, and `!finishing`. */
export function authorizeTaskSpawnReplay(
  caller: Caller,
  actorRun: RunRecord | undefined,
  projectId: string,
  options: { skipSpawnGate?: boolean } = {},
): asserts actorRun is RunRecord {
  if (!options.skipSpawnGate && !hasTaskSpawnGate()) denyTaskScope();
  requireActorRecord(caller, actorRun, projectId, 'spawn');
  if (!maySpawn(actorRun)) throw new DelegationPolicyError('denied_scope', NO_SPAWN_GRANT);
  requireActiveActor(actorRun);
  if (finishing(actorRun)) {
    throw new DelegationPolicyError('incompatible_state', 'Parent finish is pending');
  }
}

/** Authorize a new supervised task creation (`POST /runs`): gate, kind grant, and family/actor capacity. */
export function authorizeTaskSpawn(
  caller: Caller,
  actorRun: RunRecord | undefined,
  projectId: string,
  getRun: Lookup,
  kind: WorkerWorkspace['kind'],
  options: { skipSpawnGate?: boolean } = {},
): asserts actorRun is RunRecord {
  authorizeTaskSpawnReplay(caller, actorRun, projectId, options);
  const family = familyRecordOf(actorRun, getRun);
  if (!family) denyTaskScope();
  if (!maySpawn(actorRun, kind)) throw new DelegationPolicyError('denied_scope', kindRefusal(actorRun, kind));
  if (options.skipSpawnGate) {
    requireWorkersAllowed(family);
  } else {
    const refusal = evaluateTaskSpawnGate({ projectId, actor: actorRun, family, kind });
    if (refusal) throw new DelegationPolicyError(refusal.code, refusal.message);
  }
  const capacity = spawnCapacityRefusal(family, actorRun, getRun);
  if (capacity) throw new DelegationPolicyError('capacity_limit', capacity);
}

/** Cancellation and settled receipt reads share ownership and the wait grant (or peer message grant for peer waits), not registration's active-session requirement. */
export function authorizeTaskCancelWait(
  caller: Caller,
  actorRun: RunRecord | undefined,
  projectId: string,
  relation?: TaskWaitRelation,
): asserts actorRun is RunRecord {
  requireActorRecord(caller, actorRun, projectId, relation === 'peer' ? undefined : 'wait');
  if (relation === 'peer' && !grantsOf(actorRun).message.includes('peer')) denyTaskScope();
  if (historyDeleting(actorRun)) {
    throw new DelegationPolicyError('incompatible_state', 'Parent history deletion is pending; retry deletion');
  }
}

export interface TaskWaitAuthOptions {
  readonly expectedRelation?: TaskWaitRelation | undefined;
  readonly conversationsAvailable?: boolean | undefined;
}

/** Authorize a task-actor `POST /runs/wait` request over `resolveTaskWaitScope`. */
export function authorizeTaskWait(
  caller: Caller,
  actorRun: RunRecord | undefined,
  projectId: string,
  targetIds: readonly string[],
  waitFor: readonly TaskWaitFor[] | undefined,
  getRun: Lookup,
  options: TaskWaitAuthOptions = {},
): ResolvedTaskWaitScope {
  requireActorRecord(caller, actorRun, projectId);
  requireActiveActor(actorRun);
  const scope = resolveTaskWaitScope(actorRun, targetIds, waitFor, getRun, options.expectedRelation);
  if (finishing(actorRun)) {
    throw new DelegationPolicyError('incompatible_state', 'Parent finish is pending');
  }
  if (scope.relation === 'peer') {
    if (options.conversationsAvailable === false) denyTaskScope();
    if (!messagingAllowed(actorRun)) throw new MessagingOffError();
  }
  return scope;
}
