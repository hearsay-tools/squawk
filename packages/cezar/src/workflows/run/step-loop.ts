import { dispatchPermit, awaitDispatch } from '../../core/maintenance-admission.ts';
import type { WaitEngine } from './wait-engine.ts';
import { waitPolicyForWait } from './wait-kinds.ts';
import { withoutHomeEnv } from '../../core/agent-env.ts';
import { atTaskHead, atStepOpen, type LaunchSource } from './launch-read-resolver.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import type { RunRecord, StepState } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import type { WorkflowDef, WorkflowStepDef } from '../types.ts';
import { stepKind } from '../types.ts';
import { stepKindDefinition } from '../step-kind-registry.ts';
import { getHeadCommit, getRepoInfo } from '../../core/git.ts';
import { seedAgentConfigLocalLayer } from '../../agent-config/seed.ts';
import type { ContentBlock } from '../../core/agent-runner.ts';
import type { PersistedAttachment } from '../pasted-content.ts';
import { openWaits } from '../waits.ts';
import { runGroupedCommand } from '../grouped-command.ts';
import { WAKE_SESSION_CLOSED_ERROR } from './constants.ts';
import { taskModelIdentity } from './launch-settings.ts';
import { acquireRepoRootIfNeeded, canonicalProjectRoot, executionBaseRef, executionSeedFiles, openExecutionWorktree, prepareWorktree, runOwnsDirectory } from './run-workspace.ts';
import { clearAutosaveTimer } from './input-timers.ts';
import type { RepoRootLease } from './repo-root-lease.ts';
import type { RunLine } from './run-line.ts';
import type { WorktreeAutosave } from './worktree-autosave.ts';
import * as stepDecisions from './step-decisions.ts';
import { executionBlockedByRootFinish, preserveRunAfterDisposal, workerExecutionStopped } from './run-guards.ts';
import type { HumanWaits } from './human-waits.ts';
import type { QuestionCards } from './question-card-actions.ts';
import type { RunFinish } from './run-finish.ts';
import type { SessionRuntime } from './session-runtime.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { WakeAdmission } from './wake-admission.ts';
import type { Execution, ExecutionLaunch, FacadeHost, RunModuleContext, StartRunInput, StepLoop as StepLoopOutcome } from './types.ts';

const CHECK_OUTPUT_CAP = 20_000;

type StepLoopFacade = Pick<FacadeHost, 'active' | 'dropActive' | 'workerWorkspaces'>;

export interface StepLoopPeers {
  readonly waitEngine: Pick<WaitEngine, 'cancel'>;
  readonly line: RunLine;
  readonly worktreeAutosave: WorktreeAutosave;
  readonly humanWaits: HumanWaits;
  readonly runFinish: RunFinish;
  readonly sessionRuntime: Pick<SessionRuntime, 'runAgentStep'>;
  readonly wakeAdmission: Pick<WakeAdmission, 'closingWakeDecision' | 'cleanCloseFailsDelivery'>;
  readonly workerExecutions: Pick<TaskExecutions, 'isStopped'>;
  readonly questionCards: Pick<QuestionCards, 'closeQuestionsOnStepTimeout'>;
  readonly repoRootLease: Pick<RepoRootLease, 'acquireRepoRoot'>;
}

