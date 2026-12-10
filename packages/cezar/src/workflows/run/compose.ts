import { WaitEngine } from './wait-engine.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { MemoryGuard } from './memory-guard.ts';
import type { RunMemory } from './run-memory.ts';
import { RunCancel } from './run-cancel.ts';
import { IDLE_TIMEOUT_MS, NO_WAIT_NUDGE_REPLY_MS, COMPLETION_WILL_WAIT, MAX_AUTO_CONTINUES, SCHEDULE_WAKEUP_MAX_SECONDS, MAX_WAKE_DELIVERY_ATTEMPTS, WAKE_DELIVERY_CAP_NOTE, WAKE_SESSION_CLOSED_ERROR, RESTART_CONTINUATION_PROMPT } from './constants.ts';
import { isSyntheticContinuation } from './workflow-position.ts';
import { repositoryRootLockDisabled } from './repo-root-lease.ts';
import { isUntouchedCancelledRun } from './run-guards.ts';
import { ContinuationSession } from './continuation-session.ts';
import { StepLoop as WorkflowStepLoop } from './step-loop.ts';
import { RunRecovery } from './run-recovery.ts';
import { TurnSettler } from './turn-settler.ts';
import { StepSession } from './step-session.ts';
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
import { RunStart } from './run-start.ts';
import { RunLine } from './run-line.ts';
import { WorktreeAutosave } from './worktree-autosave.ts';
import { RunSkills } from './run-skills.ts';
import { InboxClaims } from './inbox-claims.ts';
import { TaskExecutions } from './task-executions.ts';
import { TurnBookkeeper } from './turn-bookkeeping.ts';
import { PluginToolServicesSlot, provisionCiSession, type ToolHost, type CiSessionHost } from './squawk-tools.ts';
import { decoratePreviewSession, registerPreviewServer, stopPreviewServer } from '../../preview/run-tools.ts';
import { AttachmentWriter } from './attachment-writer.ts';
import { CardController } from './card-controller.ts';
import { QuestionCards } from './question-card-actions.ts';
import { isLiveNativeAsk, settleLinkedAskForBarrier } from './question-card-bridge.ts';
import { QueuedInput } from './queued-input.ts';
import { RepoRootLease } from './repo-root-lease.ts';
import { MaintenanceClaims } from './maintenance-claims.ts';
import { TaskOrphans } from './task-orphans.ts';
import type { StartRunInput } from './types.ts';
import type { ContinueRunOptions } from '../continuation-admission.ts';
import { type PrWaitEntry, type ProcessWaitEntry, type RequestWaitEntry, type TaskWaitEntry, type TimerWaitEntry, type WaitVia } from '@open-mercato/cezar-contract/waits';
import { type SquawkDoneAnswer, type SquawkDoneRequest, type SquawkWaitRequestInput } from '@open-mercato/cezar-contract/wait-tools';
import { type TurnEndOutcome } from '../turn-end.ts';
import { type ActiveRun } from '../active-run.ts';
import { isDisposedDelegatedRun, preserveRunAfterDisposal } from './run-guards.ts';
import { beginUsageInvocation, recordUsagePeaks } from './usage-accounting.ts';
import * as inputReceipts from './input-receipts.ts';
import { ContinuationAcceptance } from './continuation-acceptance.ts';
import { AutoResumeScheduler } from './auto-resume.ts';
import type { RunModuleContext } from './types.ts';
import * as launchContext from './launch-context.ts';
import { clearUnreadInputTimer, clearHeldHumanInputTimer } from './input-timers.ts';
import type { RunExitId, ExitCall } from '../../runs/run-exits.ts';
import { type PreviewHostLike } from '../../preview/registration.ts';
import type { CiResources } from '../../ci-wait/resource-pool.ts';
import type { CiWatchPort } from './wait-kind-registry.ts';
import type { SquawkToolHandlers } from '../../ci-wait/controller.ts';
import { type WorkerAccountBinding } from '../../core/execution-identity.ts';
import type { WorkerWorkspacePort } from './worker-workspace-port.ts';
import { replaceRunProcess } from '../../core/process-usage.ts';
import { TaskScratchCleanup } from '../../runs/scratch-cleanup.ts';

import { type PastedContent, type PersistedAttachment } from '../pasted-content.ts';
import type { ContentBlock } from '../../core/agent-runner.ts';
import * as queuedRevival from './queued-revival.ts';
import { type RunRecord, type StepState } from '../../runs/store.ts';
import type { RunWrites } from '../../runs/ports.ts';
import type { RunPatchInput } from '../../runs/ports.ts';
import { type WorkflowDef } from '../types.ts';

export interface RunModules {
  /** The one timer owner of every run's liveness bounds (hearsay-tools/squawk#3662). */
  liveness: LivenessTimers;
  /** Per-run memory that outlives an execution (ADR 0064). */
  memory: RunMemory;
  memoryGuard: MemoryGuard;
  workerScratchCleanup: TaskScratchCleanup;
  completionGateHost: completionGateReads.CompletionGateHost;
  inputReceiptSteps: inputReceipts.InputReceiptSteps;
  inputReceiptHost: inputReceipts.InputReceiptsHost;
  ciSessionHost: CiSessionHost;
  launchSettingsHost: launchContext.LaunchSettingsHost;
  retries: WakeRetries;
  queuedRevivalHost: queuedRevival.QueuedRevivalHost;
  line: RunLine;
  workerQuestions: WorkerQuestions;
  familyReconciler: FamilyReconciler;
  waitRegistry: WaitRegistry;
  waitEngine: WaitEngine;
  subagentWaits: SubagentWaits;
  humanWaits: HumanWaits;
  sessionHelperHost: sessionEvents.SessionHelperHost;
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
  stepSession: StepSession;
  autoResumeScheduler: AutoResumeScheduler;
  recovery: RunRecovery;
  wakeAdmission: WakeAdmission;
  continuationAcceptance: ContinuationAcceptance;
  runSettlement: RunSettlement;
  continuationSession: ContinuationSession;
  stepLoop: WorkflowStepLoop;
  runStart: RunStart;
  turnSettler: TurnSettler;
  runFinish: RunFinish;
  runCancel: RunCancel;
  inputDelivery: InputDelivery;
  cardController: CardController;
  questionCards: QuestionCards;
  squawkToolsHost: ToolHost;
}

