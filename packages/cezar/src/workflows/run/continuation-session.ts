import { cleanupTaskWorktreeSkills } from '../../worktree-skill-cleanup.ts';
import { waitPolicyForWait } from './wait-kinds.ts';
import { runDataDir } from '../../legacy-runs.ts';
import { fallbackProjectWriteError } from '../../project-paths.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import { continuationNextStep, waitingWorkflowStepIndex, ciWorkflowResumeStepIndex } from './workflow-position.ts';
import type { QueuedInput } from './queued-input.ts';
import type { WorkerQuestions } from './worker-questions.ts';
import { join } from 'node:path';
import type { ContentBlock, SkillTrigger } from '../../core/agent-runner.ts';
import { inputDeliveryOf } from '../../core/agent-runner-values.ts';
import { portableRunnerSkillPath, resolveRunnerSkill } from '../../core/runner-skill-reference.ts';
import { startManagedSession } from '../../core/managed-session.ts';
import { pastedAttachmentsText, type PastedContent, type PersistedAttachment } from '../pasted-content.ts';
import type { AutosaveReason } from '../../autosave-commit.ts';
import { continuationOpening } from './opening.ts';
import { createSessionEventHandler, launchPreamble, type SessionEventHandler } from './session-events.ts';
import { composeSystemPrompt, leadingSlashSkillName } from './prompts.ts';
import { continuationRunner } from './launch-settings.ts';
import { preserveRunAfterDisposal } from './run-guards.ts';
import { stepScope } from './steps.ts';
import { clearIdleTimer } from './input-timers.ts';
import * as inputReceipts from './input-receipts.ts';
import type { HumanWaits } from './human-waits.ts';
import type { RunSettlement } from './run-settlement.ts';
import type { SessionTurn, ContinuationSessionLaunch, ContinuationClose, LaunchCiTools } from './types.ts';
import type { ResolvedLaunchParts } from '../../core/launch-registry.ts';
import type { AgentRunner, AgentSession } from '../../core/agent-runner.ts';
import type { WorkerStepIdentity } from '../../core/execution-identity.ts';
import { seedHandoffFile } from '../../handoff.ts';
import { atContinue } from './launch-read-resolver.ts';
import type { CezConfig } from '../../config.ts';
import type { ActiveRun } from '../active-run.ts';
import { openWaits } from '../waits.ts';
import type { RunOutcome } from '../../runs/outcome-commit.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';
import { toolGrantLists } from '../types.ts';
import { continuationModel, continuationEffort } from './launch-settings.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { retireStaleAnswerContinuation } from './pending-question-answer.ts';
import { clearAutosaveTimer } from './input-timers.ts';
import { REPOSITORY_ROOT_LOCK_DISABLED_NOTE } from './run-workspace.ts';
import type { RepoRootLease } from './repo-root-lease.ts';
import type { WorktreeAutosave } from './worktree-autosave.ts';
import type { RunSkills } from './run-skills.ts';
import * as sessionEvents from './session-events.ts';
import type { PendingContinuation, ContinuationOpening, OpeningAnswer, ContinuationSettings, ContinuationSkills } from './types.ts';
import { existsSync } from 'node:fs';
import type { RunRecord, StepState } from '../../runs/store.ts';
import { rematerializeReclaimedWorktreeResult } from '../../runs/retention.ts';
import { isOwnedWorkspaceRemoved, verifyOwnedWorkspace } from '../../workspaces/workspace.ts';
import { ownedContinuationWorkspace } from './run-workspace.ts';
import type { WorkerWorkspacePort } from './worker-workspace-port.ts';
import type { RunExitId, RunPatch } from '../../runs/run-exits.ts';
import type { RunLine } from './run-line.ts';
import type { PreparedOpeningWake } from './input-delivery.ts';
import { WAKE_DELIVERY_CAP_NOTE } from './constants.ts';
import type { RunModuleContext, WorkerDelegationRecord } from './types.ts';

export interface ContinuationSessionHost {
  move(runId: string, exit: RunExitId, patch?: RunPatch): void;
  dropActive(runId: string): void;
  repositoryRootLockDisabled(): boolean;
  beginUsageInvocation(runId: string, state: ActiveRun, stepId: string): void;
  trackWorkerSessionResult(runId: string, session: AgentSession): Promise<void>;
  recordUsagePeaks(runId: string): void;
  saveWorktree(runId: string, state: ActiveRun, reason: AutosaveReason): Promise<void>;
  pump(): Promise<void>;
  isSyntheticContinuation(run: RunRecord, step: StepState): boolean;
  makeUiSink(runId: string, stepId: string): UiEventSink;
  prepareWorktree(runId: string, state: ActiveRun, config: CezConfig['worktreeSetup'], emit: (event: { type: string; [key: string]: unknown }) => void, reason: 'rematerialized' | 'resume'): Promise<string | undefined>;
  workerStep(runId: string, stepId: string | undefined): WorkerStepIdentity | undefined;
  latchAgentInputError(runId: string, state: ActiveRun, session: AgentSession, message: string): void;
  reconcileWorkerWaits(): void;
  workerWorkspaces(): WorkerWorkspacePort | undefined;
  holdContinuationForRootFinish(runId: string, item: PendingContinuation, state?: ActiveRun): boolean;
  prepareOpeningWake(runId: string, state: ActiveRun, checkpoint: RunRecord['continuationMessage'], prompt: string): PreparedOpeningWake;
  acknowledgeOpeningWake(runId: string, state: ActiveRun, session: AgentSession): boolean;
  recordOpeningWakeTurn(runId: string, state: ActiveRun, session: AgentSession): void;
  clearOpeningWake(state: ActiveRun): void;
  failedWakeDelivery(runId: string, error: string): 'park' | 'settle' | 'capped';
  waitOnUserWithoutSession(runId: string): void;
}

