import { latestSessionStep, sessionRunner } from '@open-mercato/cezar-contract/run-predicates';
import type { CardMessageAttempt } from './run/pending-question-answer.ts';
import type { Home } from '../home/home.ts';

import { AGENT_MODELS_LOCKED_ERROR, agentModelsLocked } from '../core/agent-model-policy.ts';
import { admissibleExecution, admissionRefusal, SPAWN_NEXT, type WorkerExecution } from '../runs/worker-execution.ts';
import { modelConflictsWithRunner } from '../core/model-presets.ts';
import { type WorkerStepIdentity, WorkerIdentityError, removedRunnerStepAfter } from '../core/execution-identity.ts';
import type { QueuedMessage, RunRecord, StepState } from '../runs/store.ts';
import type { RunWrites } from '../runs/ports.ts';
import { STALE_RESULT, staleResultReason } from '../runs/observed-result.ts';
import { isFamilyRecord, isRootTask } from '../runs/task-rights.ts';
import { DEFAULT_AGENT_ACCOUNT_ID } from '../workspace/agent-accounts.ts';
import { isRestartPrompt } from './run/constants.ts';
import type { PastedContent } from './run/types.ts';
import { hasRegisteredRunProcess } from '../core/process-usage.ts';

import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import { hasBlockingOpenCard } from '@open-mercato/cezar-contract/cards';
import { parseEffort } from '@open-mercato/cezar-contract/effort';
import { removedRunnerMessage } from '@open-mercato/cezar-contract/runner';
import { savedRunnerId } from '../core/runner-registry.ts';
import { DEFAULT_RUNNER_ID } from '../core/runner-ids.ts';

/** What a Continue may carry (`RunManager.continueRun`). */
export type ContinueRunOptions = {
  text?: string | undefined;
  /** The result a person continues (`observedResult`). Automatic paths name none. */
  expectedResult?: string | undefined;
  /** A scheduler-owned continuation may deliver waits beside a pending question. */
  waitWake?: true;
  images?: PastedContent[] | undefined;
  runner?: string | undefined;
  /** Configured fallback for an untouched workflow, resolved by the route. */
  originalRunner?: string;
  model?: string | undefined;
  /** Omitted keeps the pin; empty string clears it. */
  effort?: string | undefined;
  /** The parent reply this continuation delivers as the answer to a routed question. */
  answerInputId?: string;
  /** Internal binding of a human message answer, independent of the parent input. */
  cardMessage?: CardMessageAttempt;
  /** A provider-error retry of a run that never recorded a session starts a fresh one
   *  (hearsay-tools/squawk#3337). */
  freshSession?: true;
  /** A provider-error retry runs on the held step's own runner, without rewriting the run's
   *  (hearsay-tools/squawk#3337): a mixed-runner workflow's step keeps its runner and model. */
  retryRunner?: string;
  /** Set by the provider-error retry alone. Any other continuation drops the hold's reason in its
   *  own accepted write, so a restart cannot take it for the retry (hearsay-tools/squawk#3337). */
  providerRetry?: true;
};

/** `next` names the command that gets past a refusal, when retrying the same one is not it. */
export type ContinuationRefusal = { ok: false; error: string; next?: string; code?: typeof STALE_RESULT };
export type ContinuationResult = { ok: boolean; error?: string; next?: string; code?: typeof STALE_RESULT };
export type ContinuationConversation = Parameters<RunWrites['commitWorkerContinuation']>[4];

export function modelLockRefusal(repoRoot: string, opts: ContinueRunOptions, home: Home): ContinuationRefusal | undefined {
  if (agentModelsLocked(repoRoot, process.env, home) && (opts.model?.trim() || opts.effort?.trim())) {
    return { ok: false, error: AGENT_MODELS_LOCKED_ERROR };
  }
}

export function parentMessageRefusal(run: RunRecord, defer: boolean, conversation: ContinuationConversation): ContinuationRefusal | undefined {
  if (conversation && (!defer || run.delegation?.role !== 'worker' || run.delegation.parentRunId !== conversation.rootId ||
    (!['done', 'review', 'failed', 'cancelled'].includes(run.status) && !isUsageLimitHold(run)))) {
    return { ok: false, error: 'Only a settled or held owned worker can be resumed by its parent message' };
  }
}

