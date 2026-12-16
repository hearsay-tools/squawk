import { randomUUID } from 'node:crypto';
import type {
  BuiltInSquawkWaitRequest as SquawkWaitRequest,
  DeadlinedRequestWaitEntry,
  RequestOutcome,
  RequestWaitEntry,
  WaitDisplayRow,
} from '@hearsay-tools/squawk/plugin/contract';
import { hasRequestDeadline } from '@hearsay-tools/squawk/plugin/contract/waits';
import { isUserAnsweredKind, waitInputId } from '../../runs/wait-helpers.ts';
import { conversationOf, familyRecordOf } from '../../runs/task-rights.ts';
import { familyOf } from '../../workflows/run/run-guards.ts';
import { armFamilyWaitDeadline, assertCanRegisterTaskWait } from '../../workflows/run/task-wait-kind.ts';
import { builtInWaitInputs } from '../../workflows/run/wait-input-descriptors.ts';
import {
  registerWaitKind,
  type WaitDisplayContext,
  type WaitKindRegistration,
  type WaitLifecycle,
  type WaitRegistryPort,
  type WaitRequestContext,
} from '../../workflows/run/wait-kind-registry.ts';
import {
  ENDS_WAITS,
  WAIT_KINDS,
  clipWaitSummary,
  identicalRequestWait,
  waitSelectors,
  type BuiltInWaitKindRow,
  type RequestListRequest,
} from '../../workflows/run/wait-kinds.ts';
import { repeatRegistration, type RegistrationIdentity } from '../../workflows/run/wait-registration.ts';
import { assertRequestWaitScope, delegationWaitRefusal, waitCapacityPolicyError } from '../../workflows/wait-scope.ts';

/**
 * The `request` wait kind of delegation (E3, spec `2026-12-02-task-waits.md` Decision 2).
 * Split out of the old `worker` wait kind; moves to `features/conversations/` in E6.
 */

type RequestWaitRequest = Extract<SquawkWaitRequest, { kind: 'request' }>;

function requestWaitBuilder(
  request: RequestListRequest,
  via: 'squawk_wait' | 'cez-worker-wait',
  now: number,
  turnId: string,
): DeadlinedRequestWaitEntry {
  return {
    id: randomUUID(),
    kind: 'request',
    source: 'agent',
    via,
    registeredAt: new Date(now).toISOString(),
    deadline: new Date(now + request.timeoutSeconds * 1000).toISOString(),
    timeoutSeconds: request.timeoutSeconds,
    turnId,
    phase: 'open',
    ...(request.mode === undefined ? {} : { mode: request.mode }),
    requestIds: request.requestIds,
    requestOutcomes: [],
  };
}

function requestCompletionWaitEntry(turnId: string, requestIds: string[]): RequestWaitEntry {
  return {
    id: randomUUID(),
    kind: 'request',
    source: 'cezar',
    via: 'completion',
    registeredAt: new Date().toISOString(),
    turnId,
    phase: 'open',
    mode: 'all',
    requestIds,
    requestOutcomes: [],
  };
}

function requestTargetPhrase(wait: RequestWaitEntry): string {
  const n = wait.requestIds.length;
  return `${n} ${n === 1 ? 'reply' : 'replies'}`;
}

function requestWaitResultText(wait: RequestWaitEntry): string {
  const reason = wait.result?.reason ?? 'timeout';
  return `Request wait ${wait.id} (${reason}). Request outcomes: ${JSON.stringify(wait.requestOutcomes)}. This is not worker completion or review approval.`;
}

/** Reconcile one open `kind: 'request'` wait entry against current conversation outcomes. */
export function reconcileRequestWaitEntry<E extends RequestWaitEntry>(
  entry: E,
  requestOutcomes: readonly RequestOutcome[],
  now: string,
): { entry: E; reason?: 'outcome' | 'timeout' } {
  if (entry.phase !== 'open') return { entry };
  const collected = [...entry.requestOutcomes];
  for (const outcome of requestOutcomes) {
    if (entry.requestIds.includes(outcome.requestId) && !collected.some((prev) => prev.requestId === outcome.requestId)) {
      collected.push(outcome);
    }
  }
  const observed: E = collected.length === entry.requestOutcomes.length ? entry : { ...entry, requestOutcomes: collected };
  const reported = observed.requestOutcomes.map((outcome) => outcome.requestId);
  const satisfied = observed.mode === 'all'
    ? observed.requestIds.every((id) => reported.includes(id))
    : reported.length > 0;
  const reason = satisfied
    ? 'outcome'
    : observed.deadline !== undefined && Date.parse(now) >= Date.parse(observed.deadline)
      ? 'timeout'
      : undefined;
  return reason ? { entry: observed, reason } : { entry: observed };
}

