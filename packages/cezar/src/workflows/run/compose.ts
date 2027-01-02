import { WaitEngine } from './wait-engine.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { MemoryGuard } from './memory-guard.ts';
import type { RunMemory } from './run-memory.ts';
import { IDLE_TIMEOUT_MS, NO_WAIT_NUDGE_REPLY_MS, COMPLETION_WILL_WAIT, MAX_AUTO_CONTINUES, SCHEDULE_WAKEUP_MAX_SECONDS, MAX_WAKE_DELIVERY_ATTEMPTS, WAKE_DELIVERY_CAP_NOTE, WAKE_SESSION_CLOSED_ERROR, RESTART_CONTINUATION_PROMPT } from './constants.ts';
import * as workflowPosition from './workflow-position.ts';
import {
  canProceedWithRun,
  executionBlockedByRootFinish,
  isUntouchedCancelledRun,
  workerExecutionStopped,
} from './run-guards.ts';
import { StepLoop as WorkflowStepLoop } from './step-loop.ts';
import { RecoveryGate, RunRecovery } from './run-recovery.ts';
import { TurnSettler } from './turn-settler.ts';
import { SessionRuntime } from './session-runtime.ts';
import type * as sessionEvents from './session-events.ts';
import { WakeAdmission } from './wake-admission.ts';
import { RunFinish } from './run-finish.ts';
import { TaskCleanup } from './task-cleanup.ts';
import { InputDelivery } from './input-delivery.ts';
import { TurnNudges } from './turn-nudges.ts';
import { QuestionSettlement } from './question-settlement.ts';
import { WorkerQuestions } from './worker-questions.ts';
import { FamilyReconciler } from './family-reconciler.ts';
import { WaitRegistry } from './wait-registry.ts';
import type { LivenessTimers } from './liveness-timers.ts';
import { HumanWaits } from './human-waits.ts';
import { SubagentWaits } from './subagent-waits.ts';
import { RunControl } from './run-control.ts';
import { RunLine } from './run-line.ts';
import { WorktreeAutosave } from './worktree-autosave.ts';
import { RunSkills } from './run-skills.ts';
import { InboxClaims } from './inbox-claims.ts';
import { TaskExecutions } from './task-executions.ts';
import { TurnBookkeeper } from './turn-bookkeeping.ts';
import { PluginToolServicesSlot, type ToolHost } from './squawk-tools.ts';
import { TaskReporter } from './task-report.ts';
import { AttachmentWriter } from './attachment-writer.ts';
import { CardController } from './card-controller.ts';
import { QuestionCards } from './question-card-actions.ts';
import { QueuedInput } from './queued-input.ts';
import { RepoRootLease } from './repo-root-lease.ts';
import { MaintenanceClaims } from './maintenance-claims.ts';
import { TaskOrphans } from './task-orphans.ts';
import { ContinuationAcceptance } from './continuation-acceptance.ts';
import { AutoResumeScheduler } from './auto-resume.ts';
import { projectLogins } from '../../core/project-forge-login.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';
import * as launchContext from './launch-context.ts';
import { atTaskHead } from './launch-read-resolver.ts';
import { TaskScratchCleanup } from '../../runs/scratch-cleanup.ts';
import { type RunRecord } from '../../runs/store.ts';

export type { FacadeHost } from './types.ts';