/** The refusal of a Continue on a worker whose parent is settled (hearsay-tools/cezarion#2410). A
 *  failed parent leaves its workers running, so they continue and retry (hearsay-tools/squawk#3337). */
export function settledParentRefusalError(parentId: string, status: RunRecord['status']): string | undefined {
  return ['done', 'review', 'cancelled'].includes(status) ? `Parent task ${parentId} is ${status}; continue the parent before its worker.` : undefined;
}

/** A run saved on a runner Squawk no longer ships continues only on a runner the Continue names
 *  (hearsay-tools/squawk#3715). A wake, a restart and a plain Continue name none. */
export function removedRunnerRefusal(run: RunRecord, opts: ContinueRunOptions): ContinuationRefusal | undefined {
  if (run.removedRunner !== undefined && opts.runner === undefined) return { ok: false, error: removedRunnerMessage(run.removedRunner) };
}

export function stoppingRefusal(run: RunRecord): ContinuationRefusal | undefined {
  if (run.stopping) return { ok: false, error: 'run is still stopping' };
}

export function identityRefusal(identity: WorkerStepIdentity | undefined, opts: ContinueRunOptions): ContinuationRefusal | undefined {
  if (identity && opts.runner !== undefined && opts.runner !== identity.account.provider) {
    return { ok: false, error: 'Accepted worker execution identity cannot change' };
  }
}

export function normalizeWorkerOverrideEffort(effort: string | undefined): { ok: true; value: string | undefined } | ContinuationRefusal {
  if (effort === undefined) return { ok: true, value: undefined };
  const trimmed = effort.trim().toLowerCase();
  if (!trimmed || trimmed === 'auto') return { ok: true, value: '' };
  const parsed = parseEffort(trimmed);
  return parsed ? { ok: true, value: parsed } : { ok: false, error: 'Invalid effort' };
}

export function workerRefusal(run: RunRecord): ContinuationRefusal | undefined {
  if (run.delegation?.role === 'invalid') return { ok: false, error: 'the worker record is invalid', next: SPAWN_NEXT };
  if (run.delegation?.role === 'worker' && run.delegation.destroy) return { ok: false, error: 'the worker is being destroyed', next: SPAWN_NEXT };
}

export function answerRefusal(run: RunRecord, opts: ContinueRunOptions, defer: boolean,
  conversation: ContinuationConversation, pendingHumanAsk: boolean): ContinuationRefusal | undefined {
  const answers = defer ? [run.continuationMessage, ...(run.queuedMessages ?? [])] : [opts];
  if (pendingHumanAsk && !opts.answerInputId && !(opts.waitWake && defer) && (conversation ||
    (defer && run.continuationMessage?.origin !== 'human') ||
    !answers.some(answer => answer?.text?.trim() || answer?.images?.length))) {
    return { ok: false, error: 'pending human question requires an explicit answer' };
  }
}

/** A parent's resume of its owned worker starts a fresh session when none was recorded
 *  (hearsay-tools/squawk#3337): the work so far is in the worker's worktree and branch. */
export function sessionRefusal(sessionStep: StepState | undefined, untouched: boolean, freshAllowed = false): ContinuationRefusal | undefined {
  if (!sessionStep?.sessionId && !untouched && !freshAllowed) return { ok: false, error: 'no agent session to resume' };
}

/** Session ids belong to their provider and account, including mixed-chain worker steps. */
export function sessionAffinity(run: RunRecord, opts: ContinueRunOptions, identity: WorkerStepIdentity | undefined,
  sessionStep: StepState | undefined, untouched: boolean) {
  const originalRunner = identity?.account.provider ?? opts.retryRunner ?? savedRunnerId(run.runner) ?? (untouched ? opts.originalRunner : undefined) ?? DEFAULT_RUNNER_ID;
  const targetRunner = opts.runner ?? originalRunner;
  // Legacy sessions without explicit affinity belong to the run's current runner/account.
  const sessionBackend = sessionRunner(sessionStep, run);
  const sessionAccount = sessionStep?.profileId ?? DEFAULT_AGENT_ACCOUNT_ID;
  // A provider retry keeps the held step's account, as it keeps its runner (hearsay-tools/squawk#3337).
  const accountSwitched = (identity?.account.profileId ?? (opts.retryRunner ? undefined : run.agentProfile) ?? sessionAccount) !== sessionAccount;
  const resume = sessionBackend === targetRunner && !accountSwitched;
  return { originalRunner, targetRunner, resume };
}

