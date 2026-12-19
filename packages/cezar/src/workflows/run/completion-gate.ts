import { WAIT_KINDS } from './wait-kinds.ts';
import type { ActiveRun } from '../active-run.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { RunModuleContext } from './types.ts';
import {
  evaluateCompletionObligations,
  monitorsAnyLiveObligation,
} from '../../core/completion-obligation-registry.ts';
import { hasRegisteredRunProcess } from '../../core/process-usage.ts';
import { parentReadiness } from './supervisor-readiness.ts';
import { isTaskExecutionEnded } from './task-execution-ended.ts';
import { familyRecordOf, finishing, isFamilyRecord, isRootTask, receiptsOf, supervisorIdOf } from '../../runs/task-rights.ts';
import { completionWorkerIds, holdsCompletionGate, isLiveWorker, supervisedRunsOf } from '../../runs/supervised.ts';
import { openWaits } from '../waits.ts';
import { rootCompletionRefusal, type CompletionRefusal } from '../completion-policy.ts';
import { hasPendingHumanAsk } from './pending-ask-facts.ts';
import { hasOpenAgentQuestion } from './question-cards.ts';

export interface CompletionGateHost {
  active: Pick<Map<string, ActiveRun>, 'get'>;
  pendingHumanAskSeq(runId: string): number | undefined;
  isActive(runId: string): boolean;
  holdsAgentWaits(runId: string): boolean;
  waitingBeforeFinalWorkflowStep(run: RunRecord): boolean;
  parentCompletionBlockers(runId: string): ReturnType<typeof parentCompletionBlockers>;
  unansweredQuestions(runId: string): { workerId: string; askSeq?: number | undefined; messageId?: string | undefined }[];
}

/** The completion gate holds a family root, a worker that started a worker, and any task that
 *  supervises at least one run (`supervisedRunsOf`): the same gate for every supervisor. */
export function gatesCompletion(context: RunModuleContext, run: RunRecord | undefined): run is RunRecord {
  return holdsCompletionGate(run, familyRecordOf(run, id => context.store.getRun(id)), context.store);
}

/** Unanswered questions on supervised tasks: routed worker questions plus any live supervised task
 *  with an open non-routed `pendingAsk` (spec 2026-12-03-task-supervisor § 4.2(a)). */
function supervisedQuestions(
  context: RunModuleContext,
  host: CompletionGateHost,
  runId: string,
): { workerId: string; askSeq?: number | undefined; messageId?: string | undefined }[] {
  const questions = [...host.unansweredQuestions(runId)];
  const seen = new Set(questions.map(q => q.workerId));
  for (const child of supervisedRunsOf(context.store, runId)) {
    if (!isLiveWorker(child) || seen.has(child.id)) continue;
    const ask = context.store.transcriptFacts?.transcriptFacts(child.id)?.pendingAsk;
    if (ask && ask.routedMessageId === undefined) {
      questions.push({ workerId: child.id, askSeq: ask.seq });
      seen.add(child.id);
    }
  }
  return questions;
}

function evaluateObligationsForRun(
  context: RunModuleContext,
  host: CompletionGateHost,
  runId: string,
  run: RunRecord,
  humanFinish: boolean,
) {
  const active = host.active.get(runId);
  const boundary = active?.boundary;
  const session = active?.liveSession.session;
  const stepScoped = Boolean(session && boundary?.nextStep?.session === session);
  return evaluateCompletionObligations({
    runId,
    run,
    store: context.store,
    humanFinish,
    stepScoped,
    incomingRefused: !!boundary?.incomingRequestRefused,
    sentRefused: !!boundary?.sentRequestRefused,
    ...(boundary?.refusedOnceCodes ? { refusedOnceCodes: boundary.refusedOnceCodes } : {}),
  });
}

export function completionRefusal(
  context: RunModuleContext,
  host: CompletionGateHost,
  runId: string,
  options?: { humanFinish?: boolean },
): CompletionRefusal | undefined {
  const run = context.store.getRun(runId);
  if (!run) return undefined;
  const humanFinish = options?.humanFinish ?? false;
  if (gatesCompletion(context, run)) {
    const core = rootCompletionRefusal({
      questions: supervisedQuestions(context, host, runId),
      blockers: host.parentCompletionBlockers(runId),
    });
    if (core) return core;
  }
  const blocker = evaluateObligationsForRun(context, host, runId, run, humanFinish);
  if (!blocker) return undefined;
  return {
    code: blocker.code,
    message: blocker.message,
    workers: [],
    liveWorkerIds: [],
    ...(blocker.requestIds?.length ? { requestIds: [...blocker.requestIds] } : {}),
    ...(blocker.oncePerCycle ? { oncePerCycle: true } : {}),
    ...(blocker.registerAutoWait ? { registerAutoWait: blocker.registerAutoWait } : {}),
  };
}

export function parentCompletionBlockers(context: RunModuleContext, host: CompletionGateHost, runId: string) {
  const parent = context.store.getRun(runId);
  if (!parent || parent.delegation?.role === 'invalid') return [];
  const family = familyRecordOf(parent, id => context.store.getRun(id));
  const supervised = supervisedRunsOf(context.store, runId);
  if (!family && supervised.length === 0) return [];
  const supervisedById = new Map(supervised.map(run => [run.id, run]));
  const workerIds = [...new Set([
    ...(family ? completionWorkerIds(context.store.queries, parent, family) : []),
    ...supervised.map(run => run.id),
  ])];
  return parentReadiness(parent, family, workerIds.map(workerId => {
    const run = context.store.getRun(workerId) ?? supervisedById.get(workerId);
    const terminated = !run
      ? false
      : run.delegation?.role === 'worker'
        ? context.store.workerExecutions.readWorkerExecution(workerId)?.phase === 'complete'
        : isTaskExecutionEnded(run, context.store, id => host.isActive(id));
    return {
      workerId,
      run,
      terminated,
      result: !run && family ? context.store.taskResults.read(workerId, { scope: 'deleted', parentId: family.id })?.result : undefined,
      legacyResult: run && family ? context.store.taskResults.read(workerId, { scope: 'legacy', parentId: family.id })?.result : undefined,
    };
  }));
}

