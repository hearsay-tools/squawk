import { transitionTurnBoundary } from './turn-boundary.ts';
import { nudgeAwaitsAcknowledgement, retireNudge, type TurnNudges } from './turn-nudges.ts';
import { randomUUID } from 'node:crypto';
import { askPayloadOf, askRequestOf } from '@open-mercato/cezar-contract/pending-ask';
import type { RunRecord } from '../../runs/store.ts';
import { AgentTempDirError } from '../../runs/agent-tmpdir.ts';
import { ToolsUnavailableError } from '../../ci-wait/errors.ts';
import { createLaunchCleanup, type ResolvedLaunchParts } from '../../core/launch-registry.ts';
import { handoffInstructions } from '../../handoff.ts';
import type { UiEvent } from '../../core/ui-events.ts';
import { runOpenWaitsFooter } from '../waits.ts';
import { agentDirectories, composeSystemPrompt, withResumeContext } from './prompts.ts';
import { executionBlockedByRootFinish, isDisposedDelegatedRun, workerExecutionStopped } from './run-guards.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { clearIdleTimer, clearHeldHumanInputTimer, clearUnreadInputTimer } from './input-timers.ts';
import { isRunnerActivity } from './turn-markers.ts';
import { recordReportedCost, recordUsageUiEvent } from './usage-accounting.ts';
import type { ExecutionEmit, FacadeHost, LaunchCiTools, LaunchOpening, RunModuleContext, SessionTurn, StepProfile } from './types.ts';
import type { RunLine } from './run-line.ts';
import type { HumanWaits } from './human-waits.ts';
import type { InputDelivery } from './input-delivery.ts';
import type { WakeAdmission } from './wake-admission.ts';
import type { SubagentWaits } from './subagent-waits.ts';
import type { WorkerQuestions } from './worker-questions.ts';
import type { QuestionCards, NativeAskInput } from './question-card-actions.ts';
import type { TurnSettler } from './turn-settler.ts';
import type { TurnBookkeeper } from './turn-bookkeeping.ts';
import type { TaskExecutions } from './task-executions.ts';
import * as inputReceipts from './input-receipts.ts';
import * as launchContext from './launch-context.ts';
import * as squawkTools from './squawk-tools.ts';
import type { AgentEvent, AgentSession } from '../../core/agent-runner.ts';
import { topLevelModelWork } from '../../core/managed-session.ts';
import { UiEventSink } from '../../runs/ui-event-sink.ts';
import type { ActiveRun } from '../active-run.ts';
import { nativeTimerDelay } from './turn-markers.ts';
import { reportsNativeSubagents } from './subagent-waits.ts';

export interface SessionEventDeps {
  readonly inputReceiptHost: inputReceipts.InputReceiptsHost;
  readonly inputReceiptSteps: inputReceipts.InputReceiptSteps;
  readonly turnBookkeeper: Pick<TurnBookkeeper, 'trackTurnEnd'>;
  readonly turnSettler: Pick<TurnSettler, 'endTurn'>;
}

export interface LaunchPreambleDeps {
  readonly facade: Pick<FacadeHost, 'active' | 'ciResources' | 'squawkToolHandlers'>;
  readonly launchSettings: Pick<launchContext.LaunchSettings, 'cockpit' | 'launchSession'>;
  readonly workerExecutions: Pick<TaskExecutions, 'isStopped'>;
}

export interface SessionLaunchDeps extends LaunchPreambleDeps, SessionEventDeps {}

/** A session's agent events, each with the session that emitted it: `undefined` while
 *  `startSession` has not returned. */
export type SessionEventHandler = (event: AgentEvent, emitting: AgentSession | undefined) => void;

