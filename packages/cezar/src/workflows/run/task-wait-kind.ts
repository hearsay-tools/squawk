import { randomUUID } from 'node:crypto';
import type {
  DeadlinedTaskWaitEntry,
  TaskWaitEntry,
  TaskWaitRelation,
  Wait,
  WaitDisplayLink,
  WaitDisplayRow,
} from '@open-mercato/cezar-contract';
import { SQUAWK_CODE_PATTERN } from '@open-mercato/cezar-contract/run-limits';
import { messagingAllowed } from '@open-mercato/cezar-contract/task-options';
import { hasTaskDeadline } from '@open-mercato/cezar-contract/waits';
import { DelegationPolicyError, MessagingOffError } from '../../core/delegation-error.ts';
import { isUserAnsweredKind, waitInputId } from '../../runs/wait-helpers.ts';
import {
  peerTaskWaitOf,
  resolveTaskWaitScope,
  waitCapacityPolicyError,
} from '../wait-scope.ts';
import { executionBlockedByRootFinish, familyOf, historyDeletionPending, rootFinishRequested } from './run-guards.ts';
import { providerOwnsInboxInput } from './inbox-claims.ts';
import { reconcileTaskWait, taskRevisionOf } from './task-wait-reconcile.ts';
import {
  registerWaitKind,
  type WaitDisplayContext,
  type WaitKindRegistration,
  type WaitLifecycle,
  type WaitRegistryPort,
  type WaitWatchContext,
} from './wait-kind-registry.ts';
import { clipDisplayText, displayRunTitle } from './wait-display.ts';
import {
  clipWaitSummary,
  identicalTaskWait,
  waitSelectors,
  type BuiltInWaitKindRow,
  type TaskListRequest,
  type TaskWaitEntryRequest,
} from './wait-kinds.ts';
import { repeatRegistration, type RegistrationIdentity } from './wait-registration.ts';

/**
 * Core `task` wait kind (E3, spec `2026-12-02-task-waits.md` Decision 2).
 *
 * Serves supervised workers and peer root tasks through one wait kind, one `matchTaskWait` /
 * `reconcileTaskWait` implementation, and zero `delegation/` imports.
 */

type TaskListVia = 'task_wait' | 'squawk_wait' | 'cez-worker-wait' | 'cez-message-wait';
const TASK_ENDS_WAITS = ['squawk_cancel_wait', 'a done is accepted', 'Stop', 'Finish', 'delete'] as const;

function taskWaitBuilder(
  request: TaskWaitEntryRequest,
  via: TaskListVia,
  now: number,
  turnId: string,
): DeadlinedTaskWaitEntry {
  return {
    id: randomUUID(),
    kind: 'task',
    source: 'agent',
    via,
    registeredAt: new Date(now).toISOString(),
    deadline: new Date(now + request.timeoutSeconds * 1000).toISOString(),
    timeoutSeconds: request.timeoutSeconds,
    turnId,
    phase: 'open',
    ids: request.ids,
    mode: request.mode,
    for: request.for,
    relation: request.relation,
    revisions: request.revisions,
    outcomes: [],
  };
}

function taskCompletionWaitEntry(
  turnId: string,
  ids: string[],
  revisions: { taskId: string; revision: number }[],
): TaskWaitEntry {
  return {
    id: randomUUID(),
    kind: 'task',
    source: 'cezar',
    via: 'completion',
    registeredAt: new Date().toISOString(),
    turnId,
    phase: 'open',
    ids,
    mode: 'all',
    for: ['settled'],
    relation: 'supervised',
    revisions,
    outcomes: [],
  };
}

function supervisedTargetPhrase(wait: TaskWaitEntry): string {
  const n = wait.ids.length;
  return `${n} ${n === 1 ? 'worker' : 'workers'}`;
}

function peerTargetPhrase(wait: TaskWaitEntry): string {
  const n = wait.ids.length;
  return n === 1 ? `task ${wait.ids[0]}` : `${n} tasks`;
}