export function hasOverrides(opts: ContinueRunOptions): boolean {
  return opts.runner !== undefined || opts.model !== undefined || opts.effort !== undefined;
}

export function modelRefusal(opts: ContinueRunOptions, targetRunner: string): ContinuationRefusal | undefined {
  if (opts.model && modelConflictsWithRunner(opts.model, targetRunner)) {
    return { ok: false, error: `model '${opts.model}' is not a ${targetRunner} model` };
  }
}

/** Clear foreign inherited presets/accounts on a switch; keep custom model ids and effort. */
export function overridePatch(run: RunRecord, opts: ContinueRunOptions, targetRunner: string, originalRunner: string) {
  const inheritedPinIsForeign = opts.model === undefined && run.model !== undefined && modelConflictsWithRunner(run.model, targetRunner);
  const inheritedAccountIsForeign = run.agentProfile !== undefined && targetRunner !== originalRunner;
  return {
    ...(opts.runner !== undefined ? { runner: opts.runner, removedRunner: undefined } : {}),
    ...(opts.model !== undefined ? { model: opts.model === '' ? undefined : opts.model }
      : inheritedPinIsForeign ? { model: undefined } : {}),
    ...(inheritedAccountIsForeign ? { agentProfile: undefined } : {}),
    ...(opts.effort !== undefined ? { effort: opts.effort === '' ? undefined : opts.effort } : {}),
  };
}

export function content(opts: ContinueRunOptions): PastedContent[] {
  return [...(opts.text?.trim() ? [{ type: 'text' as const, text: opts.text.trim() }] : []), ...(opts.images ?? [])];
}

export function previousFailure(run: RunRecord) {
  const previousStep = [...run.steps].reverse().find(step => step.status !== 'pending');
  return previousStep?.status === 'failed' && previousStep.error
    ? { stepId: previousStep.id, error: previousStep.error }
    : run.error ? { error: run.error } : undefined;
}

/** The synthetic step a Continue runs as. It records the workflow step it continues (ADR 0064),
 *  once, here: a later Continue of this step's session runs as that step (hearsay-tools/squawk#3024). */
export function nextStep(run: RunRecord, continuedStep: string | undefined) {
  let continuationNumber = 1;
  while (run.steps.some(step => step.id === `continue-${continuationNumber}`)) continuationNumber++;
  return { id: `continue-${continuationNumber}`, name: 'Continue', kind: 'agent' as const, synthetic: 'continuation' as const,
    ...(continuedStep === undefined ? {} : { continuesStepId: continuedStep }) };
}

/** Generated restart text becomes evidence; identical human text stays verbatim. */
export function opening(message: QueuedMessage, recovered: RunRecord['continuationMessage'],
  defer: boolean, conversation: ContinuationConversation, opts: ContinueRunOptions,
  failure: ReturnType<typeof previousFailure>) {
  const lifecycleRestart = isRestartPrompt(message.text)
    && (recovered ? recovered.origin === 'lifecycle' : defer && !conversation && !opts.answerInputId);
  const waitWake = recovered ? Boolean(recovered.waitWake) : Boolean(opts.waitWake);
  const prompt = lifecycleRestart ? 'Continue.' : waitWake ? message.text : message.text || 'Continue.';
  const resumeContext = lifecycleRestart ? { ...recovered?.resumeContext, restarted: true as const }
    : recovered?.resumeContext ?? (failure ? { failure } : undefined);
  return { prompt, resumeContext };
}