/** Owns the Continue workspace and launch session. */
export class ContinuationSession {
  constructor(
    private readonly context: RunModuleContext,
    private readonly host: ContinuationSessionHost,
    private readonly line: RunLine,
    private readonly sharedHost: sessionEvents.SessionHelperHost,
    private readonly repoRootLease: RepoRootLease,
    private readonly autosave: WorktreeAutosave,
    private readonly runSkills: RunSkills,
    private readonly sessionEventHost: sessionEvents.SessionEventHost,
    private readonly launchPreambleHost: sessionEvents.LaunchPreambleHost,
    private readonly inputReceiptHost: inputReceipts.InputReceiptsHost,
    private readonly inputReceiptSteps: inputReceipts.InputReceiptSteps,
    private readonly humanWaits: HumanWaits,
    private readonly queuedInput: QueuedInput,
    private readonly workerQuestions: WorkerQuestions,
    private readonly runSettlement: RunSettlement,
  ) {}

  /** Where a Continue runs: an owned worker's verified workspace, or the task's worktree, which
   *  retention may have reclaimed (#483), else the repository root. Returns undefined after an
   *  unavailable owned workspace failed the run. */
  private fallbackPathOf(record: RunRecord | undefined): string | undefined {
    if (!record) return undefined;
    if (record.worktreePath) return record.worktreePath;
    if (record.delegation?.role === 'worker') return record.delegation.workspace.path;
    return record.workspace?.kind === 'owned' ? record.workspace.path : undefined;
  }

  async continuationWorkspace(
    runId: string,
    stepId: string,
    record: RunRecord | undefined,
  ): Promise<{ cwd: string; rematerialized: boolean } | undefined> {
    const path = this.fallbackPathOf(record);
    const refusal = path && fallbackProjectWriteError(path);
    if (refusal) { this.failWorkspace(runId, stepId, refusal); return undefined; }
    if (record?.delegation?.role === 'worker') {
      const cwd = await this.ownedContinuationWorkspace(runId, stepId, record, record.delegation);
      return cwd === undefined ? undefined : { cwd, rematerialized: false };
    }
    return this.plainContinuationWorkspace(runId, stepId, record);
  }

  private async plainContinuationWorkspace(
    runId: string,
    stepId: string,
    record: RunRecord | undefined,
  ): Promise<{ cwd: string; rematerialized: boolean } | undefined> {
    // Retention (#483) rebuilt a reclaimed directory: a bare checkout that needs setup again (#917).
    const remat = await rematerializeReclaimedWorktreeResult(this.context.repoRoot, this.context.store, runId);
    const current = this.context.store.getRun(runId) ?? record;
    if (current?.workspace?.kind === 'owned' && current.workspace.baselineSha !== undefined) {
      const cwd = await this.verifiedPlainContinuationWorkspace(runId, stepId, current, remat.error);
      return cwd === undefined ? undefined : { cwd, rematerialized: remat.rematerialized };
    }
    const cwd = current?.worktreePath && existsSync(current.worktreePath) ? current.worktreePath : this.context.repoRoot;
    return { cwd, rematerialized: remat.rematerialized };
  }

  /** A receipted plain task's owned workspace for Continue, verified via `verifyOwnedWorkspace`.
   *  Fails closed on a tampered, symlinked, missing, or removing workspace rather than falling back to `repoRoot`. */
  private async verifiedPlainContinuationWorkspace(
    runId: string,
    stepId: string,
    record: RunRecord,
    rematerializeError?: string,
  ): Promise<string | undefined> {
    try {
      if (record.workspaceRemoval) throw new Error('Workspace removal has begun');
      if (!record.worktreePath && !record.branch && await isOwnedWorkspaceRemoved(this.context.repoRoot, record)) {
        this.failWorkspace(runId, stepId, "the task's worktree was removed; Continue is not possible");
        return undefined;
      }
      if (rematerializeError !== undefined) throw new Error(rematerializeError);
      const verified = await verifyOwnedWorkspace(this.context.repoRoot, record);
      if (record.worktreeReclaimedAt) {
        this.context.store.updateRun(runId, { worktreeReclaimedAt: undefined });
      }
      return verified.path;
    } catch (error) {
      const message = `owned workspace unavailable: ${error instanceof Error ? error.message : String(error)}`;
      this.failWorkspace(runId, stepId, message);
      return undefined;
    }
  }

