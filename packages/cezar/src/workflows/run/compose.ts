import { WaitEngine } from './wait-engine.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { MemoryGuard } from './memory-guard.ts';
import type { RunMemory } from './run-memory.ts';
import { IDLE_TIMEOUT_MS, NO_WAIT_NUDGE_REPLY_MS, COMPLETION_WILL_WAIT, MAX_AUTO_CONTINUES, SCHEDULE_WAKEUP_MAX_SECONDS, MAX_WAKE_DELIVERY_ATTEMPTS, WAKE_DELIVERY_CAP_NOTE, WAKE_SESSION_CLOSED_ERROR, RESTART_CONTINUATION_PROMPT } from './constants.ts';
import * as workflowPosition from './workflow-position.ts';
import {
  canProceedWithRun,
  executionBlockedByRootFinish,
  isDisposedDelegatedRun,
  isUntouchedCancelledRun,
  preserveRunAfterDisposal,
  workerExecutionStopped,
} from './run-guards.ts';
import { StepLoop as WorkflowStepLoop } from './step-loop.ts';
import { RunRecovery } from './run-recovery.ts';
import { TurnSettler } from './turn-settler.ts';
import { SessionRuntime } from './session-runtime.ts';
import * as sessionEvents from './session-events.ts';
import { WakeAdmission } from './wake-admission.ts';
import { RunFinish } from './run-finish.ts';
import { RunSettlement } from './run-settlement.ts';
import { InputDelivery } from './input-delivery.ts';
import { TurnNudges } from './turn-nudges.ts';
import { WorkerQuestions } from './worker-questions.ts';
import { FamilyReconciler } from './family-reconciler.ts';
import * as completionGateReads from './completion-gate.ts';
import { WaitRegistry } from './wait-registry.ts';
import { WakeRetries } from './wake-retries.ts';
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
import { AttachmentWriter } from './attachment-writer.ts';
import { CardController } from './card-controller.ts';
import { QuestionCards } from './question-card-actions.ts';
import { demoteRecoveredNativeCards } from './saved-ask-conversion.ts';
import { QueuedInput } from './queued-input.ts';
import { RepoRootLease } from './repo-root-lease.ts';
import { MaintenanceClaims } from './maintenance-claims.ts';
import { TaskOrphans } from './task-orphans.ts';
import { settledTurnOutcome } from '../turn-end.ts';
import * as inputReceipts from './input-receipts.ts';
import { ContinuationAcceptance } from './continuation-acceptance.ts';
import { AutoResumeScheduler } from './auto-resume.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';
import * as launchContext from './launch-context.ts';
import { atTaskHead } from './launch-read-resolver.ts';
import * as pendingAskFacts from './pending-ask-facts.ts';
import { clearUnreadInputTimer, clearHeldHumanInputTimer } from './input-timers.ts';
import { replaceRunProcess } from '../../core/process-usage.ts';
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
  completionGateHost: completionGateReads.CompletionGateHost;
  launchSettings: launchContext.LaunchSettings;
  retries: WakeRetries;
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
  runSettlement: RunSettlement;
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
  const isDisposedDelegated = (id: string) => isDisposedDelegatedRun(context.store, () => context.disposed(), id);
  const isBlockedByRootFinish = (run: RunRecord) => executionBlockedByRootFinish(context.store, run);
  const pendingHumanAsk = (id: string) => pendingAskFacts.pendingHumanAskSeq(context.store.transcriptFacts, id);
  const unansweredHumanAsk = (id: string) => pendingAskFacts.hasUnansweredHumanAsk(id, host.active, pendingHumanAsk);
  const waitingBeforeFinal = (run: RunRecord) => workflowPosition.waitingBeforeFinalWorkflowStep(
    run,
    workflowPosition.isSyntheticContinuation,
    record => workflowPosition.waitingWorkflowStepIndex(record, workflowPosition.isSyntheticContinuation, workflowPosition.ciWorkflowResumeStepIndex),
  );

  const launchSettings = new launchContext.LaunchSettings(host.active);
  const runSkills = new RunSkills(context);
  const attachments = new AttachmentWriter(context, memory);
  const memoryGuard = new MemoryGuard(context, host.active, memory);
  const toolServicesSlot = new PluginToolServicesSlot(context, () => !!launchSettings.cockpit);

  // Narrow late-binding references for the genuine mutual cycles across modules.
  const claimsRef = lateRef<MaintenanceClaims>('claims');
  const workerScratchCleanupRef = lateRef<TaskScratchCleanup>('workerScratchCleanup');
  const workerExecutionsRef = lateRef<TaskExecutions>('workerExecutions');
  const humanWaitsRef = lateRef<HumanWaits>('humanWaits');
  const subagentWaitsRef = lateRef<SubagentWaits>('subagentWaits');
  const workerQuestionsRef = lateRef<WorkerQuestions>('workerQuestions');
  const waitRegistryRef = lateRef<WaitRegistry>('waitRegistry');
  const inboxClaimsRef = lateRef<InboxClaims>('inboxClaims');
  const recoveryRef = lateRef<RunRecovery>('recovery');
  const wakeAdmissionRef = lateRef<WakeAdmission>('wakeAdmission');
  const runControlRef = lateRef<RunControl>('runControl');
  const runSettlementRef = lateRef<RunSettlement>('runSettlement');
  const turnSettlerRef = lateRef<TurnSettler>('turnSettler');
  const runFinishRef = lateRef<RunFinish>('runFinish');
  const inputDeliveryRef = lateRef<InputDelivery>('inputDelivery');
  const cardControllerRef = lateRef<CardController>('cardController');

  const isWorkerExecutionStopped = (id: string) =>
    workerExecutionStopped(context.store, id, runId => workerExecutionsRef.get().isStopped(runId));
  const canProceed = (id: string, run: RunRecord | undefined): run is RunRecord =>
    canProceedWithRun(run, () => isWorkerExecutionStopped(id), isBlockedByRootFinish);

  // Phase 2: scheduler line, leases, execution tracking, autosave, claims, and queued inputs.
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
  const repoRootLease = new RepoRootLease(context, {
    park: id => { line.park(id); },
    unpark: id => { line.unpark(id); },
    releaseSlot: () => line.releaseSlot(),
  });
  const autoResumeScheduler = new AutoResumeScheduler(context, {
    continueRun: (id, opts, defer) => host.continueRun(id, opts, defer),
    pump: () => line.pump(),
  }, liveness);
  const worktreeAutosave = new WorktreeAutosave(context, {
    holdForMaintenance: ids => claimsRef.get().holdForMaintenance(ids),
    reapTerminalScratch: id => runSettlementRef.get().reapTerminalScratch(id),
    releaseSlot: () => line.releaseSlot(),
    trackTurn: (id, task) => workerExecutionsRef.get().trackTurn(id, task),
  });
  const orphans = new TaskOrphans(context, {
    holds: (id, admitting) => workerExecutionsRef.get().has(id) || host.active.has(id) || line.hasStarting(id) || (!admitting && line.hasQueued(id)),
    reapTerminalScratch: id => runSettlementRef.get().reapTerminalScratch(id),
    settleOrphanedWorkerExecution: (id, opts) => host.settleOrphanedWorkerExecution(id, opts),
    executionProofDecided: id => host.finishNonWorkerExecution(id),
  });
  const workerExecutions = new TaskExecutions(context, orphans, {
    maintenance: id => claimsRef.get().blocksStart(id) || !!claimsRef.get().autosaveStartBlocker(id),
    settleOrphanedWorkerExecution: (id, opts) => host.settleOrphanedWorkerExecution(id, opts),
    reapTerminalScratch: id => runSettlementRef.get().reapTerminalScratch(id),
    queueWaitWake: id => wakeAdmissionRef.get().queueWaitWake(id),
    retryWaitAdmission: id => retries.retryWaitAdmission(id),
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
  const turnBookkeeper = new TurnBookkeeper(context, {
    isDisposedDelegatedRun: isDisposedDelegated,
    sessionSkills: id => { const state = host.active.get(id); return state ? runSkills.enabledSkills(state) : []; },
    reviveWorkflow: run => atTaskHead.reviveWorkflow(context, run),
    trackTurn: (id, task) => workerExecutions.trackTurn(id, task),
  }, memory);
  const retries = new WakeRetries(context, {
    owesWake: run => wakeAdmissionRef.get().owesWake(run),
    queueWaitWake: id => wakeAdmissionRef.get().queueWaitWake(id),
  }, memory, liveness);

  // Phase 3: waits, questions, cards, inbox claims, and completion gate.
  const waitEngine = new WaitEngine(context, {
    active: id => host.active.get(id),
    isActive: id => host.isActive(id),
    providerOwnsInboxInput: (id, inputId) => inboxClaimsRef.get().providerOwnsInboxInput(id, inputId),
    canProceedWithRun: canProceed,
    ciSupervisor: () => host.ciResources.supervisor,
    reconcileWorkerWaits: family => host.reconcileWorkerWaits(family),
    noticeParkedWorkers: id => workerQuestionsRef.get().noticeParkedWorkers(id),
    withdrawSquawkHumanWaits: id => humanWaitsRef.get().withdrawSquawkHumanWaits(id),
    subagentSessionLive: id => subagentWaitsRef.get().sessionLive(id),
    interruptSubagentWait: (id, waitId) => subagentWaitsRef.get().interrupt(id, waitId),
    countAutomaticWakes: id => wakeAdmissionRef.get().automaticWakes(id),
    wakeCapReached: (id, waits, state) => {
      wakeAdmissionRef.get().cancelAutomaticAtCap(id, waits);
      if (state) wakeAdmissionRef.get().reparkWithoutWaits(id, state);
      else wakeAdmissionRef.get().waitOnUserWithoutSession(id);
    },
    queueWaitWake: id => wakeAdmissionRef.get().queueWaitWake(id),
    retryWaitAdmission: id => retries.retryWaitAdmission(id),
    isParked: id => line.isParked(id),
    parkOnWaits: (id, state) => wakeAdmissionRef.get().parkOnWaits(id, state),
    abortRegistrations: id => waitRegistryRef.get().abortRegistrations(id),
    forgetWakes: id => {
      retries.forget(id);
      wakeAdmissionRef.get().resetWakeDelivery(id);
      line.removeWake(id, host.active.has(id));
      line.retireAdmission(id);
    },
    onPendingFinishMerged: id => {
      const active = host.active.get(id);
      if (active) {
        liveness.clear('idle-close', id);
        active.liveSession.session?.end();
        return;
      }
      void runSettlementRef.get().enforceRetention();
      runSettlementRef.get().reapTerminalScratch(id);
    },
  }, MAX_AUTO_CONTINUES);

  const humanWaits = new HumanWaits(context, {
    waitEngine,
    routeWorkerQuestion: id => workerQuestionsRef.get().routeWorkerQuestion(id),
  }, MAX_AUTO_CONTINUES);
  humanWaitsRef.set(humanWaits);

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

  const questionCallbacks = {
    routeWorkerQuestion: (id: string) => workerQuestionsRef.get().routeWorkerQuestion(id),
    retireQuestionNotice: (id: string, askSeq: number) => workerQuestionsRef.get().retireQuestionNotice(id, askSeq),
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
    providerOwnsInboxInput: (id, inputId) => inboxClaimsRef.get().providerOwnsInboxInput(id, inputId),
    reconcileWorkerWaits: id => host.reconcileWorkerWaits(id),
    openHumanAlias: (id, state, via, card) => humanWaits.openHumanAlias(id, state, via, card),
    prepareHumanAsk: state => humanWaits.prepareHumanAsk(state),
    markHumanWaitSurfaced: (id, wait, card) => humanWaits.markHumanWaitSurfaced(id, wait, card),
    withdrawSquawkHumanWaits: id => humanWaits.withdrawSquawkHumanWaits(id),
    withdrawQuestionWaits: (id, askSeq) => humanWaits.withdrawQuestionWaits(id, askSeq),
    deleteUnreadInput: (id, input) => { host.active.get(id)?.inputState.forgetUnreadInput(input); },
    updatePendingHumanAsk: (id, value) => { const state = host.active.get(id); if (state) transitionTurnBoundary(state, { kind: 'human-wait-opened', phase: 'refresh-question', session: state.liveSession.session, pending: value }); },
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
    ciSupervisor: () => host.ciResources.supervisor,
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

  const inboxClaims = new InboxClaims(context, {
    activeGet: id => host.active.get(id),
    executionBlockedByRootFinish: isBlockedByRootFinish,
    workerExecutionStopped: isWorkerExecutionStopped,
    reconcileWorkerWaits: () => host.reconcileWorkerWaits(),
    retireEmptyWake: id => wakeAdmissionRef.get().retireEmptyWake(id),
    deliverConversationInput: id => host.deliverConversationInput(id),
    settleIdleBoundary: (id, state, session) => inputDeliveryRef.get().settleIdleBoundary(id, state, session),
    releaseSlot: () => line.releaseSlot(),
  }, liveness);
  inboxClaimsRef.set(inboxClaims);

  const familyReconciler = new FamilyReconciler(context, {
    waitEngine,
    reapTerminalScratch: id => runSettlementRef.get().reapTerminalScratch(id),
    active: id => host.active.get(id),
    isActive: id => host.isActive(id),
    recoveringRun: run => recoveryRef.get().recoveringRun(run),
    cancel: id => host.cancel(id),
    retireSettledQuestions: id => workerQuestions.retireSettledQuestions(id),
    closeRoutedQuestions: id => workerQuestions.closeRoutedQuestions(id),
    reconcileWorkerWaits: id => host.reconcileWorkerWaits(id),
  });

  const completionGateHost: completionGateReads.CompletionGateHost = {
    active: host.active,
    pendingHumanAskSeq: pendingHumanAsk,
    isActive: id => host.isActive(id),
    holdsAgentWaits: id => humanWaits.holdsAgentWaits(id),
    waitingBeforeFinalWorkflowStep: waitingBeforeFinal,
    parentCompletionBlockers: id => completionGateReads.parentCompletionBlockers(context, completionGateHost, id),
    unansweredQuestions: id => workerQuestions.unansweredQuestions(id),
  };

  // Phase 4: turn nudges, continuation acceptance, run control, recovery, wake admission, and settlement.
  const turnNudges = new TurnNudges(context, humanWaits, line, completionGateHost, {
    active: host.active,
    workerExecutionStopped: isWorkerExecutionStopped,
    executionBlockedByRootFinish: isBlockedByRootFinish,
    countAutomaticWakes: id => wakeAdmissionRef.get().automaticWakes(id),
    hasQueuedAgentInputs: id => inputDeliveryRef.get().hasQueuedAgentInputs(id),
    submitAgentInput: (id, state, content) => inputDeliveryRef.get().submitAgentInput(id, state, content),
    resumeParkedRun: (id, state) => inputDeliveryRef.get().resumeParkedRun(id, state),
    chargeAutomaticWake: id => wakeAdmissionRef.get().chargeAutomaticWake(id),
    retryWaitAdmission: id => retries.retryWaitAdmission(id),
    armIdleTimer: (id, state) => turnSettlerRef.get().armIdleTimer(id, state),
    closeIdleSession: (id, state, event) => turnSettlerRef.get().closeIdleSession(id, state, event),
    abandonNudgeFlight: (state, session) => inputDeliveryRef.get().abandonNudgeFlight(state, session),
    openTurnEndHumanWait: (id, state, step, via, note) => turnSettlerRef.get().openTurnEndHumanWait(id, state, step, via, note),
    settledTurnOutcome,
    queueWaitWake: id => wakeAdmissionRef.get().queueWaitWake(id),
    acknowledgeSilentOpeningWake: (id, state, session) => inputDeliveryRef.get().acknowledgeSilentOpeningWake(id, state, session),
  }, MAX_AUTO_CONTINUES, COMPLETION_WILL_WAIT, host.noWaitNudgeReplyMs() ?? NO_WAIT_NUDGE_REPLY_MS, liveness);

  const continuationAcceptance = new ContinuationAcceptance(context, {
    isActive: id => host.isActive(id),
    ownedJob: run => atTaskHead.ownedJob(context, run),
    executionBlockedByRootFinish: isBlockedByRootFinish,
    finishWorkerExecution: id => workerExecutions.finishWorkerExecution(id),
    clearWakeBackoff: id => retries.clearWakeBackoff(id),
    dropActive: id => host.dropActive(id),
    pump: () => line.pump(),
    runContinuation: (...args) => host.runContinuation(...args),
    workerStep: (id, step) => launchContext.workerStep(context, id, step),
    isUntouchedCancelledRun: run => isUntouchedCancelledRun(run),
    isSyntheticContinuation: (run, step) => workflowPosition.isSyntheticContinuation(run, step),
  }, claims, line, workerExecutions, queuedInput, autoResumeScheduler, worktreeAutosave, workerQuestions, RESTART_CONTINUATION_PROMPT);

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

  const recovery = new RunRecovery(context, familyReconciler, workerQuestions, autoResumeScheduler, {
    waitEngine,
    workerScratchCleanup,
    humanWaits,
    inboxClaims,
    orphans,
    isActive: (...args) => host.isActive(...args),
    workerExecutionStopped: isWorkerExecutionStopped,
    cancel: (...args) => host.cancel(...args),
    continueRun: (...args) => host.continueRun(...args),
    reviveQueuedRun: (run, reason) => runControl.reviveQueuedRun(run, reason),
    requeueInterruptedRun: (...args) => runControl.requeueInterruptedRun(...args),
    checkpointRestartContext: (...args) => runControl.checkpointRestartContext(...args),
    deliverConversationInput: (...args) => host.deliverConversationInput(...args),
    answerRoutedQuestion: (...args) => inputDeliveryRef.get().answerRoutedQuestion(...args),
    queueWaitWake: (...args) => wakeAdmissionRef.get().queueWaitWake(...args),
    owesWake: (...args) => wakeAdmissionRef.get().owesWake(...args),
    settleOrphanedWorkerExecution: (...args) => host.settleOrphanedWorkerExecution(...args),
    settleRequestedRootFinish: (...args) => runFinishRef.get().settleRequestedRootFinish(...args),
    settleSuccess: (...args) => runSettlementRef.get().settleSuccess(...args),
    reconcileWorkerWaits: (...args) => host.reconcileWorkerWaits(...args),
    finishNonWorkerExecution: (...args) => host.finishNonWorkerExecution(...args),
    reconcileCards: family => cardControllerRef.get().reconcileAll(family),
    pump: (...args) => line.pump(...args),
    recover: (...args) => host.recover(...args),
  }, RESTART_CONTINUATION_PROMPT);
  recoveryRef.set(recovery);

  const wakeAdmission = new WakeAdmission(context, {
    waitEngine,
    active: host.active,
    retries,
    line,
    inboxClaims,
    workerQuestions,
    humanWaits,
    isActive: id => host.isActive(id),
    recoveringRun: run => recovery.recoveringRun(run),
    continueRun: (id, opts, defer) => host.continueRun(id, opts, defer),
    releaseSlot: () => line.releaseSlot(),
    parkForUser: (id, state, step) => turnSettlerRef.get().parkForUser(id, state, step),
    armIdleTimer: (id, state) => turnSettlerRef.get().armIdleTimer(id, state),
    flushAgentInputs: id => inputDeliveryRef.get().flushAgentInputs(id),
    answerRoutedQuestion: (id, flush) => inputDeliveryRef.get().answerRoutedQuestion(id, flush),
    retryWaitAdmission: id => retries.retryWaitAdmission(id),
    workerExecutionStopped: isWorkerExecutionStopped,
    executionBlockedByRootFinish: isBlockedByRootFinish,
  }, MAX_AUTO_CONTINUES, MAX_WAKE_DELIVERY_ATTEMPTS);
  wakeAdmissionRef.set(wakeAdmission);

  const runSettlement = new RunSettlement(context, humanWaits, workerQuestions, worktreeAutosave, line, autoResumeScheduler, workerExecutions, completionGateHost, {
    active: host.active,
    isSyntheticContinuation: (run, step) => workflowPosition.isSyntheticContinuation(run, step),
    generation: id => continuationAcceptance.generation(id),
    isActive: id => host.isActive(id),
    dropActive: id => host.dropActive(id),
    saveWorktree: (id, state, reason) => worktreeAutosave.saveWorktree(id, state, reason),
    deferParentCompletion: (id, humanFinish) => runFinishRef.get().deferParentCompletion(id, humanFinish),
    closingWakeDecision: (id, holds, cancelled, error) => wakeAdmission.closingWakeDecision(id, holds, cancelled, error),
    cleanCloseFailsDelivery: (id, state) => wakeAdmission.cleanCloseFailsDelivery(id, state),
    preserveRunAfterDisposal: (id, state) => preserveRunAfterDisposal(context.store, () => context.disposed(), id, state),
    isDisposedDelegatedRun: isDisposedDelegated,
    queueWaitWake: id => wakeAdmission.queueWaitWake(id),
    releaseSlot: () => line.releaseSlot(),
    workerScratchCleanup,
    hasClaim: id => claims.has(id),
    autosaveCleanupBlocker: id => worktreeAutosave.autosaveCleanupBlocker(id),
    claimWorktreeReclaim: id => host.claimWorktreeReclaim(id),
    forgetExecutionMemory: id => memory.forgetExecution(id),
    releaseRunMemory,
    demoteNativeCards: id => { demoteRecoveredNativeCards(context.store, waitEngine, id); },
  }, WAKE_SESSION_CLOSED_ERROR, WAKE_DELIVERY_CAP_NOTE);
  runSettlementRef.set(runSettlement);

  const turnSettler = new TurnSettler(context, {
    waitEngine,
    humanWaits,
    line,
    waitRegistry,
    workerQuestions,
    completionGateHost,
    subagentWaits,
    releaseSlot: () => line.releaseSlot(),
    completionGate: id => runFinishRef.get().completionGate(id),
    countAutomaticWakes: id => wakeAdmission.automaticWakes(id),
    workerExecutionStopped: isWorkerExecutionStopped,
    executionBlockedByRootFinish: isBlockedByRootFinish,
    submitAgentInput: (id, state, content) => inputDeliveryRef.get().submitAgentInput(id, state, content),
    flushAgentInputs: id => inputDeliveryRef.get().flushAgentInputs(id),
    hasQueuedAgentInputs: (id, except) => inputDeliveryRef.get().hasQueuedAgentInputs(id, except),
    armUnreadInputTimer: (id, state) => inputDeliveryRef.get().armUnreadInputTimer(id, state),
    armHeldHumanInputTimer: (id, state) => inputDeliveryRef.get().armHeldHumanInputTimer(id, state),
    parkOnWaits: (id, state, patch) => wakeAdmission.parkOnWaits(id, state, patch),
    queueWaitWake: id => wakeAdmission.queueWaitWake(id),
    leaveMonitoringPool: id => wakeAdmission.leaveMonitoringPool(id),
    chargeAutomaticWake: id => wakeAdmission.chargeAutomaticWake(id),
    canAutoContinue: (id, state) => turnNudges.canAutoContinue(id, state),
    sendTurnEndNudge: (id, state, step, text) => turnNudges.sendTurnEndNudge(id, state, step, text),
    awaitCompletionNudgeReply: (id, state, session) => turnNudges.awaitCompletionNudgeReply(id, state, session),
    armAutonomousNudgeBound: (id, state) => turnNudges.armAutonomousNudgeBound(id, state),
    noticeParkedWorker: id => workerQuestions.noticeParkedWorker(id),
    routeWorkerQuestion: id => workerQuestions.routeWorkerQuestion(id),
    settledTurnOutcome,
  }, IDLE_TIMEOUT_MS, MAX_AUTO_CONTINUES, COMPLETION_WILL_WAIT, SCHEDULE_WAKEUP_MAX_SECONDS, liveness, (id, state) => inputDeliveryRef.get().releaseNativeInputs(id, state));
  turnSettlerRef.set(turnSettler);

  // Phase 5: finish, input delivery, cards, session runtime, step loop, and tools host.
  const runFinish = new RunFinish(context, completionGateHost, runSettlement, turnSettler, turnNudges, line, {
    dropActive: id => host.dropActive(id),
    waitEngine,
    reconcileWorkerWaits: id => host.reconcileWorkerWaits(id),
    executionBlockedByRootFinish: isBlockedByRootFinish,
    hasUnansweredHumanAsk: unansweredHumanAsk,
    countAutomaticWakes: id => wakeAdmission.automaticWakes(id),
    cancelAutomaticAtCap: (id, waits) => wakeAdmission.cancelAutomaticAtCap(id, waits),
    retireEmptyWake: id => wakeAdmission.retireEmptyWake(id),
    retireQuestionNotice: (id, askSeq) => workerQuestions.retireQuestionNotice(id, askSeq),
    closeAsk: (id, close) => workerQuestions.closeAsk(id, close),
    closeCardsOnFinish: id => questionCards.closeCardsOnFinish(id),
  }, MAX_AUTO_CONTINUES);
  runFinishRef.set(runFinish);

  const inputReceiptHost: inputReceipts.InputReceiptsHost = {
    reconcileWorkerWaits: () => host.reconcileWorkerWaits(),
    openDeliveryScope: (id, state, session) => inputDeliveryRef.get().openDeliveryScope(id, state, session),
    flushAgentInputs: id => inputDeliveryRef.get().flushAgentInputs(id),
    isCurrentState: (id, state) => host.active.get(id) === state,
  };

  const inputDelivery = new InputDelivery(context, {
    active: host.active,
    line,
    workerExecutions,
    runSkills,
    attachments,
    humanWaits,
    workerQuestions,
    waitEngine,
    inputReceiptHost,
    isActive: id => host.isActive(id),
    canProceedWithRun: canProceed,
    workerExecutionStopped: isWorkerExecutionStopped,
    executionBlockedByRootFinish: isBlockedByRootFinish,
    hasUnansweredHumanAsk: unansweredHumanAsk,
    countAutomaticWakes: (id, budget) => wakeAdmission.automaticWakes(id, budget),
    answerQuestionCard: (...args) => questionCards.answerQuestionCard(...args),
    recoveringRun: id => recovery.recoveringRun(id),
    continueRun: (id, opts, defer) => host.continueRun(id, opts, defer),
    endParkHold: (id, state) => subagentWaits.endParkHold(id, state),
    parkForUser: (id, state, step) => turnSettler.parkForUser(id, state, step),
    settleTurn: (id, state, entry, turn) => turnSettler.settleTurn(id, state, entry, turn),
    boundaryTurn: (id, state, session, done) => turnSettler.boundaryTurn(id, state, session, done),
    canAutoContinue: (id, state) => turnNudges.canAutoContinue(id, state),
    armNoWaitNudgeReplyTimer: (id, state) => turnNudges.armNoWaitNudgeReplyTimer(id, state),
    awaitCompletionNudgeReply: (id, state, session, armTimer) => turnNudges.awaitCompletionNudgeReply(id, state, session, armTimer),
    acknowledgeNudge: (id, state, session) => turnNudges.acknowledgeNudge(id, state, session),
    queueWaitWake: id => wakeAdmission.queueWaitWake(id),
    owesWake: (run, budget) => wakeAdmission.owesWake(run, budget),
    owedWakeInputIds: run => wakeAdmission.owedWakeInputIds(run),
    pendingConversationWakes: (run, budget) => wakeAdmission.pendingConversationWakes(run, budget),
    routedAnswer: id => wakeAdmission.routedAnswer(id),
    spendWakeAdmission: (id, state, owed, turnRuns) => wakeAdmission.spendWakeAdmission(id, state, owed, turnRuns),
    cancelAutomaticAtCap: (id, waits) => wakeAdmission.cancelAutomaticAtCap(id, waits),
    restoreWorkerWaitInputs: id => wakeAdmission.restoreWorkerWaitInputs(id),
    reparkWithoutWaits: (id, state) => wakeAdmission.reparkWithoutWaits(id, state),
    holdPeerWakesAtCap: id => wakeAdmission.holdPeerWakesAtCap(id),
    reconcileWorkerWaits: () => host.reconcileWorkerWaits(),
    unreadInputGraceMs: () => host.unreadInputGraceMs(),
  }, MAX_AUTO_CONTINUES, liveness, memory);
  inputDeliveryRef.set(inputDelivery);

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
  const inputReceiptSteps: inputReceipts.InputReceiptSteps = {
    clearUnread: state => clearUnreadInputTimer(state),
    clearHeld: state => clearHeldHumanInputTimer(state),
    noteActivity: (id, state, event, emitting) => {
      turnNudges.noteNudgeActivity(id, state, emitting, event);
      turnNudges.noteNoWaitNudgeContent(id, state, emitting, event);
    },
    persistAttachment: (id, mediaType, data) => attachments.persistAttachment(id, mediaType, data),
    ready: (id, state, session) => inputDelivery.handleAgentInputReady(id, state, session),
    pid: (id, pid) => { replaceRunProcess(id, pid); workerExecutions.recordWorkerProcess(id, pid); },
    ui: (id, state, sink, event, emitting) => sessionEvents.handleRunnerUiEvent(context, sessionHelperHost, id, state, sink, event, emitting),
    flushDeferred: id => queuedInput.flushDeferred(id),
    recordProcess: (id, pid) => workerExecutions.recordWorkerProcess(id, pid),
  };
  const sessionLaunch: sessionEvents.SessionLaunchDeps = {
    facade: host,
    launchSettings,
    workerExecutions,
    inputReceiptHost,
    inputReceiptSteps,
    turnBookkeeper,
    turnSettler,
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
    runSettlement,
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
    runSettlement,
    sessionRuntime,
    completionGateHost,
    wakeAdmission,
    workerExecutions,
    questionCards,
    repoRootLease,
  });

  const squawkToolsHost: ToolHost = {
    store: context.store,
    dataDir: context.dataDir,
    disposed: () => context.disposed(),
    registerWait: (...args) => host.registerWait(...args),
    registerAsk: (...args) => waitRegistry.registerAsk(...args),
    cancelWait: (...args) => waitRegistry.cancelWait(...args),
    acceptDone: (...args) => host.acceptDone(...args),
    handleCardAction: (...args) => cardController.handleAction(...args),
    awaitToolService: (key, signal) => toolServicesSlot.awaitToolService(key, signal),
  };

  return {
    liveness,
    memory,
    memoryGuard,
    workerScratchCleanup,
    completionGateHost,
    launchSettings,
    retries,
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
    runSettlement,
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