export function acceptedMessage(message: QueuedMessage, stepId: string, prompt: string,
  resumeContext: ReturnType<typeof opening>['resumeContext'],
  recovered: RunRecord['continuationMessage'], conversation: ContinuationConversation, opts: ContinueRunOptions, defer: boolean,
  task: string) {
  // A recovered checkpoint keeps the task its session started with, across repeated restarts.
  const startedTask = recovered ? recovered.task : task;
  const waitWake = recovered ? Boolean(recovered.waitWake) : Boolean(opts.waitWake);
  return { ...message, id: stepId, text: prompt, ...(startedTask === undefined ? {} : { task: startedTask }),
    ...(resumeContext ? { resumeContext } : {}),
    ...(conversation ? { agentInputId: conversation.input.id } : opts.answerInputId ? { agentInputId: opts.answerInputId } : {}),
    ...(waitWake ? { waitWake: true as const } : {}),
    // A parent's answer answers the ask exactly like a human's.
    origin: recovered ? recovered.origin : defer && !opts.answerInputId ? 'lifecycle' as const : 'human' as const };
}

/** Reads stay lazy: an earlier refusal must not run a later rule's lookup. */
export interface AdmissionReads {
  active(): boolean;
  autosaveBlocker(): string | undefined;
  reclaiming(): boolean;
  run(): RunRecord | undefined;
  historyDeletionPending(): boolean;
  parentStatus(parentId: string): RunRecord['status'] | undefined;
  identity(run: RunRecord, session: string | undefined): WorkerStepIdentity | undefined;
  /** The workflow step id whose worker identity `identity()` returned. */
  identityStepId(run: RunRecord, session: string | undefined): string | undefined;
  /** The workflow step the run's latest session continues, when the run names one. */
  continuedStep(run: RunRecord, session: string | undefined): string | undefined;
  beforeFinalStep(run: RunRecord): boolean;
  waitingStepIndex(run: RunRecord): number;
  pendingFallback(): boolean;
  pendingAsk(): boolean;
  rootFinishing(run: RunRecord): boolean;
  workerExecution(): WorkerExecution | undefined;
  canResumeWorkerWake(run: RunRecord): boolean;
  ciStepIndex(run: RunRecord): number;
  untouched(run: RunRecord): boolean;
  sessionId(step: StepState | undefined): string | undefined;
}

/** Read-only admission in the original order. RunManager owns every admission write. */
export class ContinuationChecks {
  constructor(private readonly runId: string, private readonly repoRoot: string,
    private readonly opts: ContinueRunOptions, private readonly defer: boolean,
    private readonly conversation: ContinuationConversation, private readonly reads: AdmissionReads,
    private readonly home: Home) {}

  prepare() {
    // First: `run is still active` is a refusal the page retries, and a retry must not outlive its result.
    const stale = this.staleRefusal();
    if (stale) return stale;
    const unavailable = this.availabilityRefusal();
    if (unavailable) return unavailable;
    const run = this.reads.run();
    if (!run) return { ok: false as const, error: 'not found' };
    const ownership = this.ownershipRefusal(run);
    if (ownership) return ownership;
    const identity = this.checkIdentity(run);
    if (!identity.ok) return identity;
    const { continuedStep, identityStepId } = identity;
    const workflow = this.workflowRefusal(run);
    if (workflow) return workflow;
    // Treat a fallback as gone, but close it only after the continuation commits.
    const supersedes = !this.opts.answerInputId && this.reads.pendingFallback();
    const pendingHumanAsk = run.delegation?.role !== 'invalid' && this.reads.pendingAsk() && !supersedes;
    const question = this.questionRefusal(run, pendingHumanAsk);
    if (question) return question;
    const status = this.statusRefusal(run, pendingHumanAsk);
    if (status) return status;
    const session = this.checkSession(run, identity.value);
    if (!session.ok) return session;
    return { ok: true as const, run, supersedes, identity: identity.value, identityStepId, continuedStep, ...session.value };
  }

  private staleRefusal(): ContinuationRefusal | undefined {
    if (this.opts.expectedResult === undefined) return undefined;
    const run = this.reads.run();
    const error = run && staleResultReason(run, this.opts.expectedResult);
    if (error) return { ok: false, code: STALE_RESULT, error };
  }