function registerRequestListWait(
  port: WaitRegistryPort,
  runId: string,
  request: RequestListRequest,
  via: 'squawk_wait' | 'cez-worker-wait',
  registration?: RegistrationIdentity,
): DeadlinedRequestWaitEntry {
  port.reconcileWorkerWaits();
  assertCanRegisterTaskWait(port, runId);
  const run = port.store.getRun(runId)!;
  const state = port.active(runId)!;
  assertRequestWaitScope(run, request.requestIds, (id) => port.store.getRun(id), port.store.conversations);
  const repeated = identicalRequestWait(run.waits ?? [], request);
  if (repeated && hasRequestDeadline(repeated)) {
    return repeatRegistration(port.store, runId, repeated, request.timeoutSeconds, registration) as DeadlinedRequestWaitEntry;
  }
  if (!port.engine.hasRoom(run)) throw waitCapacityPolicyError();
  const entry = requestWaitBuilder(request, via, Date.now(), state.waitIdentity.ensureCiTurn());
  return port.engine.open(runId, state, entry, {
    withdraw: true,
    receipt: registration,
    onCommitFailure: { capacity: waitCapacityPolicyError },
    park: true,
  }).wait!;
}

function registerRequestCompletionWait(port: WaitRegistryPort, runId: string, requestIds: string[]): RequestWaitEntry | undefined {
  if (!requestIds.length || !port.engine.hasRoom(port.store.getRun(runId) ?? {})) return undefined;
  const state = port.active(runId)!;
  const entry = requestCompletionWaitEntry(state.waitIdentity.ensureCiTurn(), requestIds);
  return port.engine.open(runId, state, entry, { withdraw: false, park: false }).wait!;
}

function registerRequest(request: RequestWaitRequest, context: WaitRequestContext): RequestWaitEntry {
  if (!context.run.delegation || context.run.delegation.role === 'invalid') context.refuse('denied_scope');
  try {
    return registerRequestListWait(
      context.port,
      context.runId,
      {
        requestIds: request.request_ids,
        ...(request.mode === undefined ? {} : { mode: request.mode }),
        timeoutSeconds: request.timeout_seconds,
      },
      'squawk_wait',
      context.registration,
    );
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'duplicate_deadline') throw error;
    return context.refuse(delegationWaitRefusal(error, () => context.host.executionBlockedByRootFinish(context.run)));
  }
}

const requestWatch: WaitLifecycle = {
  open(context) {
    const run = context.store.getRun(context.runId)!;
    context.host.reconcileWorkerWaits(familyOf(run));
    context.host.noticeParkedWorkers(context.wait.source === 'cezar' ? context.runId : familyOf(run));
  },
  arm(context) { if (!context.deadlineArmed()) armFamilyWaitDeadline(context); },
  rearm: armFamilyWaitDeadline,
  parkOnlyWhileListed: true,
  openedEntry: (wait, waits) => waits.find((entry) => entry.id === wait.id && hasRequestDeadline(entry as RequestWaitEntry)) ?? wait,
};

