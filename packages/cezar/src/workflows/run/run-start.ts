import { atTaskHead } from './launch-read-resolver.ts';
import type { CardStartTaskInput, CardStartTaskResult, CardSubmitOptions } from '../../core/card-kind-registry.ts';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { clientRequestHash } from '../../runs/client-request.ts';
import { extractTaskRefs, refineTaskRefs } from '../../runs/task-refs.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { RunPatchInput } from '../../runs/ports.ts';
import type { ContentBlock } from '../../core/agent-runner.ts';
import type { ActiveRun } from '../active-run.ts';
import type { PastedContent, PersistedAttachment } from '../pasted-content.ts';
import type { RunExitId } from '../../runs/run-exits.ts';
import type { WorkflowDef } from '../types.ts';
import { clearIdleTimer, clearAutosaveTimer } from './input-timers.ts';
import type { PendingJob, RunLine } from './run-line.ts';
import type { RunModuleContext, StartRunInput, PendingContinuation } from './types.ts';
import type { AttachmentWriter } from './attachment-writer.ts';
import type { TurnBookkeeper } from './turn-bookkeeping.ts';
import type { QueuedInput } from './queued-input.ts';
import type { ContinuationAcceptance } from './continuation-acceptance.ts';
import type { TaskExecutions } from './task-executions.ts';

interface RunStartHost {
  active: Map<string, ActiveRun>;
  startRun(workflow: WorkflowDef, input: StartRunInput, request?: { id: string; hash: string }): RunRecord;
  execute(runId: string, workflow: WorkflowDef, input: StartRunInput, startAt?: number): Promise<void>;
  runContinuation(runId: string, stepId: string, sessionId: string | undefined, backend: string, prompt: string,
    images?: PastedContent[], persistedImages?: ContentBlock[], persistedAttachments?: PersistedAttachment[]): Promise<void>;
  move(runId: string, exit: RunExitId, patch?: Omit<RunPatchInput, 'status'>): RunRecord | undefined;
  dropActive(runId: string): void;
  historyDeletionPending(runId: string): boolean;
}

/** Creates runs and launches jobs at the head of the scheduler's line. */
export class RunStart {
  constructor(private readonly context: RunModuleContext, private readonly host: RunStartHost,
    private readonly line: RunLine, private readonly attachments: AttachmentWriter,
    private readonly turnBookkeeper: TurnBookkeeper, private readonly queuedInput: QueuedInput,
    private readonly continuationAcceptance: ContinuationAcceptance, private readonly workerExecutions: TaskExecutions) {}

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
      return existing.clientRequestHash === request.hash ? { run: existing, created: false } : { conflict: true };
    }
    return { run: this.host.startRun(workflow, input, request), created: true };
  }

  startRun(
    workflow: WorkflowDef,
    input: StartRunInput,
    clientRequest?: { id: string; hash: string },
  ): RunRecord {
    // Sanitize at the manager boundary so CLI runs, workflows, and
    // direct callers cannot bypass the HTTP policy.
    const effectiveInput = atTaskHead.acceptInput(this.context.repoRoot, input, this.context.home);
    const run = this.context.store.createRun(atTaskHead.acceptedRunFields(input, workflow, effectiveInput, clientRequest, this.context.repoRoot));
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
        const persisted = this.attachments.persistPastedAttachments(run.id, atTaskHead.images(input)!);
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
      if (!input.title?.trim()) void this.turnBookkeeper.autoNameRun(run.id, skillHint, atTaskHead.task(input));
    } finally {
      this.line.enqueueJob(run.id, atTaskHead.queuedPayload(workflow, effectiveInput));
      void this.line.pump();
    }
    return run;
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
    const hash = clientRequestHash({
      task: startInput.task,
      workflow: workflow.name,
      runner: startInput.runner,
      model: startInput.model,
      effort: startInput.effort,
      worktree: startInput.worktree,
      autonomous: startInput.autonomous,
    });
    const outcome = this.startRunIdempotent(workflow, startInput, { id: input.clientRequestId, hash });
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
    if (this.line.hasQueued(runId) || this.line.hasStarting(runId) || this.host.active.has(runId)) return;
    this.line.enqueueJob(runId, job);
    void this.line.pump();
  }

  ownedJob(run: RunRecord): { workflow: WorkflowDef; input: StartRunInput } {
    return atTaskHead.ownedJob(this.context, this.host, run);
  }

  /** Read and hydrate mutable queued input in the same synchronous tick as dequeue. */
  launchQueuedRun(runId: string, job: PendingJob | undefined, continuation: PendingContinuation | undefined): void {
    if (continuation) {
      void this.context.work.track('runContinuation', (async () => {
        try {
          const hydrated = this.queuedInput.hydrateQueuedContinuation(runId, continuation);
          await this.host.runContinuation(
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
          this.continuationAcceptance.failCrashedContinuation(runId, err);
        } finally {
          await this.workerExecutions.finishWorkerExecution(runId);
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
        const input = this.queuedInput.hydrateQueuedInput(runId, atTaskHead.jobInput(job));
        await this.host.execute(runId, atTaskHead.jobWorkflow(job), input, job.startAt);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.host.move(runId, 'fail-crash', { error: `engine crashed: ${message}` });
        const state = this.host.active.get(runId);
        if (state) {
          clearIdleTimer(state);
          clearAutosaveTimer(state);
        }
        this.line.unmarkStarting(runId);
        this.host.dropActive(runId);
      } finally {
        await this.workerExecutions.finishWorkerExecution(runId);
      }
    })());
  }

}