  private availabilityRefusal(): ContinuationRefusal | undefined {
    return modelLockRefusal(this.repoRoot, this.opts, this.home) || this.activeRefusal() ||
      this.autosaveRefusal() || this.reclaimingRefusal();
  }

  private activeRefusal(): ContinuationRefusal | undefined {
    if (this.reads.active()) return { ok: false, error: 'run is still active' };
  }

  private autosaveRefusal(): ContinuationRefusal | undefined {
    const blocker = this.reads.autosaveBlocker();
    if (blocker) return { ok: false, error: blocker };
  }

  private reclaimingRefusal(): ContinuationRefusal | undefined {
    if (this.reads.reclaiming()) return { ok: false, error: 'its worktree or branch is being cleaned up — retry in a moment' };
  }

  private ownershipRefusal(run: RunRecord): ContinuationRefusal | undefined {
    return removedRunnerRefusal(run, this.opts) || parentMessageRefusal(run, this.defer, this.conversation) || stoppingRefusal(run) ||
      this.historyDeletionRefusal() || this.settledParentRefusal(run);
  }

  private historyDeletionRefusal(): ContinuationRefusal | undefined {
    if (this.reads.historyDeletionPending()) return { ok: false, error: 'Parent history deletion is pending; retry deletion' };
  }

  /** A worker resumes only beside a live parent (hearsay-tools/cezarion#2410): every Continue, the
   *  human's and Squawk's own, is refused while its parent is settled, before anything is written.
   *  Restart recovery resumes a parent before its workers, so a recovering family is not refused. */
  private settledParentRefusal(run: RunRecord): ContinuationRefusal | undefined {
    if (run.delegation?.role !== 'worker') return;
    const parentId = run.delegation.parentRunId;
    const status = this.reads.parentStatus(parentId);
    const error = status && settledParentRefusalError(parentId, status);
    if (error) return { ok: false, error };
    // A worker another worker started works in that worker's directory: it continues only beside it.
    const supervisorId = run.delegation.supervisorRunId;
    const supervisor = supervisorId === undefined ? undefined : this.reads.parentStatus(supervisorId);
    if (supervisorId !== undefined && (!supervisor || !['queued', 'running', 'waiting'].includes(supervisor))) {
      return { ok: false, error: `Worker ${supervisorId}, which started this worker, is ${supervisor ?? 'gone'}; continue it before this worker.` };
    }
  }

  private checkIdentity(run: RunRecord) {
    try {
      const session = latestSessionStep(run.steps)?.sessionId;
      const value = this.reads.identity(run, session);
      return identityRefusal(value, this.opts) ?? {
        ok: true as const,
        value,
        identityStepId: this.reads.identityStepId(run, session),
        continuedStep: this.reads.continuedStep(run, session),
      };
    } catch (error) {
      if (error instanceof WorkerIdentityError) return { ok: false as const, error: error.message };
      throw error;
    }
  }

  private workflowRefusal(run: RunRecord): ContinuationRefusal | undefined {
    return this.activeRootRefusal(run) || this.waitingWorkflowRefusal(run);
  }

  private activeRootRefusal(run: RunRecord): ContinuationRefusal | undefined {
    if (isFamilyRecord(run)) return this.activeRefusal();
  }

  private waitingWorkflowRefusal(run: RunRecord): ContinuationRefusal | undefined {
    if (run.status === 'waiting' && !isUsageLimitHold(run) && !hasRegisteredRunProcess(this.runId) &&
      isRootTask(run) && !this.reads.active() &&
      this.reads.beforeFinalStep(run) && (!run.workflowDef || this.reads.waitingStepIndex(run) < 0)) {
      return { ok: false, error: 'cannot continue a waiting run before its final workflow step' };
    }
  }

  private questionRefusal(run: RunRecord, pending: boolean): ContinuationRefusal | undefined {
    return this.waitingProcessRefusal(run) || workerRefusal(run) || this.rootFinishRefusal(run) ||
      answerRefusal(run, this.opts, this.defer, this.conversation, pending) ||
      this.blockingCardRefusal(run);
  }