function peerOutcomePhrase(wait: TaskWaitEntry): string {
  const head = `Peer wait ${wait.id} on ${peerTargetPhrase(wait)}`;
  if (wait.result?.reason === 'timeout' || wait.outcomes.length === 0) {
    return `${head}: deadline reached with no message. Register another peer wait if you still wait on it.`;
  }
  if (wait.outcomes.length === 1) {
    const first = wait.outcomes[0]!;
    if (first.reason === 'message') {
      return `${head}: task ${first.taskId} sent message ${first.messageId ?? 'unknown'}, delivered with this wake. Register another peer wait if you still wait on it.`;
    }
    if (first.reason === 'attention') {
      return `${head}: task ${first.taskId} needs attention (${first.attention ?? 'unknown'}). Register another peer wait if you still wait on it.`;
    }
    return `${head}: task ${first.taskId} settled or was deleted; it will not write again until its human continues it. ${'Read its status with hsq message tasks.'}`;
  }
  const details = wait.outcomes.map((o) => `${o.taskId}: ${o.reason}${o.messageId ? ` ${o.messageId}` : o.attention ? ` (${o.attention})` : ''}`).join(', ');
  return `${head}: outcomes observed (${details}). Register another peer wait if you still wait on it.`;
}

function supervisedResultText(wait: TaskWaitEntry, workerStatus: (workerId: string) => string): string {
  const reason = wait.result?.reason ?? 'timeout';
  const outcomes = wait.outcomes.map((outcome) => ({
    ...outcome,
    workerId: outcome.taskId,
    ...(outcome.summary ? { summary: outcome.summary.slice(0, 256) } : {}),
  }));
  return `Worker wait ${wait.id} (${reason === 'timeout' ? 'deadline reached' : 'terminal outcome'}). ` +
    `Collect each worker's latest settled result before completing the parent. Review is not merge permission. Selected workers: ${JSON.stringify(wait.ids.map((workerId) => ({
      workerId,
      status: workerStatus(workerId),
    })))}. Outcomes (summaries abbreviated): ${JSON.stringify(outcomes)}`;
}

function taskWaitResultText(wait: TaskWaitEntry, workerStatus: (workerId: string) => string): string {
  return wait.relation === 'peer' ? peerOutcomePhrase(wait) : supervisedResultText(wait, workerStatus);
}

/** The states no task wait registers in: refusals throw `incompatible_state`. */
export function assertCanRegisterTaskWait(port: WaitRegistryPort, runId: string): void {
  const run = port.store.getRun(runId);
  const state = port.active(runId);
  const refuse = (message: string): never => { throw new DelegationPolicyError('incompatible_state', message); };
  if (!run?.delegation || run.delegation.role === 'invalid') refuse('Worker waits require an owned worker or parent run');
  if (historyDeletionPending(port.store, runId)) refuse('History deletion is pending; finish deletion before registering a wait');
  if (executionBlockedByRootFinish(port.store, run!)) refuse('Parent finish is pending; a finishing parent cannot register a wait');
  if (!['running', 'waiting'].includes(run!.status) || !state?.liveSession.session?.open || state.liveSession.cancelled) {
    refuse(`Run is ${run!.status} with no available active session; register a wait from an executing parent or worker`);
  }
}

function registerTaskWait(
  port: WaitRegistryPort,
  runId: string,
  request: TaskListRequest,
  via: TaskListVia,
  registration?: RegistrationIdentity,
  expectedRelation?: TaskWaitRelation,
): DeadlinedTaskWaitEntry {
  if (expectedRelation !== 'peer') port.reconcileWorkerWaits();
  assertCanRegisterTaskWait(port, runId);
  const run = port.store.getRun(runId)!;
  const state = port.active(runId)!;
  const getRun = (id: string) => port.store.getRun(id);
  const scope = resolveTaskWaitScope(run, request.ids, request.for, getRun, expectedRelation);
  const mode = request.mode ?? 'any';
  const repeated = identicalTaskWait(run.waits ?? [], { ids: request.ids, mode, for: scope.for, relation: scope.relation });
  if (repeated && hasTaskDeadline(repeated)) {
    return repeatRegistration(port, runId, repeated, { timeoutSeconds: request.timeoutSeconds }, registration) as DeadlinedTaskWaitEntry;
  }
  if (scope.relation === 'peer' && !messagingAllowed(run)) throw new MessagingOffError();
  if (!port.engine.hasRoom(run)) throw waitCapacityPolicyError();
  const revisions = request.ids.map((taskId) => ({ taskId, revision: taskRevisionOf(getRun(taskId)) }));
  const entry = taskWaitBuilder(
    { ids: request.ids, mode, for: scope.for, relation: scope.relation, revisions, timeoutSeconds: request.timeoutSeconds },
    via,
    Date.now(),
    state.waitIdentity.ensureCiTurn(),
  );
  const onCommitFailure = via === 'squawk_wait' ? 'persistence' as const : { capacity: waitCapacityPolicyError };
  return port.engine.open(runId, state, entry, { withdraw: true, receipt: registration, onCommitFailure, park: true }).wait!;
}