  /** An owned worker's workspace for a Continue, verified with its parent's context. Returns
   *  undefined after it failed the run: owned workers never adopt or recreate an unverified resource. */
  private async ownedContinuationWorkspace(
    runId: string,
    stepId: string,
    record: RunRecord,
    delegation: WorkerDelegationRecord,
  ): Promise<string | undefined> {
    try {
      return await ownedContinuationWorkspace(this.context.store, this.context.repoRoot, this.context.dataDir, record, delegation, this.host.workerWorkspaces());
    } catch (error) {
      const message = `owned workspace unavailable: ${error instanceof Error ? error.message : String(error)}`;
      this.failWorkspace(runId, stepId, message);
      return undefined;
    }
  }

  private failWorkspace(runId: string, stepId: string, message: string): void {
    const finishedAt = new Date().toISOString();
    this.context.store.updateStep(runId, stepId, { status: 'failed', error: message, finishedAt });
    this.host.move(runId, 'fail-start', { error: message, finishedAt });
    this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', message });
    this.line.unmarkStarting(runId);
    this.host.dropActive(runId);
  }

  /** A Stop that arrived while the Continue resolved its workspace cancels the run before it
   *  becomes active. */
  settleStoppedContinuation(runId: string): boolean {
    if (!this.context.store.getRun(runId)?.stopping) return false;
    this.host.move(runId, 'cancel');
    this.line.unmarkStarting(runId);
    this.host.dropActive(runId);
    return true;
  }

  /** The repository-root lease of a Continue that runs in the repository root. Returns undefined
   *  when no lease is needed, so that path does not yield, else whether the lease was granted. */
  private continuationRepoRootLease(runId: string, state: ActiveRun): Promise<boolean> | undefined {
    if (state.liveSession.cwd !== this.context.repoRoot || state.liveSession.sharesDirectory) return undefined;
    if (this.host.repositoryRootLockDisabled()) {
      this.context.store.eventLog.appendEvent(runId, {
        type: 'note',
        message: REPOSITORY_ROOT_LOCK_DISABLED_NOTE,
      });
      return undefined;
    }
    this.context.store.eventLog.appendEvent(runId, {
      type: 'note',
      message: 'waiting for exclusive access to the repository working tree',
    });
    return this.acquireContinuationRepoRoot(runId, state);
  }

  /** Wait for the repository-root lease; a Stop during the wait cancels the run. */
  private async acquireContinuationRepoRoot(runId: string, state: ActiveRun): Promise<boolean> {
    if (await this.repoRootLease.acquireRepoRoot(runId, state)) return true;
    this.host.move(runId, 'cancel');
    this.host.dropActive(runId);
    return false;
  }

  /** Arm autosave, seed the handoff file, and run worktree setup. Returns setup's note for the
   *  opening message. */
  private async prepareContinuationWorktree(
    runId: string,
    state: ActiveRun,
    record: RunRecord | undefined,
    rematerialized: boolean,
  ): Promise<string | undefined> {
    this.autosave.armAutosave(runId, state);
    if (record) seedHandoffFile(this.context.dataDir, record); // idempotent — normally already there
    // Worktree setup (#917) for a directory retention rebuilt, or one a restart interrupted.
    return this.host.prepareWorktree(
      runId,
      state,
      atContinue.worktreeSetup(await atContinue.config(this.context.repoRoot, this.context.home)),
      (event) => this.context.store.eventLog.appendEvent(runId, event),
      rematerialized ? 'rematerialized' : 'resume',
    );
  }

  /** Mark the run and the Continue's step as running, then open the step. */
  private startContinuationStep(
    runId: string,
    stepId: string,
    record: RunRecord | undefined,
    sessionId: string | undefined,
    backend: string,
  ): void {
    this.host.move(runId, 'start', {
      error: undefined,
      finishedAt: undefined,
      currentStepId: stepId,
    });
    this.context.store.updateStep(runId, stepId, {
      status: 'running',
      iterations: 1,
      startedAt: new Date().toISOString(),
      sessionId,
      backend,
    });
    this.context.store.eventLog.appendEvent(runId, { type: 'step-start', stepId, name: 'Continue', kind: 'agent', iteration: 1 });
  }

  /** The human ask a human Continue answers, and the human waits that answer settles. */
  private openingAnswer(runId: string, state: ActiveRun, opening: ContinuationOpening): OpeningAnswer {
    const askSeq = opening.checkpoint?.origin === 'human' ? pendingHumanAskSeq(this.context.store.transcriptFacts, runId) : undefined;
    state.inputState.answerOpeningAsk(askSeq);
    // The human waits this answer answers; one the opening turn opens is its next question.
    const waits = askSeq === undefined ? []
      : openWaits(this.context.store.getRun(runId) ?? {}).filter(wait => waitPolicyForWait(wait).userAnswers).map(wait => wait.id);
    // The opening input closes the ask at turn end; a restart replays it as the closer.
    const inputId = askSeq === undefined ? undefined : opening.checkpoint?.agentInputId ?? opening.checkpoint?.id;
    return { askSeq, waits, ...(opening.answerSource ? { answerSource: opening.answerSource } : {}), ...(inputId === undefined ? {} : { inputId }) };
  }

