import { tryDispatch, awaitDispatch } from '../../core/maintenance-admission.ts';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { portableRunnerSkillList, portableRunnerSkillPath, resolveRunnerSkill } from '../../core/runner-skill-reference.ts';
import type { AgentRunResult, AgentRunner, AgentRunSpec, AgentSession, ContentBlock, SkillTrigger } from '../../core/agent-runner.ts';
import { registerTrustedAccountEnv } from '../../core/provider-key-names.ts';
import { inputDeliveryOf } from '../../core/agent-runner-values.ts';
import { startManagedSession } from '../../core/managed-session.ts';
import type { ResolvedLaunchParts } from '../../core/launch-registry.ts';
import { productEnv } from '../../core/product-env.ts';
import { fallbackProjectWriteError } from '../../project-paths.ts';
import type { RunOutcome } from '../../runs/outcome-commit.ts';
import { rematerializeReclaimedWorktreeResult } from '../../runs/retention.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';
import { isOwnedWorkspaceRemoved, verifyOwnedWorkspace } from '../../workspaces/workspace.ts';
import type { ActiveRun } from '../active-run.ts';
import { pastedAttachmentsText, type PastedContent, type PersistedAttachment } from '../pasted-content.ts';
import { toolGrantLists, type WorkflowStepDef } from '../types.ts';
import { openWaits } from '../waits.ts';
import { WAKE_DELIVERY_CAP_NOTE } from './constants.ts';
import type { HumanWaits } from './human-waits.ts';
import type { InputDelivery } from './input-delivery.ts';
import { launchNotices, openingWithNotices, reportOpeningNotices } from './input-notices.ts';
import { clearAutosaveTimer, clearIdleTimer } from './input-timers.ts';
import * as launchContext from './launch-context.ts';
import { atContinue, atStepOpen, type LaunchSource } from './launch-read-resolver.ts';
import { continuationEffort, continuationModel, continuationRunner, stepModel } from './launch-settings.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { retireStaleAnswerContinuation } from './pending-question-answer.ts';
import { composeSystemPrompt, leadingSlashSkillName } from './prompts.ts';
import type { QueuedInput } from './queued-input.ts';
import type { RepoRootLease } from './repo-root-lease.ts';
import type { RunFinish } from './run-finish.ts';
import { executionBlockedByRootFinish, isDisposedDelegatedRun, preserveRunAfterDisposal, workerExecutionStopped } from './run-guards.ts';
import type { RunLine } from './run-line.ts';
import type { RunSkills } from './run-skills.ts';
import { acquireRepoRootIfNeeded, ownedContinuationWorkspace, prepareWorktree } from './run-workspace.ts';
import { demoteRecoveredNativeCards } from './saved-ask-conversion.ts';
import * as sessionEvents from './session-events.ts';
import type { SessionEventHandler } from './session-events.ts';
import { stepScope } from './steps.ts';
import type { TaskExecutions } from './task-executions.ts';
import { matchesDone } from './turn-settler.ts';
import { transitionTurnBoundary } from './turn-boundary.ts';
import type {
  BriefDelivery,
  ContinuationClose,
  ContinuationOpening,
  ContinuationSessionLaunch,
  ContinuationSettings,
  ContinuationSkills,
  ExecutionEmit,
  FacadeHost,
  LaunchCiTools,
  OpeningAnswer,
  PendingContinuation,
  RunModuleContext,
  SessionTurn,
  StepProfile,
  StepSessionLaunch,
  WorkerDelegationRecord,
} from './types.ts';
import { beginUsageInvocation, recordUsagePeaks } from './usage-accounting.ts';
import type { WaitEngine } from './wait-engine.ts';
import { waitPolicyForWait } from './wait-kinds.ts';
import type { WakeAdmission } from './wake-admission.ts';
import type { QuestionSettlement } from './question-settlement.ts';
import type { WorkerQuestions } from './worker-questions.ts';
import { ciWorkflowResumeStepIndex, continuationNextStep, isSyntheticContinuation, waitingWorkflowStepIndex } from './workflow-position.ts';
import type { WorktreeAutosave } from './worktree-autosave.ts';

type SessionRuntimeFacade = Pick<
  FacadeHost,
  'active' | 'ciResources' | 'dropActive' | 'reconcileWorkerWaits' | 'squawkToolHandlers' | 'workerWorkspaces'
>;

export interface SessionRuntimePeers {
  readonly launch: sessionEvents.SessionLaunchDeps;
  readonly line: RunLine;
  readonly repoRootLease: RepoRootLease;
  readonly autosave: WorktreeAutosave;
  readonly runSkills: RunSkills;
  readonly humanWaits: HumanWaits;
  readonly queuedInput: QueuedInput;
  readonly workerQuestions: WorkerQuestions;
  readonly questionSettlement: Pick<QuestionSettlement, 'answered'>;
  readonly workerExecutions: TaskExecutions;
  readonly waitEngine: WaitEngine;
  readonly inputDelivery: InputDelivery;
  readonly runFinish: RunFinish;
  readonly wakeAdmission: WakeAdmission;
}

interface ManagedSpawnOptions {
  runId: string;
  state: ActiveRun;
  runner: AgentRunner;
  systemPrompt: string;
  userPrompt: string;
  skill?: SkillTrigger | undefined;
  resumeFallbackSkill?: SkillTrigger | undefined;
  resumeFallbackContextPrefix?: string | undefined;
  brief: BriefDelivery | undefined;
  stepId: string;
  images?: ContentBlock[] | undefined;
  toolGrant: StepSessionLaunch['toolGrant'];
  profileEnv: StepProfile['env'];
  accountHome?: string | undefined;
  launchParts: ResolvedLaunchParts;
  ciTools: LaunchCiTools;
  /** `launchPreamble`'s: it carries what the task's execution policy prepared for this launch. */
  scope: AgentRunSpec['scope'];
  model: string | undefined;
  effort: string | undefined;
  sessionId: string | undefined;
  resume?: boolean | undefined;
  timeoutMs: number;
  openingAccepted: boolean;
  onEvent: SessionEventHandler;
  turn: SessionTurn;
  sink: UiEventSink;
}

interface ManagedAwaitHooks<T> {
  afterAttach?(): void;
  afterInterrupt?(): void;
  onResult(result: AgentRunResult | undefined): Promise<T> | T;
  onErrorStart?(): void;
  onError(err: unknown): Promise<T> | T;
  onRelease(): Promise<void> | void;
}