  private blockingCardRefusal(run: RunRecord): ContinuationRefusal | undefined {
    // Open blocking cards hold no delivery (hearsay-tools/squawk#5226): a wait wake, a worker or
    // peer message, a routed parent answer and explicit human input reopen a closed session beside
    // them, and the open `kind: 'card'` barrier wait stays. Only a bare Operator Continue, which
    // carries nothing to deliver, stays refused.
    if (!hasBlockingOpenCard(run) || this.opts.waitWake || this.conversation || this.opts.answerInputId) return undefined;
    const answers = this.defer ? [run.continuationMessage, ...(run.queuedMessages ?? [])] : [this.opts];
    const hasHumanInput = (!this.defer || run.continuationMessage?.origin === 'human')
      && answers.some(answer => answer?.text?.trim() || answer?.images?.length);
    if (!hasHumanInput) return { ok: false, error: 'pending blocking card' };
  }

  private waitingProcessRefusal(run: RunRecord): ContinuationRefusal | undefined {
    if (run.status !== 'waiting' || !hasRegisteredRunProcess(this.runId)) return;
    // A live wait owns the refusal. Only a closed worker needs the prior
    // generation's diagnostic. Neither path releases the process hold.
    if (run.delegation?.role === 'worker' && !run.waits?.length) {
      try { admissibleExecution(this.reads.workerExecution(), 'worker'); }
      catch (error) { return admissionRefusal(error, 'worker execution checkpoint unavailable'); }
    }
    return { ok: false, error: 'cannot continue a waiting run' };
  }

  private rootFinishRefusal(run: RunRecord): ContinuationRefusal | undefined {
    if (this.reads.rootFinishing(run)) return { ok: false, error: 'parent finish is pending' };
  }

  private statusRefusal(run: RunRecord, pending: boolean): ContinuationRefusal | undefined {
    // A disconnected wait has durable intent but no live session to receive input.
    const disconnectedCiWait = !!run.waits?.length && !this.reads.active() && !hasRegisteredRunProcess(this.runId);
    if (!disconnectedCiWait && !['done', 'failed', 'cancelled', 'review'].includes(run.status) && !isUsageLimitHold(run) &&
      !(pending && run.status === 'waiting') && !this.waitingRunCanContinue(run)) {
      return { ok: false, error: `cannot continue a ${run.status} run` };
    }
  }

  private waitingRunCanContinue(run: RunRecord): boolean {
    return run.status === 'waiting' && !this.reads.active() && ((!hasRegisteredRunProcess(this.runId) &&
      isRootTask(run)) ||
      (this.defer && run.delegation?.role === 'worker' && (!!run.waits?.length || this.reads.ciStepIndex(run) >= 0 ||
        (this.opts.waitWake === true && this.reads.canResumeWorkerWake(run)))));
  }

  private checkSession(run: RunRecord, identity: WorkerStepIdentity | undefined) {
    const sessionStep = latestSessionStep(run.steps);
    // Command/check steps may have changed the repo; only an untouched workflow can restart.
    const untouched = this.reads.untouched(run);
    // A removed-runner run, or one whose latest work ran on a removed runner, continues in a new
    // session, never an older one (hearsay-tools/squawk#3715).
    const fresh = run.removedRunner !== undefined || removedRunnerStepAfter(run.steps, sessionStep?.sessionId) !== undefined;
    const absent = sessionRefusal(sessionStep, untouched, (run.delegation?.role === 'worker' && !!this.conversation) ||
      this.opts.freshSession === true || fresh);
    if (absent) return absent;
    const affinity = { ...sessionAffinity(run, this.opts, identity, sessionStep, untouched), ...(fresh ? { resume: false } : {}) };
    const resumeSessionId = affinity.resume ? this.reads.sessionId(sessionStep) : undefined;
    return { ok: true as const, value: { untouched, ...affinity, resumeSessionId } };
  }
}

export type ContinuationAdmission = Extract<ReturnType<ContinuationChecks['prepare']>, { ok: true }>;