  /**
   * A completed turn acknowledges the opening payload. Until then a restart
   * must replay it, including a crash after startSession but before delivery.
   * Returns false when the opening input's checkpoint failed, and the turn end stops there.
   */
  private acknowledgeOpeningTurn(runId: string, state: ActiveRun, answer: OpeningAnswer): boolean {
    if (state.liveSession.cancelled) return true;
    const session = state.liveSession.session?.open ? state.liveSession.session : undefined;
    if (session && state.inputState.openingWake) {
      return this.host.acknowledgeOpeningWake(runId, state, session);
    }
    const opening = session ? state.inputState.openingAgentInputId : undefined;
    const askSeq = session ? answer.askSeq : undefined;
    // One commit (hearsay-tools/cezarion#1805): a store reopened after a crash never reads the
    // opening input handled while the question it answers is still open.
    const outcomes: RunOutcome[] = [
      ...(opening ? [{ kind: 'opening-handled' as const, inputId: opening, at: new Date().toISOString() }] : []),
      ...(askSeq !== undefined ? [{ kind: 'answered' as const, waitIds: answer.waits, askSeq }] : []),
    ];
    // Only the opening input's checkpoint stops the turn end; the rest is best effort, as before.
    try { this.context.store.commitOutcome(runId, outcomes, { patch: { continuationMessage: undefined } }, { bestEffort: !opening }); }
    catch (error) { this.host.latchAgentInputError(runId, state, session!, `agent input delivery checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); return false; }
    if (opening) { state.inputState.selectOpeningInput(undefined); this.host.reconcileWorkerWaits(); }
    if (askSeq !== undefined) {
      this.workerQuestions.closeAsk(runId, { type: 'human-input-delivered', askSeq, source: answer.answerSource, closingInputId: answer.inputId });
      answer.askSeq = undefined;
      state.inputState.clearOpeningAnswer();
    }
    return true;
  }

  /**
   * What a Continue runs with. Backend + model come off the record: the run's current backend by
   * default, or the follow-up override that `continueRun` persisted before scheduling (#401).
   * Returns undefined after a pre-spawn gate failed the turn.
   */
  private async continuationLaunchSettings(
    runId: string,
    stepId: string,
    state: ActiveRun,
    record: RunRecord | undefined,
    sessionId: string | undefined,
    backend: string,
    sink: UiEventSink,
  ): Promise<ContinuationSettings | undefined> {
    // Resuming reattaches to a session that lives inside ONE account's config dir, so the
    // continuation must run under the account that created it — not whatever the project has
    // been switched to since. The owning step is the one carrying this session id.
    const owningStep = atContinue.owningStep(record, sessionId);
    // Which step this Continue continues does not depend on whether it resumes that step's
    // session: a fresh session after a backend switch or an unreported native id continues the
    // same step (hearsay-tools/cezarion#2991). An owned worker's turn runs under the identity
    // pinned for that step (#452).
    const toolsStep = atContinue.definitionStep(this.context.store, record, atContinue.continuedSessionId(record, stepId, sessionId));
    const stepIdentity = this.host.workerStep(runId, atContinue.definitionId(toolsStep));
    // The continued step also names the session's tools: resolve `allowedTools`/`bashAllowlist`
    // from the persisted `workflowDef` exactly as the first spawn did (`runAgentStep`).
    // Rebuilding with the bare DEFAULT_ALLOWED_TOOLS silently revoked every per-step grant
    // (MCP servers, subagents) on Continue, restart recovery and the usage-limit auto-resume
    // — and dropping `bashAllowlist` WIDENED Bash from an allowlist to unrestricted
    // (`AgentRunSpec.toolGrant`, #430). Record steps share ids with `workflowDef.steps`;
    // a synthetic `continue-N` that owns its session resolves to the step it recorded at
    // admission (`continuesStepId`), and one saved without it to the definition's last agent
    // step. A legacy record without `workflowDef` (#367), or a session no step owns, keeps
    // today's defaults.
    const toolGrant = atContinue.toolGrant(stepIdentity, toolsStep, backend);
    const model = await continuationModel(this.context.store, this.context.repoRoot, runId, state, record, toolsStep, stepIdentity, backend, this.context.home);
    if (typeof model === 'string') { this.failContinuationBeforeSpawn(runId, stepId, sink, model); return undefined; }
    const effort = continuationEffort(this.context.repoRoot, record, toolsStep, stepIdentity, this.context.home);
    if (typeof effort === 'string') { this.failContinuationBeforeSpawn(runId, stepId, sink, effort); return undefined; }
    // The temp-directory preflight (#785) rides along with the account resolution: a resumed
    // turn hits the same broken `/tmp` a fresh one would, and an agent whose shell silently
    // returns nothing is worse than a turn that refuses to start and says why. So does an account
    // that would open another folder than the one its session lives in (#1283).
    const profile = await sessionEvents.stepProfileFor(this.context, this.sharedHost, runId, backend, {
      recordedProfileId: atContinue.recordedProfile(owningStep),
      phase: 'continue',
      stepId: atContinue.definitionId(toolsStep),
    });
    if (typeof profile === 'string') { this.failContinuationBeforeSpawn(runId, stepId, sink, profile); return undefined; }
    return {
      owningStep, toolsStep, toolGrant, backendModel: model.backendModel, effort: effort.effort, profile,
      extraSystemPrompt: atContinue.extraSystemPrompt(record),
    };
  }

  /** Settle this turn as a failure before anything is spawned — the shape every
   *  pre-spawn gate needs (model identity, #405; temp directory, #785). */
  private failContinuationBeforeSpawn(runId: string, stepId: string, sink: UiEventSink, message: string): void {
    const failedAt = new Date().toISOString();
    sink.sessionEnded('error', message);
    this.context.store.updateStep(runId, stepId, {
      status: 'failed',
      error: message,
      finishedAt: failedAt,
    });
    this.host.move(runId, 'fail-start', { error: `continue failed: ${message}`, finishedAt: failedAt });
    this.context.store.eventLog.appendEvent(runId, {
      type: 'lifecycle',
      message: `continue failed — ${message}`,
    });
    this.host.dropActive(runId);
  }

  /** Record the Continue's account on its step and the settings its workers inherit. */
  private applyContinuationSettings(
    runId: string,
    stepId: string,
    state: ActiveRun,
    backend: string,
    settings: ContinuationSettings,
  ): void {
    this.context.store.updateStep(runId, stepId, { profileId: settings.profile.profileId, ...(settings.owningStep?.skillPath ? { skillPath: settings.owningStep.skillPath } : {}) });
    state.liveSession.captureDelegationSettings({ cwd: state.liveSession.cwd, runner: backend, model: settings.backendModel,
      effort: settings.effort, agentProfile: settings.profile.profileId, accountBinding: settings.profile.accountBinding,
      systemPrompt: settings.extraSystemPrompt, ...toolGrantLists(settings.toolGrant) });
  }

  /** A Stop before the Continue's session spawned: cancel the step and the run. */
  private settleContinuationPrelaunchCancel(runId: string, stepId: string, state: ActiveRun): void {
    // Its own step may not have started: the exit settles only running and waiting steps (B10).
    this.context.store.updateStep(runId, stepId, { status: 'cancelled', finishedAt: new Date().toISOString() });
    this.host.move(runId, 'cancel');
    clearAutosaveTimer(state); this.host.dropActive(runId);
  }

  /** A sessionless wake whose queued waits/messages cleared before launch: retire the unused
   *  continuation without spawning a runner (hearsay-tools/squawk#4689). When an owed wake is
   *  still blocked from assembling a batch (for example a migrated wait behind a full blocked
   *  inbox), count it against the wake delivery backoff/cap instead of spinning. */
  private retireEmptyOpeningWake(runId: string, stepId: string, state: ActiveRun, capped: boolean, blocked: boolean): void {
    const finishedAt = new Date().toISOString();
    this.line.removeWake(runId, false);
    this.line.retireAdmission(runId);
    clearAutosaveTimer(state);
    if (blocked && this.host.failedWakeDelivery(runId, 'wake payload blocked') === 'capped') {
      this.context.store.eventLog.appendEvent(runId, { type: 'note', message: WAKE_DELIVERY_CAP_NOTE });
      this.host.move(runId, 'fail', { continuationMessage: undefined, error: 'continue failed: wake payload blocked', finishedAt });
      this.host.dropActive(runId);
      return;
    }
    this.context.store.updateStep(runId, stepId, { status: 'cancelled', finishedAt });
    this.host.move(runId, 'park', { continuationMessage: undefined });
    this.host.dropActive(runId);
    if (capped) this.host.waitOnUserWithoutSession(runId);
  }

  /** A Continue's launch went stale while it provisioned (`launchStale`). A replaced active run
   *  needs nothing more; a Stop cancels the run; a root Finish holds the Continue in the queue. */
  private settleStaleContinuationLaunch(
    runId: string,
    stepId: string,
    state: ActiveRun,
    held: Omit<PendingContinuation, 'lineJoinedAt'>,
  ): void {
    const disposition = staleContinuationDisposition(this.sharedHost.active.get(runId), state, () => this.sharedHost.workerExecutionStopped(runId));
    if (disposition === 'replaced') return;
    if (disposition === 'cancel') {
      state.liveSession.cancel();
      this.settleContinuationPrelaunchCancel(runId, stepId, state);
    } else {
      this.host.holdContinuationForRootFinish(runId, atContinue.rejoinLine(held), state);
    }
  }

  /** Guard queued continuations against stale question answers before spawning a session. */
  private prepareContinuationRecord(runId: string, stepId: string, state: ActiveRun, record: RunRecord | undefined): RunRecord | undefined | null {
    const current = this.context.store.getRun(runId) ?? record;
    if (retireStaleAnswerContinuation(this.context.store, (id, req) => this.workerQuestions.retireUnreadParentQuestion(id, req), runId, current?.continuationMessage)) {
      this.retireEmptyOpeningWake(runId, stepId, state, false, false);
      return null;
    }
    return this.context.store.getRun(runId) ?? current;
  }

  /** Launch the active Continue after its facade has pinned it and left the starting set. */
  async launchContinuation(
    runId: string,
    stepId: string,
    sessionId: string | undefined,
    backend: string,
    prompt: string,
    images: PastedContent[],
    persistedImages: ContentBlock[],
    persistedAttachments: PersistedAttachment[],
    state: ActiveRun,
    record: RunRecord | undefined,
    rematerialized: boolean,
  ): Promise<void> {
    const lease = this.continuationRepoRootLease(runId, state);
    if (lease && !(await lease)) return;
    const setupNote = await this.prepareContinuationWorktree(runId, state, record, rematerialized);
    // A Stop during setup settles below, at the prelaunch cancellation check before any spawn.
    // Each new runner process reads its own native skill list.

    this.startContinuationStep(runId, stepId, record, sessionId, backend);
    const turn: SessionTurn = { text: '', scheduleWakeup: undefined, sessionError: undefined };
    const sink = this.host.makeUiSink(runId, stepId);
    const settings = await this.continuationLaunchSettings(runId, stepId, state, record, sessionId, backend, sink);
    if (!settings) return;
    if (state.liveSession.cancelled) { this.settleContinuationPrelaunchCancel(runId, stepId, state); return; }
    if (this.host.holdContinuationForRootFinish(runId, { stepId, sessionId, backend, prompt, images, lineJoinedAt: Date.now() }, state)) return;
    this.applyContinuationSettings(runId, stepId, state, backend, settings);
    const { runner } = await continuationRunner(backend, sessionId, settings.owningStep, this.context.createRunner);
    await cleanupTaskWorktreeSkills(state.liveSession.cwd, this.context.store.getRun(runId)?.worktreePath, this.context.repoRoot,
      message => this.context.store.eventLog.appendEvent(runId, { type: 'note', message }));
    await this.runSkills.loadRunSkills(state, backend, settings.profile);
    if (state.liveSession.cancelled) { this.settleContinuationPrelaunchCancel(runId, stepId, state); return; }
    const openingRecord = this.prepareContinuationRecord(runId, stepId, state, record);
    if (openingRecord === null) return;
    const opening = continuationOpening(this.context.store, {
      answerSource: (id, input) => this.workerQuestions.answerSource(id, input),
      readPersistedAttachments: (...args) => this.queuedInput.readPersistedAttachments(...args),
    }, runId, stepId, state, openingRecord, { prompt, images, persistedImages, persistedAttachments });
    prompt = opening.prompt;
    const answer = this.openingAnswer(runId, state, opening);
    transitionTurnBoundary(state, { kind: 'session-open', phase: 'restore-question', session: state.liveSession.session, pending: answer.askSeq === undefined && hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)) });
    const wake = this.host.prepareOpeningWake(runId, state, opening.checkpoint, prompt);
    if (wake.kind === 'empty') { this.retireEmptyOpeningWake(runId, stepId, state, wake.capped, wake.blocked); return; }
    if (wake.kind === 'wake') prompt = prompt.trim() ? `${wake.text}\n\n${prompt}` : wake.text;

    const onEvent = createSessionEventHandler(this.context, this.sessionEventHost, {
      runId, state, turn, stepId, backend, sink, tokenBase: 0,
      emit: event => this.context.store.eventLog.appendEvent(runId, event),
      acknowledge: () => this.acknowledgeOpeningTurn(runId, state, answer),
    });

    const skills: ContinuationSkills = { fallback: this.continuationFallbackSkill(runId, stepId, state, settings) };
    if (!state.inputState.openingWake) {
      const native = await this.runSkills.openingInput(runId, state, [{ type: 'text', text: prompt }]);
      if (native[0]?.type === 'skill') { skills.trigger = native[0]; prompt = ''; }
    }
    state.liveSession.selectStep(stepId);
    this.host.beginUsageInvocation(runId, state, stepId);
    // The transcript retains the user's text. Only the runner receives the native trigger.
    state.liveSession.recordSessionError(undefined);
    if (this.sharedHost.workerExecutionStopped(runId)) { state.liveSession.cancel(); throw new Error('Worker stopped before launch'); }
    const launch = await launchPreamble(this.launchPreambleHost, runId, state, settings.profile.env, backend);
    const { launchParts, ciTools } = launch;
    // Stop/Finish can arrive while the local tool controller is starting.
    if (launch.stale) {
      this.settleStaleContinuationLaunch(runId, stepId, state, { stepId, sessionId, backend, prompt, images });
      return;
    }
    // hearsay-tools/cezarion#2397: the tools could not start, so nothing spawns. The failure takes
    // the session-failure path: a run that holds wakes parks and retries them with the wake-delivery
    // backoff; any other run fails with the message.
    if (launch.toolsError !== undefined) {
      this.host.clearOpeningWake(state);
      this.runSettlement.settleFailedContinuation(runId, state, stepId, sink, turn, new Error(launch.toolsError));
      await this.releaseContinuationSession(runId, state, undefined, undefined, {});
      return;
    }
    state.inputState.declareDelivery(inputDeliveryOf(runner)); state.inputState.resetUnreadInputs(); state.inputState.resetEarlyConsumption();
    const session = this.startContinuationSession(runId, state, runner, {
      stepId, sessionId, prompt, setupNote, opening, skills, settings, launchParts, ciTools,
    }, onEvent, turn, sink);
    return this.awaitContinuationSession(runId, state, session, { stepId, sink, turn, launchParts, ciTools });
  }

  /** Resolve the Continue step's fallback skill. When a recorded `skillPath` disappeared from the
   *  runner's list (for example after a plugin moved), fall back to D8 id resolution, update
   *  `skillPath` on the Continue step and owning step, and log a note naming old and new paths. */
  private continuationFallbackSkill(
    runId: string,
    stepId: string,
    state: ActiveRun,
    settings: ContinuationSettings,
  ): SkillTrigger | undefined {
    const id = settings.toolsStep?.skill;
    if (!id) return undefined;
    const recordedPath = settings.owningStep?.skillPath;
    const query = state.skills.query;
    if (!recordedPath || !query || state.skills.unavailableReason) {
      return this.runSkills.selectedSkill(state, id, recordedPath, '');
    }
    const result = resolveRunnerSkill(
      this.runSkills.enabledSkills(state),
      { id, path: recordedPath },
      { ...query, account: state.skills.account },
      { fallbackToId: true },
    );
    if (result.error !== undefined) throw new Error(result.error);
    if (result.movedFromPath !== undefined) {
      const nextSkillPath = result.skill.path
        ? portableRunnerSkillPath(result.skill.path, state.liveSession.cwd)
        : undefined;
      this.context.store.updateStep(runId, stepId, { skillPath: nextSkillPath });
      if (settings.owningStep && settings.owningStep.id !== stepId) {
        this.context.store.updateStep(runId, settings.owningStep.id, { skillPath: nextSkillPath });
      }
      this.context.store.eventLog.appendEvent(runId, {
        type: 'note',
        stepId,
        message: `Skill "${result.skill.id}" moved from ${result.movedFromPath} to ${result.skill.path ?? '(path not reported)'}. Updated step skillPath.`,
      });
    }
    return { id: result.skill.id, ...(result.skill.path ? { path: result.skill.path } : {}), args: '' };
  }

  /** Start a Continue's session, resuming its own session when it has one. A throw revokes the
   *  tools this launch was given and propagates to `continueRun`. */
  private startContinuationSession(
    runId: string,
    state: ActiveRun,
    runner: AgentRunner,
    launch: ContinuationSessionLaunch,
    onEvent: SessionEventHandler,
    turn: SessionTurn,
    sink: UiEventSink,
  ): AgentSession {
    const { ciTools, opening, skills, settings, launchParts } = launch;
    let session: AgentSession | undefined;
    try {
      const resume = launch.sessionId !== undefined;
      // The adapter selects the fallback only when it opens a fresh session.
      const resumed = sessionEvents.launchOpening(this.context, this.sharedHost, runId, state, launch.stepId, {
        body: launch.prompt +
          (launch.setupNote ? `\n\n${launch.setupNote}` : ''),
        ciTools,
        checkpoint: opening.checkpoint,
        resume,
        fallbackForSkill: Boolean(skills.fallback),
      });
      // A fresh-session Continue with a leading slash command skips the prefix on userPrompt to
      // keep character zero, but a fallback skill trigger consumes that command and needs context.
      const resumeFallbackContextPrefix = resumed.resumeFallbackContextPrefix ?? (
        skills.fallback && leadingSlashSkillName(resumed.userPrompt)
          ? this.sharedHost.sessionContextFor(runId, state, launch.stepId, '', { recordEvent: false }).prefix || undefined
          : undefined
      );
      const continuationTail = sessionEvents.launchSystemTail(this.context, this.sharedHost, {
        extraSystemPrompt: settings.extraSystemPrompt, launchParts,
        ciTools, handoffInjected: resumed.handoffInjected, runner: state.liveSession.delegationSettings?.runner,
      });
      session = startManagedSession(runner,
        {
          timings: this.context.timings,
          scope: this.context.store.taskExecutions.spawnScope(runId),
          // The system prompt holds the shared tail. Skill text stays with the runner.
          systemPrompt: composeSystemPrompt(undefined, continuationTail),
          ...(skills.fallback ? { resumeFallbackSkill: skills.fallback } : {}),
          ...(resumeFallbackContextPrefix ? { resumeFallbackContextPrefix } : {}),
          ...(skills.trigger ? { skill: skills.trigger } : {}),
          userPrompt: opening.attachments.length
            ? `${resumed.userPrompt}\n\n${pastedAttachmentsText(opening.attachments)}`
            : resumed.userPrompt,
          ...(opening.openingImages.length ? { images: opening.openingImages } : {}),
          cwd: state.liveSession.cwd,
          toolGrant: settings.toolGrant,
          ...sessionEvents.launchSessionEnvironment(join(runDataDir(this.context.dataDir, runId), 'runs'), {
            profileEnv: settings.profile.env, launchParts, ciTools,
          }),
          ...(ciTools ? { squawkTools: ciTools.descriptor } : {}),
          ...(launchParts.restrictCrossSessionMessaging ? { restrictCrossSessionMessaging: true } : {}),
          model: settings.backendModel,
          effort: settings.effort,
          sessionId: launch.sessionId,
          resume,
          timeoutMs: 0,
        },
        // Every agent event names the session that emitted it.
        event => onEvent(event, session),
        inputReceipts.inputReceiptCallbacks(this.context, this.inputReceiptHost, this.inputReceiptSteps, runId, state, () => session, turn, sink, true),
      );
    } catch (error) {
      ciTools?.revoke(); state.liveSession.clearCiRevoker();
      launchParts.revokeAll();
      if (state.liveSession.revokeLaunch === launchParts.revokeAll) state.liveSession.clearLaunchRevoker();
      throw error;
    }
    return session;
  }

  /** Wait for a Continue's session to close, then settle the run by how it closed. Teardown always
   *  revokes the launch's tools, saves the worktree and leaves the active set
   *  (`releaseContinuationSession`). */
  private async awaitContinuationSession(runId: string, state: ActiveRun, session: AgentSession, launch: {
    stepId: string;
    sink: UiEventSink;
    turn: SessionTurn;
    launchParts: ResolvedLaunchParts;
    ciTools: LaunchCiTools;
  }): Promise<void> {
    const { stepId, sink, turn } = launch;
    const sessionClosed = this.host.trackWorkerSessionResult(runId, session);
    state.liveSession.attachSession(session);
    const resumedNext = continuationNextStep(this.context.store, runId, record => waitingWorkflowStepIndex(record,
      (run, step) => this.host.isSyntheticContinuation(run, step), ciWorkflowResumeStepIndex));
    transitionTurnBoundary(state, { kind: 'session-open', phase: 'scope-step', session, next: stepScope(session, resumedNext) });
    state.liveSession.markSessionOpened();
    state.liveSession.installInterrupt(() => session.interrupt());
    this.host.recordOpeningWakeTurn(runId, state, session);
    let setupComplete = false;
    const close: ContinuationClose = {};
    try {
      const result = await inputReceipts.sessionResultWithReceipts(this.context, this.inputReceiptHost, this.inputReceiptSteps, runId, state, session, () => { setupComplete = true; });
      this.host.clearOpeningWake(state);
      if (preserveRunAfterDisposal(this.context.store, this.context.disposed, runId, state)) return;
      this.humanWaits.withdrawSquawkHumanWaits(runId);
      sessionEvents.persistWorkerAssistantResult(this.context, this.sharedHost, runId, stepId, result.text);
      // A durable CI wait keeps recovery live, not this failed attempt successful.
      if (turn.sessionError || state.inputState.agentInputError) throw new Error(turn.sessionError ?? state.inputState.agentInputError);
      const settled = this.runSettlement.settleClosedContinuation(runId, state, stepId, sink, resumedNext, close);
      if (settled) await settled;
    } catch (err) {
      this.host.clearOpeningWake(state);
      if (!setupComplete) {
        try { session.interrupt(); } catch { /* Still wait for actual termination. */ }
        await sessionClosed;
      }
      if (preserveRunAfterDisposal(this.context.store, this.context.disposed, runId, state)) return;
      this.runSettlement.settleFailedContinuation(runId, state, stepId, sink, turn, err);
    } finally {
      await this.releaseContinuationSession(runId, state, launch.launchParts, launch.ciTools, close);
    }
  }

  /** A Continue's session teardown: revoke the launch's tools, record the usage peaks, clear the
   *  timers, save the worktree, leave the active set, then queue the workflow remainder. */
  private async releaseContinuationSession(
    runId: string,
    state: ActiveRun,
    launchParts: ResolvedLaunchParts | undefined,
    ciTools: LaunchCiTools,
    close: ContinuationClose,
  ): Promise<void> {
    ciTools?.revoke(); state.liveSession.clearCiRevoker();
    launchParts?.revokeAll();
    if (launchParts && state.liveSession.revokeLaunch === launchParts.revokeAll) state.liveSession.clearLaunchRevoker();
    this.host.recordUsagePeaks(runId);
    clearIdleTimer(state);
    clearAutosaveTimer(state);
    await this.host.saveWorktree(runId, state, 'turn end');
    // Cancellation may be accepted while final autosave is yielding, even
    // after success was recorded. Retire any durable queue intent before
    // dropping the active state, otherwise pump can launch the tail with a
    // fresh `cancelled:false` state.
    if (state.liveSession.cancelled) {
      close.resumeWorkflow = undefined;
      if (this.context.store.getRun(runId)?.status !== 'cancelled') {
        this.host.move(runId, 'cancel-late');
      }
    }
    this.host.dropActive(runId);
    if (close.resumeWorkflow) {
      this.line.enqueueJob(runId, close.resumeWorkflow);
      void this.host.pump();
    }
  }
}

export function staleContinuationDisposition(current: ActiveRun | undefined, state: ActiveRun, workerStopped: () => boolean): 'replaced' | 'cancel' | 'hold' {
  if (current !== state) return 'replaced';
  return state.liveSession.cancelled || workerStopped() ? 'cancel' : 'hold';
}