/** Squawk's deadline-less completion wait on the live supervised workers that block `squawk_done`. */
function registerTaskCompletionWait(port: WaitRegistryPort, runId: string, workerIds: string[]): TaskWaitEntry | undefined {
  if (!port.engine.hasRoom(port.store.getRun(runId) ?? {})) return undefined;
  const state = port.active(runId)!;
  const ids = workerIds.filter((id) => port.store.getRun(id)?.delegation?.role === 'worker');
  if (!ids.length) return undefined;
  const revisions = ids.map((taskId) => ({ taskId, revision: taskRevisionOf(port.store.getRun(taskId)) }));
  const entry = taskCompletionWaitEntry(state.waitIdentity.ensureCiTurn(), ids, revisions);
  return port.engine.open(runId, state, entry, { withdraw: false, park: false }).wait!;
}

/** `hsq message cancel-wait` on a peer `task` wait; a settled wait comes back as it is. */
function cancelPeerTaskWait(port: WaitRegistryPort, runId: string, waitId: string): TaskWaitEntry {
  const run = port.store.getRun(runId)!;
  const existing = peerTaskWaitOf(run, waitId);
  if (existing.phase !== 'open') return existing;
  if (port.disposed() || !['queued', 'running', 'waiting'].includes(run.status) || rootFinishRequested(port.store, runId) || historyDeletionPending(port.store, runId)) {
    throw new DelegationPolicyError('incompatible_state', 'Parent cannot cancel a peer wait');
  }
  port.engine.cancel(runId, [waitId]);
  return peerTaskWaitOf(port.store.getRun(runId), waitId);
}

/** Arm a family-reconcile deadline timer for a supervised `task` or `request` wait. */
export function armFamilyWaitDeadline(context: WaitWatchContext, firstDelay?: number): void {
  const deadline = 'deadline' in context.wait ? context.wait.deadline : undefined;
  if (firstDelay === undefined && deadline === undefined) return;
  const run = context.store.getRun(context.runId);
  if (!run) return;
  const family = familyOf(run);
  let warned = false;
  const arm = (delay: number) => context.armTimer(delay, () => {
    try { context.host.reconcileWorkerWaits(family); }
    catch {
      if (!warned) console.warn('[hsq] worker wait checkpoint failed; retrying in 1 second');
      warned = true;
      if (!context.disposed() && context.store.getRun(context.runId)?.waits?.some((entry) => entry.id === context.wait.id && entry.phase === 'open')) arm(1_000);
    }
  });
  arm(Math.max(0, firstDelay ?? Date.parse(deadline!) - Date.now()));
}

/** Re-observe one open peer `task` wait. True when the wait is no longer open. */
function resolvePeerTaskNow(context: WaitWatchContext): boolean {
  const run = context.store.getRun(context.runId);
  if (context.disposed() || !context.host.canProceedWithRun(context.runId, run)) return false;
  const latest = run.waits?.find((entry): entry is TaskWaitEntry => entry.id === context.wait.id && entry.kind === 'task' && entry.phase === 'open');
  if (!latest) return true;
  const { entry: next, reason } = reconcileTaskWait(run, latest, {
    store: context.store,
    isActive: (id) => context.host.isActive(id),
    now: new Date().toISOString(),
    isInputOwned: (inputId) => providerOwnsInboxInput(context.store, context.host.active, context.runId, inputId),
  });
  if (reason) {
    context.resolve(undefined, { ...next, result: { reason } });
    return context.store.getRun(context.runId)?.waits?.find((entry) => entry.id === latest.id)?.phase !== 'open';
  }
  if (next !== latest) context.refresh(latest, next);
  return false;
}