/** Owns both fresh agent steps (`atStepOpen`) and continuations (`atContinue`) over one shared session kernel. */
export class SessionRuntime {
  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: SessionRuntimeFacade,
    private readonly peers: SessionRuntimePeers,
  ) {}

  // ---- shared session kernel -----------------------------------------------

  private isWorkerStopped(runId: string): boolean {
    return workerExecutionStopped(this.context.store, runId, id => this.peers.workerExecutions.isStopped(id));
  }

  private applyLaunchProfile(
    runId: string,
    stepId: string,
    state: ActiveRun,
    settings: {
      runner: string;
      model: string | undefined;
      effort: string | undefined;
      profile: StepProfile;
      extraSystemPrompt: string | undefined;
      toolGrant: StepSessionLaunch['toolGrant'];
      skillPath?: string | undefined;
    },
  ): void {
    this.context.store.updateStep(runId, stepId, {
      profileId: settings.profile.profileId,
      ...(settings.skillPath ? { skillPath: settings.skillPath } : {}),
    });
    state.liveSession.captureDelegationSettings({
      cwd: state.liveSession.cwd,
      runner: settings.runner,
      model: settings.model,
      effort: settings.effort,
      agentProfile: settings.profile.profileId,
      accountBinding: settings.profile.accountBinding,
      systemPrompt: settings.extraSystemPrompt,
      ...toolGrantLists(settings.toolGrant),
    });
  }

  private prepareDeliveryState(state: ActiveRun, runner: AgentRunner): void {
    state.inputState.declareDelivery(inputDeliveryOf(runner));
    state.inputState.resetUnreadInputs();
    state.inputState.resetEarlyConsumption();
  }

  private revokeLaunchTools(state: ActiveRun, launchParts: ResolvedLaunchParts | undefined, ciTools: LaunchCiTools): void {
    ciTools?.revoke();
    state.liveSession.clearCiRevoker();
    launchParts?.revokeAll();
    if (launchParts && state.liveSession.revokeLaunch === launchParts.revokeAll) {
      state.liveSession.clearLaunchRevoker();
    }
  }

  private spawnManagedSession(options: ManagedSpawnOptions): AgentSession {
    const { runId, state, runner, launchParts, ciTools, onEvent, sink, openingAccepted } = options;
    let session: AgentSession | undefined;
    try {
      const added = launchNotices(this.context, runId, productEnv('TASK_DIR', options.profileEnv));
      const sessionEnvironment = sessionEvents.launchSessionEnvironment(sessionEvents.sessionRunsDir(this.context, runId), {
        profileEnv: options.profileEnv, launchParts, ciTools,
      });
      registerTrustedAccountEnv(sessionEnvironment.env, runner.backend, options.accountHome);
      const spec: AgentRunSpec = {
        timings: this.context.timings,
        scope: options.scope,
        ...sessionEvents.withBriefPointer(runId, options.systemPrompt, options.brief, options.resume === true, runner),
        ...(options.resumeFallbackSkill ? { resumeFallbackSkill: options.resumeFallbackSkill } : {}),
        ...(options.resumeFallbackContextPrefix ? { resumeFallbackContextPrefix: options.resumeFallbackContextPrefix } : {}),
        ...openingWithNotices(options, added),
        ...(options.images ? { images: options.images } : {}),
        cwd: state.liveSession.cwd,
        toolGrant: options.toolGrant,
        // The notes folder and the artifacts live outside the worktree — grant access.
        env: sessionEnvironment.env,
        additionalDirectories: sessionEnvironment.additionalDirectories,
        ...(ciTools ? { squawkTools: ciTools.descriptor } : {}),
        ...(launchParts.agentsLoginEnv ? { agentsLogin: launchParts.agentsLoginEnv } : {}),
        ...(launchParts.restrictCrossSessionMessaging ? { restrictCrossSessionMessaging: true } : {}),
        model: options.model,
        effort: options.effort,
        sessionId: options.sessionId,
        ...(options.resume !== undefined ? { resume: options.resume } : {}),
        timeoutMs: options.timeoutMs,
      };
      session = startManagedSession(
        runner,
        spec,
        // Every agent event names the session that emitted it.
        event => {
          if (options.turn.closed) return;
          try { onEvent(event, session); }
          catch (error) { options.turn.callbackFailure ??= { error }; throw error; }
        },
        this.peers.inputDelivery.inputReceiptCallbacks(
          runId,
          state,
          () => session,
          sink,
          openingAccepted,
          (id, active, uiSink, event, emitting) => {
            if (options.turn.closed) return;
            if (event.type === 'session.error' && event.fatal && matchesDone(this.context.store.getRun(id), active, options.stepId, options.turn)) {
              (options.turn.mapperErrors ??= []).push(event);
              return;
            }
            try { sessionEvents.handleRunnerUiEvent(this.context, this.peers.launch.sessionHelperHost, id, active, uiSink, event, emitting); }
            catch (error) { options.turn.callbackFailure ??= { error }; throw error; }
          },
          () => options.turn.closed === true,
        ),
      );
      sessionEvents.reportBriefDelivery(this.context, runId, options.stepId, session, spec, options.brief);
      reportOpeningNotices(session, added);
    } catch (error) {
      this.revokeLaunchTools(state, launchParts, ciTools);
      throw error;
    }
    return session;
  }

  private async awaitManagedSession<T>(
    runId: string,
    state: ActiveRun,
    session: AgentSession,
    nextStep: WorkflowStepDef | undefined,
    launch: { stepId: string; turn: SessionTurn; sink: UiEventSink },
    hooks: ManagedAwaitHooks<T>,
  ): Promise<T> {
    const sessionClosed = this.peers.workerExecutions.trackWorkerSessionResult(runId, session);
    state.liveSession.attachSession(session);
    transitionTurnBoundary(state, { kind: 'session-open', phase: 'scope-step', session, next: stepScope(session, nextStep) });
    state.liveSession.markSessionOpened();
    hooks.afterAttach?.();
    state.liveSession.installInterrupt(() => session.interrupt());
    hooks.afterInterrupt?.();
    let setupComplete = false;
    try {
      const result = await this.peers.inputDelivery.sessionResultWithReceipts(
        runId,
        state,
        session,
        () => { setupComplete = true; },
      );
      launch.turn.closed = true;
      if (launch.turn.callbackFailure) throw launch.turn.callbackFailure.error;
      const rejection = 'rejection' in result;
      const message = rejection ? (result.rejection instanceof Error ? result.rejection.message : String(result.rejection)) : undefined;
      if (!this.keepDone(runId, state, session, launch, message)) {
        for (const event of launch.turn.mapperErrors ?? []) launch.sink.handle(event);
        for (const fault of launch.turn.runnerErrors ?? []) {
          this.context.store.eventLog.appendEvent(runId, { type: 'error', stepId: launch.stepId, message: fault });
          launch.turn.sessionError ??= state.inputState.agentInputError ?? fault;
        }
        if (rejection) throw result.rejection;
      }
      return await hooks.onResult(rejection ? undefined : result.result);
    } catch (err) {
      launch.turn.closed = true;
      hooks.onErrorStart?.();
      if (!setupComplete) {
        try { session.interrupt(); } catch { /* Still wait for actual termination. */ }
        await sessionClosed;
      }
      return await hooks.onError(err);
    } finally {
      await hooks.onRelease();
    }
  }

  private keepDone(runId: string, state: ActiveRun, session: AgentSession,
    { stepId, turn, sink }: { stepId: string; turn: SessionTurn; sink: UiEventSink }, rejection: string | undefined): boolean {
    // A single termination can report different texts on the agent, mapper and result channels.
    // Prefer the initiating runner error to any failure caused by interrupting its transport.
    const message = turn.runnerErrors?.[0] ?? turn.mapperErrors?.[0]?.message ?? rejection;
    if (message === undefined || turn.sessionError) return false;
    if (this.context.disposed() || this.facade.active.get(runId) !== state || state.liveSession.session !== session || this.isWorkerStopped(runId)) return false;
    const run = this.context.store.getRun(runId);
    if (!run || executionBlockedByRootFinish(this.context.store, run) || !matchesDone(run, state, stepId, turn)) return false;
    sink.flushAll();
    if (!this.peers.launch.turnSettler.settleRunnerFault(runId, state, stepId, turn)) return false;
    this.context.store.eventLog.appendEvent(runId, { type: 'note', stepId, message: `Runner error after squawk_done: ${message}` });
    return true;
  }

  private releaseSessionBase(
    runId: string,
    state: ActiveRun,
    launchParts: ResolvedLaunchParts | undefined,
    ciTools: LaunchCiTools,
  ): void {
    this.revokeLaunchTools(state, launchParts, ciTools);
    recordUsagePeaks(
      this.context.store,
      id => isDisposedDelegatedRun(this.context.store, this.context.disposed, id),
      runId,
    );
    clearIdleTimer(state);
  }

  // ---- fresh agent step (atStepOpen) ---------------------------------------

  /** Returns an error message, or null on success. */
  async runAgentStep(
    runId: string,
    state: ActiveRun,
    step: WorkflowStepDef,
    input: LaunchSource,
    checkFailure: string | null,
    /** The step after this one, which this step's done starts; undefined for the last step. */
    nextStep: WorkflowStepDef | undefined,
    emit: (event: { type: string; stepId?: string; [k: string]: unknown }) => void,
    images: ContentBlock[] | undefined,
    taskBackend: string,
    extraSystemPrompt: string | undefined,
    /** The chain-boundary note for this step (#410), or undefined when the
     *  workflow has a single agent step and there is no boundary to explain. */
    chainNote: string | undefined,
    /** Pasted attachments already materialized to disk (#357) — their absolute
     *  paths are appended to `userPrompt` so the agent can operate on the
     *  real files, not just view the inline image blocks. */
    attachments: PersistedAttachment[] = [],
    /** Worktree setup's paragraph for the agent (#917) — appended to the opening message. */
    openingNote?: string,
  ): Promise<string | null> {
    const opening = { userPrompt: atStepOpen.prompt(step, input) };
    const sessionId = randomUUID();
    const backend = atStepOpen.runner(step, taskBackend);
    this.context.store.updateStep(runId, step.id, { sessionId, backend });

    const startTokens = this.context.store.getRun(runId)?.steps.find((s) => s.id === step.id)?.tokensUsed ?? 0;
    const turn: SessionTurn = { text: '', scheduleWakeup: undefined, sessionError: undefined };
    const sink = sessionEvents.makeUiSink(this.context, runId, step.id);
    const onEvent = sessionEvents.createSessionEventHandler(this.context, this.peers.launch, {
      runId, state, turn, stepId: step.id, backend, sink, tokenBase: startTokens, emit,
      acknowledge: () => true,
    });

    const stepBackend = atStepOpen.runner(step, taskBackend);
    const prepared = await this.prepareFreshStepLaunch(runId, state, step, input, stepBackend, opening, emit, {
      checkFailure, images, chainNote, attachments, openingNote, extraSystemPrompt,
    });
    if (typeof prepared === 'string' || prepared === null) return prepared;

    const { runner, stepProfile, model, skill, toolGrant } = prepared;
    state.liveSession.recordSessionError(undefined);
    state.liveSession.selectStep(step.id);
    transitionTurnBoundary(state, { kind: 'session-open', phase: 'reset-step', session: state.liveSession.session });
    beginUsageInvocation(this.context.store, runId, state, step.id);
    const permit = tryDispatch(this.context) ?? await awaitDispatch(this.context,
      () => state.liveSession.cancelled || this.context.disposed() || this.isWorkerStopped(runId));
    if (!permit) {
      if (this.isWorkerStopped(runId)) state.liveSession.cancel();
      state.liveSession.clearStep();
      return null;
    }
    try {
      const launch = await sessionEvents.launchPreamble(this.context, this.peers.launch, runId, state, stepProfile.env, stepBackend);
      const { launchParts, ciTools, scope } = launch;
      // Revalidate after provisioning, then let execute settle cancellation or
      // requeue a Finish-held step through its existing no-session paths.
      if (launch.stale) {
        if (this.isWorkerStopped(runId)) state.liveSession.cancel();
        state.liveSession.clearStep();
        return null;
      }
      // The step fails before anything spawns, like a refused model (hearsay-tools/cezarion#2397).
      if (launch.refusal !== undefined) return launch.refusal;
      this.recordAgentsLogin(runId, launchParts.agentsLogin);
      this.prepareDeliveryState(state, runner);
      const launchOpening = sessionEvents.launchOpening(this.context, runId, state, step.id, { body: opening.userPrompt, ciTools, brief: launch.brief });
      const session = this.startStepSession(runId, state, runner, atStepOpen.sessionPayload(step, {
        sessionId, images, opening: launchOpening, skill, extraSystemPrompt,
        toolGrant, profile: stepProfile, model, launchParts, ciTools, scope,
      }), onEvent, turn, sink);
      if (typeof session === 'string') return session;
      return this.awaitStepSession(runId, state, session, atStepOpen.sessionWaitPayload(step.id, nextStep, { sink, turn, startTokens, launchParts, ciTools }));
    } finally { permit.release(); }
  }

  /** The login of the last launch that passed its checks. Later settings do not change it. It is saved
   *  before the session starts, because a failed write after that would leave the session without an owner. */
  private recordAgentsLogin(runId: string, agentsLogin: { login: string; id: number } | undefined): void {
    const recorded = this.context.store.getRun(runId)?.agentsLogin;
    if (recorded !== undefined && recorded?.id === agentsLogin?.id && recorded?.login === agentsLogin?.login) return;
    this.context.store.updateRun(runId, { agentsLogin: agentsLogin ?? null });
  }

  private async prepareFreshStepLaunch(
    runId: string,
    state: ActiveRun,
    step: WorkflowStepDef,
    input: LaunchSource,
    stepBackend: string,
    opening: { userPrompt: string },
    emit: ExecutionEmit,
    parts: {
      checkFailure: string | null;
      images: ContentBlock[] | undefined;
      chainNote: string | undefined;
      attachments: PersistedAttachment[];
      openingNote: string | undefined;
      extraSystemPrompt: string | undefined;
    },
  ) {
    // An owned worker's step runs under what its identity pinned for it (#452): model, effort,
    // account and grants alike. The bound `workflowDef` carries the same values; the private
    // evidence is the authority.
    const stepIdentity = launchContext.workerStep(this.context, runId, step.id);
    const model = await stepModel(this.context.store, this.context.repoRoot, runId, state, step, input, stepBackend, stepIdentity, this.context.home);
    if (typeof model === 'string') return model;
    // Which agent account this step spawns under, and — recorded on the step before the spawn —
    // which one its session belongs to. `sessionId` and `profileId` are a pair: a resume that
    // reads the wrong account's config dir finds no session and silently starts a fresh one.
    const stepProfile = await sessionEvents.stepProfileFor(this.context, this.peers.launch.launchSettings, runId, stepBackend, { stepId: step.id });
    if (typeof stepProfile === 'string') return stepProfile;
    await this.peers.runSkills.loadRunSkills(state, stepBackend, stepProfile);
    let skill: SkillTrigger | undefined;
    try { skill = await this.openingSkill(runId, state, step, opening); }
    catch (error) { return error instanceof Error ? error.message : String(error); }
    const composed = this.stepOpening(step.id, skill?.args ?? opening.userPrompt, emit, parts);
    if (skill) skill.args = composed.userPrompt;
    else opening.userPrompt = composed.userPrompt;
    if (this.stoppedBeforeLaunch(runId, state)) return null;
    const toolGrant = atStepOpen.toolGrant(stepIdentity, step, stepBackend);
    // Workers inherit only the extra prompt, never the parent's selected skill (#778).
    this.applyLaunchProfile(runId, step.id, state, {
      runner: stepBackend, model: model.backendModel, effort: model.effectiveEffort,
      profile: stepProfile, extraSystemPrompt: parts.extraSystemPrompt, toolGrant,
    });
    const runner = await this.context.createRunner(stepBackend);
    // Loading the adapter yields. A Stop or a root Finish that came meanwhile ends the step here,
    // as the check before it does, before the step selects itself and opens its turn boundary.
    if (this.stoppedBeforeLaunch(runId, state)) return null;
    return { runner, stepProfile, model, skill, toolGrant };
  }

  /** Whether a Stop or a root Finish ended the step before its session spawns. */
  private stoppedBeforeLaunch(runId: string, state: ActiveRun): boolean {
    const run = this.context.store.getRun(runId);
    return state.liveSession.cancelled || (!!run && executionBlockedByRootFinish(this.context.store, run));
  }

  private async openingSkill(runId: string, state: ActiveRun, step: WorkflowStepDef, opening: { userPrompt: string }) {
    const path = this.context.store.getRun(runId)?.steps.find(s => s.id === step.id)?.skillPath;
    const skill = this.peers.runSkills.selectedSkill(state, atStepOpen.skill(step), path, opening.userPrompt);
    if (skill) {
      const selectedPath = portableRunnerSkillList({ runner: state.skills.query!.runner, skills: [{ ...skill, name: skill.id }], problems: [], source: 'live' }, state.liveSession.cwd).skills[0]?.path;
      if (selectedPath) this.context.store.updateStep(runId, step.id, { skillPath: selectedPath });
      opening.userPrompt = ''; return skill;
    }
    const native = await this.peers.runSkills.openingInput(runId, state, [{ type: 'text', text: opening.userPrompt }]);
    if (native[0]?.type !== 'skill') return undefined;
    opening.userPrompt = '';
    return native[0];
  }

  /** A fresh step's arguments, before the open-waits footer and session context. */
  private stepOpening(
    stepId: string,
    userPrompt: string,
    emit: ExecutionEmit,
    parts: {
      checkFailure: string | null;
      images: ContentBlock[] | undefined;
      chainNote: string | undefined;
      attachments: PersistedAttachment[];
      openingNote: string | undefined;
    },
  ): { userPrompt: string } {
    if (parts.chainNote) userPrompt = `${parts.chainNote}\n\n---\n\n${userPrompt}`;
    if (parts.checkFailure) {
      userPrompt += `\n\nA verification command failed after the previous attempt. Fix the cause. Failing output:\n\n${parts.checkFailure}`;
    }
    if (parts.images?.length) {
      emit({
        type: 'note',
        stepId,
        message: `${parts.images.length} screenshot${parts.images.length > 1 ? 's' : ''} attached to the task`,
      });
    }
    // Point the agent at the on-disk files (#357) — for an image the base64 block above already
    // let it *view* the file and this is what lets it *use* it (save, attach to an issue/PR, copy
    // into the repo); for a non-image attachment (#950) it is the only reference the agent gets
    // at all. Deliberately NOT nested in the branch above: gating the paths on an image block
    // existing is what would leave an agent holding a task about a `.pdf` it was never told the
    // location of.
    if (parts.attachments.length) userPrompt += `\n\n${pastedAttachmentsText(parts.attachments)}`;
    if (parts.openingNote) userPrompt += `\n\n${parts.openingNote}`;
    return { userPrompt };
  }

  /** Start a fresh step's session. A throw revokes the tools this launch was given and returns its
   *  message as the step's error. */
  private startStepSession(
    runId: string,
    state: ActiveRun,
    runner: AgentRunner,
    launch: StepSessionLaunch,
    onEvent: SessionEventHandler,
    turn: SessionTurn,
    sink: UiEventSink,
  ): AgentSession | string {
    const { ciTools, profile, launchParts } = launch;
    try {
      return this.spawnManagedSession({
        runId,
        state,
        runner,
        // Each step receives the extra prompt and the session instructions.
        systemPrompt: composeSystemPrompt(undefined, sessionEvents.launchSystemTail({
          extraSystemPrompt: launch.extraSystemPrompt, launchParts,
          ciTools, profileEnv: profile.env, runner: state.liveSession.delegationSettings?.runner,
        })),
        userPrompt: launch.opening.userPrompt,
        brief: launch.opening.brief,
        stepId: launch.step.id,
        skill: launch.skill,
        images: launch.images,
        toolGrant: launch.toolGrant,
        profileEnv: profile.env,
        accountHome: profile.accountHome,
        launchParts,
        ciTools,
        scope: launch.scope,
        model: launch.model.backendModel,
        effort: launch.model.effectiveEffort,
        sessionId: launch.sessionId,
        // Managed work has no default wall clock, including non-final steps.
        // Only an authored step opts in; turn completion still advances the chain.
        timeoutMs: launch.step.timeoutMs ?? 0,
        openingAccepted: false,
        onEvent,
        turn,
        sink,
      });
    } catch (err) {
      state.liveSession.clearStep();
      return err instanceof Error ? err.message : String(err);
    }
  }

  /** Wait for a fresh step's session to close. Returns the step's error, or null. Teardown always
   *  revokes the launch's tools and clears the session's state (`releaseStepSession`). */
  private async awaitStepSession(runId: string, state: ActiveRun, session: AgentSession, launch: {
    stepId: string;
    nextStep: WorkflowStepDef | undefined;
    sink: UiEventSink;
    turn: SessionTurn;
    startTokens: number;
    launchParts: ResolvedLaunchParts;
    ciTools: LaunchCiTools;
  }): Promise<string | null> {
    const { stepId, sink, turn } = launch;
    return this.awaitManagedSession<string | null>(runId, state, session, launch.nextStep, launch, {
      afterAttach: () => { state.liveSession.selectStep(stepId); },
      onResult: (result) => {
        if (isDisposedDelegatedRun(this.context.store, this.context.disposed, runId)) return null;
        if (result) sessionEvents.persistWorkerAssistantResult(this.context, runId, stepId, result.text);
        const inputOrSessionError = turn.sessionError ?? state.inputState.agentInputError;
        if (inputOrSessionError) {
          sink.sessionEnded('error', inputOrSessionError);
          return inputOrSessionError;
        }
        // v2 counterpart of v1's `done` (spec: the mappers leave session-close
        // events to the RunManager — only it knows how the session settled).
        sink.sessionEnded(state.liveSession.cancelled ? 'cancelled' : 'end_turn');
        if (result) this.context.store.updateStep(runId, stepId, { tokensUsed: launch.startTokens + result.tokensUsed });
        return null;
      },
      onError: (err) => {
        if (isDisposedDelegatedRun(this.context.store, this.context.disposed, runId)) return null;
        // Keep the provider failure that triggered teardown, even if teardown rejects.
        const message = turn.sessionError ?? state.inputState.agentInputError ?? (err instanceof Error ? err.message : String(err));
        sink.sessionEnded('error', message); // alongside v1's fatal `error`
        return message;
      },
      onRelease: () => {
        this.releaseStepSession(runId, state, launch.launchParts, launch.ciTools);
      },
    });
  }

  /** A fresh step's session teardown: revoke the launch's tools, record the usage peaks, and clear
   *  what its turns left on the run state: the idle timer, the monitoring and waiting marks, the
   *  turn boundary, the park intents and the session itself. */
  private releaseStepSession(runId: string, state: ActiveRun, launchParts: ResolvedLaunchParts, ciTools: LaunchCiTools): void {
    this.releaseSessionBase(runId, state, launchParts, ciTools);
    this.peers.line.leavePool(runId);
    this.peers.line.unpark(runId);
    transitionTurnBoundary(state, { kind: 'session-retired', phase: 'reset', session: state.liveSession.session });
    state.liveSession.retireSession();
    if (!this.context.disposed()) demoteRecoveredNativeCards(this.context.store, this.peers.waitEngine, runId);
    state.liveSession.clearStep();
    state.liveSession.installInterrupt(() => undefined);
  }

  // ---- continuation (atContinue) -------------------------------------------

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
      return await ownedContinuationWorkspace(this.context.store, this.context.repoRoot, this.context.dataDir, record, delegation, this.facade.workerWorkspaces());
    } catch (error) {
      const message = `owned workspace unavailable: ${error instanceof Error ? error.message : String(error)}`;
      this.failWorkspace(runId, stepId, message);
      return undefined;
    }
  }

  private failWorkspace(runId: string, stepId: string, message: string): void {
    const finishedAt = new Date().toISOString();
    this.context.store.updateStep(runId, stepId, { status: 'failed', error: message, finishedAt });
    this.context.store.move(runId, 'fail-start', { error: message, finishedAt });
    this.context.store.eventLog.appendEvent(runId, { type: 'lifecycle', message });
    this.peers.line.unmarkStarting(runId);
    this.facade.dropActive(runId);
  }

  /** A Stop that arrived while the Continue resolved its workspace cancels the run before it
   *  becomes active. */
  settleStoppedContinuation(runId: string): boolean {
    if (!this.context.store.getRun(runId)?.stopping) return false;
    this.context.store.move(runId, 'cancel');
    this.peers.line.unmarkStarting(runId);
    this.facade.dropActive(runId);
    return true;
  }

  /** Wait for the repository-root lease when a Continue runs in the repository root; returns
   *  undefined when no lease is needed so that path does not yield, else whether granted. */
  private acquireContinuationRepoRoot(runId: string, state: ActiveRun): Promise<boolean> | undefined {
    const lease = acquireRepoRootIfNeeded(
      this.context.repoRoot,
      this.peers.repoRootLease,
      runId,
      state,
      event => this.context.store.eventLog.appendEvent(runId, event),
    );
    if (typeof lease === 'string') return undefined;
    return lease.then(result => {
      if (result === 'acquired') return true;
      this.context.store.move(runId, 'cancel');
      this.facade.dropActive(runId);
      return false;
    });
  }

  /** Arm autosave and run worktree setup. Returns setup's note for the
   *  opening message. */
  private async prepareContinuationWorktree(
    runId: string,
    state: ActiveRun,
    record: RunRecord | undefined,
    rematerialized: boolean,
  ): Promise<string | undefined> {
    this.peers.autosave.armAutosave(runId, state);
    // Worktree setup (#917) for a directory retention rebuilt, or one a restart interrupted.
    return prepareWorktree(
      this.context,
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
    sessionId: string | undefined,
    backend: string,
  ): void {
    this.context.store.move(runId, 'start', {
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
  private acknowledgeOpeningTurn(runId: string, state: ActiveRun, answer: OpeningAnswer, acceptedClose = false): boolean {
    if (state.liveSession.cancelled) return true;
    const session = acceptedClose || state.liveSession.session?.open ? state.liveSession.session : undefined;
    if (session && state.inputState.openingWake) {
      return this.peers.inputDelivery.acknowledgeOpeningWake(runId, state, session);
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
    catch (error) { this.peers.inputDelivery.latchAgentInputError(runId, state, session!, `agent input delivery checkpoint failed: ${error instanceof Error ? error.message : String(error)}`); return false; }
    if (opening) { state.inputState.selectOpeningInput(undefined); this.facade.reconcileWorkerWaits(); }
    if (askSeq !== undefined) {
      this.peers.questionSettlement.answered(runId, askSeq, { source: answer.answerSource, closingInputId: answer.inputId });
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
    const stepIdentity = launchContext.workerStep(this.context, runId, atContinue.definitionId(toolsStep));
    const toolGrant = atContinue.toolGrant(stepIdentity, toolsStep, backend);
    const model = await continuationModel(this.context.store, this.context.repoRoot, runId, state, record, toolsStep, stepIdentity, backend, this.context.home);
    if (typeof model === 'string') { this.failContinuationBeforeSpawn(runId, stepId, sink, model); return undefined; }
    const effort = continuationEffort(this.context.repoRoot, record, toolsStep, stepIdentity, this.context.home);
    if (typeof effort === 'string') { this.failContinuationBeforeSpawn(runId, stepId, sink, effort); return undefined; }
    // The temp-directory preflight (#785) rides along with the account resolution: a resumed
    // turn hits the same broken `/tmp` a fresh one would, and an agent whose shell silently
    // returns nothing is worse than a turn that refuses to start and says why. So does an account
    // that would open another folder than the one its session lives in (#1283).
    const profile = await sessionEvents.stepProfileFor(this.context, this.peers.launch.launchSettings, runId, backend, {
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
    this.context.store.move(runId, 'fail-start', { error: `continue failed: ${message}`, finishedAt: failedAt });
    this.context.store.eventLog.appendEvent(runId, {
      type: 'lifecycle',
      message: `continue failed — ${message}`,
    });
    this.facade.dropActive(runId);
  }

  /** A Stop before the Continue's session spawned: cancel the step and the run. */
  private settleContinuationPrelaunchCancel(runId: string, stepId: string, state: ActiveRun): void {
    // Its own step may not have started: the exit settles only running and waiting steps (B10).
    this.context.store.updateStep(runId, stepId, { status: 'cancelled', finishedAt: new Date().toISOString() });
    this.context.store.move(runId, 'cancel');
    clearAutosaveTimer(state);
    this.facade.dropActive(runId);
  }

  /** A sessionless wake whose queued waits/messages cleared before launch: retire the unused
   *  continuation without spawning a runner (hearsay-tools/squawk#4689). When an owed wake is
   *  still blocked from assembling a batch (for example a migrated wait behind a full blocked
   *  inbox), count it against the wake delivery backoff/cap instead of spinning. */
  private retireEmptyOpeningWake(runId: string, stepId: string, state: ActiveRun, capped: boolean, blocked: boolean): void {
    const finishedAt = new Date().toISOString();
    this.peers.line.removeWake(runId, false);
    this.peers.line.retireAdmission(runId);
    clearAutosaveTimer(state);
    if (blocked && this.peers.wakeAdmission.failedWakeDelivery(runId, 'wake payload blocked') === 'capped') {
      this.context.store.eventLog.appendEvent(runId, { type: 'note', message: WAKE_DELIVERY_CAP_NOTE });
      this.context.store.move(runId, 'fail', { continuationMessage: undefined, error: 'continue failed: wake payload blocked', finishedAt });
      this.facade.dropActive(runId);
      return;
    }
    this.context.store.updateStep(runId, stepId, { status: 'cancelled', finishedAt });
    this.context.store.move(runId, 'park', { continuationMessage: undefined });
    this.facade.dropActive(runId);
    if (capped) this.peers.wakeAdmission.waitOnUserWithoutSession(runId);
  }

  /** A Continue's launch went stale while it provisioned (`launchStale`). A replaced active run
   *  needs nothing more; a Stop cancels the run; a root Finish holds the Continue in the queue. */
  private settleStaleContinuationLaunch(
    runId: string,
    stepId: string,
    state: ActiveRun,
    held: Omit<PendingContinuation, 'lineJoinedAt'>,
  ): void {
    const disposition = staleContinuationDisposition(this.facade.active.get(runId), state, () => this.isWorkerStopped(runId));
    if (disposition === 'replaced') return;
    if (disposition === 'cancel') {
      state.liveSession.cancel();
      this.settleContinuationPrelaunchCancel(runId, stepId, state);
    } else {
      this.peers.runFinish.holdContinuationForRootFinish(runId, atContinue.rejoinLine(held), state);
    }
  }

  /** Guard queued continuations against stale question answers before spawning a session. */
  private prepareContinuationRecord(runId: string, stepId: string, state: ActiveRun, record: RunRecord | undefined): RunRecord | undefined | null {
    const current = this.context.store.getRun(runId) ?? record;
    if (retireStaleAnswerContinuation(this.context.store, (id, req) => this.peers.workerQuestions.retireUnreadParentQuestion(id, req), runId, current?.continuationMessage)) {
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
    const lease = this.acquireContinuationRepoRoot(runId, state);
    if (lease && !(await lease)) return;
    // Lease waits surrender the active slot. Recheck before touching the tree or opening a turn.
    if (!state.liveSession.cancelled && record && this.peers.line.startBlocked(record, backend)) {
      this.peers.runFinish.requeueContinuation(runId, { stepId, sessionId, backend, prompt, images, lineJoinedAt: Date.now() }, state);
      return;
    }
    const setupNote = await this.prepareContinuationWorktree(runId, state, record, rematerialized);
    // A Stop during setup settles below, at the prelaunch cancellation check before any spawn.
    // Each new runner process reads its own native skill list.

    this.startContinuationStep(runId, stepId, sessionId, backend);
    const turn: SessionTurn = { text: '', scheduleWakeup: undefined, sessionError: undefined };
    const sink = sessionEvents.makeUiSink(this.context, runId, stepId);
    const prepared = await this.prepareContinuationLaunch(runId, stepId, sessionId, backend, prompt, images, state, record, sink);
    if (!prepared) return;

    const { runner, settings } = prepared;
    const openingRecord = this.prepareContinuationRecord(runId, stepId, state, record);
    if (openingRecord === null) return;
    const opened = await this.openContinuationTurn(runId, stepId, state, openingRecord, settings, turn, {
      prompt, images, persistedImages, persistedAttachments,
    });
    if (!opened) return;

    const { opening, answer, skills, prompt: resolvedPrompt } = opened;
    turn.acknowledgeClose = () => this.acknowledgeOpeningTurn(runId, state, answer, true);
    const onEvent = sessionEvents.createSessionEventHandler(this.context, this.peers.launch, {
      runId, state, turn, stepId, backend, sink, tokenBase: 0,
      emit: event => this.context.store.eventLog.appendEvent(runId, event),
      acknowledge: () => this.acknowledgeOpeningTurn(runId, state, answer),
    });

    state.liveSession.selectStep(stepId);
    beginUsageInvocation(this.context.store, runId, state, stepId);
    // The transcript retains the user's text. Only the runner receives the native trigger.
    state.liveSession.recordSessionError(undefined);
    if (this.isWorkerStopped(runId)) { state.liveSession.cancel(); throw new Error('Worker stopped before launch'); }
    const permit = tryDispatch(this.context) ?? await awaitDispatch(this.context,
      () => state.liveSession.cancelled || this.context.disposed() || this.isWorkerStopped(runId));
    if (!permit) {
      if (!this.context.disposed()) this.settleStaleContinuationLaunch(runId, stepId, state, { stepId, sessionId, backend, prompt: resolvedPrompt, images });
      return;
    }
    try {
      const launch = await sessionEvents.launchPreamble(this.context, this.peers.launch, runId, state, settings.profile.env, backend, { resume: sessionId !== undefined, message: opening.shown });
      const { launchParts, ciTools, scope } = launch;
      // Stop/Finish can arrive while the local tool controller is starting.
      if (launch.stale) {
        this.settleStaleContinuationLaunch(runId, stepId, state, { stepId, sessionId, backend, prompt: resolvedPrompt, images });
        return;
      }
      // hearsay-tools/cezarion#2397, ADR 0090: the launch was refused, so nothing spawns. The failure takes
      // the session-failure path: a run that holds wakes parks and retries them with the wake-delivery
      // backoff; any other run fails with the message.
      if (launch.refusal !== undefined) {
        this.peers.inputDelivery.clearOpeningWake(state);
        this.peers.runFinish.settleFailedContinuation(runId, state, stepId, sink, turn, new Error(launch.refusal));
        await this.releaseContinuationSession(runId, state, undefined, undefined, {});
        return;
      }
      this.recordAgentsLogin(runId, launchParts.agentsLogin);
      this.prepareDeliveryState(state, runner);
      const session = this.startContinuationSession(runId, state, runner, {
        stepId, sessionId, prompt: resolvedPrompt, setupNote, opening, skills, settings, launchParts, ciTools, scope, brief: launch.brief,
      }, onEvent, turn, sink);
      return this.awaitContinuationSession(runId, state, session, { stepId, sink, turn, launchParts, ciTools });
    } finally { permit.release(); }
  }

  private async prepareContinuationLaunch(
    runId: string,
    stepId: string,
    sessionId: string | undefined,
    backend: string,
    prompt: string,
    images: PastedContent[],
    state: ActiveRun,
    record: RunRecord | undefined,
    sink: UiEventSink,
  ): Promise<{ runner: AgentRunner; settings: ContinuationSettings } | undefined> {
    const settings = await this.continuationLaunchSettings(runId, stepId, state, record, sessionId, backend, sink);
    if (!settings) return undefined;
    if (state.liveSession.cancelled) { this.settleContinuationPrelaunchCancel(runId, stepId, state); return undefined; }
    if (this.peers.runFinish.holdContinuationForRootFinish(runId, { stepId, sessionId, backend, prompt, images, lineJoinedAt: Date.now() }, state)) return undefined;
    this.applyLaunchProfile(runId, stepId, state, {
      runner: backend, model: settings.backendModel, effort: settings.effort,
      profile: settings.profile, extraSystemPrompt: settings.extraSystemPrompt, toolGrant: settings.toolGrant,
      skillPath: settings.owningStep?.skillPath,
    });
    const { runner } = await continuationRunner(backend, sessionId, settings.owningStep, this.context.createRunner);
    await this.peers.runSkills.loadRunSkills(state, backend, settings.profile);
    if (state.liveSession.cancelled) { this.settleContinuationPrelaunchCancel(runId, stepId, state); return undefined; }
    return { runner, settings };
  }

  private async openContinuationTurn(
    runId: string,
    stepId: string,
    state: ActiveRun,
    openingRecord: RunRecord | undefined,
    settings: ContinuationSettings,
    turn: SessionTurn,
    inputs: {
      prompt: string;
      images: PastedContent[];
      persistedImages: ContentBlock[];
      persistedAttachments: PersistedAttachment[];
    },
  ): Promise<{ opening: ContinuationOpening; answer: OpeningAnswer; skills: ContinuationSkills; prompt: string } | undefined> {
    const opening = atContinue.opening(this.context.store, {
      answerSource: (id, input) => this.peers.workerQuestions.answerSource(id, input),
      readPersistedAttachments: (...args) => this.peers.queuedInput.readPersistedAttachments(...args),
    }, runId, stepId, state, openingRecord, inputs);
    let prompt = opening.prompt;
    const answer = this.openingAnswer(runId, state, opening);
    transitionTurnBoundary(state, { kind: 'session-open', phase: 'restore-question', session: state.liveSession.session, pending: answer.askSeq === undefined && hasPendingHumanAsk(runId, id => pendingHumanAskSeq(this.context.store.transcriptFacts, id)) });
    const wake = this.peers.inputDelivery.prepareOpeningWake(runId, state, opening.checkpoint, prompt);
    if (wake.kind === 'empty') { this.retireEmptyOpeningWake(runId, stepId, state, wake.capped, wake.blocked); return undefined; }
    if (wake.kind === 'wake') {
      turn.carriedDone = wake.carriedDone;
      prompt = prompt.trim() ? `${wake.text}\n\n${prompt}` : wake.text;
    }
    const skills: ContinuationSkills = { fallback: this.continuationFallbackSkill(runId, stepId, state, settings) };
    if (!state.inputState.openingWake) {
      const native = await this.peers.runSkills.openingInput(runId, state, [{ type: 'text', text: prompt }]);
      if (native[0]?.type === 'skill') { skills.trigger = native[0]; prompt = ''; }
    }
    return { opening, answer, skills, prompt };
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
      return this.peers.runSkills.selectedSkill(state, id, recordedPath, '');
    }
    const result = resolveRunnerSkill(
      this.peers.runSkills.enabledSkills(state),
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
    const resume = launch.sessionId !== undefined;
    try {
      // The adapter selects the fallback only when it opens a fresh session.
      const resumed = sessionEvents.launchOpening(this.context, runId, state, launch.stepId, {
        body: launch.prompt + (launch.setupNote ? `\n\n${launch.setupNote}` : ''),
        ciTools,
        checkpoint: opening.checkpoint,
        resume,
        fallbackForSkill: Boolean(skills.fallback),
        brief: launch.brief,
      });
      // A fresh-session Continue with a leading slash command skips the prefix on userPrompt to
      // keep character zero, but a fallback skill trigger consumes that command and needs context.
      const fallback = resumed.resumeFallbackContextPrefix === undefined && skills.fallback && leadingSlashSkillName(resumed.userPrompt)
        ? launchContext.sessionContextFor(this.context, runId, state, launch.stepId, '', { recordEvent: false, brief: launch.brief })
        : undefined;
      const resumeFallbackContextPrefix = resumed.resumeFallbackContextPrefix ?? (fallback?.prefix || undefined);
      const continuationTail = sessionEvents.launchSystemTail({
        extraSystemPrompt: settings.extraSystemPrompt, launchParts,
        ciTools, profileEnv: settings.profile.env, runner: state.liveSession.delegationSettings?.runner,
      });
      return this.spawnManagedSession({
        runId,
        state,
        runner,
        // The system prompt holds the shared tail. Skill text stays with the runner.
        systemPrompt: composeSystemPrompt(undefined, continuationTail),
        resumeFallbackSkill: skills.fallback,
        brief: fallback ? sessionEvents.briefDelivery(launch.brief, fallback) : resumed.brief,
        stepId: launch.stepId,
        resumeFallbackContextPrefix,
        skill: skills.trigger,
        userPrompt: opening.attachments.length
          ? `${resumed.userPrompt}\n\n${pastedAttachmentsText(opening.attachments)}`
          : resumed.userPrompt,
        images: opening.openingImages.length ? opening.openingImages : undefined,
        toolGrant: settings.toolGrant,
        profileEnv: settings.profile.env,
        accountHome: settings.profile.accountHome,
        launchParts,
        ciTools,
        scope: launch.scope,
        model: settings.backendModel,
        effort: settings.effort,
        sessionId: launch.sessionId,
        resume,
        timeoutMs: 0,
        openingAccepted: true,
        onEvent,
        turn,
        sink,
      });
    } catch (error) {
      // If launchOpening/launchSystemTail threw before spawnManagedSession, still revoke launch tools.
      this.revokeLaunchTools(state, launchParts, ciTools);
      throw error;
    }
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
    const resumedNext = continuationNextStep(
      this.context.store,
      runId,
      record => waitingWorkflowStepIndex(record, isSyntheticContinuation, ciWorkflowResumeStepIndex),
    );
    const close: ContinuationClose = {};
    return this.awaitManagedSession<void>(runId, state, session, resumedNext, launch, {
      afterInterrupt: () => { this.peers.inputDelivery.recordOpeningWakeTurn(runId, state, session); },
      onResult: async (result) => {
        this.peers.inputDelivery.clearOpeningWake(state);
        if (preserveRunAfterDisposal(this.context.store, this.context.disposed, runId, state)) return;
        this.peers.humanWaits.withdrawSquawkHumanWaits(runId);
        if (result) sessionEvents.persistWorkerAssistantResult(this.context, runId, stepId, result.text);
        // A durable CI wait keeps recovery live, not this failed attempt successful.
        if (turn.sessionError || state.inputState.agentInputError) throw new Error(turn.sessionError ?? state.inputState.agentInputError);
        const settled = this.peers.runFinish.settleClosedContinuation(runId, state, stepId, sink, resumedNext, close);
        if (settled) await settled;
      },
      onErrorStart: () => { this.peers.inputDelivery.clearOpeningWake(state); },
      onError: (err) => {
        if (preserveRunAfterDisposal(this.context.store, this.context.disposed, runId, state)) return;
        this.peers.runFinish.settleFailedContinuation(runId, state, stepId, sink, turn, err);
      },
      onRelease: () => this.releaseContinuationSession(runId, state, launch.launchParts, launch.ciTools, close),
    });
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
    this.releaseSessionBase(runId, state, launchParts, ciTools);
    clearAutosaveTimer(state);
    await this.peers.autosave.saveWorktree(runId, state, 'turn end');
    // Cancellation may be accepted while final autosave is yielding, even
    // after success was recorded. Retire any durable queue intent before
    // dropping the active state, otherwise pump can launch the tail with a
    // fresh `cancelled:false` state.
    if (state.liveSession.cancelled) {
      close.resumeWorkflow = undefined;
      if (this.context.store.getRun(runId)?.status !== 'cancelled') {
        this.context.store.move(runId, 'cancel-late');
      }
    }
    this.facade.dropActive(runId);
    if (close.resumeWorkflow) {
      this.peers.line.enqueueJob(runId, close.resumeWorkflow);
      void this.peers.line.pump();
    }
  }
}

export function staleContinuationDisposition(current: ActiveRun | undefined, state: ActiveRun, workerStopped: () => boolean): 'replaced' | 'cancel' | 'hold' {
  if (current !== state) return 'replaced';
  return state.liveSession.cancelled || workerStopped() ? 'cancel' : 'hold';
}
