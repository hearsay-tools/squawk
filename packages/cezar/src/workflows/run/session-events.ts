import { transitionTurnBoundary } from './turn-boundary.ts';
import { nudgeAwaitsAcknowledgement, retireNudge, type TurnNudges } from './turn-nudges.ts';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { askPayloadOf, askRequestOf } from '@open-mercato/cezar-contract/pending-ask';
import type { RunEvent, RunRecord } from '../../runs/store.ts';
import { runDataDir } from '../../legacy-runs.ts';
import { hasNonEmptyProductEnv } from '../../core/product-env.ts';
import { AgentTempDirError } from '../../runs/agent-tmpdir.ts';
import { ToolsUnavailableError } from '../../ci-wait/errors.ts';
import { buildChildEnv } from '../../core/agent-env.ts';
import { disposeExecution, ExecutionPolicyError, prepareExecution } from '../../core/execution-policy-registry.ts';
import { GithubAgentsLoginError } from '../../core/github-login-runtime.ts';
import { createLaunchCleanup, type LaunchCleanup, type ResolvedLaunchParts } from '../../core/launch-registry.ts';
import { sessionInstructions } from '../../session-instructions.ts';
import type { UiEvent } from '../../core/ui-events.ts';
import { runOpenWaitsFooter } from '../waits.ts';
import { agentDirectories, composeSystemPrompt, withResumeContext } from './prompts.ts';
import { executionBlockedByRootFinish, isDisposedDelegatedRun, workerExecutionStopped } from './run-guards.ts';
import { hasPendingHumanAsk, pendingHumanAskSeq } from './pending-ask-facts.ts';
import { clearIdleTimer, clearHeldHumanInputTimer, clearUnreadInputTimer } from './input-timers.ts';
import { isRunnerActivity } from './turn-markers.ts';
import { recordReportedCost, recordUsageUiEvent } from './usage-accounting.ts';
import type { BriefDelivery, ExecutionEmit, FacadeHost, LaunchCiTools, LaunchOpening, RunModuleContext, SessionTurn, StepProfile } from './types.ts';
import type { RunLine } from './run-line.ts';
import type { HumanWaits } from './human-waits.ts';
import type { InputDelivery } from './input-delivery.ts';
import type { WakeAdmission } from './wake-admission.ts';
import type { SubagentWaits } from './subagent-waits.ts';
import type { WorkerQuestions } from './worker-questions.ts';
import type { QuestionCards, NativeAskInput } from './question-card-actions.ts';
import { matchesDone, type TurnSettler } from './turn-settler.ts';
import type { TurnBookkeeper } from './turn-bookkeeping.ts';
import type { TaskExecutions } from './task-executions.ts';
import * as launchContext from './launch-context.ts';
import * as squawkTools from './squawk-tools.ts';
import type { AgentEvent, AgentRunner, AgentRunSpec, AgentSession } from '../../core/agent-runner.ts';
import { RUNNER_FACTS } from '../../core/runner-facts.ts';
import { resolveRunnerId } from '../../core/runner-registry.ts';
import { openedInPlaceOfResume } from '../../core/skill-trigger.ts';
import type { SessionContext } from '../../session-context.ts';
import { readOpeningBrief } from './task-brief-opening.ts';
import { topLevelModelWork } from '../../core/managed-session.ts';
import { UiEventSink } from '../../runs/ui-event-sink.ts';
import type { ActiveRun } from '../active-run.ts';
import { nativeTimerDelay } from './turn-markers.ts';
import { reportsNativeSubagents } from './subagent-waits.ts';

export interface SessionEventDeps {
  readonly inputDelivery: Pick<InputDelivery, 'handleReceiptEvent' | 'retireUnreadInputs' | 'readBundledInputs'>;
  readonly turnBookkeeper: Pick<TurnBookkeeper, 'trackTurnEnd'>;
  readonly turnSettler: Pick<TurnSettler, 'endTurn' | 'settleRunnerFault'>;
}

export interface LaunchPreambleDeps {
  readonly facade: Pick<FacadeHost, 'active' | 'briefForge' | 'ciResources' | 'squawkToolHandlers'>;
  readonly launchSettings: Pick<launchContext.LaunchSettings, 'cockpit' | 'launchSession'>;
  readonly workerExecutions: Pick<TaskExecutions, 'isStopped'>;
}