export interface FacadeHost {
  cardForge?: import('../../core/card-kind-registry.ts').CardForgeServices | undefined;
  unreadInputGraceMs(): number;
  noWaitNudgeReplyMs(): number | undefined;
  /** Test seams for the subagent wait's grace and deadline (hearsay-tools/cezarion#2431). */
  subagentWaitMs(): { graceMs?: number | undefined; deadlineMs?: number | undefined };
  claimWorktreeReclaim(runId: string): ReturnType<MaintenanceClaims['claimWorktreeReclaim']>;
  pendingHumanAskSeq(runId: string): number | undefined;
  waitingBeforeFinalWorkflowStep(run: RunRecord): boolean;
  parentCompletionBlockers(runId: string): ReturnType<typeof completionGateReads.parentCompletionBlockers>;
  ciResources: CiResources;
  squawkToolHandlers(runId: string, generation: string): SquawkToolHandlers;
  launchSession?: launchContext.LaunchSessionAttachment | undefined;
  workerWorkspaces(): WorkerWorkspacePort | undefined;
  move(runId: string, exit: RunExitId, patch?: Omit<RunPatchInput, 'status'>, call?: ExitCall): RunRecord | undefined;
  isActive(runId: string): boolean;
  workerExecutionStopped(runId: string): boolean;
  resumableSessionId(runId: string, sessionStep: StepState | undefined): string | undefined;
  reviveQueuedRun(run: RunRecord, reason: string): Promise<void>;
  active: Map<string, ActiveRun>;
  autosaveCleanupBlocker(runId: string): string | undefined;
  cancel(runId: string): boolean;
  deliverConversationInput(runId: string): void;
  reconcileWorkerWaits(familyRootId?: string): void;
  canProceedWithRun(runId: string, run: RunRecord | undefined): run is RunRecord;
  ciSupervisor: CiWatchPort;
  executionBlockedByRootFinish(run: RunRecord): boolean;
  agentEnvForStep(runId: string, backend: string, options?: { recordedProfileId?: string | undefined; stepId?: string | undefined; phase?: 'step-open' | 'continue' }): Promise<{ env: Record<string, string>; profileId: string; accountBinding?: WorkerAccountBinding | undefined }>;
  cockpit?: { origin: string; projectId: string } | undefined;
  settledTurnOutcome(runId: string, entry: 'turn-end' | 'ack' | 'ready' | 'gate' | 'reply-timer', outcome: TurnEndOutcome): TurnEndOutcome | undefined;
  settleOrphanedWorkerExecution(runId: string, opts?: { admitting?: boolean; fresh?: boolean }): boolean;
  sendMessage(runId: string, content: PastedContent[], messageId?: string): boolean;
  canClaimInboxInput(runId: string, id: string): boolean;
  continueRun(runId: string, opts?: ContinueRunOptions, deferForCapacity?: boolean, conversation?: Parameters<RunWrites['commitWorkerContinuation']>[4]): { ok: boolean; error?: string };
  recover(familyRootId?: string): Promise<void>;
  dropActive(runId: string): void;
  finishNonWorkerExecution(runId: string): void;
  runContinuation(runId: string, stepId: string, sessionId: string | undefined, backend: string, prompt: string, images?: PastedContent[], persistedImages?: ContentBlock[], persistedAttachments?: PersistedAttachment[]): Promise<void>;
  startRun(workflow: WorkflowDef, input: StartRunInput, clientRequest?: { id: string; hash: string }): RunRecord;
  execute(runId: string, workflow: WorkflowDef, input: StartRunInput, startAt?: number): Promise<void>;
  historyDeletionPending(runId: string): boolean;
  hasUnansweredHumanAsk(runId: string): boolean;
  cancelAutoResume(runId: string): boolean;
  rootFinishRequested(runId: string): boolean;
  registerWait(runId: string, request: SquawkWaitRequestInput, via: WaitVia, generation: string, capabilitySignal?: AbortSignal): Promise<PrWaitEntry | TimerWaitEntry | TaskWaitEntry | RequestWaitEntry | ProcessWaitEntry | import('@open-mercato/cezar-contract/waits').PluginWaitEntry>;
  cancelWait(runId: string, waitId: string, generation: string): ReturnType<WaitRegistry['cancelWait']>;
  acceptDone(runId: string, generation: string, request: SquawkDoneRequest, signal?: AbortSignal): SquawkDoneAnswer;
  preview?: PreviewHostLike | undefined;
  squawkPort?: (() => number | undefined) | undefined;
}