export function createSessionEventHandler(context: RunModuleContext, deps: SessionEventDeps, options: {
  runId: string; state: ActiveRun; turn: SessionTurn; stepId: string; backend: string; sink: UiEventSink;
  tokenBase: number; emit: ExecutionEmit; acknowledge(): boolean;
}): SessionEventHandler {
  const { runId, state, turn, stepId, backend, sink, tokenBase, emit, acknowledge } = options;
  return (event, emitting) => {
    if (disposedSessionEvent(context, runId, state, event)) return;
    if (inputReceipts.handleReceiptEvent(context, deps.inputReceiptHost, deps.inputReceiptSteps, runId, state, turn, event, stepId, emit, emitting)) return;
    emit({ ...event, stepId });
    if (event.type === 'cost') recordReportedCost(context.store, runId, stepId, state, backend, event.usd);
    if (event.type === 'error') { recordSessionFault(state, turn, event.message); return; }
    if (turn.sessionError || state.inputState.agentInputError) return;
    if (event.type === 'session') {
      // Every adapter reports its native session id: persist it so resume works.
      context.store.updateStep(runId, stepId, { sessionId: event.sessionId, backend });
    }
    if (event.type === 'token-usage') context.store.updateStep(runId, stepId, { tokensUsed: tokenBase + event.tokensUsed });
    const wakeDelay = nativeTimerDelay(event, backend);
    if (wakeDelay !== undefined) turn.scheduleWakeup = wakeDelay;
    if (event.type === 'turn-end') {
      markTurnBoundary(context, deps.inputReceiptHost, runId, state, event);
      if (!acknowledge()) return;
      // v2 `turn.completed` already flushed the delta coalescers; the v1 turn boundary
      // flushes again (idempotent), so no buffered delta can outlive its turn.
      sink.flushAll();
      deps.turnBookkeeper.trackTurnEnd(runId, turn.text);
      turn.text = '';
      const turnWakeDelay = turn.scheduleWakeup;
      turn.scheduleWakeup = undefined;
      deps.turnSettler.endTurn(runId, state, sink, { stepId, scheduleWakeup: turnWakeDelay });
    }
  };
}

/** A launch's provisioning. Installs the mutable launch cleanup owner on `state.liveSession`
 *  synchronously before awaiting any launch part so mid-launch Stop revokes every token issued so
 *  far (spec 2026-12-03 P5). `toolsError` (hearsay-tools/cezarion#2397): the lifecycle tools could
 *  not start, so this launch spawns nothing; its launch parts are already revoked and the caller
 *  settles the run with the message. */
export async function launchPreamble(
  context: RunModuleContext,
  deps: LaunchPreambleDeps,
  runId: string,
  state: ActiveRun,
  profileEnv: Readonly<Record<string, string>>,
  runner?: string,
): Promise<{ launchParts: ResolvedLaunchParts; ciTools: LaunchCiTools; stale: boolean; toolsError?: string }> {
  state.liveSession.revokeLaunch?.();
  state.liveSession.clearLaunchRevoker();
  const cleanup = createLaunchCleanup();
  state.liveSession.installLaunchRevoker(cleanup.revokeAll);
  let launchParts: ResolvedLaunchParts;
  try {
    // Read before the cancellation checks below, which also cover this await (hearsay-tools/cezarion#1576).
    launchParts = await launchContext.launchParts(context, deps.launchSettings, runId, profileEnv, runner, cleanup);
  } catch (error) {
    cleanup.revokeAll();
    if (state.liveSession.revokeLaunch === cleanup.revokeAll) state.liveSession.clearLaunchRevoker();
    throw error;
  }
  if (launchStale(context, deps, runId, state, launchParts, undefined)) {
    return { launchParts, ciTools: undefined, stale: true };
  }
  let ciTools: LaunchCiTools;
  let toolsError: string | undefined;
  try {
    ciTools = await squawkTools.provisionCiSession(context, deps.facade, runId, state, { ...profileEnv, ...launchParts.env }, launchParts.revokeSession);
  } catch (error) {
    if (!(error instanceof ToolsUnavailableError)) {
      launchParts.revokeAll();
      if (state.liveSession.revokeLaunch === launchParts.revokeAll) state.liveSession.clearLaunchRevoker();
      throw error;
    }
    toolsError = error.message;
  }
  const stale = launchStale(context, deps, runId, state, launchParts, ciTools);
  if (stale || toolsError === undefined) return { launchParts, ciTools, stale };
  launchParts.revokeAll();
  if (state.liveSession.revokeLaunch === launchParts.revokeAll) state.liveSession.clearLaunchRevoker();
  return { launchParts, ciTools: undefined, stale: false, toolsError };
}