export interface RunModules {
  /** The one timer owner of every run's liveness bounds (hearsay-tools/squawk#3662). */
  liveness: LivenessTimers;
  /** Per-run memory that outlives an execution (ADR 0064). */
  memory: RunMemory;
  memoryGuard: MemoryGuard;
  workerScratchCleanup: TaskScratchCleanup;
  taskCleanup: TaskCleanup;
  launchSettings: launchContext.LaunchSettings;
  line: RunLine;
  workerQuestions: WorkerQuestions;
  familyReconciler: FamilyReconciler;
  waitRegistry: WaitRegistry;
  waitEngine: WaitEngine;
  subagentWaits: SubagentWaits;
  humanWaits: HumanWaits;
  turnNudges: TurnNudges;
  worktreeAutosave: WorktreeAutosave;
  orphans: TaskOrphans;
  workerExecutions: TaskExecutions;
  toolServicesSlot: PluginToolServicesSlot;
  /** Runs whose worktree a reclaim, or whose branch a delete, is removing right now
   *  (`claimWorktreeReclaim`, `claimForBranchCleanup`). `continueRun` refuses them. */
  claims: MaintenanceClaims;
  attachments: AttachmentWriter;
  queuedInput: QueuedInput;
  inboxClaims: InboxClaims;
  repoRootLease: RepoRootLease;
  turnBookkeeper: TurnBookkeeper;
  runSkills: RunSkills;
  autoResumeScheduler: AutoResumeScheduler;
  recovery: RunRecovery;
  wakeAdmission: WakeAdmission;
  continuationAcceptance: ContinuationAcceptance;
  sessionRuntime: SessionRuntime;
  stepLoop: WorkflowStepLoop;
  runControl: RunControl;
  turnSettler: TurnSettler;
  runFinish: RunFinish;
  inputDelivery: InputDelivery;
  cardController: CardController;
  questionCards: QuestionCards;
  squawkToolsHost: ToolHost;
}

/** Explicit typed late-binding slot for genuine mutual cycles between run modules. */
function lateRef<T>(name: string): { get(): T; set(value: T): void } {
  let current: T | undefined;
  return {
    get(): T {
      if (current === undefined) throw new Error(`Run module "${name}" read before composition completed`);
      return current;
    },
    set(value: T): void { current = value; },
  };
}

