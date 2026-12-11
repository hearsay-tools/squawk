import { cleanupTaskWorktreeSkills } from '../../worktree-skill-cleanup.ts';
import { portableRunnerSkillList } from '../../core/runner-skill-reference.ts';
import { type LaunchSource, atStepOpen } from './launch-read-resolver.ts';
import { runDataDir } from '../../legacy-runs.ts';

import { transitionTurnBoundary } from './turn-boundary.ts';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AgentRunner, AgentSession, ContentBlock } from '../../core/agent-runner.ts';
import type { SessionEventHandler } from './session-events.ts';
import { inputDeliveryOf } from '../../core/agent-runner-values.ts';
import { startManagedSession } from '../../core/managed-session.ts';
import type { WorkerStepIdentity } from '../../core/execution-identity.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';
import type { ActiveRun } from '../active-run.ts';
import { pastedAttachmentsText, type PersistedAttachment } from '../pasted-content.ts';
import { toolGrantLists, type WorkflowStepDef } from '../types.ts';
import { composeSystemPrompt } from './prompts.ts';
import { stepModel } from './launch-settings.ts';
import { stepScope } from './steps.ts';
import { isDisposedDelegatedRun } from './run-guards.ts';
import { clearIdleTimer } from './input-timers.ts';
import * as sessionEvents from './session-events.ts';
import * as inputReceipts from './input-receipts.ts';
import type { RunLine } from './run-line.ts';
import type { RunSkills } from './run-skills.ts';
import type { HumanWaits } from './human-waits.ts';
import type { ResolvedLaunchParts } from '../../core/launch-registry.ts';
import type { ExecutionEmit, RunModuleContext, SessionTurn, StepSessionLaunch, LaunchCiTools } from './types.ts';

export interface StepSessionHost {
  workerExecutionStopped(runId: string): boolean;
  executionBlockedByRootFinish(run: RunRecord): boolean;
  trackWorkerSessionResult(runId: string, session: AgentSession): Promise<void>;
  workerStep(runId: string, stepId: string | undefined): WorkerStepIdentity | undefined;
  beginUsageInvocation(runId: string, state: ActiveRun, stepId: string): void;
  recordUsagePeaks(runId: string): void;
  demoteNativeCards?(runId: string): void;
}

/** Owns the fresh agent step's opening, session, result and ordered release. */
export class StepSession {
  constructor(
    private readonly context: RunModuleContext,
    private readonly host: StepSessionHost,
    private readonly sessionEventHost: sessionEvents.SessionEventHost,
    private readonly launchPreambleHost: sessionEvents.LaunchPreambleHost,
    private readonly sharedHost: sessionEvents.SessionHelperHost,
    private readonly line: RunLine,
    private readonly runSkills: RunSkills,
    private readonly humanWaits: HumanWaits,
    private readonly inputReceiptHost: inputReceipts.InputReceiptsHost,
    private readonly inputReceiptSteps: inputReceipts.InputReceiptSteps,
  ) {}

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

    const stepRecord = this.context.store.getRun(runId)?.steps.find((s) => s.id === step.id);
    const startTokens = stepRecord?.tokensUsed ?? 0;
    const turn: SessionTurn = { text: '', scheduleWakeup: undefined, sessionError: undefined };
    const sink = sessionEvents.makeUiSink(this.context, this.sharedHost, runId, step.id);
    const onEvent = sessionEvents.createSessionEventHandler(this.context, this.sessionEventHost, {
      runId, state, turn, stepId: step.id, backend, sink, tokenBase: startTokens, emit,
      acknowledge: () => true,
    });

    const stepBackend = atStepOpen.runner(step, taskBackend);
    // An owned worker's step runs under what its identity pinned for it (#452): model, effort,
    // account and grants alike. The bound `workflowDef` carries the same values; the private
    // evidence is the authority.
    const stepIdentity = this.host.workerStep(runId, step.id);
    const model = await stepModel(this.context.store, this.context.repoRoot, runId, state, step, input, stepBackend, stepIdentity, this.context.home);
    if (typeof model === 'string') return model;
    // Which agent account this step spawns under, and — recorded on the step before the spawn —
    // which one its session belongs to. `sessionId` and `profileId` are a pair: a resume that
    // reads the wrong account's config dir finds no session and silently starts a fresh one.
    const stepProfile = await sessionEvents.stepProfileFor(this.context, this.sharedHost, runId, stepBackend, { stepId: step.id });
    if (typeof stepProfile === 'string') return stepProfile;
    await cleanupTaskWorktreeSkills(state.liveSession.cwd, this.context.store.getRun(runId)?.worktreePath, this.context.repoRoot,
      message => this.context.store.eventLog.appendEvent(runId, { type: 'note', message }));
    await this.runSkills.loadRunSkills(state, stepBackend, stepProfile);
    let skill: import('../../core/agent-runner.ts').SkillTrigger | undefined;
    try { skill = await this.openingSkill(runId, state, step, opening); }
    catch (error) { return error instanceof Error ? error.message : String(error); }
    const composed = this.stepOpening(step.id, skill?.args ?? opening.userPrompt, emit, { checkFailure, images, chainNote, attachments, openingNote });
    if (skill) skill.args = composed.userPrompt;
    else opening.userPrompt = composed.userPrompt;
    if (this.stoppedBeforeLaunch(runId, state)) return null;
    this.context.store.updateStep(runId, step.id, { profileId: stepProfile.profileId });