export interface SessionHelperHost {
  readonly line: Pick<RunLine, 'isParked' | 'inPool' | 'leavePool' | 'park' | 'releaseSlot'>;
  readonly humanWaits: Pick<HumanWaits, 'prepareHumanAsk' | 'withdrawSquawkHumanWaits'>;
  readonly inputDelivery: Pick<InputDelivery, 'flushAgentInputs' | 'resumeParkedRun'>;
  readonly turnNudges: Pick<TurnNudges, 'noteNoWaitNudgeContent' | 'noteNudgeActivity'>;
  readonly wakeAdmission: Pick<WakeAdmission, 'parkedOnWorkers'>;
  readonly subagentWaits: Pick<SubagentWaits, 'trackEvent' | 'supersedeOnRunnerResume' | 'endParkHold'>;
  readonly workerQuestions: Pick<WorkerQuestions, 'routeWorkerQuestion'>;
  readonly questionCards: Pick<QuestionCards, 'openNativeAskCard'>;
  readonly turnSettler: Pick<TurnSettler, 'holdNativeAsk'>;
}

/** Shutdown left this delegated run to restart recovery: its session's events are dropped, and an
 *  error still interrupts the session. */
export function disposedSessionEvent(context: Pick<RunModuleContext, 'store' | 'disposed'>, runId: string, state: ActiveRun, event: AgentEvent): boolean {
  if (!isDisposedDelegatedRun(context.store, context.disposed, runId)) return false;
  if (event.type === 'error') state.liveSession.session?.interrupt();
  return true;
}

/** A session's fault: the first one stands, an agent input error recorded before it wins, and the
 *  session is interrupted. */
export function recordSessionFault(state: ActiveRun, turn: SessionTurn, message: string): void {
  // Preserve the initiating fault: interrupt may fail an in-flight HTTP request.
  turn.sessionError ??= selectSessionFault(undefined, () => state.inputState.agentInputError, message);
  state.liveSession.recordSessionError(turn.sessionError);
  state.liveSession.session?.interrupt();
}

export function selectSessionFault(existing: string | undefined, inputFault: () => string | undefined, providerMessage: string): string {
  return existing ?? inputFault() ?? providerMessage;
}

/** The session reached a turn end: retire the inputs it left unread, read the bundled inputs, and
 *  open the turn boundary with a fresh CI turn id. */
export function markTurnBoundary(
  context: RunModuleContext,
  inputReceiptHost: inputReceipts.InputReceiptsHost,
  runId: string,
  state: ActiveRun,
  event: Extract<AgentEvent, { type: 'turn-end' }>,
): void {
  inputReceipts.retireUnreadInputs(context, inputReceiptHost, runId, state, event.unconsumedInputIds ?? [], false);
  inputReceipts.readBundledInputs(context, inputReceiptHost, runId, state);
  transitionTurnBoundary(state, { kind: 'turn-end', phase: 'ui-completed', session: state.liveSession.session });
  state.waitIdentity.rotateCiTurn(randomUUID());
}

/**
 * The account a step's session spawns under, resolved together with the temp-directory preflight
 * (#785): the step fails with a named, actionable error instead of spawning a backend whose shell
 * would return empty output. Returns the profile, or that error's message.
 */
export async function stepProfileFor(
  context: Pick<RunModuleContext, 'store' | 'repoRoot' | 'dataDir' | 'home'>,
  launchSettings: Pick<launchContext.LaunchSettings, 'cockpit'>,
  runId: string,
  stepBackend: string,
  options: { recordedProfileId?: string | undefined; stepId?: string | undefined; phase?: 'step-open' | 'continue' },
): Promise<StepProfile | string> {
  try {
    return await launchContext.agentEnvForStep(context, launchSettings.cockpit, runId, stepBackend, options);
  } catch (err) {
    if (err instanceof AgentTempDirError) return err.message;
    throw err;
  }
}