const taskWatch: WaitLifecycle = {
  open(context) {
    const wait = context.wait as TaskWaitEntry;
    if (wait.relation === 'peer') {
      if (!resolvePeerTaskNow(context)) context.armDeadline();
      return;
    }
    const run = context.store.getRun(context.runId)!;
    context.host.reconcileWorkerWaits(familyOf(run));
    context.host.noticeParkedWorkers(wait.source === 'cezar' ? context.runId : familyOf(run));
  },
  arm(context) {
    const wait = context.wait as TaskWaitEntry;
    if (wait.relation === 'peer') {
      if (!context.deadlineArmed() && !resolvePeerTaskNow(context)) context.armDeadline();
      return;
    }
    if (!context.deadlineArmed()) armFamilyWaitDeadline(context);
  },
  rearm(context, delay) {
    const wait = context.wait as TaskWaitEntry;
    if (wait.relation === 'supervised') armFamilyWaitDeadline(context, delay);
  },
  reconcile(context) {
    const wait = context.wait as TaskWaitEntry;
    return wait.relation === 'peer' ? resolvePeerTaskNow(context) : false;
  },
  parkOnlyWhileListed: true,
  openedEntry: (wait, waits) => waits.find((entry) => entry.id === wait.id && hasTaskDeadline(entry as TaskWaitEntry)) ?? wait,
};

function resolveTaskEntry(
  latest: Wait,
  _result: unknown,
  observed: TaskWaitEntry | undefined,
  resolvedAt: string,
): TaskWaitEntry {
  const base = (observed ?? latest) as TaskWaitEntry;
  const previous = latest as TaskWaitEntry;
  const outcomes = base.relation === 'peer' && base.outcomes.length === 1 && previous.outcomes.length === 0
    ? [{ ...base.outcomes[0]!, observedAt: resolvedAt }]
    : base.outcomes;
  return {
    ...base,
    outcomes,
    phase: 'resolved',
    resolvedAt,
    result: observed?.result ?? { reason: 'timeout' },
  };
}

function buildTaskWaitRow(): BuiltInWaitKindRow<'task'> {
  return {
    ...waitSelectors('task'),
    capNote: (wait, maxAutoContinues) => {
      const relation = (wait as TaskWaitEntry).relation === 'peer' ? 'peer' : 'task';
      return `automatic ${relation} wake-up cap reached (${maxAutoContinues}); ${relation} wait ${wait.id} cancelled`;
    },
    deliveryLabel: (wait) => (wait as TaskWaitEntry).relation === 'peer' ? [{ priority: 3, text: 'peer' }] : [],
    summary: (wait) => {
      const task = wait as TaskWaitEntry;
      return clipWaitSummary(task.relation === 'peer' ? `peer wait on ${peerTargetPhrase(task)}` : `worker wait on ${supervisedTargetPhrase(task)}`);
    },
    resultText: (wait, workerStatus) => taskWaitResultText(wait as TaskWaitEntry, workerStatus),
    footerItem: (wait) => {
      const task = wait as TaskWaitEntry;
      if (task.relation === 'peer') return `peer wait ${task.id} on ${peerTargetPhrase(task)}, deadline ${task.deadline}`;
      return `worker wait ${task.id} on ${supervisedTargetPhrase(task)}, ${task.deadline === undefined ? 'no deadline' : `deadline ${task.deadline}`}`;
    },
    footerKinds: [{ order: 1, text: 'task' }],
    resolve: (latest, result, observed, resolvedAt) => resolveTaskEntry(latest, result, observed as TaskWaitEntry | undefined, resolvedAt),
    inputId: waitInputId,
    entry: taskWaitBuilder,
    completionEntry: taskCompletionWaitEntry,
    duplicate: () => false,
    canonicalize: () => {},
    repeatTimeout: (wait) => 'timeoutSeconds' in wait ? wait.timeoutSeconds : undefined,
    requestedTimeout: () => undefined,
    duplicateTask: identicalTaskWait,
    registerTask: registerTaskWait,
    registerCompletion: registerTaskCompletionWait,
    cancelPeer: cancelPeerTaskWait,
    answerKind: () => 'task',
    hasDeadline: (wait) => 'deadline' in wait && wait.deadline !== undefined,
    registration: 'none',
    requestKinds: [],
    delegation: true,
    userAnswers: isUserAnsweredKind('task'),
    holdsConversationInput: false,
    runnerResumeCancels: [],
    chargesWake: (wait) => {
      const task = wait as TaskWaitEntry;
      return task.relation === 'peer' && task.result?.reason !== 'timeout';
    },
    refusesSpentBudget: false,
    holdsSession: false,
    cancellable: true,
    timersDisabled: false,
    failedResult: (wait) => {
      const task = wait as TaskWaitEntry;
      if (task.result?.reason === 'timeout') return true;
      if (task.relation === 'peer') return false;
      return task.outcomes.some((outcome) => outcome.status === 'failed' || outcome.status === 'cancelled' || outcome.reason === 'deleted');
    },
    deadline: 'agent-only',
    keepsSlot: false,
    cancels: [...TASK_ENDS_WAITS, 'the parent settles', 'the wake budget is spent at a peer resolution'],
    resolves: [
      { trigger: 'supervised tasks settle, need attention, or are deleted, as `for` and `mode` say', firedBy: 'worker' },
      { trigger: 'named peer tasks send a message, settle, need attention, or are deleted, as `for` and `mode` say', firedBy: 'peer' },
      { trigger: "the deadline of an agent wait (1 to 7,200 s, default 600); Squawk's completion wait has none", firedBy: 'timer' },
    ],
    describe: (wait, context) => describeTaskWait(wait as TaskWaitEntry, context),
  };
}