    const toolGrant = atStepOpen.toolGrant(stepIdentity, step, stepBackend);
    // Workers inherit only the extra prompt, never the parent's selected skill (#778).
    state.liveSession.captureDelegationSettings({ cwd: state.liveSession.cwd, runner: stepBackend, model: model.backendModel,
      effort: model.effectiveEffort,
      agentProfile: stepProfile.profileId, accountBinding: stepProfile.accountBinding, systemPrompt: extraSystemPrompt,
      ...toolGrantLists(toolGrant) });
    const runner = await this.context.createRunner(stepBackend);
    // Loading the adapter yields. A Stop or a root Finish that came meanwhile ends the step here,
    // as the check before it does, before the step selects itself and opens its turn boundary.
    if (this.stoppedBeforeLaunch(runId, state)) return null;
    state.liveSession.recordSessionError(undefined);
    state.liveSession.selectStep(step.id);
    transitionTurnBoundary(state, { kind: 'session-open', phase: 'reset-step', session: state.liveSession.session });
    this.host.beginUsageInvocation(runId, state, step.id);
    const launch = await sessionEvents.launchPreamble(this.launchPreambleHost, runId, state, stepProfile.env, stepBackend);
    const { launchParts, ciTools } = launch;
    // Revalidate after provisioning, then let execute settle cancellation or
    // requeue a Finish-held step through its existing no-session paths.
    if (launch.stale) {
      if (this.host.workerExecutionStopped(runId)) state.liveSession.cancel();
      state.liveSession.clearStep();
      return null;
    }
    // The step fails before anything spawns, like a refused model (hearsay-tools/cezarion#2397).
    if (launch.toolsError !== undefined) return launch.toolsError;
    state.inputState.declareDelivery(inputDeliveryOf(runner)); state.inputState.resetUnreadInputs(); state.inputState.resetEarlyConsumption();
    const launchOpening = sessionEvents.launchOpening(this.context, this.sharedHost, runId, state, step.id, { body: opening.userPrompt, ciTools });
    const session = this.startStepSession(runId, state, runner, atStepOpen.sessionPayload(step, {
      sessionId, images, opening: launchOpening, skill, extraSystemPrompt,
      toolGrant, profile: stepProfile, model, launchParts, ciTools,
    }), onEvent, turn, sink);
    if (typeof session === 'string') return session;
    return this.awaitStepSession(runId, state, session, atStepOpen.sessionWaitPayload(step.id, nextStep, { sink, turn, startTokens, launchParts, ciTools }));
  }

  /** Whether a Stop or a root Finish ended the step before its session spawns. */
  private stoppedBeforeLaunch(runId: string, state: ActiveRun): boolean {
    const run = this.context.store.getRun(runId);
    return state.liveSession.cancelled || (!!run && this.host.executionBlockedByRootFinish(run));
  }

  private async openingSkill(runId: string, state: ActiveRun, step: WorkflowStepDef, opening: { userPrompt: string }) {
    const path = this.context.store.getRun(runId)?.steps.find(s => s.id === step.id)?.skillPath;
    const skill = this.runSkills.selectedSkill(state, atStepOpen.skill(step), path, opening.userPrompt);
    if (skill) {
      const selectedPath = portableRunnerSkillList({ runner: state.skills.query!.runner, skills: [{ ...skill, name: skill.id }], problems: [], source: 'live' }, state.liveSession.cwd).skills[0]?.path;
      if (selectedPath) this.context.store.updateStep(runId, step.id, { skillPath: selectedPath });
      opening.userPrompt = ''; return skill;
    }
    const native = await this.runSkills.openingInput(runId, state, [{ type: 'text', text: opening.userPrompt }]);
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
    let session: AgentSession | undefined;
    try {
      session = startManagedSession(runner,
        {
          timings: this.context.timings,
          scope: this.context.store.taskExecutions.spawnScope(runId),
          // Each step receives the extra prompt and handoff contract.
          systemPrompt: composeSystemPrompt(undefined, sessionEvents.launchSystemTail(this.context, this.sharedHost, {
            extraSystemPrompt: launch.extraSystemPrompt, launchParts,
            ciTools, handoffInjected: launch.opening.handoffInjected, runner: state.liveSession.delegationSettings?.runner,
          })),
          userPrompt: launch.opening.userPrompt,
          ...(launch.skill ? { skill: launch.skill } : {}),
          images: launch.images,
          cwd: state.liveSession.cwd,
          toolGrant: launch.toolGrant,
          // The handoff file lives outside the worktree — grant access.
          ...sessionEvents.launchSessionEnvironment(join(runDataDir(this.context.dataDir, runId), 'runs'), {
            profileEnv: profile.env, launchParts, ciTools,
          }),
          ...(ciTools ? { squawkTools: ciTools.descriptor } : {}),
          ...(launchParts.restrictCrossSessionMessaging ? { restrictCrossSessionMessaging: true } : {}),
          model: launch.model.backendModel,
          effort: launch.model.effectiveEffort,
          sessionId: launch.sessionId,
          // Managed work has no default wall clock, including non-final steps.
          // Only an authored step opts in; turn completion still advances the chain.
          timeoutMs: launch.step.timeoutMs ?? 0,
        },
        // Every agent event names the session that emitted it.
        event => onEvent(event, session),
        inputReceipts.inputReceiptCallbacks(this.context, this.inputReceiptHost, this.inputReceiptSteps, runId, state, () => session, turn, sink, false),
      );
    } catch (err) {
      ciTools?.revoke(); state.liveSession.clearCiRevoker();
      launchParts.revokeAll(); state.liveSession.clearLaunchRevoker();
      state.liveSession.clearStep();
      return err instanceof Error ? err.message : String(err);
    }
    return session;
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
    const sessionClosed = this.host.trackWorkerSessionResult(runId, session);
    state.liveSession.attachSession(session);
    transitionTurnBoundary(state, { kind: 'session-open', phase: 'scope-step', session, next: stepScope(session, launch.nextStep) });
    state.liveSession.markSessionOpened();
    state.liveSession.selectStep(stepId);
    state.liveSession.installInterrupt(() => session.interrupt());
    let setupComplete = false;
    try {
      const result = await inputReceipts.sessionResultWithReceipts(this.context, this.inputReceiptHost, this.inputReceiptSteps, runId, state, session, () => { setupComplete = true; });
      if (isDisposedDelegatedRun(this.context.store, this.context.disposed, runId)) return null;
      sessionEvents.persistWorkerAssistantResult(this.context, this.sharedHost, runId, stepId, result.text);
      const inputOrSessionError = turn.sessionError ?? state.inputState.agentInputError;
      if (inputOrSessionError) {
        sink.sessionEnded('error', inputOrSessionError);
        return inputOrSessionError;
      }
      // v2 counterpart of v1's `done` (spec: the mappers leave session-close
      // events to the RunManager — only it knows how the session settled).
      sink.sessionEnded(state.liveSession.cancelled ? 'cancelled' : 'end_turn');
      this.context.store.updateStep(runId, stepId, { tokensUsed: launch.startTokens + result.tokensUsed });
      return null;
    } catch (err) {
      if (!setupComplete) {
        try { session.interrupt(); } catch { /* Still wait for actual termination. */ }
        await sessionClosed;
      }
      if (isDisposedDelegatedRun(this.context.store, this.context.disposed, runId)) return null;
      // Keep the provider failure that triggered teardown, even if teardown rejects.
      const message = turn.sessionError ?? state.inputState.agentInputError ?? (err instanceof Error ? err.message : String(err));
      sink.sessionEnded('error', message); // alongside v1's fatal `error`
      return message;
    } finally {
      this.releaseStepSession(runId, state, launch.launchParts, launch.ciTools);
    }
  }

  /** A fresh step's session teardown: revoke the launch's tools, record the usage peaks, and clear
   *  what its turns left on the run state: the idle timer, the monitoring and waiting marks, the
   *  turn boundary, the park intents and the session itself. */
  private releaseStepSession(runId: string, state: ActiveRun, launchParts: ResolvedLaunchParts, ciTools: LaunchCiTools): void {
    ciTools?.revoke(); state.liveSession.clearCiRevoker();
    launchParts.revokeAll(); state.liveSession.clearLaunchRevoker();
    this.host.recordUsagePeaks(runId);
    clearIdleTimer(state);
    this.line.leavePool(runId);
    this.line.unpark(runId);
    transitionTurnBoundary(state, { kind: 'session-retired', phase: 'reset', session: state.liveSession.session });
    state.liveSession.retireSession();
    if (!this.context.disposed()) this.host.demoteNativeCards?.(runId);
    state.liveSession.clearStep();
    state.liveSession.installInterrupt(() => undefined);
  }
}