/**
 * Pre-launch revalidation (hearsay-tools/cezarion#1632). Stop, a stopped execution, a replaced
 * active run or a root Finish can arrive while provisioning awaits. Then this launch's CI tools
 * and delegation are revoked, and the run state forgets each one only while it is still this
 * launch's. The caller settles the run.
 */
export function launchStale(
  context: Pick<RunModuleContext, 'store'>,
  deps: Pick<LaunchPreambleDeps, 'facade' | 'workerExecutions'>,
  runId: string,
  state: ActiveRun,
  launchParts: ResolvedLaunchParts,
  ciTools: LaunchCiTools,
): boolean {
  const launchRun = context.store.getRun(runId);
  if (!(state.liveSession.cancelled
    || workerExecutionStopped(context.store, runId, id => deps.workerExecutions.isStopped(id))
    || deps.facade.active.get(runId) !== state
    || (launchRun && executionBlockedByRootFinish(context.store, launchRun)))) return false;
  ciTools?.revoke();
  if (state.liveSession.revokeCiTools === ciTools?.revoke) state.liveSession.clearCiRevoker();
  launchParts.revokeAll();
  if (state.liveSession.revokeLaunch === launchParts.revokeAll) state.liveSession.clearLaunchRevoker();
  return true;
}

/** A launch's opening message (hearsay-tools/cezarion#1632): the body, the open-waits footer, the
 *  resume context of a Continue's checkpoint, then the session-start context in front. Native
 *  resumes (`resume: true`) refresh the handoff file on disk and hold the context prefix only as a
 *  missing-session fallback instead of re-injecting it into the resumed session
 *  (hearsay-tools/squawk#4690). */
export function launchOpening(
  context: Pick<RunModuleContext, 'store' | 'repoRoot' | 'dataDir' | 'home'>,
  runId: string,
  state: ActiveRun,
  stepId: string,
  launch: { body: string; ciTools: LaunchCiTools; checkpoint?: RunRecord['continuationMessage']; resume?: boolean; fallbackForSkill?: boolean },
): LaunchOpening {
  const footer = runOpenWaitsFooter(context.store.getRun(runId));
  const prompt = withResumeContext(footer ? `${launch.body}\n\n${footer}` : launch.body, launch.checkpoint);
  if (launch.resume) {
    const fallback = launchContext.sessionContextFor(context, runId, state, stepId, launch.fallbackForSkill ? '' : prompt, { recordEvent: false });
    return {
      userPrompt: prompt,
      handoffInjected: false,
      ...(fallback.prefix ? { resumeFallbackContextPrefix: fallback.prefix } : {}),
    };
  }
  const sessionContext = launchContext.sessionContextFor(context, runId, state, stepId, prompt);
  return { userPrompt: sessionContext.prefix + prompt, handoffInjected: sessionContext.handoffInjected };
}

/**
 * The system prompt after the skill playbook (hearsay-tools/cezarion#1632): the run's extra
 * prompt, the launch parts in their order, then the handoff contract.
 */
export function launchSystemTail(launch: {
  extraSystemPrompt: string | undefined;
  launchParts: ResolvedLaunchParts;
  ciTools: LaunchCiTools;
  handoffInjected: boolean;
  /** The session's runner: one that reports its native subagents is taught to end its turn while they run. */
  runner?: string | undefined;
}): string {
  return composeSystemPrompt(
    launch.extraSystemPrompt,
    ...launch.launchParts.prompts,
    handoffInstructions({ handoffInjected: launch.handoffInjected, nativeSubagents: reportsNativeSubagents(launch.runner) }),
  );
}

/** The merged session env and its granted directories, shared by step launch and Continue. */
export function launchSessionEnvironment(
  runsDir: string,
  launch: {
    profileEnv: StepProfile['env'];
    launchParts: ResolvedLaunchParts;
    ciTools: LaunchCiTools;
  },
): { env: Record<string, string>; additionalDirectories: string[] } {
  const env = { ...launch.profileEnv, ...launch.launchParts.env, ...launch.ciTools?.env };
  return { env, additionalDirectories: agentDirectories(runsDir, env) };
}