/** A settled-but-uncollected result is work for the parent, not a live worker.
 * Keep the private termination proof: a public terminal status can precede exit. */
export function hasLiveWorkers(context: RunModuleContext, host: CompletionGateHost, runId: string): boolean {
  return host.parentCompletionBlockers(runId).some(blocker => {
    return blocker.reason === 'outstanding' && supervisorIdOf(context.store.getRun(blocker.workerId)) === runId;
  });
}

/** Live workers keep a turn end monitoring unless the agent already waits on workers: an open
 *  worker entry is the wait, so no implicit re-check timer goes beside it (hearsay-tools/cezarion#1235). */
export function monitorsLiveWorkers(context: RunModuleContext, host: CompletionGateHost, runId: string): boolean {
  const run = context.store.getRun(runId);
  const open = openWaits(run ?? {});
  const waitingOnWorkers = (WAIT_KINDS.task?.select(open) ?? []).some((wait) => wait.relation === 'supervised')
    || (run !== undefined && monitorsAnyLiveObligation(run));
  return hasLiveWorkers(context, host, runId) && !waitingOnWorkers;
}

export function delegationFinishBlockedReason(context: RunModuleContext, host: CompletionGateHost, runId: string): string | undefined {
  const parent = context.store.getRun(runId);
  if (!parent) return undefined;
  // A root without workers or supervised tasks finishes like any task (hearsay-tools/cezarion#2784):
  // every task is a root once its first session is provisioned, and these rules protect supervised
  // work, not a lone task.
  const hasSupervised = receiptsOf(parent).length > 0 || supervisedRunsOf(context.store, runId).length > 0;
  if (hasSupervised) {
    // An open question card counts as a pending question here (spec R9).
    if (hasOpenAgentQuestion(parent) || hasPendingHumanAsk(runId, id => host.pendingHumanAskSeq(id)) || host.active.get(runId)?.boundary.pendingHumanAsk) {
      return 'Answer the pending human question before finishing.';
    }
    const questions = supervisedQuestions(context, host, runId);
    if (questions.length) return `Answer your workers' questions before finishing: ${questions.map(q => q.workerId).join(', ')}`;
    const blockers = host.parentCompletionBlockers(runId);
    if (blockers.length) {
      return `Workers must finish or be stopped, prove termination, and have their latest results collected before finishing: ${blockers.map(b => `${b.workerId} (${b.reason})`).join(', ')}`;
    }
  }
  return evaluateObligationsForRun(context, host, runId, parent, true)?.message;
}

/** The read-only verdict and explicit Finish share this decision. Operational failures
 * (for example a failed durable write) are still handled at execution time. */
export function finishDecision(context: RunModuleContext, host: CompletionGateHost, runId: string):
  { action: 'session' | 'root' | 'waiting' | 'review' } | { reason: string; warn?: boolean } {
  const blocked = delegationFinishBlockedReason(context, host, runId);
  if (blocked) return { reason: blocked, warn: true };
  if (host.active.get(runId)?.liveSession.sessionLive) return { action: 'session' };
  const run = context.store.getRun(runId);
  if (run?.status === 'waiting' && !hasRegisteredRunProcess(runId) && !host.isActive(runId) && isRootTask(run)) {
    if (host.waitingBeforeFinalWorkflowStep(run)) {
      return { reason: 'Continue the remaining workflow steps before finishing.' };
    }
    return { action: isFamilyRecord(run) ? 'root' : 'waiting' };
  }
  if (run?.status === 'review' && !host.isActive(runId)) return { action: 'review' };
  return { reason: 'no open session' };
}

export function finishBlockedReason(context: RunModuleContext, host: CompletionGateHost, runId: string): string | undefined {
  const decision = finishDecision(context, host, runId);
  return 'reason' in decision ? decision.reason : undefined;
}

/** Human Finish keeps the worker guarantees and bypasses obligations marked `bypassOnHumanFinish`. */
export function completionMayPass(
  context: RunModuleContext,
  host: CompletionGateHost,
  runId: string,
  explicitHumanFinish = false,
): boolean {
  const run = context.store.getRun(runId);
  const humanFinish = explicitHumanFinish || host.active.get(runId)?.liveSession.finishRequested || finishing(run);
  if (!humanFinish) return !completionRefusal(context, host, runId);
  if (host.parentCompletionBlockers(runId).length > 0) return false;
  return !run || !evaluateObligationsForRun(context, host, runId, run, true);
}

/** A refusal `queueCompletionRefusal` queued and the run has not received yet. */
export function owesCompletionRefusal(context: RunModuleContext, host: CompletionGateHost, runId: string): boolean {
  return !!context.store.getRun(runId)?.agentInputs?.some(input => !input.deliveredAt && input.purpose === 'completion-refusal');
}

/** A closing session leaves the run something to reopen for: an agent wait, or a refusal queued
 *  for it (hearsay-tools/cezarion#1301). A refusal takes a wait's bounded delivery retry, so a
 *  session that keeps closing before it is submitted stops at `MAX_WAKE_DELIVERY_ATTEMPTS`
 *  instead of reaching the success path, which would queue the refusal again. */
export function holdsClosingWakes(context: RunModuleContext, host: CompletionGateHost, runId: string): boolean {
  return host.holdsAgentWaits(runId) || owesCompletionRefusal(context, host, runId);
}