export const REQUEST_WAIT_ROW: BuiltInWaitKindRow<'request'> = {
  ...waitSelectors('request'),
  capNote: (wait, maxAutoContinues) => `automatic ${WAIT_KINDS.timer.monitoring(wait) ? 'monitoring' : 'timer'} wake-up cap reached (${maxAutoContinues}); timer ${wait.id} cancelled`,
  deliveryLabel: () => [],
  summary: (wait) => clipWaitSummary(`request wait on ${requestTargetPhrase(wait as RequestWaitEntry)}`),
  resultText: (wait) => requestWaitResultText(wait as RequestWaitEntry),
  footerItem: (wait) => {
    const req = wait as RequestWaitEntry;
    return `request wait ${req.id} on ${requestTargetPhrase(req)}, ${req.deadline === undefined ? 'no deadline' : `deadline ${req.deadline}`}`;
  },
  footerKinds: [{ order: 2, text: 'request' }],
  resolve: (latest, _result, observed, resolvedAt) => ({
    ...(observed ?? latest) as RequestWaitEntry,
    phase: 'resolved',
    resolvedAt,
    result: (observed as RequestWaitEntry | undefined)?.result ?? { reason: 'timeout' },
  }),
  inputId: waitInputId,
  entry: requestWaitBuilder,
  completionEntry: requestCompletionWaitEntry,
  duplicate: () => false,
  canonicalize: (request) => { if (request.kind === 'request' && request.mode === undefined) request.mode = 'any'; },
  repeatTimeout: (wait) => 'timeoutSeconds' in wait ? wait.timeoutSeconds : undefined,
  requestedTimeout: (request) => 'timeout_seconds' in request ? request.timeout_seconds : undefined,
  duplicateRequest: identicalRequestWait,
  registerList: registerRequestListWait,
  registerCompletion: registerRequestCompletionWait,
  reconcileEntry: reconcileRequestWaitEntry,
  answerKind: () => 'request',
  hasDeadline: (wait) => 'deadline' in wait && wait.deadline !== undefined,
  registration: 'handler',
  requestKinds: ['request'],
  delegation: true,
  userAnswers: isUserAnsweredKind('request'),
  holdsConversationInput: false,
  runnerResumeCancels: [],
  chargesWake: false,
  refusesSpentBudget: false,
  holdsSession: false,
  cancellable: true,
  timersDisabled: false,
  failedResult: (wait) => {
    const req = wait as RequestWaitEntry;
    return req.result?.reason === 'timeout' || req.requestOutcomes.some((outcome) => outcome.status !== 'replied' && outcome.status !== 'replied-late');
  },
  deadline: 'agent-only',
  keepsSlot: false,
  cancels: [...ENDS_WAITS, 'the parent settles'],
  resolves: [
    { trigger: 'the requests get replies or settle, as its mode says', firedBy: 'worker' },
    { trigger: "the deadline of an agent wait; Squawk's completion wait has none", firedBy: 'timer' },
  ],
  describe: (wait, context) => describeRequestWait(wait as RequestWaitEntry, context),
};

function describeRequestWait(wait: RequestWaitEntry, context: WaitDisplayContext): WaitDisplayRow[] {
  if (context.settled) return [];
  const answered = new Set(wait.requestOutcomes.map(outcome => outcome.requestId));
  const pendingIds = wait.requestIds.filter(id => !answered.has(id));
  const root = context.store ? familyRecordOf(context.run, id => context.store?.getRun(id)) : undefined;
  const messages = conversationOf(root)?.messages;
  const detail = pendingIds.length > 1 && (wait.mode ?? 'any') === 'any' ? 'any' : undefined;
  return pendingIds.map((requestId) => {
    const recipientRunId = messages?.find(message => message.id === requestId)?.recipientRunId;
    const target = recipientRunId ? context.store?.getRun(recipientRunId) : undefined;
    const resolvedTitle = target ? context.titleOf(target).trim() : '';
    const label = context.clip(resolvedTitle ? `Reply from ${resolvedTitle}` : 'Waiting for request reply');
    const inActivity = target?.delegation?.role === 'worker'
      && (target.delegation.supervisorRunId ?? target.delegation.parentRunId) === context.run.id;
    return {
      id: `${wait.id}:${requestId}`,
      waitId: wait.id,
      icon: 'request',
      slot: 'worker-wait-status',
      kind: 'request',
      label,
      ...(detail ? { detail } : {}),
      ...(recipientRunId && target ? { link: { kind: 'run', runId: recipientRunId, ...(inActivity ? { inActivity: true } : {}) } } : {}),
      ...(wait.deadline ? { at: wait.deadline } : {}),
    };
  });
}

let requestRegistration: WaitKindRegistration | undefined;

/** Build or return the stable `request` wait-kind registration for `SquawkPluginApi.registerWaitKind`. */
export function requestWaitKindRegistration(): WaitKindRegistration {
  requestRegistration ??= {
    ...REQUEST_WAIT_ROW,
    kind: 'request',
    inputs: builtInWaitInputs('request'),
    lifecycle: requestWatch,
    registerRequest: (request, context) => registerRequest(request as RequestWaitRequest, context),
    awaitsTask: (wait, taskId, store) => {
      if (wait.kind !== 'request') return false;
      const task = store.getRun(taskId);
      const root = familyRecordOf(task, id => store.getRun(id));
      const messages = conversationOf(root)?.messages;
      if (!messages?.length) return false;
      return wait.requestIds.some(id => messages.find(message => message.id === id)?.recipientRunId === taskId);
    },
  };
  return requestRegistration;
}

/** Register the `request` wait kind. A stable reference keeps repeated boot calls idempotent. */
export function registerRequestWaitKind(): void {
  registerWaitKind(requestWaitKindRegistration());
}