/** Build modules in dependency order; callbacks read the facade at use time. */
export function composeRunModules(context: RunModuleContext, host: FacadeHost, memory: RunMemory): RunModules {
  const modules = {} as RunModules;
  modules.memory = memory;
  const releaseRunMemory = (id: string) => modules.memory.releaseIfEnded(id, () => context.store.getRun(id), () => host.isActive(id));
  modules.liveness = memory.liveness;
  modules.workerScratchCleanup = new TaskScratchCleanup(
    context.store,
    context.dataDir,
    id => host.isActive(id) || modules.workerExecutions.has(id) || modules.claims.has(id) || !!host.autosaveCleanupBlocker(id),
    dataDir => modules.worktreeAutosave.autosaveCleanupIds(dataDir),
  );
  modules.completionGateHost = {
    active: host.active,
    pendingHumanAskSeq: id => host.pendingHumanAskSeq(id),
    isActive: id => host.isActive(id),
    holdsAgentWaits: id => modules.humanWaits.holdsAgentWaits(id),
    waitingBeforeFinalWorkflowStep: run => host.waitingBeforeFinalWorkflowStep(run),
    parentCompletionBlockers: id => host.parentCompletionBlockers(id),
    unansweredQuestions: id => modules.workerQuestions.unansweredQuestions(id),
  };
  modules.inputReceiptSteps = {
    clearUnread: state => clearUnreadInputTimer(state), clearHeld: state => clearHeldHumanInputTimer(state),
    noteActivity: (id, state, event, emitting) => { modules.turnNudges.noteNudgeActivity(id, state, emitting, event); modules.turnNudges.noteNoWaitNudgeContent(id, state, emitting, event); },
    persistAttachment: (id, mediaType, data) => modules.attachments.persistAttachment(id, mediaType, data),
    ready: (id, state, session) => modules.inputDelivery.handleAgentInputReady(id, state, session),
    pid: (id, pid) => { replaceRunProcess(id, pid); modules.workerExecutions.recordWorkerProcess(id, pid); },
    ui: (id, state, sink, event, emitting) => sessionEvents.handleRunnerUiEvent(context, modules.sessionHelperHost, id, state, sink, event, emitting),
    flushDeferred: id => modules.queuedInput.flushDeferred(id), recordProcess: (id, pid) => modules.workerExecutions.recordWorkerProcess(id, pid),
  };
  modules.inputReceiptHost = {
    reconcileWorkerWaits: () => host.reconcileWorkerWaits(),
    openDeliveryScope: (id, state, session) => modules.inputDelivery.openDeliveryScope(id, state, session),
    flushAgentInputs: id => modules.inputDelivery.flushAgentInputs(id),
    isCurrentState: (id, state) => host.active.get(id) === state,
  };
  modules.ciSessionHost = {
    active: host.active, ciResources: () => host.ciResources, squawkToolHandlers: (...args) => host.squawkToolHandlers(...args),
    decorateSession: (session, runId) => decoratePreviewSession(session, context.store, context.dataDir, runId, host.preview, host.cockpit?.origin),
  };
  modules.launchSettingsHost = {
    active: host.active, setCockpit: address => { host.cockpit = address; },
    launchSession: () => host.launchSession, setLaunchSession: attachment => { host.launchSession = attachment; },
    historyDeletionPending: id => host.historyDeletionPending(id),
  };

  function sessionEventHost(): import('./session-events.ts').SessionEventHost {
    return {
      disposedSessionEvent: (...args) => sessionEvents.disposedSessionEvent(context, modules.sessionHelperHost, ...args),
      handleReceiptEvent: (...args) => inputReceipts.handleReceiptEvent(context, modules.inputReceiptHost, modules.inputReceiptSteps, ...args),
      recordSessionFault: (...args) => sessionEvents.recordSessionFault(context, modules.sessionHelperHost, ...args),
      markTurnBoundary: (...args) => sessionEvents.markTurnBoundary(context, modules.sessionHelperHost, ...args),
      trackTurnEnd: (...args) => modules.turnBookkeeper.trackTurnEnd(...args),
      endTurn: (...args) => modules.turnSettler.endTurn(...args),
    };
  }

  function launchPreambleHost(): import('./session-events.ts').LaunchPreambleHost {
    return {
      launchParts: (runId, env, runner, cleanup) => launchContext.launchParts(context, modules.launchSettingsHost, host.cockpit, runId, env, runner, cleanup),
      provisionCiSession: (...args) => provisionCiSession(context, modules.ciSessionHost, ...args),
      launchStale: (...args) => sessionEvents.launchStale(context, modules.sessionHelperHost, ...args),
    };
  }

  modules.memoryGuard = new MemoryGuard(context, { active: host.active }, modules.memory);
  modules.retries = new WakeRetries(context, {
    owesWake: run => modules.wakeAdmission.owesWake(run), queueWaitWake: id => modules.wakeAdmission.queueWaitWake(id),
    retryWaitAdmission: id => modules.retries.retryWaitAdmission(id),
  }, modules.memory, modules.liveness);
  modules.queuedRevivalHost = {
    move: (id, exit, patch) => host.move(id, exit, patch), isActive: id => host.isActive(id),
    workerExecutionStopped: id => host.workerExecutionStopped(id), ownedJob: run => modules.runStart.ownedJob(run),
    resumableSessionId: (id, step) => host.resumableSessionId(id, step), workerStep: (id, step) => launchContext.workerStep(context, id, step),
    toQueuedMessage: (id, content) => modules.queuedInput.toQueuedMessage(id, content), hydrateQueuedInput: (id, input) => modules.queuedInput.hydrateQueuedInput(id, input),
    enqueueJob: (id, job) => modules.line.enqueueJob(id, job), enqueueContinuation: (id, continuation) => modules.line.enqueueContinuation(id, continuation),
    isSyntheticContinuation: (run, step) => isSyntheticContinuation(run, step), restartContinuationPrompt: RESTART_CONTINUATION_PROMPT,
    reviveQueuedRun: (run, reason) => host.reviveQueuedRun(run, reason), reviveWorkflow: run => queuedRevival.reviveWorkflow(context, modules.queuedRevivalHost, run),
    checkpointRestartContext: (run, step) => queuedRevival.checkpointRestartContext(context, modules.queuedRevivalHost, run, step),
  };
  modules.line = new RunLine(modules.memory, context, {
    activeSize: () => host.active.size, activeHas: id => host.active.has(id),
    withExecutionAccount: run => modules.wakeAdmission.withExecutionAccount(run),
    maintenance: id => modules.claims.blocksStart(id) || !!modules.claims.autosaveStartBlocker(id),
    admitted: id => modules.workerExecutions.admitted(id), workerExecutionStopped: id => host.workerExecutionStopped(id),
    recovering: () => modules.recovery.recovering, recoveringRun: run => modules.recovery.recoveringRun(run),
    reconcileAutoResumes: () => modules.autoResumeScheduler.reconcileAutoResumes(), cancel: id => host.cancel(id),
    move: (id, patch) => host.move(id, 'fail-start', patch), beginWorkerExecution: id => modules.workerExecutions.beginWorkerExecution(id),
    admitQueuedWaitWake: id => modules.wakeAdmission.admitQueuedWaitWake(id),
    launchQueuedRun: (id, job, continuation) => modules.runStart.launchQueuedRun(id, job, continuation),
    reviveQueuedRun: (run, reason) => host.reviveQueuedRun(run, reason), pump: () => modules.line.pump(),
    busySlots: () => modules.line.busySlots(),
  });
  modules.workerQuestions = new WorkerQuestions(context, {
    get waitEngine() { return modules.waitEngine; },
    active: id => host.active.get(id), deliverConversationInput: id => host.deliverConversationInput(id),
    chargeAutomaticWake: id => modules.wakeAdmission.chargeAutomaticWake(id), countAutomaticWakes: id => modules.wakeAdmission.automaticWakes(id),
    hasQueuedAgentInputs: id => modules.inputDelivery.hasQueuedAgentInputs(id),
    providerOwnsInboxInput: (id, inputId) => modules.inboxClaims.providerOwnsInboxInput(id, inputId), reconcileWorkerWaits: id => host.reconcileWorkerWaits(id),
    openHumanAlias: (id, state, via, card) => modules.humanWaits.openHumanAlias(id, state, via, card), prepareHumanAsk: state => modules.humanWaits.prepareHumanAsk(state),
    markHumanWaitSurfaced: (id, wait, card) => modules.humanWaits.markHumanWaitSurfaced(id, wait, card), withdrawSquawkHumanWaits: id => modules.humanWaits.withdrawSquawkHumanWaits(id),
    withdrawQuestionWaits: (id, askSeq) => modules.humanWaits.withdrawQuestionWaits(id, askSeq),
    routeWorkerQuestion: id => modules.workerQuestions.routeWorkerQuestion(id), noticeParkedWorker: id => modules.workerQuestions.noticeParkedWorker(id),
    retireUnreadParentQuestion: (id, request) => modules.workerQuestions.retireUnreadParentQuestion(id, request),
    deleteUnreadInput: (id, input) => { host.active.get(id)?.inputState.forgetUnreadInput(input); },
    updatePendingHumanAsk: (id, value) => { const state = host.active.get(id); if (state) transitionTurnBoundary(state, { kind: 'human-wait-opened', phase: 'refresh-question', session: state.liveSession.session, pending: value }); },
  }, MAX_AUTO_CONTINUES, modules.memory);
  modules.familyReconciler = new FamilyReconciler(context, {
    get waitEngine() { return modules.waitEngine; },
    reapTerminalScratch: id => modules.runSettlement.reapTerminalScratch(id),
    active: id => host.active.get(id), isActive: id => host.isActive(id), recoveringRun: run => modules.recovery.recoveringRun(run),
    cancel: id => host.cancel(id),
    retireSettledQuestions: id => modules.workerQuestions.retireSettledQuestions(id), closeRoutedQuestions: id => modules.workerQuestions.closeRoutedQuestions(id),
    reconcileWorkerWaits: id => host.reconcileWorkerWaits(id),
  });
  modules.waitEngine = new WaitEngine(context, {
    active: id => host.active.get(id), isActive: id => host.isActive(id),
    providerOwnsInboxInput: (id, inputId) => modules.inboxClaims.providerOwnsInboxInput(id, inputId),
    canProceedWithRun: (id, run) => host.canProceedWithRun(id, run), ciSupervisor: () => host.ciSupervisor,
    reconcileWorkerWaits: family => host.reconcileWorkerWaits(family),
    noticeParkedWorkers: id => modules.workerQuestions.noticeParkedWorkers(id),
    withdrawSquawkHumanWaits: id => modules.humanWaits.withdrawSquawkHumanWaits(id),
    subagentSessionLive: id => modules.subagentWaits.sessionLive(id),
    interruptSubagentWait: (id, waitId) => modules.subagentWaits.interrupt(id, waitId),
    countAutomaticWakes: id => modules.wakeAdmission.automaticWakes(id),
    wakeCapReached: (id, waits, state) => {
      modules.wakeAdmission.cancelAutomaticAtCap(id, waits);
      if (state) modules.wakeAdmission.reparkWithoutWaits(id, state);
      else modules.wakeAdmission.waitOnUserWithoutSession(id);
    },
    queueWaitWake: id => modules.wakeAdmission.queueWaitWake(id), retryWaitAdmission: id => modules.retries.retryWaitAdmission(id),
    isParked: id => modules.line.isParked(id),
    parkOnWaits: (id, state) => modules.wakeAdmission.parkOnWaits(id, state),
    abortRegistrations: id => modules.waitRegistry.abortRegistrations(id),
    forgetWakes: id => {
      modules.retries.forget(id);
      modules.wakeAdmission.resetWakeDelivery(id);
      modules.line.removeWake(id, host.active.has(id));
      modules.line.retireAdmission(id);
    },
    onPendingFinishMerged: id => {
      const active = host.active.get(id);
      if (active) {
        modules.liveness.clear('idle-close', id);
        active.liveSession.session?.end();
        return;
      }
      void modules.runSettlement.enforceRetention();
      modules.runSettlement.reapTerminalScratch(id);
    },
  }, MAX_AUTO_CONTINUES);
  modules.waitRegistry = new WaitRegistry(context, {
    waitEngine: modules.waitEngine,
    active: id => host.active.get(id), workerExecutionStopped: id => host.workerExecutionStopped(id),
    executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run), ciSupervisor: () => host.ciSupervisor,
    countAutomaticWakes: id => modules.wakeAdmission.automaticWakes(id),
    reconcileWorkerWaits: family => host.reconcileWorkerWaits(family),
    openAskCard: (id, ask, state) => {
      const opened = modules.questionCards.openAskCard(id, ask, state);
      modules.humanWaits.withdrawSquawkHumanWaits(id);
      return opened;
    },
    withdrawQuestion: (id, waitOrCardId) => modules.questionCards.withdrawQuestion(id, waitOrCardId),
  }, MAX_AUTO_CONTINUES);
  modules.questionCards = new QuestionCards(context, {
    get waitEngine() { return modules.waitEngine; },
    routeWorkerQuestion: id => modules.workerQuestions.routeWorkerQuestion(id),
    retireQuestionNotice: (id, askSeq) => modules.workerQuestions.retireQuestionNotice(id, askSeq),
    resetBudgetForHumanAnswer: id => modules.wakeAdmission.resetBudgetForHumanAnswer(id),
  });
  modules.subagentWaits = new SubagentWaits(context, {
    waitEngine: modules.waitEngine,
    active: host.active, isParked: id => modules.line.isParked(id), isAdmitted: id => modules.line.isAdmitted(id),
    releaseHeldPark: (id, state) => { modules.wakeAdmission.leaveMonitoringPool(id); modules.turnSettler.armIdleTimer(id, state); },
  }, host.subagentWaitMs().graceMs, host.subagentWaitMs().deadlineMs, modules.liveness);
  modules.humanWaits = new HumanWaits(context, { waitEngine: modules.waitEngine, routeWorkerQuestion: id => modules.workerQuestions.routeWorkerQuestion(id) }, MAX_AUTO_CONTINUES);
  modules.sessionHelperHost = {
    active: host.active, line: modules.line, humanWaits: modules.humanWaits, inputReceiptHost: modules.inputReceiptHost,
    move: (...args) => host.move(...args),
    workerExecutionStopped: id => host.workerExecutionStopped(id),
    executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run),
    agentEnvForStep: (...args) => host.agentEnvForStep(...args),
    sessionContextFor: (...args) => launchContext.sessionContextFor(context, ...args),
    flushAgentInputs: id => modules.inputDelivery.flushAgentInputs(id),
    resumeParkedRun: (...args) => modules.inputDelivery.resumeParkedRun(...args),
    noteNoWaitNudgeContent: (...args) => modules.turnNudges.noteNoWaitNudgeContent(...args),
    noteNudgeActivity: (id, state, emitting, event) => modules.turnNudges.noteNudgeActivity(id, state, emitting, event),
    parkedOnWorkers: id => modules.wakeAdmission.parkedOnWorkers(id),
    trackSubagentEvent: (id, state, event) => modules.subagentWaits.trackEvent(id, state, event),
    supersedeOnRunnerResume: id => modules.subagentWaits.supersedeOnRunnerResume(id),
    releaseSlot: () => modules.line.releaseSlot(),
    routeWorkerQuestion: id => modules.workerQuestions.routeWorkerQuestion(id),
    holdNativeAsk: (id, state) => modules.turnSettler.holdNativeAsk(id, state),
    endParkHold: (id, state) => modules.subagentWaits.endParkHold(id, state),
  };
  modules.turnNudges = new TurnNudges(context, modules.humanWaits, modules.line, modules.completionGateHost, {
    active: host.active, move: (id, exit, patch) => host.move(id, exit, patch),
    workerExecutionStopped: id => host.workerExecutionStopped(id), executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run),
    countAutomaticWakes: id => modules.wakeAdmission.automaticWakes(id), hasQueuedAgentInputs: id => modules.inputDelivery.hasQueuedAgentInputs(id),
    submitAgentInput: (id, state, content) => modules.inputDelivery.submitAgentInput(id, state, content), resumeParkedRun: (id, state) => modules.inputDelivery.resumeParkedRun(id, state),
    chargeAutomaticWake: id => modules.wakeAdmission.chargeAutomaticWake(id), retryWaitAdmission: id => modules.retries.retryWaitAdmission(id), armIdleTimer: (id, state) => modules.turnSettler.armIdleTimer(id, state),
    closeIdleSession: (id, state, event) => modules.turnSettler.closeIdleSession(id, state, event),
    abandonNudgeFlight: (state, session) => modules.inputDelivery.abandonNudgeFlight(state, session),
    openTurnEndHumanWait: (id, state, step, via, note) => modules.turnSettler.openTurnEndHumanWait(id, state, step, via, note),
    settledTurnOutcome: (id, entry, outcome) => host.settledTurnOutcome(id, entry, outcome), queueWaitWake: id => modules.wakeAdmission.queueWaitWake(id),
    acknowledgeSilentOpeningWake: (id, state, session) => modules.inputDelivery.acknowledgeSilentOpeningWake(id, state, session),
  }, MAX_AUTO_CONTINUES, COMPLETION_WILL_WAIT, host.noWaitNudgeReplyMs() ?? NO_WAIT_NUDGE_REPLY_MS, modules.liveness);
  modules.worktreeAutosave = new WorktreeAutosave(context,
    { holdForMaintenance: ids => modules.claims.holdForMaintenance(ids),
      reapTerminalScratch: id => modules.runSettlement.reapTerminalScratch(id), releaseSlot: () => modules.line.releaseSlot(),
      saveWorktree: (id, state, reason) => modules.worktreeAutosave.saveWorktree(id, state, reason),
      trackTurn: (id, task) => modules.workerExecutions.trackTurn(id, task) },
  );
  modules.orphans = new TaskOrphans(context,
    { holds: (id, admitting) => modules.workerExecutions.has(id) || host.active.has(id) || modules.line.hasStarting(id) || (!admitting && modules.line.hasQueued(id)),
      reapTerminalScratch: id => modules.runSettlement.reapTerminalScratch(id),
      settleOrphanedWorkerExecution: (id, opts) => host.settleOrphanedWorkerExecution(id, opts),
      executionProofDecided: id => host.finishNonWorkerExecution(id) },
  );
  modules.workerExecutions = new TaskExecutions(context, modules.orphans,
    { maintenance: id => modules.claims.blocksStart(id) || !!modules.claims.autosaveStartBlocker(id),
      settleOrphanedWorkerExecution: (id, opts) => host.settleOrphanedWorkerExecution(id, opts),
      reapTerminalScratch: id => modules.runSettlement.reapTerminalScratch(id), queueWaitWake: id => modules.wakeAdmission.queueWaitWake(id),
      retryWaitAdmission: id => modules.retries.retryWaitAdmission(id), releaseSlot: () => modules.line.releaseSlot(),
      releaseRunMemory, workerWorkspaces: () => host.workerWorkspaces() },
    modules.memory,
  );
  modules.toolServicesSlot = new PluginToolServicesSlot(context,
    () => !!host.cockpit,
  );
  modules.claims = new MaintenanceClaims(context,
    { isActive: id => host.isActive(id), autosaveCleanupBlocker: id => host.autosaveCleanupBlocker(id),
      hasExecution: id => modules.workerExecutions.has(id), scheduleScratchCleanup: id => modules.workerScratchCleanup.schedule(id),
      holdForMaintenance: ids => modules.claims.holdForMaintenance(ids),
      onMaintenanceReleased: id => modules.cardController.onMaintenanceReleased(id) },
  );
  modules.attachments = new AttachmentWriter(context,
    { persistAttachment: (id, mediaType, data, prefix) => modules.attachments.persistAttachment(id, mediaType, data, prefix) },
    modules.memory,
  );
  modules.queuedInput = new QueuedInput(context,
    { hasJob: id => modules.line.hasJob(id), hasContinuation: id => modules.line.hasContinuation(id), job: id => modules.line.job(id),
      canProceedWithRun: (id, run): run is RunRecord => host.canProceedWithRun(id, run),
      activeGet: id => host.active.get(id), startingHas: id => modules.line.hasStarting(id),
      persistPastedAttachments: (id, content) => modules.attachments.persistPastedAttachments(id, content),
      toQueuedMessage: (id, content) => modules.queuedInput.toQueuedMessage(id, content),
      sendMessage: (id, content, messageId) => host.sendMessage(id, content, messageId) },
    modules.memory,
  );
  modules.inboxClaims = new InboxClaims(context,
    { activeGet: id => host.active.get(id),
      executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run),
      workerExecutionStopped: id => host.workerExecutionStopped(id),
      reconcileWorkerWaits: () => host.reconcileWorkerWaits(), retireEmptyWake: id => modules.wakeAdmission.retireEmptyWake(id),
      deliverConversationInput: id => host.deliverConversationInput(id),
      settleIdleBoundary: (id, state, session) => modules.inputDelivery.settleIdleBoundary(id, state, session),
      releaseSlot: () => modules.line.releaseSlot(), providerOwnsInboxInput: (id, inputId) => modules.inboxClaims.providerOwnsInboxInput(id, inputId),
      canClaimInboxInput: (id, inputId) => host.canClaimInboxInput(id, inputId),
      armInboxClaimExpiry: id => modules.inboxClaims.armInboxClaimExpiry(id) },
    modules.liveness,
  );
  modules.repoRootLease = new RepoRootLease(context,
    { park: id => { modules.line.park(id); }, unpark: id => { modules.line.unpark(id); },
      releaseSlot: () => modules.line.releaseSlot() },
  );
  modules.turnBookkeeper = new TurnBookkeeper(context,
    { isDisposedDelegatedRun: id => isDisposedDelegatedRun(context.store, () => context.disposed(), id), sessionSkills: id => { const state = host.active.get(id); return state ? modules.runSkills.enabledSkills(state) : []; },
      reviveWorkflow: run => queuedRevival.reviveWorkflow(context, modules.queuedRevivalHost, run), trackTurn: (id, task) => modules.workerExecutions.trackTurn(id, task) },
    modules.memory,
  );
  modules.runSkills = new RunSkills(context);
  modules.stepSession = new StepSession(context, {
    workerExecutionStopped: id => host.workerExecutionStopped(id),
    executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run),
    trackWorkerSessionResult: (...args) => modules.workerExecutions.trackWorkerSessionResult(...args),
    workerStep: (...args) => launchContext.workerStep(context, ...args),
    beginUsageInvocation: (...args) => beginUsageInvocation(context.store, ...args),
    recordUsagePeaks: id => recordUsagePeaks(context.store, { isDisposedDelegatedRun: id => isDisposedDelegatedRun(context.store, () => context.disposed(), id) }, id),
  }, sessionEventHost(), launchPreambleHost(), modules.sessionHelperHost, modules.line,
  modules.runSkills, modules.humanWaits, modules.inputReceiptHost, modules.inputReceiptSteps);
  modules.autoResumeScheduler = new AutoResumeScheduler(context,
    { move: (id, exit, patch, call) => host.move(id, exit, patch, call),
      continueRun: (id, opts, defer) => host.continueRun(id, opts, defer), pump: () => modules.line.pump() },
    modules.liveness,
  );
  modules.recovery = new RunRecovery(context, modules.familyReconciler,
    modules.workerQuestions, modules.autoResumeScheduler, {
      waitEngine: modules.waitEngine, workerScratchCleanup: modules.workerScratchCleanup, humanWaits: modules.humanWaits,
      inboxClaims: modules.inboxClaims, orphans: modules.orphans,
      isActive: (...args) => host.isActive(...args),
      workerExecutionStopped: (...args) => host.workerExecutionStopped(...args),
      move: (...args) => host.move(...args),
      cancel: (...args) => host.cancel(...args),
      continueRun: (...args) => host.continueRun(...args),
      reviveQueuedRun: (...args) => host.reviveQueuedRun(...args),
      requeueInterruptedRun: (...args) => queuedRevival.requeueInterruptedRun(context, modules.queuedRevivalHost, ...args),
      checkpointRestartContext: (...args) => queuedRevival.checkpointRestartContext(context, modules.queuedRevivalHost, ...args),
      deliverConversationInput: (...args) => host.deliverConversationInput(...args),
      answerRoutedQuestion: (...args) => modules.inputDelivery.answerRoutedQuestion(...args),
      queueWaitWake: (...args) => modules.wakeAdmission.queueWaitWake(...args),
      owesWake: (...args) => modules.wakeAdmission.owesWake(...args),
      settleOrphanedWorkerExecution: (...args) => host.settleOrphanedWorkerExecution(...args),
      settleRequestedRootFinish: (...args) => modules.runFinish.settleRequestedRootFinish(...args),
      settleSuccess: (...args) => modules.runSettlement.settleSuccess(...args),
      reconcileWorkerWaits: (...args) => host.reconcileWorkerWaits(...args),
      finishNonWorkerExecution: (...args) => host.finishNonWorkerExecution(...args),
      reconcileCards: (family) => modules.cardController.reconcileAll(family),
      pump: (...args) => modules.line.pump(...args),
      recover: (...args) => host.recover(...args),
    }, RESTART_CONTINUATION_PROMPT);
  modules.wakeAdmission = new WakeAdmission(context, {
    waitEngine: modules.waitEngine,
    active: host.active, retries: modules.retries, line: modules.line,
    inboxClaims: modules.inboxClaims, workerQuestions: modules.workerQuestions, humanWaits: modules.humanWaits,
    isActive: id => host.isActive(id), move: (...args) => host.move(...args),
    recoveringRun: run => modules.recovery.recoveringRun(run),
    continueRun: (id, opts, defer) => host.continueRun(id, opts, defer),
    releaseSlot: () => modules.line.releaseSlot(),
    parkForUser: (id, state, step) => modules.turnSettler.parkForUser(id, state, step), armIdleTimer: (id, state) => modules.turnSettler.armIdleTimer(id, state),
    flushAgentInputs: id => modules.inputDelivery.flushAgentInputs(id), answerRoutedQuestion: (id, flush) => modules.inputDelivery.answerRoutedQuestion(id, flush),
    queueWaitWake: id => modules.wakeAdmission.queueWaitWake(id), retryWaitAdmission: id => modules.retries.retryWaitAdmission(id),
    countAutomaticWakes: (id, budget) => modules.wakeAdmission.automaticWakes(id, budget),
    workerExecutionStopped: id => host.workerExecutionStopped(id), executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run),
  }, MAX_AUTO_CONTINUES, MAX_WAKE_DELIVERY_ATTEMPTS);
  modules.continuationAcceptance = new ContinuationAcceptance(context, {
    isActive: id => host.isActive(id), move: (id, exit, patch) => host.move(id, exit, patch),
    ownedJob: run => modules.runStart.ownedJob(run), executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run),
    finishWorkerExecution: id => modules.workerExecutions.finishWorkerExecution(id), clearWakeBackoff: id => modules.retries.clearWakeBackoff(id),
    dropActive: id => host.dropActive(id), pump: () => modules.line.pump(),
    runContinuation: (...args) => host.runContinuation(...args), workerStep: (id, step) => launchContext.workerStep(context, id, step),
    isUntouchedCancelledRun: run => isUntouchedCancelledRun(run),
    isSyntheticContinuation: (run, step) => isSyntheticContinuation(run, step),
  }, modules.claims, modules.line, modules.workerExecutions, modules.queuedInput, modules.autoResumeScheduler,
  modules.worktreeAutosave, modules.workerQuestions, RESTART_CONTINUATION_PROMPT);
  modules.runSettlement = new RunSettlement(context, modules.humanWaits, modules.workerQuestions,
    modules.worktreeAutosave, modules.line, modules.autoResumeScheduler, modules.workerExecutions,
    modules.completionGateHost, {
      active: host.active, isSyntheticContinuation: (run, step) => isSyntheticContinuation(run, step),
      generation: id => modules.continuationAcceptance.generation(id), isActive: id => host.isActive(id),
      move: (id, exit, patch, call) => host.move(id, exit, patch, call), dropActive: id => host.dropActive(id),
      saveWorktree: (id, state, reason) => modules.worktreeAutosave.saveWorktree(id, state, reason),
      settleSuccess: (id, durable, keep, humanFinish) => modules.runSettlement.settleSuccess(id, durable, keep, humanFinish),
      deferParentCompletion: (id, humanFinish) => modules.runFinish.deferParentCompletion(id, humanFinish),
      closingWakeDecision: (id, holds, cancelled, error) => modules.wakeAdmission.closingWakeDecision(id, holds, cancelled, error),
      cleanCloseFailsDelivery: (id, state) => modules.wakeAdmission.cleanCloseFailsDelivery(id, state), preserveRunAfterDisposal: (id, state) => preserveRunAfterDisposal(context.store, () => context.disposed(), id, state),
      isDisposedDelegatedRun: id => isDisposedDelegatedRun(context.store, () => context.disposed(), id), queueWaitWake: id => modules.wakeAdmission.queueWaitWake(id),
      releaseSlot: () => modules.line.releaseSlot(),
      workerScratchCleanup: modules.workerScratchCleanup, hasClaim: id => modules.claims.has(id),
      autosaveCleanupBlocker: id => host.autosaveCleanupBlocker(id),
      claimWorktreeReclaim: id => host.claimWorktreeReclaim(id), preview: host.preview,
      forgetExecutionMemory: id => modules.memory.forgetExecution(id), releaseRunMemory,
    }, WAKE_SESSION_CLOSED_ERROR, WAKE_DELIVERY_CAP_NOTE);
  modules.continuationSession = new ContinuationSession(context, {
    move: (...args) => host.move(...args), dropActive: id => host.dropActive(id),
    isSyntheticContinuation: (run, step) => isSyntheticContinuation(run, step),
    beginUsageInvocation: (...args) => beginUsageInvocation(context.store, ...args),
    trackWorkerSessionResult: (...args) => modules.workerExecutions.trackWorkerSessionResult(...args),
    recordUsagePeaks: id => recordUsagePeaks(context.store, { isDisposedDelegatedRun: id => isDisposedDelegatedRun(context.store, () => context.disposed(), id) }, id),
    saveWorktree: (...args) => modules.worktreeAutosave.saveWorktree(...args), pump: () => modules.line.pump(),
    makeUiSink: (...args) => sessionEvents.makeUiSink(context, modules.sessionHelperHost, ...args),
    repositoryRootLockDisabled: () => repositoryRootLockDisabled(),
    prepareWorktree: (...args) => modules.stepLoop.prepareWorktree(...args),
    workerStep: (...args) => launchContext.workerStep(context, ...args),
    latchAgentInputError: (...args) => modules.inputDelivery.latchAgentInputError(...args),
    reconcileWorkerWaits: () => host.reconcileWorkerWaits(), workerWorkspaces: () => host.workerWorkspaces(),
    holdContinuationForRootFinish: (...args) => modules.runFinish.holdContinuationForRootFinish(...args),
    prepareOpeningWake: (...args) => modules.inputDelivery.prepareOpeningWake(...args),
    acknowledgeOpeningWake: (...args) => modules.inputDelivery.acknowledgeOpeningWake(...args),
    recordOpeningWakeTurn: (...args) => modules.inputDelivery.recordOpeningWakeTurn(...args),
    clearOpeningWake: state => modules.inputDelivery.clearOpeningWake(state),
    failedWakeDelivery: (id, error) => modules.wakeAdmission.failedWakeDelivery(id, error),
    waitOnUserWithoutSession: id => modules.wakeAdmission.waitOnUserWithoutSession(id),
  }, modules.line, modules.sessionHelperHost, modules.repoRootLease, modules.worktreeAutosave, modules.runSkills,
  sessionEventHost(), launchPreambleHost(), modules.inputReceiptHost, modules.inputReceiptSteps,
  modules.humanWaits, modules.queuedInput, modules.workerQuestions, modules.runSettlement);
  modules.stepLoop = new WorkflowStepLoop(context, {
    waitEngine: modules.waitEngine,
    active: host.active, move: (id, exit, patch, call) => host.move(id, exit, patch, call), dropActive: id => host.dropActive(id),
    closingWakeDecision: (id, holds, cancelled, error) => modules.wakeAdmission.closingWakeDecision(id, holds, cancelled, error),
    cleanCloseFailsDelivery: (id, state) => modules.wakeAdmission.cleanCloseFailsDelivery(id, state),
    workerExecutionStopped: id => host.workerExecutionStopped(id), workerWorkspaces: () => host.workerWorkspaces(),
    executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run),
    closeQuestionsOnStepTimeout: id => modules.questionCards.closeQuestionsOnStepTimeout(id),
  }, modules.line, modules.worktreeAutosave, modules.humanWaits, modules.runSettlement, modules.stepSession,
  modules.completionGateHost, WAKE_SESSION_CLOSED_ERROR);
  modules.runStart = new RunStart(context, {
    active: host.active, startRun: (...args) => host.startRun(...args),
    execute: (...args) => host.execute(...args), runContinuation: (...args) => host.runContinuation(...args),
    move: (...args) => host.move(...args), dropActive: id => host.dropActive(id),
    historyDeletionPending: id => host.historyDeletionPending(id),
  }, modules.line, modules.attachments, modules.turnBookkeeper, modules.queuedInput, modules.continuationAcceptance, modules.workerExecutions);
  modules.turnSettler = new TurnSettler(context, {
    waitEngine: modules.waitEngine,
    humanWaits: modules.humanWaits, line: modules.line, waitRegistry: modules.waitRegistry,
    workerQuestions: modules.workerQuestions, completionGateHost: modules.completionGateHost, subagentWaits: modules.subagentWaits,
    move: (...args) => host.move(...args), releaseSlot: () => modules.line.releaseSlot(), completionGate: id => modules.runFinish.completionGate(id),
    countAutomaticWakes: id => modules.wakeAdmission.automaticWakes(id),
    workerExecutionStopped: id => host.workerExecutionStopped(id), executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run),
    submitAgentInput: (id, state, content) => modules.inputDelivery.submitAgentInput(id, state, content), flushAgentInputs: id => modules.inputDelivery.flushAgentInputs(id),
    hasQueuedAgentInputs: (id, except) => modules.inputDelivery.hasQueuedAgentInputs(id, except), armUnreadInputTimer: (id, state) => modules.inputDelivery.armUnreadInputTimer(id, state),
    armHeldHumanInputTimer: (id, state) => modules.inputDelivery.armHeldHumanInputTimer(id, state), parkOnWaits: (id, state, patch) => modules.wakeAdmission.parkOnWaits(id, state, patch),
    queueWaitWake: id => modules.wakeAdmission.queueWaitWake(id), leaveMonitoringPool: id => modules.wakeAdmission.leaveMonitoringPool(id), chargeAutomaticWake: id => modules.wakeAdmission.chargeAutomaticWake(id),
    canAutoContinue: (id, state) => modules.turnNudges.canAutoContinue(id, state),
    sendTurnEndNudge: (id, state, step, text) => modules.turnNudges.sendTurnEndNudge(id, state, step, text),
    awaitCompletionNudgeReply: (id, state, session) => modules.turnNudges.awaitCompletionNudgeReply(id, state, session),
    armAutonomousNudgeBound: (id, state) => modules.turnNudges.armAutonomousNudgeBound(id, state),
    noticeParkedWorker: id => modules.workerQuestions.noticeParkedWorker(id), routeWorkerQuestion: id => modules.workerQuestions.routeWorkerQuestion(id),
    settledTurnOutcome: (id, entry, outcome) => host.settledTurnOutcome(id, entry, outcome),
  }, IDLE_TIMEOUT_MS, MAX_AUTO_CONTINUES, COMPLETION_WILL_WAIT, SCHEDULE_WAKEUP_MAX_SECONDS, modules.liveness, (id, state) => modules.inputDelivery.releaseNativeInputs(id, state));
  modules.runFinish = new RunFinish(context, modules.completionGateHost, modules.runSettlement, modules.turnSettler, modules.turnNudges, modules.line, {
    move: (...args) => host.move(...args), dropActive: id => host.dropActive(id),
    get waitEngine() { return modules.waitEngine; }, reconcileWorkerWaits: id => host.reconcileWorkerWaits(id),
    executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run), hasUnansweredHumanAsk: id => host.hasUnansweredHumanAsk(id),
    countAutomaticWakes: id => modules.wakeAdmission.automaticWakes(id),
    cancelAutomaticAtCap: (id, waits) => modules.wakeAdmission.cancelAutomaticAtCap(id, waits),
    retireEmptyWake: id => modules.wakeAdmission.retireEmptyWake(id),
    retireQuestionNotice: (id, askSeq) => modules.workerQuestions.retireQuestionNotice(id, askSeq),
    closeAsk: (id, close) => modules.workerQuestions.closeAsk(id, close),
    closeCardsOnFinish: id => modules.questionCards.closeCardsOnFinish(id),
  }, MAX_AUTO_CONTINUES);
  modules.runCancel = new RunCancel(context, modules.line, modules.workerExecutions, modules.waitEngine, modules.turnNudges, {
    active: host.active, cancel: id => host.cancel(id), isActive: id => host.isActive(id),
    cancelAutoResume: id => host.cancelAutoResume(id), rootFinishRequested: id => host.rootFinishRequested(id),
    waitEngine: modules.waitEngine, historyDeletionPending: id => host.historyDeletionPending(id),
    move: (id, exit, patch) => host.move(id, exit, patch),
  });
  modules.inputDelivery = new InputDelivery(context, {
    active: host.active, line: modules.line, workerExecutions: modules.workerExecutions, runSkills: modules.runSkills,
    attachments: modules.attachments, humanWaits: modules.humanWaits, workerQuestions: modules.workerQuestions,
    waitEngine: modules.waitEngine, inputReceiptHost: modules.inputReceiptHost,
    isActive: id => host.isActive(id), move: (id, exit, patch) => host.move(id, exit, patch),
    canProceedWithRun: (id, run) => host.canProceedWithRun(id, run),
    workerExecutionStopped: id => host.workerExecutionStopped(id), executionBlockedByRootFinish: run => host.executionBlockedByRootFinish(run),
    hasUnansweredHumanAsk: id => host.hasUnansweredHumanAsk(id), countAutomaticWakes: (id, budget) => modules.wakeAdmission.automaticWakes(id, budget),
    answerQuestionCard: (...args) => modules.questionCards.answerQuestionCard(...args),
    recoveringRun: id => modules.recovery.recoveringRun(id), continueRun: (id, opts, defer) => host.continueRun(id, opts, defer),
    endParkHold: (id, state) => modules.subagentWaits.endParkHold(id, state),
    parkForUser: (id, state, step) => modules.turnSettler.parkForUser(id, state, step), settleTurn: (id, state, entry, turn) => modules.turnSettler.settleTurn(id, state, entry, turn),
    boundaryTurn: (id, state, session, done) => modules.turnSettler.boundaryTurn(id, state, session, done),
    canAutoContinue: (id, state) => modules.turnNudges.canAutoContinue(id, state), armNoWaitNudgeReplyTimer: (id, state) => modules.turnNudges.armNoWaitNudgeReplyTimer(id, state),
    awaitCompletionNudgeReply: (id, state, session, armTimer) => modules.turnNudges.awaitCompletionNudgeReply(id, state, session, armTimer),
    acknowledgeNudge: (id, state, session) => modules.turnNudges.acknowledgeNudge(id, state, session),
    queueWaitWake: id => modules.wakeAdmission.queueWaitWake(id), owesWake: (run, budget) => modules.wakeAdmission.owesWake(run, budget),
    owedWakeInputIds: run => modules.wakeAdmission.owedWakeInputIds(run),
    pendingConversationWakes: (run, budget) => modules.wakeAdmission.pendingConversationWakes(run, budget), routedAnswer: id => modules.wakeAdmission.routedAnswer(id),
    spendWakeAdmission: (id, state, owed, turnRuns) => modules.wakeAdmission.spendWakeAdmission(id, state, owed, turnRuns), cancelAutomaticAtCap: (id, waits) => modules.wakeAdmission.cancelAutomaticAtCap(id, waits),
    restoreWorkerWaitInputs: id => modules.wakeAdmission.restoreWorkerWaitInputs(id),
    reparkWithoutWaits: (id, state) => modules.wakeAdmission.reparkWithoutWaits(id, state), holdPeerWakesAtCap: id => modules.wakeAdmission.holdPeerWakesAtCap(id),
    reconcileWorkerWaits: () => host.reconcileWorkerWaits(), unreadInputGraceMs: () => host.unreadInputGraceMs(),
    submitAgentInput: (id, state, content, inputs, budget) => modules.inputDelivery.submitAgentInput(id, state, content, inputs, budget),
  }, MAX_AUTO_CONTINUES, modules.liveness, modules.memory);
  modules.cardController = new CardController(context, modules.memory, {
    active: host.active,
    waitEngine: modules.waitEngine,
    forge: host.cardForge,
    createTask: (input, opts) => modules.runStart.createTaskFromCard(input, opts),
    deliverConversationInput: id => host.deliverConversationInput(id),
    continueRun: (id, opts, defer) => host.continueRun(id, opts, defer),
    routeWorkerQuestion: id => modules.workerQuestions.routeWorkerQuestion(id),
    retireQuestionNotice: (id, askSeq) => modules.workerQuestions.retireQuestionNotice(id, askSeq),
    resetBudgetForHumanAnswer: id => modules.wakeAdmission.resetBudgetForHumanAnswer(id),
    answerPendingQuestion: (taskId, opts) => modules.inputDelivery.answerPendingQuestion(taskId, opts),
    isLiveNativeAsk: (runId, askSeq) => isLiveNativeAsk(context.store, host.active, runId, askSeq),
    settleLinkedAskForBarrier: (runId, askSeq, answerText, actor) =>
      settleLinkedAskForBarrier(
        {
          store: context.store,
          active: host.active,
          closeAsk: (id, close) => modules.workerQuestions.closeAsk(id, close),
          retireQuestionNotice: (id, seq) => modules.workerQuestions.retireQuestionNotice(id, seq),
        },
        runId,
        askSeq,
        answerText,
        actor,
      ),
  });
  modules.squawkToolsHost = { store: context.store,
    registerWait: (...args) => host.registerWait(...args), registerAsk: (...args) => modules.waitRegistry.registerAsk(...args),
    cancelWait: (...args) => host.cancelWait(...args), acceptDone: (...args) => host.acceptDone(...args),
    handleCardAction: (...args) => modules.cardController.handleAction(...args),
    registerPreviewServer: (...args) => registerPreviewServer(context.store, host.preview, host.squawkPort, () => context.disposed(), ...args), stopPreviewServer: (...args) => stopPreviewServer(context.store, host.preview, host.squawkPort, () => context.disposed(), ...args),
    awaitToolService: (key, signal) => modules.toolServicesSlot.awaitToolService(key, signal) };
  return modules;
}
