import { beginArrival, confirmArrival, retireArrival } from '../../core/maintenance-admission.ts';
import type { WorkerStopResult, WorkerWait } from '@open-mercato/cezar-contract/delegation';
import { latestSessionStep } from '@open-mercato/cezar-contract/run-predicates';
import { removedRunnerMessage } from '@open-mercato/cezar-contract/runner';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import { workerWaitEntryToLegacy, type DeadlinedRequestWaitEntry, type DeadlinedTaskWaitEntry, type Wait } from '@open-mercato/cezar-contract/waits';
import type { CardStartTaskInput, CardStartTaskResult, CardSubmitOptions } from '../../core/card-kind-registry.ts';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { clientRequestHash } from '../../runs/client-request.ts';
import { waitsForUnregisteredRunner } from '../../runs/legacy-run-rows.ts';
import type { RunRecord } from '../../runs/store.ts';
import { descendantWorkers, familyWorkers, isLiveWorker } from '../../runs/supervised.ts';
import { extractTaskRefs, refineTaskRefs } from '../../runs/task-refs.ts';
import { isFamilyRecord } from '../../runs/task-rights.ts';
import type { ActiveRun } from '../active-run.ts';
import { queuedStartAt } from '../run-scheduling.ts';
import { stepKind, type WorkflowDef } from '../types.ts';
import type { AttachmentWriter } from './attachment-writer.ts';
import type { AutoResumeScheduler } from './auto-resume.ts';
import { clearBlockingCardsOnStop } from './card-exit-apply.ts';
import { isRestartPrompt, REFUSAL_DISCARDED_NOTE, RESTART_CONTINUATION_PROMPT, WAITS_DISCARDED_NOTE } from './constants.ts';
import type { ContinuationAcceptance } from './continuation-acceptance.ts';
import { withCutOff } from './cut-off-work.ts';
import { clearAutosaveTimer, clearIdleTimer } from './input-timers.ts';
import { atContinue, atTaskHead } from './launch-read-resolver.ts';
import type { QueuedInput } from './queued-input.ts';
import { historyDeletionPending, rootFinishRequested, workerExecutionStopped } from './run-guards.ts';
import type { PendingJob, RunLine } from './run-line.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { TurnBookkeeper } from './turn-bookkeeping.ts';
import type { TurnNudges } from './turn-nudges.ts';
import type { FacadeHost, PendingContinuation, RunModuleContext, StartRunInput } from './types.ts';
import type { WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS } from './wait-kinds.ts';
import * as workflowPosition from './workflow-position.ts';

type RunControlFacade = Pick<
  FacadeHost,
  'active' | 'cancel' | 'dropActive' | 'execute' | 'isActive' | 'runContinuation' | 'startRun'
>;

export interface RunControlPeers {
  readonly line: RunLine;
  readonly attachments: AttachmentWriter;
  readonly turnBookkeeper: TurnBookkeeper;
  readonly queuedInput: QueuedInput;
  readonly continuationAcceptance: ContinuationAcceptance;
  readonly workerExecutions: TaskExecutions;
  readonly waitEngine: WaitEngine;
  readonly turnNudges: TurnNudges;
  readonly autoResumeScheduler: AutoResumeScheduler;
}

/** The cancellation event of a run Stop takes out of the line. */
const CANCELLED_WHILE_QUEUED = 'cancelled while queued';