/** Owns fresh workflow launch, worktree setup and step execution. */
export class StepLoop {
  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: StepLoopFacade,
    private readonly peers: StepLoopPeers,
  ) {}

  /** Run an activated execution through worktree setup, repo-root leasing, step execution and settlement. */
  async execute(execution: Execution): Promise<void> {
    const { runId, startAt, state, emit } = execution;
    const workflow = atTaskHead.executionWorkflow(execution);
    const input = atTaskHead.executionInput(execution);
    const launch = await this.startExecution(execution);
    if (!launch) return;
    if (!(await this.prepareExecutionWorktree(execution, launch))) return;

    const lease = acquireRepoRootIfNeeded(this.context.repoRoot, this.peers.repoRootLease, runId, state, emit);
    if (lease !== 'not-needed') {
      // A cancel during the wait leaves the lease ungranted; the step loop below breaks on
      // `cancelled` before touching the tree and settles the run through the usual path.
      if (typeof lease !== 'string') await lease;
      // THE window that matters for an in-place run. Waiting for the exclusive tree can take
      // minutes, and a run parked on that lease holds no slot (#347) — so the queue keeps
      // advancing behind it and the dequeue-time gate is long past. Measured with five in-place
      // tasks and `maxParallel: 2`: four of them started. Re-ask here, where the very next thing
      // is a spawn, and hand the run back to the queue if the account closed meanwhile. This
      // check also covers the explicit lock-bypass path, where the account may close while the
      // run is preparing its first step.
      if (this.requeueWhileHeld(runId, workflow, input, launch.taskBackend, state, startAt)) return;
    }

    // Worktree setup (#917): before the first step, so the agent starts in a prepared tree. Its
    // note rides the first agent step's opening message only, like the task's attachments.
    const setupNote = await prepareWorktree(this.context, runId, state, atTaskHead.worktreeSetup(launch.config), emit, 'start');

    // Every entry path loads the registry — `runContinuation` loads its own, and the one that
    // skipped this leaked raw `/skill` text to the backend (open-mercato/cezar#811). A failed discovery fails the run.
    const loop = await this.runWorkflowSteps(execution, launch, { ...atStepOpen.openingInputs(this.context.store, this.context.dataDir, execution), setupNote });
    if (loop) await this.peers.runFinish.settleExecution(runId, state, loop);
  }

  /**
   * The launch half of `execute`: the backend, extra system prompt and model identity the run
   * starts with, recorded on the run as it starts. Undefined when the run was cancelled or went
   * back to the queue first.
   */
  async startExecution(execution: Execution): Promise<ExecutionLaunch | undefined> {
    const { runId, startAt, state, emit } = execution;
    const workflow = atTaskHead.executionWorkflow(execution);
    const input = atTaskHead.executionInput(execution);
    // Resolve the agent backend for this run: the task choice (GUI) wins over
    // the config default. Per-step `runner` can still override it at the step.
    const config = await atTaskHead.config(this.context.repoRoot, this.context.home);
    if (state.liveSession.cancelled || this.context.store.getRun(runId)?.stopping) {
      this.context.store.move(runId, 'cancel');
      this.facade.dropActive(runId);
      return undefined;
    }
    const taskBackend: string = atTaskHead.runner(input, config);
    // The account may have gone into a usage-limit hold since this run was dequeued — the queue
    // gate cannot be the only one, because dequeue is not the moment of no return. Nothing has
    // happened yet here, so the run goes back to the queue untouched (spec
    // 2026-08-03-auto-resume-after-usage-limit).
    if (this.requeueWhileHeld(runId, workflow, input, taskBackend, undefined, startAt)) return undefined;
    // Extra system prompt (R2 2.3): POST override > config default; echoed on
    // the record so the UI/API can show what the run actually used.
    const extraSystemPrompt = atTaskHead.systemPrompt(this.context.store, runId, input, config);
    const modelIdentity = await taskModelIdentity(this.context.repoRoot, taskBackend, input, this.context.home);
    if (state.liveSession.cancelled) {
      this.context.store.move(runId, 'cancel');
      this.facade.dropActive(runId);
      return undefined;
    }
    const ownedRun = this.context.store.getRun(runId);
    const owned = ownedRun?.delegation?.role === 'worker' ? ownedRun.delegation.workspace : undefined;
    // A resumed workflow stays durably queued until its next step is actually
    // entered. If setup crashes, recovery can replay from `startAt` instead
    // of treating the previous continuation as the interrupted step.
    this.context.store.move(runId, startAt > 0 ? 'start-held' : 'start', {
      invalidAsk: undefined,
      startedAt: ownedRun?.startedAt ?? new Date().toISOString(),
      runner: taskBackend,
      systemPrompt: extraSystemPrompt,
      modelIdentity,
    });
    emit({ type: 'lifecycle', message: `run started — workflow "${atTaskHead.workflowName(workflow)}" (runner: ${taskBackend})` });
    return { config, taskBackend, extraSystemPrompt, ownedRun, owned };
  }

  /**
   * Worktree per task (spec 006): the agent works on its own branch in
   * `.ai/cezar/worktrees/<id>`, never in the user's working tree. A Git task
   * that requests isolation fails closed if the worktree cannot be
   * established; only explicit opt-out and non-Git modes run in place.
   * False when the run stopped here.
   */
  async prepareExecutionWorktree(execution: Execution, launch: ExecutionLaunch): Promise<boolean> {
    const { runId, emit } = execution;
    const input = atTaskHead.executionInput(execution);
    const repo = await getRepoInfo(this.context.repoRoot);
    if (repo && atTaskHead.worktree(input) === false && !launch.owned) {
      // Composer opt-out: run in the repo working tree, no branch/worktree. The
      // repository-root lease serializes these runs by default; the explicit
      // HSQ_DISABLE_REPO_LOCK=1 escape hatch allows unsafe overlap.
      // Pin the starting commit: the session's Changes and Commits views use it
      // as their stable lower bound while reading the current working copy.
      const startingCommit = await getHeadCommit(repo.root);
      const canonicalRoot = await canonicalProjectRoot(repo.root);
      const priorBaseline = launch.ownedRun?.workspace?.kind === 'project' ? launch.ownedRun.workspace.baselineSha : undefined;
      const baselineSha = priorBaseline ?? startingCommit;
      this.context.store.updateRun(runId, {
        ...(startingCommit && !launch.ownedRun?.baseBranch ? { baseBranch: startingCommit } : {}),
        workspace: { kind: 'project', path: canonicalRoot, ...(baselineSha ? { baselineSha } : {}) },
      });
      emit({ type: 'note', message: 'worktree off — running in the repo working tree' });
    } else if (repo || launch.owned) {
      emit({
        type: 'note',
        message: runOwnsDirectory(launch.ownedRun)
          ? `worktree on — using an isolated task worktree (${atTaskHead.worktree(input) === true ? 'explicit request' : 'default'})`
          : 'shared workspace — running in the parent\'s worktree',
      });
      const base = await executionBaseRef(this.context.store, this.context.repoRoot, execution, repo, launch);
      return this.createExecutionWorktree(execution, launch, base);
    } else {
      const canonicalRoot = await canonicalProjectRoot(this.context.repoRoot);
      this.context.store.updateRun(runId, { workspace: { kind: 'project', path: canonicalRoot } });
      emit({ type: 'note', message: 'not a git repository — running in place, one task at a time' });
    }
    return true;
  }

  /** Opens the task's worktree and prepares it for the first step. False when the worker stopped
   *  first, or when the worktree could not be established, which fails the run. */
  async createExecutionWorktree(execution: Execution, launch: ExecutionLaunch, base: string): Promise<boolean> {
    const { runId, state, emit } = execution;
    const { owned, ownedRun } = launch;
    try {
      if (workerExecutionStopped(this.context.store, runId, id => this.peers.workerExecutions.isStopped(id))) {
        this.facade.dropActive(runId);
        return false;
      }
      const wt = await openExecutionWorktree(this.context.store, this.context.repoRoot, this.context.dataDir, execution, launch, base, this.facade.workerWorkspaces());
      state.liveSession.changeWorkingDirectory(wt.path);
      const ownsDirectory = runOwnsDirectory(ownedRun);
      if (!ownsDirectory) state.liveSession.markSharedDirectory();
      this.context.store.updateRun(runId, {
        ...(ownsDirectory ? { worktreePath: wt.path } : {}),
        ...(wt.branch === undefined ? {} : { branch: wt.branch }),
        baseBranch: wt.baseBranch,
        ...(wt.workspace ? { workspace: wt.workspace } : {}),
        ...(owned ? { worktree: undefined } : {}),
      });
      emit({ type: 'note', message: ownsDirectory
        ? `worktree ready — ${wt.branch === undefined ? '' : `branch ${wt.branch} `}(base ${wt.baseBranch})`
        : `shared workspace ready — ${wt.path} (base ${wt.baseBranch})` });
      if (ownsDirectory) await this.seedExecutionWorktree(execution, ownedRun);
      this.peers.worktreeAutosave.armAutosave(runId, state);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const error = `${runOwnsDirectory(ownedRun) ? 'worktree creation failed' : 'shared workspace unavailable'}: ${message}`;
      emit({ type: 'note', message: `${error} — task stopped before workflow execution` });
      this.context.store.move(runId, 'fail-start', { error });
      emit({ type: 'lifecycle', message: `run failed — ${error}` });
      this.facade.dropActive(runId);
      return false;
    }
  }

  /** Seed from this manager's project root: each multi-project context has its own
   *  manager/repoRoot and must never copy another project's layer. A worker's explicit `--attach`
   *  files win over the main checkout's copy (hearsay-tools/cezarion#1149). */
  private async seedExecutionWorktree({ state, emit }: Execution, ownedRun: RunRecord | undefined): Promise<void> {
    const attached = executionSeedFiles(ownedRun);
    const seededConfig = await seedAgentConfigLocalLayer(this.context.repoRoot, state.liveSession.cwd, process.env, attached).catch(() => []);
    if (seededConfig.length > 0) {
      emit({ type: 'note', message: `seeded personal agent config: ${seededConfig.join(', ')}` });
    }
  }

  /**
   * Hand a run that has not spawned anything back to the queue, when the account it would run on
   * went into a usage-limit hold (spec 2026-08-03-auto-resume-after-usage-limit).
   *
   * The dequeue-time gate in `pump()` cannot be the only one: a run can sit between dequeue and
   * spawn for a long time — an in-place run waiting for the exclusive repo-root lease is the
   * measured case — and the account can close in that gap. This is the last honest moment to
   * refuse, because everything after it costs a real agent turn.
   *
   * "Untouched" is the contract: the run has created no session and no worktree, so it goes back
   * as plain `queued` with its `startedAt` cleared, and `pump()` will pick it up when the window
   * reopens. Returns true when the caller must abandon the run.
   */
  requeueWhileHeld(
    runId: string,
    workflow: WorkflowDef,
    input: StartRunInput | LaunchSource,
    runner: string,
    state?: ActiveRun,
    startAt?: number,
  ): boolean {
    const run = this.context.store.getRun(runId);
    if (!run || run.status === 'cancelled' || state?.liveSession.cancelled) return false;
    // The watchdog sent this one through. Checked, never consumed: the spawn path asks this
    // question TWICE — here at the top of `execute`, and again after the exclusive repo-root
    // lease is granted — so a one-shot flag would clear at the first gate and let the second one
    // hand an in-place run straight back, re-wedging the queue the rescue had just freed.
    // `dropActive` retires the entry on every terminal path, so the set still cleans itself up.
    const finishHeld = executionBlockedByRootFinish(this.context.store, run);
    const capacity = this.peers.line.capacityReason(true);
    if (!finishHeld && !capacity && (this.peers.line.isForced(runId) ||
      !atTaskHead.heldAccount(run, runner, () => this.context.semaphore.accountHolds(), this.context))) return false;
    state?.liveSession.releaseRepoRoot?.();
    if (state) { state.liveSession.clearRepoRootRelease(); clearAutosaveTimer(state); }
    this.peers.line.enqueueJob(runId, atTaskHead.requeueJob(workflow, input, startAt));
    this.context.store.move(runId, 'requeue', startAt !== undefined && startAt > 0 ? {} : { startedAt: undefined });
    this.context.store.eventLog.appendEvent(runId, {
      type: 'note',
      message: capacity ? `held in the queue — ${capacity}` : finishHeld ? 'held in the queue — parent finish is pending' : 'held in the queue — this agent account is waiting out a usage limit',
    });
    this.facade.dropActive(runId);
    return true;
  }

  /**
   * The step loop of `execute`, from `startAt`. Returns its outcome for `settleExecution`, or
   * undefined when the run left this execution: parked, back in the queue, or held by another
   * owner.
   */
  async runWorkflowSteps(
    execution: Execution,
    launch: ExecutionLaunch,
    opening: { attachments: PersistedAttachment[]; images: ContentBlock[] | undefined; setupNote: string | undefined },
  ): Promise<StepLoopOutcome | undefined> {
    const { runId, startAt, state, emit } = execution;
    const workflow = atTaskHead.executionWorkflow(execution);
    const input = atTaskHead.executionInput(execution);
    const loop: StepLoopOutcome = { checkFailure: null, runError: null, deliveryCapped: false };
    let startImages = opening.images;
    let startAttachments = opening.attachments;
    let startSetupNote = opening.setupNote;

    let i = startAt;
    while (i < atStepOpen.workflowLength(workflow)) {
      if (state.liveSession.cancelled || workerExecutionStopped(this.context.store, runId, id => this.peers.workerExecutions.isStopped(id))) {
        state.liveSession.cancel();
        break;
      }
      const step = atStepOpen.workflowStep(workflow, i) as WorkflowStepDef;
      const kind = stepKind(step);
      const record = this.context.store.getRun(runId)?.steps.find((s) => s.id === step.id);
      const iteration = (record?.iterations ?? 0) + 1;

      this.context.store.move(runId, 'start', { currentStepId: step.id }, { stepId: step.id });
      this.context.store.updateStep(runId, step.id, {
        ...(step.kind === 'plugin' ? { pluginKind: step.pluginKind } : {}),
        status: 'running',
        iterations: iteration,
        startedAt: new Date().toISOString(),
        error: undefined,
      });
      emit({ type: 'step-start', stepId: step.id, name: step.name ?? step.id, kind, iteration });

      const definition = stepKindDefinition(step.kind === 'plugin' ? step.pluginKind! : kind);
      definition.validate?.(step);
      const executionContext = atStepOpen.sessionPayload(step, {
        runId, cwd: state.liveSession.cwd, emit,
        isCancelled: () => state.liveSession.cancelled,
        setInterrupt: (stop: () => void) => { state.liveSession.installInterrupt(stop); },
        runCheck: () => this.runCheckStep(runId, state, step, emit),
        runAgent: async () => {
          // Every agent step's session stays open after its turn until a done, finish, idle or cancel
          // closes it. Only a done completes a step that is not the last (hearsay-tools/cezarion#1620).
          const nextStep = atStepOpen.workflowStep(workflow, i + 1);
          const attemptStartedAt = Date.now();
          const failure = await this.peers.sessionRuntime.runAgentStep(
            runId,
            state,
            step,
            input,
            loop.checkFailure,
            nextStep,
            emit,
            startImages,
            launch.taskBackend,
            launch.extraSystemPrompt,
            atStepOpen.workflowChainNote(workflow, i),
            startAttachments,
            startSetupNote,
          );
          startImages = undefined;
          startAttachments = [];
          startSetupNote = undefined;
          loop.checkFailure = null;
          const after = this.nextAfterAgentStep(execution, launch, loop, atStepOpen.afterStepPayload(i, step, nextStep, { failure, startedAt: attemptStartedAt }));
          return { kind: after };
        },
      });
      const permit = dispatchPermit(this.context) ?? await awaitDispatch(this.context,
        () => state.liveSession.cancelled || this.context.disposed() || workerExecutionStopped(this.context.store, runId, id => this.peers.workerExecutions.isStopped(id)));
      if (!permit) break;
      let pending;
      try { pending = definition.execute(executionContext); }
      finally { permit.release(); }
      const outcome = await pending;
      if (outcome.kind === 'handed-off') return undefined;
      if (outcome.kind === 'settle') break;
      if (outcome.kind === 'next') { i++; continue; }
      if (outcome.kind !== 'result') throw new Error('Invalid workflow step outcome');
      const { ok, output } = outcome;
      if (state.liveSession.cancelled || preserveRunAfterDisposal(this.context.store, this.context.disposed, runId, state)) break;
      const nextIndex = this.settleCheckStep(execution, i, record, { ok, output }, loop);
      if (nextIndex === undefined) break;
      i = nextIndex;
    }
    return loop;
  }

  /**
   * What the step loop does once an agent step's session ended: start the next step, settle the
   * run, or leave the run to what holds it now (another owner, the queue, or a park). Synchronous,
   * like the loop body it came from, so the loop yields only where it awaits the step itself.
   */
  nextAfterAgentStep(
    execution: Execution,
    launch: ExecutionLaunch,
    loop: StepLoopOutcome,
    attempt: { index: number; step: WorkflowStepDef; nextStep: WorkflowStepDef | undefined; failure: string | null; startedAt: number },
  ): 'next' | 'settle' | 'handed-off' {
    const { runId, state, emit } = execution;
    const workflow = atTaskHead.executionWorkflow(execution);
    const input = atTaskHead.executionInput(execution);
    const { step, failure } = attempt;
    // Stale setup cannot finalize a replacement owner. Disposal also clears
    // active, but must still honor a previously accepted Stop/Finish intent.
    if (this.facade.active.get(runId) !== state &&
      !(this.context.disposed() && (state.liveSession.cancelled || state.liveSession.finishRequested))) return 'handed-off';
    if (state.liveSession.cancelled || preserveRunAfterDisposal(this.context.store, this.context.disposed, runId, state)) return 'settle';
    this.peers.humanWaits.withdrawSquawkHumanWaits(runId);
    this.expireStepDeadlineWaits(runId, step, failure, attempt.startedAt);
    const current = this.context.store.getRun(runId);
    if (current?.status === 'done') return 'settle';
    if (current && executionBlockedByRootFinish(this.context.store, current) && !state.liveSession.sessionEverOpened) {
      this.context.store.updateStep(runId, step.id, { status: 'pending' });
      this.requeueWhileHeld(runId, workflow, input, launch.taskBackend, state, attempt.index);
      return 'handed-off';
    }
    if (this.settleAgentStepWakes(execution, step.id, failure, loop)) return 'handed-off';
    if (failure || loop.deliveryCapped) return 'settle';
    // A session that closed without a done leaves its step resumable; the tail never starts.
    const incomplete = this.peers.runFinish.stepLeftOpen(state, step.id, attempt.nextStep);
    transitionTurnBoundary(state, { kind: 'done-step-consumed', phase: 'consumed', session: state.liveSession.session });
    if (incomplete) { loop.incompleteStepId = step.id; return 'settle'; }
    if (state.boundary.idleClosed || this.peers.runFinish.supersedeFallbackThenWorkflowAsk(runId, state)) return 'settle';
    this.finishStep(runId, step.id, 'done', undefined, emit);
    // Finish is an explicit stop, not an answer or permission to run checks.
    return state.liveSession.finishRequested ? 'settle' : 'next';
  }

  /**
   * An authored step deadline bounds the whole step, its question included (#427 Q8, #470 T3):
   * once it has passed, the step's human waits expire with it, its open question cards close
   * unanswered (`step-timeout`, hearsay-tools/squawk#5226), and the failure settles as it did
   * before questions were waits. CI and timer waits still park the failure
   * (`settleAgentStepWakes`). The clock starts before session setup, so a failure that close to
   * the deadline counts as it.
   */
  expireStepDeadlineWaits(runId: string, step: WorkflowStepDef, failure: string | null, attemptStartedAt: number): void {
    if (failure && step.timeoutMs && Date.now() - attemptStartedAt >= step.timeoutMs) {
      const human = openWaits(this.context.store.getRun(runId) ?? {}).filter(wait => waitPolicyForWait(wait).userAnswers).map(wait => wait.id);
      if (human.length) this.peers.waitEngine.cancel(runId, human);
      this.peers.questionCards.closeQuestionsOnStepTimeout(runId);
    }
  }

  /**
   * Records a failed agent step, then settles what the run's closing wakes need. True when the
   * run parked to deliver them; a capped delivery fails the step and marks the loop capped.
   */
  settleAgentStepWakes(execution: Execution, stepId: string, failure: string | null, loop: StepLoopOutcome): boolean {
    const { runId, state, emit } = execution;
    // runAgentStep already emitted session.ended(error). Record the failed
    // attempt before parking so later successful CI recovery cannot erase it.
    if (failure) {
      if (this.peers.runFinish.holdsClosingWakes(runId)) {
        // The cursor alone, on disk before the delivery decision and the final autosave await. A
        // run the step's turn already parked stays waiting, for the reason it parked.
        const parked = this.context.store.getRun(runId)?.status === 'waiting';
        this.context.store.move(runId, parked ? 'fail-attempt-parked' : 'fail-attempt', {}, { stepId, cursor: 'resume' });
        this.context.store.persistence.flush();
      }
      this.finishStep(runId, stepId, 'failed', failure, emit);
      loop.runError = `step "${stepId}" failed: ${failure}`;
    }
    // A clean close after a delivery attempt that leaves results undelivered is a failed delivery too.
    const undelivered = failure ?? (this.peers.wakeAdmission.cleanCloseFailsDelivery(runId, state) ? WAKE_SESSION_CLOSED_ERROR : undefined);
    const delivery = this.peers.wakeAdmission.closingWakeDecision(
      runId,
      this.peers.runFinish.holdsClosingWakes(runId),
      state.liveSession.cancelled,
      undelivered || undefined,
    );
    if (delivery === 'capped') {
      loop.deliveryCapped = true;
      if (!failure) {
        this.finishStep(runId, stepId, 'failed', WAKE_SESSION_CLOSED_ERROR, emit);
        loop.runError = `step "${stepId}" failed: ${WAKE_SESSION_CLOSED_ERROR}`;
      }
    }
    if (delivery !== 'park') return false;
    this.peers.humanWaits.surfaceHumanWait(runId, state);
    this.context.store.move(runId, 'park-closing-wakes', {
      ...(failure ? { error: loop.runError! } : {}) });
    this.context.store.persistence.flush(); // checkpoint the failed attempt and its recoverable workflow cursor before parking
    this.facade.dropActive(runId);
    return true;
  }

  /**
   * A check step's result: a pass goes on to the next step, a failure loops back to its
   * `onFail.retry` step while retries remain, and otherwise fails the run. Returns the index the
   * step loop continues from, or undefined when the run fails.
   */
  settleCheckStep(
    execution: Execution,
    index: number,
    record: StepState | undefined,
    check: { ok: boolean; output: string },
    loop: StepLoopOutcome,
  ): number | undefined {
    const { runId, emit } = execution;
    const workflow = atTaskHead.executionWorkflow(execution);
    const step = atStepOpen.workflowStep(workflow, index) as WorkflowStepDef;
    const outcome = stepDecisions.checkStepOutcome(workflow, index, record, check.ok);
    if (outcome.kind === 'done') {
      this.finishStep(runId, step.id, 'done', undefined, emit);
      return outcome.nextIndex;
    }

    if (outcome.kind === 'retry') {
      loop.checkFailure = check.output;
      this.finishStep(runId, step.id, 'failed', 'check failed — looping back', emit);
      emit({
        type: 'note',
        stepId: step.id,
        message: outcome.note,
      });
      // Steps we're about to re-run go back to pending so the GUI rail
      // reads top-to-bottom truthfully.
      for (const s of atStepOpen.workflowSlice(workflow, outcome.retryIndex, index + 1)) {
        this.context.store.updateStep(runId, s.id, { status: 'pending' });
      }
      this.context.store.updateStep(runId, step.id, { retriesUsed: outcome.used + 1 });
      this.context.store.move(runId, 'requeue');
      // The retry target and its consumed budget form one crash boundary: a
      // restart must observe the queued target, budget, and cursor together.
      this.context.store.persistence.flush();
      return outcome.retryIndex;
    }

    this.finishStep(runId, step.id, 'failed', outcome.error, emit);
    loop.runError = outcome.runError;
    return undefined;
  }

  async runCheckStep(
    runId: string,
    state: ActiveRun,
    step: WorkflowStepDef,
    emit: (event: { type: string; stepId?: string; [k: string]: unknown }) => void,
  ): Promise<{ ok: boolean; output: string }> {
    const command = step.command as string;
    emit({ type: 'note', stepId: step.id, message: `$ ${command}` });
    // Check steps run in the same cwd as the agent steps — the worktree — in their own process
    // group, shared with worktree setup (#917).
    const result = await runGroupedCommand({
      command,
      cwd: state.liveSession.cwd,
      env: withoutHomeEnv(process.env),
      setInterrupt: (stop) => { state.liveSession.installInterrupt(stop); },
      keep: 'head',
      cap: CHECK_OUTPUT_CAP,
      scope: this.context.store.taskExecutions.spawnScope(runId),
    });
    emit({ type: 'check-output', stepId: step.id, command, text: result.output, exitCode: result.exitCode ?? -1 });
    return { ok: result.exitCode === 0, output: result.output };
  }

  finishStep(
    runId: string,
    stepId: string,
    status: 'done' | 'failed',
    error: string | undefined,
    emit: (event: { type: string; stepId?: string; [k: string]: unknown }) => void,
  ): void {
    this.context.store.updateStep(runId, stepId, {
      status,
      error,
      finishedAt: new Date().toISOString(),
    });
    emit({ type: 'step-end', stepId, status, ...(error ? { error } : {}) });
  }
}