export function runWaitDisplayLink(
  target: Pick<import('../../runs/store.ts').RunRecord, 'id' | 'squawkCode' | 'delegation'>,
  supervisorId: string,
  supervised = true,
): WaitDisplayLink {
  const inActivity = supervised
    && target.delegation?.role === 'worker'
    && (target.delegation.supervisorRunId ?? target.delegation.parentRunId) === supervisorId;
  const squawkCode = target.squawkCode && SQUAWK_CODE_PATTERN.test(target.squawkCode) ? target.squawkCode : undefined;
  return {
    kind: 'run',
    runId: target.id,
    ...(inActivity ? { inActivity: true } : {}),
    ...(squawkCode ? { squawkCode } : {}),
  };
}

function describeTaskWait(wait: TaskWaitEntry, context: WaitDisplayContext): WaitDisplayRow[] {
  if (context.settled) return [];
  const reported = new Set(wait.outcomes.map(outcome => outcome.taskId));
  const pendingIds = wait.ids.filter(id => !reported.has(id));
  const detail = pendingIds.length > 1 && wait.mode === 'any' ? 'any' : undefined;
  const slot = wait.relation === 'peer' ? 'peer-wait-status' : 'worker-wait-status';
  return pendingIds.map((taskId) => {
    const target = context.store?.getRun(taskId);
    const fallback = wait.relation === 'peer' ? `Task ${taskId.slice(0, 8)}` : `Worker ${taskId.slice(0, 8)}`;
    const resolvedTitle = target ? displayRunTitle(target).trim() : '';
    const label = clipDisplayText(resolvedTitle || fallback);
    return {
      id: `${wait.id}:${taskId}`,
      waitId: wait.id,
      icon: 'task',
      slot,
      kind: 'task',
      label,
      ...(detail ? { detail } : {}),
      ...(target ? { link: runWaitDisplayLink(target, context.run.id, wait.relation === 'supervised') } : {}),
      ...(wait.deadline ? { at: wait.deadline } : {}),
    };
  });
}

let taskRegistration: WaitKindRegistration | undefined;

/** Register the core `task` wait kind. A stable reference keeps repeated boot calls idempotent. */
export function registerTaskWaitKind(): void {
  taskRegistration ??= {
    ...buildTaskWaitRow(),
    kind: 'task',
    lifecycle: taskWatch,
    awaitsTask: (wait, taskId) => {
      const task = wait as TaskWaitEntry;
      return task.relation === 'supervised' && task.ids.includes(taskId);
    },
  };
  registerWaitKind(taskRegistration);
}