export interface SessionLaunchDeps extends LaunchPreambleDeps, SessionEventDeps {
  readonly sessionHelperHost: SessionHelperHost;
}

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
    if (event.type === 'error' && deferRunnerFault(context, runId, state, stepId, turn, emitting, event.message)) return;
    if (deps.inputDelivery.handleReceiptEvent(runId, state, turn, event, stepId, emit, emitting)) return;
    // Publish the last buffered output before either boundary reaches store listeners. The v2
    // sink already flushed at turn.completed when present; a second flush is a no-op.
    if (event.type === 'turn-end') sink.flushAll();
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
      markTurnBoundary(deps.inputDelivery, runId, state, event);
      if (turn.runnerErrors || !acknowledge()) return;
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
 *  far (spec 2026-12-03 P5). `refusal`: the lifecycle tools could not start
 *  (hearsay-tools/cezarion#2397), the task's execution policy refused (ADR 0090) or the Agents
 *  login failed its check, so this launch spawns nothing; its launch parts are already revoked and
 *  the caller settles the run with the message. `scope` is the one every process of the session
 *  starts in. */
export async function launchPreamble(
  context: RunModuleContext,
  deps: LaunchPreambleDeps,
  runId: string,
  state: ActiveRun,
  profileEnv: Readonly<Record<string, string>>,
  runner?: string,
  opening: LaunchTarget = { resume: false },
): Promise<{ launchParts: ResolvedLaunchParts; ciTools: LaunchCiTools; scope?: AgentRunSpec['scope']; stale: boolean; refusal?: string; brief?: string | undefined }> {
  state.liveSession.revokeLaunch?.();
  state.liveSession.clearLaunchRevoker();
  const cleanup = createLaunchCleanup();
  state.liveSession.installLaunchRevoker(cleanup.revokeAll);
  let launchParts: ResolvedLaunchParts;
  let brief: string | undefined;
  try {
    // Read before the cancellation checks below, which also cover this await (hearsay-tools/cezarion#1576).
    launchParts = await launchContext.launchParts(context, deps.launchSettings, runId, profileEnv, runner, cleanup);
    state.liveSession.captureAgentsLogin(launchParts.agentsLogin);
    brief = await launchBrief(context, deps, runId, opening, runner);
  } catch (error) {
    cleanup.revokeAll();
    if (state.liveSession.revokeLaunch === cleanup.revokeAll) state.liveSession.clearLaunchRevoker();
    if (!(error instanceof GithubAgentsLoginError)) throw error;
    const none: ResolvedLaunchParts = { env: {}, prompts: [], restrictCrossSessionMessaging: false, revokeAll: cleanup.revokeAll, revokeSession: () => undefined };
    // The check waits for GitHub, so a Stop or Finish can come before its refusal.
    return { launchParts: none, ciTools: undefined, stale: launchStale(context, deps, runId, state, none, undefined), refusal: error.message };
  }
  if (launchStale(context, deps, runId, state, launchParts, undefined)) {
    return { launchParts, ciTools: undefined, stale: true };
  }
  let ciTools: LaunchCiTools;
  let scope: AgentRunSpec['scope'];
  let refusal: string | undefined;
  try {
    ciTools = await squawkTools.provisionCiSession(context, deps.facade, runId, state, { ...profileEnv, ...launchParts.env }, launchParts.revokeSession);
    scope = await launchScope(context, runId, state, runner, { profileEnv, launchParts, ciTools }, cleanup);
  } catch (error) {
    revokeCiTools(state, ciTools);
    if (!(error instanceof ToolsUnavailableError || error instanceof ExecutionPolicyError)) {
      launchParts.revokeAll();
      if (state.liveSession.revokeLaunch === launchParts.revokeAll) state.liveSession.clearLaunchRevoker();
      throw error;
    }
    refusal = error.message;
  }
  const stale = launchStale(context, deps, runId, state, launchParts, ciTools);
  if (stale || refusal === undefined) return { launchParts, ciTools, scope, stale, brief };
  launchParts.revokeAll();
  if (state.liveSession.revokeLaunch === launchParts.revokeAll) state.liveSession.clearLaunchRevoker();
  return { launchParts, ciTools: undefined, stale: false, refusal };
}

function revokeCiTools(state: ActiveRun, ciTools: LaunchCiTools): void {
  ciTools?.revoke();
  if (state.liveSession.revokeCiTools === ciTools?.revoke) state.liveSession.clearCiRevoker();
}

function stringEnvEntries(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** The scope of one agent launch. For a task with an execution policy, the provider prepares the
 *  launch first, from the runner's curated child environment and granted directories (ADR 0090). */
async function launchScope(
  context: RunModuleContext, runId: string, state: ActiveRun, runner: string | undefined,
  launch: Parameters<typeof launchSessionEnvironment>[1], cleanup: LaunchCleanup,
): Promise<AgentRunSpec['scope']> {
  const policy = context.store.getRun(runId)?.executionPolicy;
  if (!policy || state.liveSession.cancelled) return context.store.taskExecutions.spawnScope(runId);
  const { env, additionalDirectories } = launchSessionEnvironment(sessionRunsDir(context, runId), launch);
  const resolvedRunner = resolveRunnerId(runner);
  const facts = { runner: resolvedRunner, additionalDirectories };
  const childEnv = stringEnvEntries(buildChildEnv({ backend: resolvedRunner, extraEnv: env }));
  const abort = new AbortController();
  cleanup.add(() => abort.abort());
  const prepared = await prepareExecution(
    policy,
    { ...facts, runId, repoRoot: context.repoRoot, cwd: state.liveSession.cwd, env: childEnv },
    { signal: abort.signal },
  );
  cleanup.add(() => disposeExecution(prepared));
  return context.store.taskExecutions.spawnScope(runId, { launch: { ...facts, prepared } });
}

export const sessionRunsDir = (context: Pick<RunModuleContext, 'dataDir'>, runId: string): string => join(runDataDir(context.dataDir, runId), 'runs');

/** Whether a launch resumes a native session, and the operator message that it sends. */
export interface LaunchTarget { resume: boolean; message?: RunEvent | undefined }

/** A resume waits for a brief that only a replacement session gets, so its forge reads are short. */
const RESUME_FORGE_MS = 300;

/** The brief this launch can open with. A resume on a runner that never replaces a missing session has no use
 *  for one, so nothing is read. A launch never fails because its brief could not be read. */
async function launchBrief(
  context: RunModuleContext, deps: LaunchPreambleDeps, runId: string, { resume, message }: LaunchTarget, runner: string | undefined,
): Promise<string | undefined> {
  if (resume && RUNNER_FACTS[resolveRunnerId(runner)]!.missingSessionOnResume !== 'replaced') return undefined;
  try {
    const run = context.store.getRun(runId);
    if (!run) return undefined;
    return await readOpeningBrief({
      store: context.store, repoRoot: context.repoRoot, projectId: deps.launchSettings.cockpit?.projectId ?? '',
      resolveForge: async () => await deps.facade.briefForge?.() ?? null, ...(resume ? { forgeMs: RESUME_FORGE_MS } : {}),
    }, run, message);
  } catch (error) {
    console.warn(`[hsq] the brief of task ${runId} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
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

/** Interrupt once, but wait for the final receipts before choosing a diagnostic or a fatal error. */
function deferRunnerFault(context: RunModuleContext, runId: string, state: ActiveRun, stepId: string,
  turn: SessionTurn, session: AgentSession | undefined, message: string): boolean {
  if (turn.sessionError || !matchesDone(context.store.getRun(runId), state, stepId, turn)) return false;
  const errors = turn.runnerErrors ??= [];
  errors.push(message);
  if (errors.length === 1 && session?.open) session.interrupt();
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
  inputDelivery: Pick<InputDelivery, 'retireUnreadInputs' | 'readBundledInputs'>,
  runId: string,
  state: ActiveRun,
  event: Extract<AgentEvent, { type: 'turn-end' }>,
): void {
  inputDelivery.retireUnreadInputs(runId, state, event.unconsumedInputIds ?? [], false);
  inputDelivery.readBundledInputs(runId, state);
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
  revokeCiTools(state, ciTools);
  launchParts.revokeAll();
  if (state.liveSession.revokeLaunch === launchParts.revokeAll) state.liveSession.clearLaunchRevoker();
  return true;
}

/** A launch's opening message (hearsay-tools/cezarion#1632): the body, the open-waits footer, the
 *  resume context of a Continue's checkpoint, then the session-start context in front. Native
 *  resumes (`resume: true`) hold the context prefix only as a
 *  missing-session fallback instead of re-injecting it into the resumed session
 *  (hearsay-tools/squawk#4690). */
export function launchOpening(
  context: Pick<RunModuleContext, 'store' | 'repoRoot' | 'dataDir' | 'home'>,
  runId: string,
  state: ActiveRun,
  stepId: string,
  launch: { body: string; ciTools: LaunchCiTools; checkpoint?: RunRecord['continuationMessage']; resume?: boolean; fallbackForSkill?: boolean; brief?: string | undefined },
): LaunchOpening {
  const run = context.store.getRun(runId);
  const footer = runOpenWaitsFooter(run);
  const openAsks = launchContext.openHumanWaitsNotice(run);
  const body = [launch.body, footer, openAsks].filter(Boolean).join('\n\n');
  const prompt = withResumeContext(body, launch.checkpoint);
  if (launch.resume) {
    const fallback = launchContext.sessionContextFor(context, runId, state, stepId, launch.fallbackForSkill ? '' : prompt, { recordEvent: false, brief: launch.brief });
    return {
      userPrompt: prompt,
      ...(fallback.prefix ? { resumeFallbackContextPrefix: fallback.prefix } : {}),
      brief: briefDelivery(launch.brief, fallback),
    };
  }
  const sessionContext = launchContext.sessionContextFor(context, runId, state, stepId, prompt, { brief: launch.brief });
  return { userPrompt: sessionContext.prefix + prompt, brief: briefDelivery(launch.brief, sessionContext) };
}

/** The context has no block only when a slash command keeps the start of the message. */
export function briefDelivery(brief: string | undefined, context: SessionContext): BriefDelivery | undefined {
  if (brief === undefined) return undefined;
  return context.briefBytes === undefined ? { form: 'pointer' } : { form: 'block', bytes: context.briefBytes };
}

const briefPointer = (runId: string) => `This task did work before this session. Run \`hsq task brief ${runId}\` before you act.`;

/** The system prompts of a launch whose opening message has no room for the brief block. A session
 *  that resumes has a brief only on a runner that can replace it. Such a runner takes the pointer in its
 *  fallback prompt, or sends one system prompt to both sessions, and then the line is conditional. */
export function withBriefPointer(
  runId: string, systemPrompt: string, delivery: BriefDelivery | undefined, resume: boolean,
  runner: Pick<AgentRunner, 'specSupport'>,
): { systemPrompt: string; resumeFallbackSystemPrompt?: string } {
  if (delivery?.form !== 'pointer') return { systemPrompt };
  const pointer = briefPointer(runId);
  if (!resume) return { systemPrompt: composeSystemPrompt(systemPrompt, pointer) };
  if (runner.specSupport.resumeFallbackSystemPrompt.honored) return { systemPrompt, resumeFallbackSystemPrompt: composeSystemPrompt(systemPrompt, pointer) };
  return { systemPrompt: composeSystemPrompt(systemPrompt, `If this conversation has no earlier messages: ${pointer}`) };
}

/** Records the brief once the runner has sent an opening that carries it. The prompt of a session
 *  that resumed carries none, and a session that never accepts its opening records none. */
export function reportBriefDelivery(
  context: Pick<RunModuleContext, 'store' | 'disposed'>, runId: string, stepId: string, session: AgentSession, spec: AgentRunSpec, delivery: BriefDelivery | undefined,
): void {
  if (!delivery) return;
  const sent = async () => {
    await session.openingReady;
    if (context.disposed() || (spec.resume && !openedInPlaceOfResume(spec))) return;
    const how = delivery.form === 'block' ? `applied (${delivery.bytes} B)` : 'pointer (slash command)';
    context.store.eventLog.appendEvent(runId, { type: 'lifecycle', stepId, message: `session context: brief ${how}` });
  };
  // A failed opening rejects here and settles the run through the session's own result.
  void sent().catch(() => undefined);
}

/**
 * The system prompt after the skill playbook (hearsay-tools/cezarion#1632): the run's extra
 * prompt, the launch parts in their order, then Squawk's session instructions.
 */
export function launchSystemTail(launch: {
  extraSystemPrompt: string | undefined;
  launchParts: ResolvedLaunchParts;
  ciTools: LaunchCiTools;
  /** The session's profile env: `HSQ_TASK_DIR` in it adds the notes folder. */
  profileEnv: StepProfile['env'];
  /** The session's runner: one that reports its native subagents is taught to end its turn while they run. */
  runner?: string | undefined;
}): string {
  return composeSystemPrompt(
    launch.extraSystemPrompt,
    ...launch.launchParts.prompts,
    sessionInstructions({ taskDir: hasNonEmptyProductEnv('TASK_DIR', launch.profileEnv), nativeSubagents: reportsNativeSubagents(launch.runner) }),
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