/** Build modules in typed dependency phases; late-binding refs cover only genuine mutual cycles. */
export function composeRunModules(context: RunModuleContext, host: FacadeHost, memory: RunMemory): RunModules {
  // Phase 1: leaf modules, shared pure helpers, and owned launch settings.
  const liveness = memory.liveness;
  const releaseRunMemory = (id: string) => memory.releaseIfEnded(id, () => context.store.getRun(id), () => host.isActive(id));
  const isBlockedByRootFinish = (run: RunRecord) => executionBlockedByRootFinish(context.store, run);

  const recoveryGate = new RecoveryGate(context.store);
  const launchSettings = new launchContext.LaunchSettings(host.active);
  const runSkills = new RunSkills(context);
  const attachments = new AttachmentWriter(context, memory);
  const memoryGuard = new MemoryGuard(context, host.active, memory);
  const toolServicesSlot = new PluginToolServicesSlot(context, () => !!launchSettings.cockpit);

  // Narrow late-binding references for the genuine mutual cycles across modules.
  const claimsRef = lateRef<MaintenanceClaims>('claims');
  const workerScratchCleanupRef = lateRef<TaskScratchCleanup>('workerScratchCleanup');
  const workerExecutionsRef = lateRef<TaskExecutions>('workerExecutions');
  const subagentWaitsRef = lateRef<SubagentWaits>('subagentWaits');
  const workerQuestionsRef = lateRef<WorkerQuestions>('workerQuestions');
  const waitRegistryRef = lateRef<WaitRegistry>('waitRegistry');
  const wakeAdmissionRef = lateRef<WakeAdmission>('wakeAdmission');
  const recoveryRef = lateRef<Pick<RunRecovery, 'recovering' | 'recoveringRun'>>('recovery');
  const runControlRef = lateRef<RunControl>('runControl');
  const turnSettlerRef = lateRef<TurnSettler>('turnSettler');
  const runFinishRef = lateRef<RunFinish>('runFinish');
  const inputDeliveryRef = lateRef<InputDelivery>('inputDelivery');
  const cardControllerRef = lateRef<CardController>('cardController');

  const isWorkerExecutionStopped = (id: string) =>
    workerExecutionStopped(context.store, id, runId => workerExecutionsRef.get().isStopped(runId));
  const canProceed = (id: string, run: RunRecord | undefined): run is RunRecord =>
    canProceedWithRun(run, () => isWorkerExecutionStopped(id), isBlockedByRootFinish);

  // Phase 2: scheduler line, cleanup, leases, execution tracking, autosave, claims, and queued inputs.
  const line = new RunLine(memory, context, {
    activeSize: () => host.active.size,
    activeHas: id => host.active.has(id),
    withExecutionAccount: run => wakeAdmissionRef.get().withExecutionAccount(run),
    maintenance: id => claimsRef.get().blocksStart(id) || !!claimsRef.get().autosaveStartBlocker(id),
    admitted: id => workerExecutionsRef.get().admitted(id),
    workerExecutionStopped: isWorkerExecutionStopped,
    recovering: () => recoveryRef.get().recovering,
    recoveringRun: run => recoveryRef.get().recoveringRun(run),
    reconcileAutoResumes: () => autoResumeScheduler.reconcileAutoResumes(),
    cancel: id => host.cancel(id),
    beginWorkerExecution: id => workerExecutionsRef.get().beginWorkerExecution(id),
    admitQueuedWaitWake: id => wakeAdmissionRef.get().admitQueuedWaitWake(id),
    launchQueuedRun: (id, job, continuation) => runControlRef.get().launchQueuedRun(id, job, continuation),
    reviveQueuedRun: (run, reason) => runControlRef.get().reviveQueuedRun(run, reason),
  });
  const taskCleanup = new TaskCleanup(context, host, {
    line,
    get claims() { return claimsRef.get(); },
    worktreeAutosave: { autosaveCleanupBlocker: id => claimsRef.get().ownAutosaveCleanupBlocker(id) },
    get workerScratchCleanup() { return workerScratchCleanupRef.get(); },
  });
  const repoRootLease = new RepoRootLease(context, {
    park: id => { line.parkRoot(id); },
    unpark: id => { line.unparkRoot(id); },
    releaseSlot: () => line.releaseSlot(),
  });
  const autoResumeScheduler = new AutoResumeScheduler(context, {
    continueRun: (id, opts, defer) => host.continueRun(id, opts, defer),
    pump: () => line.pump(),
  }, liveness);
  const worktreeAutosave = new WorktreeAutosave(context, {
    holdForMaintenance: ids => claimsRef.get().holdForMaintenance(ids),
    reapTerminalScratch: id => taskCleanup.reapTerminalScratch(id),
    releaseSlot: () => line.releaseSlot(),
    trackTurn: (id, task) => workerExecutionsRef.get().trackTurn(id, task),
  });
  const orphans = new TaskOrphans(context, {
    holds: (id, admitting) => workerExecutionsRef.get().has(id) || host.active.has(id) || line.hasStarting(id) || (!admitting && line.hasQueued(id)),
    reapTerminalScratch: id => taskCleanup.reapTerminalScratch(id),
    settleOrphanedWorkerExecution: (id, opts) => host.settleOrphanedWorkerExecution(id, opts),
    executionProofDecided: id => host.finishNonWorkerExecution(id),
  });
  const workerExecutions = new TaskExecutions(context, orphans, {
    maintenance: id => claimsRef.get().blocksStart(id) || !!claimsRef.get().autosaveStartBlocker(id),
    settleOrphanedWorkerExecution: (id, opts) => host.settleOrphanedWorkerExecution(id, opts),
    reapTerminalScratch: id => taskCleanup.reapTerminalScratch(id),
    queueWaitWake: id => wakeAdmissionRef.get().queueWaitWake(id),
    retryWaitAdmission: id => wakeAdmissionRef.get().retryWaitAdmission(id),
    releaseSlot: () => line.releaseSlot(),
    releaseRunMemory,
    workerWorkspaces: () => host.workerWorkspaces(),
  }, memory);
  workerExecutionsRef.set(workerExecutions);

  const claims = new MaintenanceClaims(context, {
    isActive: id => host.isActive(id),
    autosaveCleanupBlocker: id => worktreeAutosave.autosaveCleanupBlocker(id),
    hasExecution: id => workerExecutions.has(id),
    scheduleScratchCleanup: id => workerScratchCleanupRef.get().schedule(id),
    onMaintenanceReleased: id => cardControllerRef.get().onMaintenanceReleased(id),
  });
  claimsRef.set(claims);

  const workerScratchCleanup = new TaskScratchCleanup(
    context.store,
    context.dataDir,
    id => host.isActive(id) || workerExecutions.has(id) || claims.has(id) || !!worktreeAutosave.autosaveCleanupBlocker(id),
    dataDir => worktreeAutosave.autosaveCleanupIds(dataDir),
  );
  workerScratchCleanupRef.set(workerScratchCleanup);

  const queuedInput = new QueuedInput(context, {
    hasJob: id => line.hasJob(id),
    hasContinuation: id => line.hasContinuation(id),
    job: id => line.job(id),
    canProceedWithRun: canProceed,
    activeGet: id => host.active.get(id),
    startingHas: id => line.hasStarting(id),
    persistPastedAttachments: (id, content) => attachments.persistPastedAttachments(id, content),
    sendMessage: (id, content, messageId) => host.sendMessage(id, content, messageId),
  }, memory);
  const turnBookkeeper = new TurnBookkeeper(context, host, {
    runSkills,
    workerExecutions,
  }, memory);

  const logins = projectLogins(context.repoRoot, context.home);
  const ciSupervisor = () => host.ciResources.supervisor.forProject?.(logins) ?? host.ciResources.supervisor;
  // Phase 3: waits, questions, cards, and family reconciliation.
  const waitEngine = new WaitEngine(context, {
    active: id => host.active.get(id),
    isActive: id => host.isActive(id),
    canProceedWithRun: canProceed,
    logins,
    ciSupervisor,
    reconcileWorkerWaits: family => host.reconcileWorkerWaits(family),
    noticeParkedWorkers: id => workerQuestionsRef.get().noticeParkedWorkers(id),
    subagentSessionLive: id => subagentWaitsRef.get().sessionLive(id),
    interruptSubagentWait: (id, waitId) => subagentWaitsRef.get().interrupt(id, waitId),
    countAutomaticWakes: id => wakeAdmissionRef.get().automaticWakes(id),
    wakeCapReached: (id, waits, state) => {
      wakeAdmissionRef.get().cancelAutomaticAtCap(id, waits);
      if (state) wakeAdmissionRef.get().reparkAfterCancel(id, state);
      else wakeAdmissionRef.get().waitOnUserWithoutSession(id);
    },
    queueWaitWake: id => wakeAdmissionRef.get().queueWaitWake(id),
    retryWaitAdmission: id => wakeAdmissionRef.get().retryWaitAdmission(id),
    isParked: id => line.isParked(id),
    parkOnWaits: (id, state) => wakeAdmissionRef.get().parkOnWaits(id, state),
    abortRegistrations: id => waitRegistryRef.get().abortRegistrations(id),
    forgetWakes: id => wakeAdmissionRef.get().forgetWakes(id),
    onPendingFinishMerged: id => {
      const active = host.active.get(id);
      if (active) {
        liveness.clear('idle-close', id);
        active.liveSession.session?.end();
        return;
      }
      void taskCleanup.enforceRetention();
      taskCleanup.reapTerminalScratch(id);
    },
  }, MAX_AUTO_CONTINUES, undefined, () => host.ciResources.progress);

  const humanWaits = new HumanWaits(context, {
    waitEngine,
    routeWorkerQuestion: id => workerQuestionsRef.get().routeWorkerQuestion(id),
  }, MAX_AUTO_CONTINUES);

  const subagentWaits = new SubagentWaits(context, {
    waitEngine,
    active: host.active,
    isParked: id => line.isParked(id),
    isAdmitted: id => line.isAdmitted(id),
    releaseHeldPark: (id, state) => {
      wakeAdmissionRef.get().leaveMonitoringPool(id);
      turnSettlerRef.get().armIdleTimer(id, state);
    },
  }, host.subagentWaitMs().graceMs, host.subagentWaitMs().deadlineMs, liveness);
  subagentWaitsRef.set(subagentWaits);

  const questionSettlement = new QuestionSettlement(context.store, {
    waitEngine,
    retireQuestionNotice: (id, askSeq, options) => workerQuestionsRef.get().retireQuestionNotice(id, askSeq, options),
    retireInput: (id, input) => workerQuestionsRef.get().retireUnreadParentQuestion(id, input),
    withdrawQuestionWaits: (id, askSeq) => humanWaits.withdrawQuestionWaits(id, askSeq),
    refreshPendingQuestion: (id, kind, pending) => {
      const state = host.active.get(id);
      if (state) transitionTurnBoundary(state, { kind, phase: 'refresh-question', session: state.liveSession.session, pending });
    },
  });
  const questionCallbacks = {
    questionSettlement,
    routeWorkerQuestion: (id: string) => workerQuestionsRef.get().routeWorkerQuestion(id),
    resetBudgetForHumanAnswer: (id: string) => wakeAdmissionRef.get().resetBudgetForHumanAnswer(id),
    answerNativeQuestion: (runId: string, requestId: string, answer: string) => inputDeliveryRef.get().answerNativeQuestion(runId, requestId, answer),
    afterNativeQuestionAnswered: (runId: string) => inputDeliveryRef.get().afterNativeQuestionAnswered(runId),
    isLiveNativeSession: (runId: string) => inputDeliveryRef.get().isLiveNativeSession(runId),
  };

  const workerQuestions = new WorkerQuestions(context, {
    waitEngine,
    active: id => host.active.get(id),
    deliverConversationInput: id => host.deliverConversationInput(id),
    chargeAutomaticWake: id => wakeAdmissionRef.get().chargeAutomaticWake(id),
    countAutomaticWakes: id => wakeAdmissionRef.get().automaticWakes(id),
    hasQueuedAgentInputs: id => inputDeliveryRef.get().hasQueuedAgentInputs(id),
    reconcileWorkerWaits: id => host.reconcileWorkerWaits(id),
    openHumanAlias: (id, state, via, card) => humanWaits.openHumanAlias(id, state, via, card),
    prepareHumanAsk: state => humanWaits.prepareHumanAsk(state),
    markHumanWaitSurfaced: (id, wait, card) => humanWaits.markHumanWaitSurfaced(id, wait, card),
    deleteUnreadInput: (id, input) => { host.active.get(id)?.inputState.forgetUnreadInput(input); },
    questionSettlement,
    answerNativeQuestion: questionCallbacks.answerNativeQuestion,
    afterNativeQuestionAnswered: questionCallbacks.afterNativeQuestionAnswered,
  }, MAX_AUTO_CONTINUES, memory);
  workerQuestionsRef.set(workerQuestions);

  const questionCards = new QuestionCards(context, {
    waitEngine,
    ...questionCallbacks,
  });

  const waitRegistry = new WaitRegistry(context, {
    waitEngine,
    active: id => host.active.get(id),
    workerExecutionStopped: isWorkerExecutionStopped,
    executionBlockedByRootFinish: isBlockedByRootFinish,
    logins,
    ciSupervisor,
    countAutomaticWakes: id => wakeAdmissionRef.get().automaticWakes(id),
    reconcileWorkerWaits: family => host.reconcileWorkerWaits(family),
    openAskCard: (id, ask, state) => {
      const opened = questionCards.openAskCard(id, ask, state);
      humanWaits.withdrawSquawkHumanWaits(id);
      return opened;
    },
    withdrawQuestion: (id, waitOrCardId) => questionCards.withdrawQuestion(id, waitOrCardId),
  }, MAX_AUTO_CONTINUES);
  waitRegistryRef.set(waitRegistry);

  const familyReconciler = new FamilyReconciler(context, {
    waitEngine,
    reapTerminalScratch: id => taskCleanup.reapTerminalScratch(id),
    active: id => host.active.get(id),
    isActive: id => host.isActive(id),
    recoveringRun: run => recoveryRef.get().recoveringRun(run),
    cancel: id => host.cancel(id),
    retireSettledQuestions: id => workerQuestions.retireSettledQuestions(id),
    closeRoutedQuestions: id => workerQuestions.closeRoutedQuestions(id),
    reconcileWorkerWaits: id => host.reconcileWorkerWaits(id),
  });

  // Phase 4: turn nudges, continuation acceptance, run control, wake admission, and turn settlement.
  const turnNudges = new TurnNudges(context, host, {
    humanWaits,
    line,
    workerExecutions,
    get runFinish() { return runFinishRef.get(); },
    get wakeAdmission() { return wakeAdmissionRef.get(); },
    get inputDelivery() { return inputDeliveryRef.get(); },
    get turnSettler() { return turnSettlerRef.get(); },
  }, MAX_AUTO_CONTINUES, COMPLETION_WILL_WAIT, host.noWaitNudgeReplyMs() ?? NO_WAIT_NUDGE_REPLY_MS, liveness);

  const continuationAcceptance = new ContinuationAcceptance(context, {
    isActive: id => host.isActive(id),
    ownedJob: run => atTaskHead.ownedJob(context, run),
    executionBlockedByRootFinish: isBlockedByRootFinish,
    finishWorkerExecution: id => workerExecutions.finishWorkerExecution(id),
    canResumeWorkerWake: run => wakeAdmissionRef.get().canResumeWorkerWake(run),
    clearWakeBackoff: id => wakeAdmissionRef.get().clearWakeBackoff(id),
    dropActive: id => host.dropActive(id),
    pump: () => line.pump(),
    runContinuation: (...args) => host.runContinuation(...args),
    workerStep: (id, step) => launchContext.workerStep(context, id, step),
    isUntouchedCancelledRun: run => isUntouchedCancelledRun(run),
    isSyntheticContinuation: (run, step) => workflowPosition.isSyntheticContinuation(run, step),
  }, claims, line, workerExecutions, queuedInput, autoResumeScheduler, worktreeAutosave, workerQuestions, questionSettlement);

  const runControl = new RunControl(context, host, {
    line,
    attachments,
    turnBookkeeper,
    queuedInput,
    continuationAcceptance,
    workerExecutions,
    waitEngine,
    turnNudges,
    autoResumeScheduler,
  });
  runControlRef.set(runControl);

  const wakeAdmission = new WakeAdmission(context, host, {
    waitEngine,
    line,
    workerQuestions,
    humanWaits,
    get recoveryGate() { return recoveryRef.get(); },
    workerExecutions,
    get turnSettler() { return turnSettlerRef.get(); },
    get inputDelivery() { return inputDeliveryRef.get(); },
  }, MAX_AUTO_CONTINUES, MAX_WAKE_DELIVERY_ATTEMPTS, memory, liveness);
  wakeAdmissionRef.set(wakeAdmission);

  const turnSettler = new TurnSettler(context, {
    waitEngine,
    humanWaits,
    line,
    waitRegistry,
    workerQuestions,
    subagentWaits,
    workerExecutions,
    wakeAdmission,
    turnNudges,
    get runFinish() { return runFinishRef.get(); },
    get inputDelivery() { return inputDeliveryRef.get(); },
  }, IDLE_TIMEOUT_MS, MAX_AUTO_CONTINUES, COMPLETION_WILL_WAIT, SCHEDULE_WAKEUP_MAX_SECONDS, liveness);
  turnSettlerRef.set(turnSettler);

  // Phase 5: input delivery, finish, inbox claims, cards, recovery, session runtime, step loop, and tools host (0 lateRefs).
  const inputDelivery = new InputDelivery(context, host, {
    line,
    workerExecutions,
    runSkills,
    attachments,
    humanWaits,
    workerQuestions,
    questionSettlement,
    waitEngine,
    questionCards,
    get recoveryGate() { return recoveryRef.get(); },
    subagentWaits,
    turnSettler,
    turnNudges,
    wakeAdmission,
    queuedInput,
  }, MAX_AUTO_CONTINUES, liveness, memory);
  inputDeliveryRef.set(inputDelivery);

  const runFinish = new RunFinish(context, host, {
    waitEngine,
    humanWaits,
    workerQuestions,
    questionSettlement,
    worktreeAutosave,
    line,
    autoResumeScheduler,
    workerExecutions,
    continuationAcceptance,
    wakeAdmission,
    turnSettler,
    turnNudges,
    questionCards,
    taskCleanup,
    memory,
  }, MAX_AUTO_CONTINUES, WAKE_SESSION_CLOSED_ERROR, WAKE_DELIVERY_CAP_NOTE);
  runFinishRef.set(runFinish);

  const inboxClaims = new InboxClaims(context, host, {
    workerExecutions,
    wakeAdmission,
    inputDelivery,
    line,
  }, liveness);

  const cardController = new CardController(context, memory, {
    active: host.active,
    waitEngine,
    forge: host.cardForge,
    createTask: (input, opts) => runControl.createTaskFromCard(input, opts),
    deliverConversationInput: id => host.deliverConversationInput(id),
    continueRun: (id, opts, defer) => host.continueRun(id, opts, defer),
    ...questionCallbacks,
  });
  cardControllerRef.set(cardController);

  const recovery = new RunRecovery(context, host, {
    recoveryGate,
    familyReconciler,
    workerQuestions,
    questionSettlement,
    autoResumeScheduler,
    waitEngine,
    workerScratchCleanup,
    humanWaits,
    inboxClaims,
    orphans,
    workerExecutions,
    runControl,
    inputDelivery,
    wakeAdmission,
    runFinish,
    cardController,
    line,
  }, RESTART_CONTINUATION_PROMPT);
  recoveryRef.set(recovery);

  const sessionHelperHost: sessionEvents.SessionHelperHost = {
    line,
    humanWaits,
    inputDelivery,
    turnNudges,
    wakeAdmission,
    subagentWaits,
    workerQuestions,
    questionCards,
    turnSettler,
  };
  const sessionLaunch: sessionEvents.SessionLaunchDeps = {
    facade: host,
    launchSettings,
    workerExecutions,
    inputDelivery,
    turnBookkeeper,
    turnSettler,
    sessionHelperHost,
  };
  const sessionRuntime = new SessionRuntime(context, host, {
    launch: sessionLaunch,
    line,
    repoRootLease,
    autosave: worktreeAutosave,
    runSkills,
    humanWaits,
    queuedInput,
    workerQuestions,
    questionSettlement,
    workerExecutions,
    waitEngine,
    inputDelivery,
    runFinish,
    wakeAdmission,
  });
  const stepLoop = new WorkflowStepLoop(context, host, {
    waitEngine,
    line,
    worktreeAutosave,
    humanWaits,
    runFinish,
    sessionRuntime,
    wakeAdmission,
    workerExecutions,
    questionCards,
    repoRootLease,
  });

  const taskReporter = new TaskReporter(context, host);
  const squawkToolsHost: ToolHost = {
    store: context.store,
    dataDir: context.dataDir,
    disposed: () => context.disposed(),
    registerWait: (...args) => host.registerWait(...args),
    registerAsk: (...args) => waitRegistry.registerAsk(...args),
    cancelWait: (...args) => waitRegistry.cancelWait(...args),
    acceptDone: (...args) => host.acceptDone(...args),
    refuseSubagentDone: (...args) => runFinish.refuseSubagentDone(...args),
    handleCardAction: (...args) => cardController.handleAction(...args),
    acceptReport: (...args) => taskReporter.accept(...args),
    awaitToolService: (key, signal) => toolServicesSlot.awaitToolService(key, signal),
  };

  return {
    liveness,
    memory,
    memoryGuard,
    workerScratchCleanup,
    taskCleanup,
    launchSettings,
    line,
    workerQuestions,
    familyReconciler,
    waitRegistry,
    waitEngine,
    subagentWaits,
    humanWaits,
    turnNudges,
    worktreeAutosave,
    orphans,
    workerExecutions,
    toolServicesSlot,
    claims,
    attachments,
    queuedInput,
    inboxClaims,
    repoRootLease,
    turnBookkeeper,
    runSkills,
    autoResumeScheduler,
    recovery,
    wakeAdmission,
    continuationAcceptance,
    sessionRuntime,
    stepLoop,
    runControl,
    turnSettler,
    runFinish,
    inputDelivery,
    cardController,
    questionCards,
    squawkToolsHost,
  };
}