/** Some adapters return assistant text only in their final result. Preserve that
 * evidence for collection without duplicating an already persisted transcript. */
export function persistWorkerAssistantResult(context: Pick<RunModuleContext, 'store'>, runId: string, stepId: string, text: string): void {
  if (context.store.getRun(runId)?.delegation?.role !== 'worker' || !text.trim()) return;
  const present = context.store.eventLog.readEvents(runId).some(event => {
    if (event.stepId !== stepId) return false;
    const item = event.item as { kind?: string; role?: string; text?: string; parentItemId?: string } | undefined;
    return (event.type === 'text' && typeof event.text === 'string' && !!event.text.trim()) ||
      (event.type === 'item.completed' && item?.kind === 'message' && item.role === 'assistant' && !item.parentItemId && !!item.text?.trim());
  });
  if (!present) context.store.eventLog.appendEvent(runId, { type: 'text', text, stepId });
}

/**
 * Protocol-v2 sink for one agent session (R2 step 2.1): the runner's
 * `onUiEvent` stream flows through here. Persisted snapshots ride the same
 * NDJSON file as v1 (the store stamps `seq`/`ts`, `appendEvent` fans them
 * out live too); coalesced `item.delta` flushes go out live-only via
 * `emitEphemeral` — raw deltas never hit disk (spec §performance
 * guardrails). One sink per session: cumulative usage dedup and the
 * item-shape cache are session-scoped, like the mapper state feeding them.
 */
export function makeUiSink(context: Pick<RunModuleContext, 'store'>, runId: string, stepId: string): UiEventSink {
  return new UiEventSink({
    persist: (event) => context.store.eventLog.appendEvent(runId, { ...event, stepId }),
    emitLive: (event) => context.store.eventLog.emitEphemeral(runId, { ...event, stepId }),
  });
}

/** Each run's open top-level v2 items: their deltas show the model working. */
const openModelItems = new WeakMap<ActiveRun, Set<string>>();

/** Native backend asks arrive before turn-end. Persist and park immediately
 * so the cockpit shows attention and the run releases its workspace slot. */
export function handleRunnerUiEvent(context: RunModuleContext, host: SessionHelperHost, runId: string, state: ActiveRun, sink: UiEventSink, event: UiEvent, emitting: AgentSession | undefined): void {
  if (isDisposedDelegatedRun(context.store, context.disposed, runId)) return;
  recordUsageUiEvent(context.store, runId, state, event);
  const ask = askPayloadOf(event);
  if (ask) {
    if (state.liveSession.cancelled) return;
    handleNativeAskRequested(context, host, runId, state, sink, event, ask);
    return;
  }
  sink.handle(event);
  if (state.liveSession.cancelled) return;
  host.subagentWaits.trackEvent(runId, state, event);
  host.turnNudges.noteNoWaitNudgeContent(runId, state, emitting, event);
  host.turnNudges.noteNudgeActivity(runId, state, emitting, event);
  noteModelWork(state, event);
  if (isRunnerActivity(event)) {
    // Activity answers the nudge. A refused one's bound was the idle timer. One still owed its
    // acknowledgement stays until it arrives (hearsay-tools/squawk#2443).
    const refused = state.boundary.nudge?.state === 'refused';
    if (state.boundary.nudge && !nudgeAwaitsAcknowledgement(state, state.liveSession.session)) retireNudge(state);
    if (refused) clearIdleTimer(state);
    clearHeldHumanInputTimer(state);
    transitionTurnBoundary(state, { kind: 'turn-started', phase: 'clear-boundary', session: state.liveSession.session });
  }
  if (event.type === 'permission.requested') {
    handlePermissionRequested(context, host, runId, state, event.requestId);
    return;
  }
  if (event.type === 'permission.resolved' && state.liveSession.resolvePermission(event.requestId)) {
    handlePermissionResolved(context, host, runId, state, state.liveSession.pendingPermissions);
    return;
  }
  // Pi can resume autonomously when an async subagent completes — the mapper
  // synthesizes a parent `turn.started` for that work (#61). Nested child
  // items without a parent turn must not unpark monitoring or worker waits (#121).
  // A list worker park (hearsay-tools/cezarion#1235), Squawk's completion wait included
  // (hearsay-tools/cezarion#1301), resumes the same way. A parent turn the runner starts itself, not
  // inside Squawk's own write, closes the subagent wait and every timer (hearsay-tools/cezarion#2431).
  if (host.line.isParked(runId) && (host.line.inPool(runId) || host.wakeAdmission.parkedOnWorkers(runId)) && isRunnerActivity(event)) {
    if (!state.inputState.writingInput) host.subagentWaits.supersedeOnRunnerResume(runId);
    host.inputDelivery.resumeParkedRun(runId, state);
  }
}