/** Owns run creation, queued-job launch and revival, and cancellation controls. */
export class RunControl {
  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: RunControlFacade,
    private readonly peers: RunControlPeers,
  ) {}

  // ---- run creation & launch -----------------------------------------------

  /**
   * Idempotent start (hearsay-tools/cezarion#504, spec 2026-09-24-cez-task-cli). Lookup and create share one
   * synchronous path, so the event loop serialises concurrent retries: the first creates, every
   * later one with the same hash gets that run back, and a different hash is a conflict.
   */
  startRunIdempotent(
    workflow: WorkflowDef,
    input: StartRunInput,
    request: { id: string; hash: string },
  ): { run: RunRecord; created: boolean } | { conflict: true } {
    const existing = this.context.store.queries.findRunByClientRequestId(request.id);
    if (existing) {
      confirmArrival(this.context.store, existing.id);
      return existing.clientRequestHash === request.hash ? { run: existing, created: false } : { conflict: true };
    }
    return { run: this.facade.startRun(workflow, input, request), created: true };
  }

  startRun(
    workflow: WorkflowDef,
    input: StartRunInput,
    clientRequest?: { id: string; hash: string },
  ): RunRecord {
    // Sanitize at the manager boundary so CLI runs, workflows, and
    // direct callers cannot bypass the HTTP policy.
    const arrival = beginArrival(this.context);
    try {
      const effectiveInput = atTaskHead.acceptInput(this.context.repoRoot, input, this.context.home);
      const run = this.context.store.createRun(
        atTaskHead.acceptedRunFields(input, workflow, effectiveInput, clientRequest, this.context.repoRoot),
        id => arrival.bind(id),
      );
      // The row exists from here on. A later write that throws still queues the job, so the caller
      // that sees the throw finds a run that starts now, not one only a restart would start (#1465).
      try {
        // Persist the full definition so a queued run survives a restart (#367) —
        // ad-hoc "(planned)" chains exist nowhere else to re-resolve from.
        this.context.store.updateRun(run.id, atTaskHead.acceptedWorkflowFields(workflow));
        // Initial pasted attachments must be visible while the run is still queued (#612),
        // and must survive a restart before a slot opens. Persist them before the job
        // enters `pendingJobs`; `hydrateQueuedInput` reconstructs their content blocks
        // from these URLs when a recovered run eventually starts — and for a file (#950)
        // this write is the ONLY copy, since it never had a block to be rebuilt from.
        if (atTaskHead.images(input)?.length) {
          const persisted = this.peers.attachments.persistPastedAttachments(run.id, atTaskHead.images(input)!);
          if (persisted.length) {
            this.context.store.updateRun(run.id, { taskImages: persisted.map((saved) => saved.url) });
          }
        }
        // Step-0 reference extraction (task auto-naming spec): the regex layer's
        // numbers persist immediately; the namer may add the kind it verified later.
        const skillHint = atTaskHead.skillHint(workflow);
        const refs = refineTaskRefs(extractTaskRefs(atTaskHead.task(input)), skillHint);
        if (refs.prNumber !== undefined || refs.issueNumber !== undefined) {
          this.context.store.updateRun(run.id, {
            ...(refs.prNumber !== undefined ? { prNumber: refs.prNumber } : {}),
            ...(refs.issueNumber !== undefined ? { issueNumber: refs.issueNumber } : {}),
          });
        }
        // Fire-and-forget LLM naming (task auto-naming spec): the heuristic title
        // above shows instantly; the namer's short title replaces it when (and if)
        // the model answers. Never awaited, never fails the run.
        if (!input.title?.trim()) void this.peers.turnBookkeeper.autoNameRun(run.id, skillHint, atTaskHead.task(input));
      } finally {
        try {
          arrival.checkpoint(run.id, admission => {
            this.context.store.persistence.commitIndex(new Map([[run.id, run]]), undefined, { admission });
          });
        } finally {
          this.peers.line.enqueueJob(run.id, atTaskHead.queuedPayload(workflow, effectiveInput));
          void this.peers.line.pump();
        }
      }
      return run;
    } finally { arrival.release(); }
  }

  /** Launch a top-level task from an operator-approved `start_task` supervisor card. */
  async createTaskFromCard(input: CardStartTaskInput, opts?: CardSubmitOptions): Promise<CardStartTaskResult> {
    const { workflow, startInput, requiredProviders } = await atTaskHead.resolveCardTaskStart(this.context.repoRoot, this.context.home, input);
    if (opts?.checkProviders) {
      const blocked = await opts.checkProviders(requiredProviders);
      if (blocked) throw new Error(blocked);
    }
    const proposingRun = this.context.store.getRun(input.proposedByRunId);
    const activeClaim = proposingRun?.cards?.find(
      (card) => card.phase === 'submitting' && card.submitToken === input.clientRequestId,
    );
    if (!activeClaim || (activeClaim.blocking && (proposingRun?.stopping || proposingRun?.status === 'cancelled'))) {
      throw new Error('Card submission was cancelled before task creation.');
    }
    // A card is the agent's proposal: the new task keeps the policy of the task that made it (ADR 0090).
    const executionPolicy = proposingRun?.executionPolicy;
    const hash = clientRequestHash({
      executionPolicy,
      task: startInput.task,
      workflow: workflow.name,
      ...(input.skill?.trim() ? { steps: workflow.steps } : {}),
      runner: startInput.runner,
      model: startInput.model,
      effort: startInput.effort,
      worktree: startInput.worktree,
      autonomous: startInput.autonomous,
    });
    const outcome = this.startRunIdempotent(workflow, { ...startInput, executionPolicy }, { id: input.clientRequestId, hash });
    if ('conflict' in outcome) {
      throw new Error('Client request conflict for start_task submission.');
    }
    return {
      taskId: outcome.run.id,
      title: outcome.run.title,
      workflow: outcome.run.workflow,
      created: outcome.created,
    };
  }

  /** Accept only the store's already-durable owned creation, never caller-supplied paths/workflows. */
  enqueueOwnedRun(runId: string): void {
    const run = this.context.store.getRun(runId);
    if (!run) throw new DelegationPolicyError('incompatible_state', 'Owned queued run not found');
    const job = this.ownedJob(run);
    if (this.peers.line.hasQueued(runId) || this.peers.line.hasStarting(runId) || this.facade.active.has(runId)) return;
    this.peers.line.enqueueJob(runId, job);
    void this.peers.line.pump();
  }

  ownedJob(run: RunRecord): { workflow: WorkflowDef; input: StartRunInput } {
    return atTaskHead.ownedJob(this.context, run);
  }

  /** Read and hydrate mutable queued input in the same synchronous tick as dequeue. */
  launchQueuedRun(runId: string, job: PendingJob | undefined, continuation: PendingContinuation | undefined): void {
    if (continuation) {
      void this.context.work.track('runContinuation', (async () => {
        try {
          const hydrated = this.peers.queuedInput.hydrateQueuedContinuation(runId, continuation);
          await this.facade.runContinuation(
            runId,
            hydrated.stepId,
            hydrated.sessionId,
            hydrated.backend,
            hydrated.prompt,
            hydrated.images,
            hydrated.persistedImages,
            hydrated.persistedAttachments,
          );
        } catch (err: unknown) {
          this.peers.continuationAcceptance.failCrashedContinuation(runId, err);
        } finally {
          await this.peers.workerExecutions.finishWorkerExecution(runId);
        }
      })());
      return;
    }
    if (!job) return;
    // Rebuild the prompt from the store at the last instant (open-mercato/cezar#472), so an edit
    // or a stacked message that landed while the run waited is honored. Entered
    // in the same synchronous tick as the `pendingJobs.delete` above, so no
    // handler can observe a half-dequeued run.
    void this.context.work.track('execute', (async () => {
      try {
        const input = this.peers.queuedInput.hydrateQueuedInput(runId, atTaskHead.jobInput(job));
        await this.facade.execute(runId, atTaskHead.jobWorkflow(job), input, job.startAt);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.context.store.move(runId, 'fail-crash', { error: `engine crashed: ${message}` });
        const state = this.facade.active.get(runId);
        if (state) {
          clearIdleTimer(state);
          clearAutosaveTimer(state);
        }
        this.peers.line.unmarkStarting(runId);
        this.facade.dropActive(runId);
      } finally {
        await this.peers.workerExecutions.finishWorkerExecution(runId);
      }
    })());
  }

  // ---- cancellation & worker stops -----------------------------------------

  cancel(runId: string): boolean {
    // Another process's run (#779, plan step 3): only its owner can stop it.
    if (this.context.store.claims.writeRefusal(runId)) return false;
    this.cancelWorkerExecution(runId);
    const hadWaits = !!this.context.store.getRun(runId)?.waits?.length;
    try {
      clearBlockingCardsOnStop(this.context.store, runId);
    } catch (error) {
      // Never skip mandatory Stop cancellation when card cleanup fails; leave cleanup retryable.
      console.warn('[hsq] clear blocking cards on stop failed', error);
    }
    this.peers.waitEngine.cancelAll(runId);
    const retiredRefusal = this.peers.turnNudges.retireCompletionRefusal(runId);
    const cancelledFinish = !!this.context.store.move(runId, 'cancel-root');
    // Still waiting in the queue: just drop it there.
    const queuedAt = this.peers.line.indexOf(runId);
    if (queuedAt >= 0) {
      this.cancelQueuedRun(runId, queuedAt);
      return true;
    }
    const state = this.facade.active.get(runId);
    if (!state) return this.cancelRunWithoutSession(runId, hadWaits, retiredRefusal, cancelledFinish);
    this.cancelActiveRun(runId, state);
    return true;
  }

  private cancelActiveRun(runId: string, state: ActiveRun): void {
    state.liveSession.cancel();
    this.context.store.updateRun(runId, { stopping: true });
    this.context.store.persistence.flush();
    state.liveSession.revokeCiTools?.(); state.liveSession.clearCiRevoker();
    state.liveSession.revokeLaunch?.(); state.liveSession.clearLaunchRevoker();
    clearIdleTimer(state);
    state.liveSession.interrupt();
  }

  private cancelWorkerExecution(runId: string): void {
    const run = this.context.store.getRun(runId);
    if (run?.delegation?.role === 'worker') {
      const proof = this.context.store.taskExecutions.readTaskExecution(runId);
      const queued = this.peers.line.indexOf(runId) >= 0;
      // A settled worker keeps its status and the result its parent collects (hearsay-tools/squawk#1907).
      // A session still closing takes the late Stop a root's does.
      if (queued || !['review', 'done', 'failed', 'cancelled'].includes(run.status)) {
        // The first cancel write names the cancellation's one event, a queued worker's too (B12).
        this.context.store.move(runId, 'stop-worker', {}, queued ? { event: CANCELLED_WHILE_QUEUED } : {});
        this.peers.workerExecutions.markStopped(runId);
      }
      if (!this.peers.workerExecutions.has(runId) && !this.facade.active.has(runId) && !this.peers.line.hasStarting(runId) && proof?.phase === 'queued') {
        this.context.store.taskExecutions.commitTaskExecutionComplete(runId, proof.generation);
      }
    }
  }

  private cancelQueuedRun(runId: string, queuedAt: number): void {
    this.peers.line.takeAt(queuedAt);
    this.peers.line.takePending(runId);
    // The exit writes the cancellation's one lifecycle event; a queued run's says so (B12).
    this.context.store.move(runId, 'cancel', {}, { event: CANCELLED_WHILE_QUEUED });
    this.context.store.persistence.flush();
    retireArrival(this.context, runId);
    this.peers.line.releaseSlot();
    if (this.peers.workerExecutions.admitted(runId) === false) void this.peers.workerExecutions.finishWorkerExecution(runId);
  }

  private cancelRunWithoutSession(runId: string, hadWaits: boolean, retiredRefusal: boolean, cancelledFinish: boolean): boolean {
    if (this.peers.line.hasStarting(runId)) {
      this.context.store.updateRun(runId, { stopping: true });
      this.context.store.persistence.flush();
      return true;
    }
    if (cancelledFinish) return true;
    const run = this.context.store.getRun(runId);
    if (run && (run.status === 'failed' || isUsageLimitHold(run)) && this.stopFailedRun(run, hadWaits, retiredRefusal)) return true;
    if (run && (run.delegation || hadWaits) && ['queued', 'running', 'waiting'].includes(run.status)) {
      this.context.store.move(runId, 'cancel');
      return true;
    }
    return false;
  }

  /**
   * Stop on a failed run that held wait results discards them, and the automatic resume that
   * would start a session on it later; the run stays failed. A usage-limit hold is that failed run
   * waiting for its resume (hearsay-tools/cezarion#1236), and settles failed the same way. A failed
   * or held root keeps its live workers (hearsay-tools/squawk#3337) until a human stops it, which
   * cancels the whole family. A stopped worker cancels the live workers it started. False when
   * there is nothing to stop.
   */
  private stopFailedRun(run: RunRecord, hadWaits: boolean, retiredRefusal: boolean): boolean {
    const liveWorkers = (isFamilyRecord(run) ? familyWorkers(this.context.store.queries, run) : descendantWorkers(this.context.store.queries, run)).filter(isLiveWorker);
    if (!hadWaits && !retiredRefusal && !liveWorkers.length) return false;
    if (hadWaits || retiredRefusal) this.context.store.eventLog.appendEvent(run.id, { type: 'note', message: hadWaits ? WAITS_DISCARDED_NOTE : REFUSAL_DISCARDED_NOTE });
    this.peers.autoResumeScheduler.cancelAutoResume(run.id);
    for (const child of liveWorkers) this.cancel(child.id);
    this.context.store.persistence.flush();
    return true;
  }

  requestWorkerStop(runId: string): WorkerStopResult {
    if (this.context.store.getRun(runId)?.delegation?.role !== 'worker') throw new Error('Worker not found');
    if (!this.peers.workerExecutions.has(runId) && !this.facade.isActive(runId) && ['done', 'failed', 'cancelled', 'review'].includes(this.context.store.getRun(runId)!.status) && this.context.store.taskExecutions.readTaskExecution(runId)?.phase === 'complete') {
      return { workerId: runId, state: 'terminated' };
    }
    this.facade.cancel(runId);
    return { workerId: runId, state: !this.peers.workerExecutions.has(runId) && this.context.store.taskExecutions.readTaskExecution(runId)?.phase === 'complete' ? 'terminated' : 'stopping' };
  }

  cancelWorkerWait(parentId: string, waitId: string): WorkerWait {
    const run = this.context.store.getRun(parentId);
    if (!run?.delegation || run.delegation.role === 'invalid') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    const entry = findDeadlinedWorkerWait(run.waits ?? [], waitId);
    if (!entry) {
      const settled = findDeadlinedWorkerWait(run.lastWaits ?? [], waitId);
      if (settled) return workerWaitEntryToLegacy(settled);
      throw new DelegationPolicyError('incompatible_state', 'Worker wait is no longer current');
    }
    if (entry.phase !== 'open') return workerWaitEntryToLegacy(entry);
    if (this.context.disposed() || !['queued', 'running', 'waiting'].includes(run.status) || rootFinishRequested(this.context.store, parentId) || historyDeletionPending(this.context.store, parentId)) {
      throw new DelegationPolicyError('incompatible_state', 'Parent cannot cancel a worker wait');
    }
    const settled = this.peers.waitEngine.cancel(parentId, [waitId]);
    const cancelled = findDeadlinedWorkerWait(settled, waitId);
    if (!cancelled) throw new DelegationPolicyError('incompatible_state', 'Worker wait is no longer current');
    return workerWaitEntryToLegacy(cancelled);
  }

  // ---- queued revival & restart checkpointing ------------------------------

  /** Save restart evidence before queue admission or the next startup await. */
  checkpointRestartContext(run: RunRecord, queuedStepId?: string): RunRecord {
    const message = atContinue.checkpoint(run) ?? (queuedStepId ? {
      ...this.peers.queuedInput.toQueuedMessage(run.id, []), id: queuedStepId, text: 'Continue.', origin: 'lifecycle' as const,
    } : undefined);
    if (!message) return run;
    const updated = this.context.store.updateRun(run.id, { continuationMessage: {
      ...message,
      ...(message.origin === 'lifecycle' && isRestartPrompt(message.text) ? { text: 'Continue.' } : {}),
      resumeContext: withCutOff(this.context.store, run.id, { ...message.resumeContext, restarted: true }),
    } }) ?? run;
    this.context.store.persistence.flush();
    return updated;
  }

  /**
   * Rebuild executable state for a durable queued record. Shared by recovery and the watchdog;
   * reconstruct jobs or continuations before pumping.
   */
  async reviveQueuedRun(run: RunRecord, reason: string): Promise<void> {
    if (this.facade.isActive(run.id) || workerExecutionStopped(this.context.store, run.id, id => this.peers.workerExecutions.isStopped(id))) return;
    // A task queued on a runner this process did not register stays queued and untouched: a process
    // that registers that runner starts it (hearsay-tools/squawk#3897).
    if (waitsForUnregisteredRunner(run)) return;
    const queuedContinuation = [...run.steps]
      .reverse()
      .find((step) => step.status === 'pending' && workflowPosition.isSyntheticContinuation(run, step));
    const sessionStep = queuedContinuation
      ? latestSessionStep(run.steps, queuedContinuation.id)
      : undefined;
    // A provider retry or a worker resume with no earlier session queues a fresh-session
    // continuation (hearsay-tools/squawk#3337): it revives as that continuation, never as the job.
    if (queuedContinuation) {
      this.reviveQueuedContinuation(run, reason, queuedContinuation.id, sessionStep?.sessionId ? sessionStep : queuedContinuation);
      return;
    }
    // A task queued on a runner Squawk no longer ships has no runner to start on: the project
    // default is no one's choice for it (hearsay-tools/squawk#3715).
    if (run.removedRunner !== undefined) {
      this.failRemovedRunner(run.id, run.removedRunner, reason);
      return;
    }
    if (run.delegation?.role === 'worker') {
      this.reviveQueuedWorker(run, reason);
      return;
    }
    const workflow = await atTaskHead.reviveWorkflow(this.context, run);
    if (!workflow) {
      this.context.store.move(run.id, 'fail-start', { error: 'interrupted — workflow definition not recoverable after a restart' });
      this.context.store.eventLog.appendEvent(run.id, {
        type: 'lifecycle',
        message: `${reason} — workflow definition not recoverable, task failed`,
      });
      return;
    }
    this.peers.line.enqueueJob(run.id, {
      workflow,
      startAt: queuedStartAt(run, workflow),
      // Rehydrate again at dequeue so edits and stacked messages keep their admission-time reads.
      input: this.peers.queuedInput.hydrateQueuedInput(run.id, atTaskHead.recoveryInput(run)),
    });
    this.context.store.eventLog.appendEvent(run.id, { type: 'lifecycle', message: `${reason} — task re-queued` });
  }

  private reviveQueuedContinuation(run: RunRecord, reason: string, queuedStepId: string, sessionStep: RunRecord['steps'][number]): void {
    if (reason === 'cezar restarted') run = this.checkpointRestartContext(run, queuedStepId);
    if (run.removedRunner !== undefined) {
      this.context.store.updateStep(run.id, queuedStepId, { status: 'failed', error: removedRunnerMessage(run.removedRunner), finishedAt: new Date().toISOString() });
      this.failRemovedRunner(run.id, run.removedRunner, reason);
      return;
    }
    const { backend, recoveredSessionId } = atTaskHead.queuedResumeSession(this.context, run, sessionStep);
    this.peers.line.enqueueContinuation(run.id, {
      stepId: queuedStepId,
      sessionId: recoveredSessionId,
      backend,
      prompt: atContinue.prompt(run, RESTART_CONTINUATION_PROMPT),
      images: [],
      lineJoinedAt: Date.now(),
    });
    this.context.store.eventLog.appendEvent(run.id, {
      type: 'lifecycle',
      message: `${reason} — interrupted continuation re-queued`,
    });
  }

  private reviveQueuedWorker(run: RunRecord, reason: string): void {
    try {
      const job = this.ownedJob(run);
      // Use the privately bound workflow, and the same durable pending-step
      // cursor as root recovery. A queued tail must not replay a failed source.
      this.peers.line.enqueueJob(run.id, atTaskHead.resumedJob(run, job));
      this.context.store.eventLog.appendEvent(run.id, { type: 'lifecycle', message: `${reason} — owned task re-queued` });
    } catch (error) {
      this.context.store.move(run.id, 'fail-start', { error: String(error) });
    }
  }

  /** True when the interrupted run has no session to continue and goes back to the queue. */
  requeueInterruptedRun(run: RunRecord, interruptedStepId: RunRecord['currentStepId']): boolean {
    const interruptedIndex = atTaskHead.interruptedIndex(run, interruptedStepId);
    const interruptedDef = atTaskHead.interruptedDefinition(run, interruptedIndex);
    // Worktree setup (hearsay-tools/cezarion#917) interrupted before any agent session: there is no session to
    // continue, so start the workflow over. `execute` sees setup still `running` and reruns it.
    if (atTaskHead.storedWorkflow(run) && run.worktreeSetup?.status === 'running' && !run.steps.some(step => step.sessionId)) {
      this.context.store.move(run.id, 'requeue', { error: undefined, finishedAt: undefined });
      this.context.store.persistence.flush();
      this.peers.line.enqueueJob(run.id, { workflow: atTaskHead.storedWorkflow(run)!, startAt: 0, input: atTaskHead.recoveryInput(run) });
      return true;
    }
    if (atTaskHead.storedWorkflow(run) && interruptedDef && stepKind(interruptedDef) !== 'agent') {
      this.context.store.updateStep(run.id, interruptedDef.id, { status: 'pending', error: undefined, finishedAt: undefined });
      this.context.store.move(run.id, 'requeue', { error: undefined, finishedAt: undefined });
      this.context.store.persistence.flush();
      this.peers.line.enqueueJob(run.id, {
        workflow: atTaskHead.storedWorkflow(run)!,
        startAt: interruptedIndex,
        input: atTaskHead.recoveryInput(run),
      });
      return true;
    }
    return false;
  }

  /** Fail a queued task saved on a removed runner before it starts (hearsay-tools/squawk#3715). */
  private failRemovedRunner(runId: string, removedRunner: string, reason: string): void {
    const error = removedRunnerMessage(removedRunner);
    this.context.store.move(runId, 'fail-start', { error, finishedAt: new Date().toISOString() });
    this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', message: `${reason} — task failed: ${error}` });
  }
}

function findDeadlinedWorkerWait(waits: readonly Wait[], waitId: string): DeadlinedTaskWaitEntry | DeadlinedRequestWaitEntry | undefined {
  const task = WAIT_KINDS.task?.select(waits)
    .filter((wait): wait is DeadlinedTaskWaitEntry => wait.id === waitId && wait.relation === 'supervised' && WAIT_KINDS.task.hasDeadline(wait))
    .at(-1);
  if (task) return task;
  return WAIT_KINDS.request?.select(waits)
    .filter((wait): wait is DeadlinedRequestWaitEntry => wait.id === waitId && WAIT_KINDS.request.hasDeadline(wait))
    .at(-1);
}
