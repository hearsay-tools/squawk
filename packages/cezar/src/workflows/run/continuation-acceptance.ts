import { scratchAdmissionError } from '../../runs/agent-tmpdir.ts';
import { restartWakeBudget } from './wake-budget.ts';
import { withCutOff } from './cut-off-work.ts';
import { atContinue, atLiveInput, atTaskHead } from './launch-read-resolver.ts';

import { patchWorkerIdentity, readWorkerIdentity, resolveWorkerIdentity, type AcceptedWorkerIdentity, type WorkerPendingOverride, type WorkerStepIdentity } from '../../core/execution-identity.ts';
import type { RunOutcome } from '../../runs/outcome-commit.ts';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import type { RunRecord, StepState } from '../../runs/store.ts';
import type { RunWrites } from '../../runs/ports.ts';
import * as continuation from '../continuation-admission.ts';
import type { ContinueRunOptions } from '../continuation-admission.ts';
import { contentBlocksOf, type PastedContent } from '../pasted-content.ts';
import type { WorkflowDef } from '../types.ts';
import type { RunModuleContext, StartRunInput } from './types.ts';
import type { MaintenanceClaims } from './maintenance-claims.ts';
import type { RunLine } from './run-line.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { QueuedInput } from './queued-input.ts';
import type { AutoResumeScheduler } from './auto-resume.ts';
import type { WorktreeAutosave } from './worktree-autosave.ts';
import type { QuestionSettlement } from './question-settlement.ts';
import type { WorkerQuestions } from './worker-questions.ts';
import { historyDeletionPending } from './run-guards.ts';
import { admissionRefusal } from '../../runs/worker-execution.ts';
import * as workflowPosition from './workflow-position.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { canHandOffMessage, messageReceiptPatch, recordQuestionAnswerBinding } from './pending-question-answer.ts';

interface WorkerIdentityOverride {
  previous: AcceptedWorkerIdentity;
  next: AcceptedWorkerIdentity;
  pending: WorkerPendingOverride;
  runPatch: { model?: string | undefined; effort?: string | undefined; modelIdentity?: undefined; workflowDef?: WorkflowDef };
}

interface ContinuationAcceptanceHost {
  isActive(runId: string): boolean;
  ownedJob(run: RunRecord): { workflow: WorkflowDef; input: StartRunInput };
  executionBlockedByRootFinish(run: RunRecord): boolean;
  finishWorkerExecution(runId: string): Promise<void>;
  canResumeWorkerWake(run: RunRecord): boolean;
  clearWakeBackoff(runId: string): void;
  dropActive(runId: string): void;
  pump(): Promise<void>;
  runContinuation(runId: string, stepId: string, sessionId: string | undefined, backend: string, prompt: string, images: PastedContent[]): Promise<void>;
  workerStep(runId: string, stepId: string | undefined): WorkerStepIdentity | undefined;
  isUntouchedCancelledRun(run: RunRecord): boolean;
  isSyntheticContinuation(run: RunRecord, step: StepState): boolean;
}

function checkpointUnavailable(run: RunRecord): string {
  return run.delegation?.role === 'worker' ? 'worker execution checkpoint unavailable' : 'task execution checkpoint unavailable';
}

export class ContinuationAcceptance {
  constructor(private readonly context: RunModuleContext, private readonly host: ContinuationAcceptanceHost,
    private readonly claims: MaintenanceClaims, private readonly line: RunLine, private readonly workerExecutions: TaskExecutions,
    private readonly queuedInput: QueuedInput, private readonly autoResumeScheduler: AutoResumeScheduler,
    private readonly worktreeAutosave: WorktreeAutosave, private readonly workerQuestions: WorkerQuestions,
    private readonly questionSettlement: Pick<QuestionSettlement, 'accepted'>) {}
  /** Accepted Continues supersede in-flight settlement even before launch or after
   * idle close. Retain these across dropActive/dispose so absence cannot look like
   * the earlier execution again; disposal alone never revokes terminal intent.
   * Kept here, not in `RunMemory`, which releases on dispose: `successSuperseded`
   * compares this token after its diff and config I/O, also for an accepted Finish
   * that survives disposal (ADR 0064). */
  private readonly continuationGenerations = new Map<string, symbol>();
  generation(runId: string): symbol | undefined { return this.continuationGenerations.get(runId); }