/** Streamed v2 model work is real content, as v1 text is: the harness is working. */
function noteModelWork(state: ActiveRun, event: UiEvent): void {
  let open = openModelItems.get(state);
  if (!open) { open = new Set(); openModelItems.set(state, open); }
  if (!topLevelModelWork(open, event)) return;
  clearUnreadInputTimer(state);
  clearHeldHumanInputTimer(state);
}

export function handlePermissionRequested(context: RunModuleContext, host: SessionHelperHost, runId: string, state: ActiveRun, requestId: string): void {
  state.liveSession.requestPermission(requestId);
  host.humanWaits.prepareHumanAsk(state);
  state.liveSession.session?.discardQueuedMessages();
  clearIdleTimer(state);
  host.subagentWaits.endParkHold(runId, state);
  clearUnreadInputTimer(state);
  clearHeldHumanInputTimer(state);
  host.line.leavePool(runId); // released below; its waits stay open
  host.line.park(runId);
  context.store.move(runId, 'park', { hasPendingPermission: true }, { stepId: state.liveSession.currentStepId });
  host.line.releaseSlot();
  // Authorization is the human's, even when this run is an owned worker.
}

export function handlePermissionResolved(context: RunModuleContext, host: SessionHelperHost, runId: string, state: ActiveRun, pendingPermissions: ReadonlySet<string>): void {
  if (!pendingPermissions.size) {
    context.store.updateRun(runId, { hasPendingPermission: false });
    transitionTurnBoundary(state, { kind: 'human-wait-opened', phase: 'refresh-question', session: state.liveSession.session, pending: hasPendingHumanAsk(runId, id => pendingHumanAskSeq(context.store.transcriptFacts, id)) });
    if (!state.boundary.pendingHumanAsk && state.liveSession.sessionLive && !context.store.getRun(runId)?.stopping) {
      host.inputDelivery.resumeParkedRun(runId, state);
      host.inputDelivery.flushAgentInputs(runId);
    }
  }
}

export function handleNativeAskRequested(
  context: RunModuleContext,
  host: SessionHelperHost,
  runId: string,
  state: ActiveRun,
  sink: UiEventSink,
  event: UiEvent,
  ask: NonNullable<ReturnType<typeof askPayloadOf>>,
): void {
  const parsed = askRequestOf(ask);
  if (!parsed) {
    sink.handle(event);
    return;
  }
  sink.flushAll();
  host.humanWaits.prepareHumanAsk(state);
  host.humanWaits.withdrawSquawkHumanWaits(runId);
  const nativeAsk: NativeAskInput = {
    requestId: ask.requestId,
    questions: parsed.questions,
    ...(parsed.context !== undefined ? { context: parsed.context } : {}),
  };
  host.questionCards.openNativeAskCard(runId, state, nativeAsk);
  host.line.park(runId);
  context.store.move(runId, 'park', {}, { stepId: state.liveSession.currentStepId });
  // The open turn holds the question; the idle close drops it, and the answer reopens the session.
  host.turnSettler.holdNativeAsk(runId, state);
  host.line.releaseSlot();
  host.workerQuestions.routeWorkerQuestion(runId);
}