  /** Saves an accepted continuation. A human Continue also answers every human wait, ends failed
   *  deliveries and restarts the budget, in the same best-effort commit. */
  private commitContinuation(runId: string, human: boolean): void {
    const outcomes: RunOutcome[] = [{ kind: 'answered' }, { kind: 'counted', waitDeliveryFailures: undefined },
      ...restartWakeBudget(this.context.store.getRun(runId))];
    if (!human || !this.context.store.commitOutcome(runId, outcomes, {}, { bestEffort: true }).committed) this.context.store.persistence.flush();
  }

  admitContinuation(
    runId: string,
    opts: ContinueRunOptions,
    deferForCapacity: boolean,
    conversation: continuation.ContinuationConversation,
    closed = false,
    bindAdmission?: () => void,
  ): continuation.ContinuationResult {
    const error = scratchAdmissionError(this.context.dataDir, runId);
    if (error) return { ok: false, error };
    const admitted = new continuation.ContinuationChecks(runId, this.context.repoRoot, opts, deferForCapacity, conversation, {
      active: () => this.host.isActive(runId),
      autosaveBlocker: () => this.claims.autosaveStartBlocker(runId),
      reclaiming: () => this.claims.blocksStart(runId),
      run: () => this.context.store.getRun(runId),
      historyDeletionPending: () => historyDeletionPending(this.context.store, runId),
      parentStatus: parentId => this.context.store.getRun(parentId)?.status,
      identity: (run, session) => this.host.workerStep(runId, atContinue.definitionId(atContinue.definitionStep(this.context.store, run, session, this.host.isUntouchedCancelledRun(run)))),
      identityStepId: (run, session) => atContinue.definitionId(atContinue.definitionStep(this.context.store, run, session, this.host.isUntouchedCancelledRun(run))),
      continuedStep: (run, session) => atContinue.continuedStep(this.context.store, run, session),
      beforeFinalStep: run => workflowPosition.waitingBeforeFinalWorkflowStep(run, (record, step) => this.host.isSyntheticContinuation(record, step), record => this.waitingWorkflowStepIndex(record)),
      waitingStepIndex: run => this.waitingWorkflowStepIndex(run),
      pendingFallback: () => this.workerQuestions.pendingWorkerFallback(runId),
      pendingAsk: () => hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)),
      rootFinishing: run => this.host.executionBlockedByRootFinish(run),
      workerExecution: () => this.context.store.taskExecutions.readTaskExecution(runId),
      canResumeWorkerWake: run => this.host.canResumeWorkerWake(run),
      ciStepIndex: run => workflowPosition.ciWorkflowResumeStepIndex(run),
      untouched: run => this.host.isUntouchedCancelledRun(run),
      sessionId: step => workflowPosition.resumableSessionId(this.context.store, runId, step),
    }, this.context.home).prepare();
    if (!admitted.ok) return admitted;
    return this.acceptContinuation(runId, opts, deferForCapacity, conversation, admitted, closed, bindAdmission);
  }

  /** Overrides still persist before the execution checkpoint, even if that checkpoint refuses. */
  private acceptContinuation(runId: string, opts: ContinueRunOptions, deferForCapacity: boolean,
    conversation: continuation.ContinuationConversation, admitted: continuation.ContinuationAdmission, closed: boolean,
    bindAdmission?: () => void): continuation.ContinuationResult {
    const workerOverride = this.prepareWorkerOverride(runId, opts, admitted);
    if (workerOverride && 'ok' in workerOverride) return workerOverride;
    if (admitted.identity === undefined && continuation.hasOverrides(opts)) {
      const refusal = continuation.modelRefusal(opts, admitted.targetRunner);
      if (refusal) return refusal;
      // Persist overrides before the execution checkpoint. Untouched jobs must build from them.
      this.context.store.updateRun(runId, continuation.overridePatch(admitted.run, opts, admitted.targetRunner, admitted.originalRunner));
    }
    if (admitted.untouched) return this.acceptUntouchedContinuation(runId, opts, admitted.supersedes, conversation, workerOverride, bindAdmission);
    return this.acceptResumedContinuation(runId, opts, deferForCapacity, conversation, admitted, closed, workerOverride, bindAdmission);
  }

  private prepareWorkerOverride(
    runId: string,
    opts: ContinueRunOptions,
    admitted: continuation.ContinuationAdmission,
  ): WorkerIdentityOverride | continuation.ContinuationRefusal | undefined {
    if (admitted.identity === undefined || (opts.model === undefined && opts.effort === undefined)) return undefined;
    const modelError = continuation.modelRefusal(opts, admitted.targetRunner);
    if (modelError) return modelError;
    const effort = continuation.normalizeWorkerOverrideEffort(opts.effort);
    if (!effort.ok) return effort;
    const raw = readWorkerIdentity(this.context.store.taskExecutions, runId);
    if (raw?.kind !== 'accepted') return undefined;
    const previous = resolveWorkerIdentity(admitted.run, raw);
    const model = opts.model === undefined ? undefined : opts.model.trim();
    const patched = patchWorkerIdentity(admitted.run, previous, admitted.identityStepId, { model, effort: effort.value });
    return patched ? { previous, next: patched.identity, pending: patched.pending, runPatch: patched.runPatch } : undefined;
  }

  private acceptUntouchedContinuation(
    runId: string,
    opts: ContinueRunOptions,
    supersedes: boolean,
    conversation: continuation.ContinuationConversation,
    workerOverride?: WorkerIdentityOverride,
    bindAdmission?: () => void,
  ): continuation.ContinuationResult {
    const current = this.context.store.getRun(runId)!;
    let job: { workflow: WorkflowDef; input: StartRunInput };
    let identityStaged = false;
    try {
      if (workerOverride) {
        this.context.store.taskExecutions.updateWorkerIdentity(runId, { ...workerOverride.previous, pending: workerOverride.pending });
        identityStaged = true;
      }
      // Build the job from a detached projection so a checkpoint refusal leaves the held RunRecord untouched.
      const projected = workerOverride ? { ...current, ...workerOverride.runPatch, status: 'queued' as const } : { ...current, status: 'queued' as const };
      job = current.delegation?.role === 'worker'
        ? this.host.ownedJob(projected)
        : { workflow: atContinue.storedWorkflow(current)!, input: atTaskHead.recoveryInput(current) };
      this.workerExecutions.beginWorkerExecution(runId, false);
    } catch (error) {
      if (identityStaged && workerOverride) this.finalizeWorkerIdentity(runId, workerOverride.previous);
      return admissionRefusal(error, 'original execution checkpoint unavailable');
    }
    const content = continuation.content(opts);
    const message = content.length ? this.queuedInput.toQueuedMessage(runId, content) : undefined;
    const refusal = this.commitUntouchedContinuation(runId, current, message, conversation, workerOverride, identityStaged, opts.cardMessage, bindAdmission);
    if (refusal) return refusal;
    if (supersedes) this.workerQuestions.supersedeWorkerFallback(runId);
    this.autoResumeScheduler.clearAutoResume(runId);
    this.line.enqueueJob(runId, job);
    void this.host.pump();
    return { ok: true };
  }

  private nonWorkerRevisionPatch(runId: string, run: RunRecord): { executionRevision: number; executionStartSeq: number } {
    const current = this.context.store.getRun(runId) ?? run;
    return {
      executionRevision: (current.executionRevision ?? 0) + 1,
      executionStartSeq: this.context.store.transcriptFacts.transcriptFacts(runId).lastSeq,
    };
  }

  private messageCheckpoint(runId: string, attempt: ContinueRunOptions['cardMessage'], staged?: WorkerIdentityOverride): ReturnType<typeof messageReceiptPatch> | { cards?: never } | continuation.ContinuationRefusal {
    if (!attempt) return {};
    if (canHandOffMessage(this.context.store, attempt)) {
      return messageReceiptPatch(this.context.store.getRun(runId), attempt, 'continue');
    }
    if (staged) this.finalizeWorkerIdentity(runId, staged.previous);
    void this.host.finishWorkerExecution(runId);
    return { ok: false, error: 'Question is no longer open' } as const;
  }

  private commitUntouchedContinuation(
    runId: string,
    current: RunRecord,
    message: ReturnType<QueuedInput['toQueuedMessage']> | undefined,
    conversation: continuation.ContinuationConversation,
    workerOverride: WorkerIdentityOverride | undefined,
    identityStaged: boolean,
    attempt: ContinueRunOptions['cardMessage'],
    bindAdmission?: () => void,
  ): continuation.ContinuationRefusal | undefined {
    const receipt = this.messageCheckpoint(runId, attempt, identityStaged ? workerOverride : undefined);
    if ('ok' in receipt) return receipt;
    const queuedPatch = message ? {
      queuedMessages: [...(atLiveInput.queuedMessages(current) ?? []), message],
      ...receipt,
    } : {};
    const clearPendingFinish = current.pendingFinish !== undefined ? { pendingFinish: undefined } : {};
    if (current.delegation?.role === 'worker') {
      try { bindAdmission?.(); }
      catch (error) {
        if (identityStaged && workerOverride) this.finalizeWorkerIdentity(runId, workerOverride.previous);
        void this.host.finishWorkerExecution(runId);
        return admissionRefusal(error, checkpointUnavailable(current));
      }
      return this.commitWorkerContinuationRecord(runId, 'continue-line', {
        ...(workerOverride ? workerOverride.runPatch : {}),
        stopping: undefined,
        archived: false,
        archivedAt: undefined,
        ...clearPendingFinish,
        ...queuedPatch,
      }, undefined, conversation, workerOverride, identityStaged);
    }
    try {
      this.context.store.archive.setArchived(runId, false);
      bindAdmission?.();
      this.context.store.move(runId, 'continue-line', { stopping: undefined, ...clearPendingFinish, ...queuedPatch, ...this.nonWorkerRevisionPatch(runId, current) });
      this.context.store.persistence.flush();
    } catch (error) {
      void this.host.finishWorkerExecution(runId);
      throw error;
    }
    return undefined;
  }

  private commitWorkerContinuationRecord(
    runId: string,
    exit: 'continue-line' | 'continue-now',
    acceptedPatch: Parameters<RunWrites['commitWorkerContinuation']>[2],
    continuationStep: Parameters<RunWrites['commitWorkerContinuation']>[3],
    conversation: continuation.ContinuationConversation,
    workerOverride: WorkerIdentityOverride | undefined,
    alreadyStaged: boolean,
  ): continuation.ContinuationRefusal | undefined {
    let identityStaged = alreadyStaged;
    try {
      if (workerOverride && !identityStaged) {
        this.context.store.taskExecutions.updateWorkerIdentity(runId, { ...workerOverride.previous, pending: workerOverride.pending });
        identityStaged = true;
      }
      // Use the throwing transactional commit so identity finalization never outruns runs.db.
      this.context.store.commitWorkerContinuation(runId, exit, acceptedPatch, continuationStep, conversation);
    } catch (error) {
      if (identityStaged && workerOverride) this.finalizeWorkerIdentity(runId, workerOverride.previous);
      // No session exists yet. Release the private reservation through execution finalization.
      void this.host.finishWorkerExecution(runId);
      const cause = error instanceof Error && error.message ? error.message : String(error);
      console.warn(`[hsq] worker ${runId} continuation was not saved: ${cause}`);
      return { ok: false, error: `the resume could not be saved (${cause})`, next: 'retry the same command' };
    }
    if (workerOverride) this.finalizeWorkerIdentity(runId, workerOverride.next);
    return undefined;
  }

  private finalizeWorkerIdentity(runId: string, identity: AcceptedWorkerIdentity): void {
    try {
      this.context.store.taskExecutions.updateWorkerIdentity(runId, identity);
    } catch { /* best-effort; crash-recovery pending reconciles against runs.db on read */ }
  }

  private shouldQueueContinuation(admitted: continuation.ContinuationAdmission, deferForCapacity: boolean): boolean {
    const { run } = admitted;
    // Usage-limit holds join the line even for a human Continue, behind known account deadlines.
    return deferForCapacity || isUsageLimitHold(run) || this.line.deferContinuation(run, admitted.targetRunner);
  }

  private acceptResumedContinuation(runId: string, opts: ContinueRunOptions, deferForCapacity: boolean,
    conversation: continuation.ContinuationConversation, admitted: continuation.ContinuationAdmission, closed: boolean,
    workerOverride?: WorkerIdentityOverride, bindAdmission?: () => void): continuation.ContinuationResult {
    const { run, supersedes } = admitted;
    const toLine = closed || this.shouldQueueContinuation(admitted, deferForCapacity);
    try { this.workerExecutions.beginWorkerExecution(runId, !toLine); }
    catch (error) { return admissionRefusal(error, checkpointUnavailable(run)); }
    this.autoResumeScheduler.clearAutoResume(runId);
    if (!deferForCapacity) this.host.clearWakeBackoff(runId);
    const failure = continuation.previousFailure(run);
    const continuationStep = continuation.nextStep(run, admitted.continuedStep);
    const stepId = continuationStep.id;
    if (run.delegation?.role !== 'worker') this.context.store.addStep(runId, continuationStep);
    const recovered = deferForCapacity && !conversation && !opts.answerInputId ? atContinue.checkpoint(run) : undefined;
    const message = recovered ?? this.queuedInput.toQueuedMessage(runId, continuation.content(opts));
    const opened = continuation.opening(message, recovered, deferForCapacity, conversation, opts, failure);
    const prompt = opened.prompt;
    // A first interrupted turn has no checkpoint to carry the cut-off work (hearsay-tools/squawk#3909).
    const resumeContext = opened.resumeContext && withCutOff(this.context.store, runId, opened.resumeContext);
    // The recoverable status and original input must commit before startup can await anything.
    // Stamp the card in the same row as the accepted prompt. A later recovered Continue can
    // replace its step ID without losing proof, and a refused checkpoint leaves only intent.
    const receipt = this.messageCheckpoint(runId, opts.cardMessage);
    if ('ok' in receipt) return receipt;
    const acceptedPatch = {
      ...receipt,
      ...(workerOverride ? workerOverride.runPatch : {}),
      continuationMessage: continuation.acceptedMessage(message, stepId, prompt, resumeContext, recovered, conversation, opts, deferForCapacity, run.task),
      ...(!opts.providerRetry && run.autoResumeReason !== undefined ? { autoResumeReason: undefined } : {}),
      ...(toLine ? {} : { currentStepId: stepId }),
      ...(run.pendingFinish !== undefined ? { pendingFinish: undefined } : {}),
      invalidAsk: undefined,
      archived: false,
      archivedAt: undefined,
    };
    const refusal = this.checkpointContinuation(runId, run, toLine ? 'continue-line' : 'continue-now', acceptedPatch, continuationStep, conversation, workerOverride, bindAdmission);
    if (refusal) return refusal;
    this.settlePendingQuestionOnContinue(runId, supersedes, deferForCapacity, toLine, stepId, opts, conversation);
    // Resolve waits/restart budgets only with or after the dependent answer (hearsay-tools/cezarion#1805).
    this.commitContinuation(runId, !deferForCapacity);
    this.continuationGenerations.set(runId, Symbol());
    const images = contentBlocksOf(opts.images ?? []).filter(block => block.type === 'image');
    return this.dispatchAcceptedContinuation(runId, toLine, stepId, admitted.resumeSessionId, admitted.targetRunner, prompt, images);
  }

  private settlePendingQuestionOnContinue(
    runId: string,
    supersedes: boolean,
    deferForCapacity: boolean,
    toLine: boolean,
    stepId: string,
    opts: ContinueRunOptions,
    conversation: continuation.ContinuationConversation,
  ): void {
    if (opts.cardMessage) return;
    if (supersedes) {
      this.workerQuestions.supersedeWorkerFallback(runId);
      return;
    }
    const askSeq = pendingHumanAskSeq(this.context.store.transcriptFacts, runId);
    if (toLine && !opts.answerInputId && !conversation && askSeq !== undefined) {
      recordQuestionAnswerBinding(this.context.store, runId, stepId, askSeq);
    }
    if (askSeq !== undefined) this.acceptAnswer(runId, askSeq, deferForCapacity);
  }

  /** The accepted human checkpoint answers the pending ask now, not at the end of the opening turn
   *  (hearsay-tools/squawk#5218). A deferred wake that carries no human words answers nothing. */
  private acceptAnswer(runId: string, askSeq: number, deferForCapacity: boolean): void {
    const run = this.context.store.getRun(runId);
    const checkpoint = atContinue.checkpoint(run);
    if (checkpoint?.origin !== 'human') {
      if (!deferForCapacity) this.questionSettlement.accepted(runId, askSeq);
      return;
    }
    const input = run?.agentInputs?.find(entry => entry.id === checkpoint.agentInputId);
    this.questionSettlement.accepted(runId, askSeq, {
      source: input ? this.workerQuestions.answerSource(runId, input) : undefined,
      closingInputId: checkpoint.agentInputId ?? checkpoint.id,
      answer: input?.text ?? checkpoint.text,
    });
  }

  private checkpointContinuation(runId: string, run: RunRecord, exit: 'continue-line' | 'continue-now',
    acceptedPatch: Parameters<RunWrites['commitWorkerContinuation']>[2],
    continuationStep: Parameters<RunWrites['commitWorkerContinuation']>[3],
    conversation: continuation.ContinuationConversation,
    workerOverride?: WorkerIdentityOverride, bindAdmission?: () => void): continuation.ContinuationRefusal | undefined {
    if (run.delegation?.role === 'worker') {
      try { bindAdmission?.(); }
      catch (error) {
        void this.host.finishWorkerExecution(runId);
        return admissionRefusal(error, checkpointUnavailable(run));
      }
      return this.commitWorkerContinuationRecord(runId, exit, acceptedPatch, continuationStep, conversation, workerOverride, false);
    }
    try {
      bindAdmission?.();
      this.context.store.move(runId, exit, { ...acceptedPatch, ...this.nonWorkerRevisionPatch(runId, run) });
    } catch (error) {
      void this.host.finishWorkerExecution(runId);
      throw error;
    }
  }

  private dispatchAcceptedContinuation(runId: string, toLine: boolean, stepId: string,
    resumeSessionId: string | undefined, targetRunner: string, prompt: string, images: PastedContent[]): { ok: boolean } {
    if (toLine) {
      this.line.enqueueContinuation(runId, {
        stepId, sessionId: resumeSessionId, backend: targetRunner, prompt, images, lineJoinedAt: Date.now(),
      });
      // `checkpointContinuation` already wrote continue-line (Table B7).
      // Enqueueing wakes the scheduler even after the previous execution released its slot.
      void this.host.pump();
      return { ok: true };
    }
    this.line.markStarting(runId);
    void this.context.work.track('runContinuation', (async () => {
      try {
        await this.host.runContinuation(runId, stepId, resumeSessionId, targetRunner, prompt, images);
      } catch (err: unknown) {
        this.failCrashedContinuation(runId, err);
      } finally {
        await this.host.finishWorkerExecution(runId);
      }
    })());
    return { ok: true };
  }

  /** A Continue whose engine threw: the run fails and leaves the active set (exit `fail-crash`). */
  failCrashedContinuation(runId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.context.store.move(runId, 'fail-crash', { error: `continue crashed: ${message}` });
    this.line.unmarkStarting(runId);
    this.host.dropActive(runId);
  }

  private waitingWorkflowStepIndex(run: RunRecord): number {
    return workflowPosition.waitingWorkflowStepIndex(run, (record, step) => this.host.isSyntheticContinuation(record, step), workflowPosition.ciWorkflowResumeStepIndex);
  }
}
