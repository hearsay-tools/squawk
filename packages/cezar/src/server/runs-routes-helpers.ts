import type { Context, Next } from 'hono';
import type { ApiRun, ArchivedRunsResponse, RunSummary, TaskRemoveResult, WaitDisplay } from '@open-mercato/cezar-contract';
import { ARCHIVED_RUNS_PAGE_DEFAULT } from '@open-mercato/cezar-contract/run-limits';
import type { AutomationNames } from '@open-mercato/cezar-contract/run-search';
import { cardUiDescriptorSchema, isOpenCardPhase, type CardUiDescriptor } from '@open-mercato/cezar-contract/cards';
import { latestSession } from '@open-mercato/cezar-contract/run-predicates';
import { removedRunnerMessage } from '@open-mercato/cezar-contract/runner';
import { loadConfig } from '../config.ts';
import { AGENT_MODELS_LOCKED_ERROR, agentModelsLocked } from '../core/agent-model-policy.ts';
import { profileEnv } from '../core/agent-profiles.ts';
import { cardKind, cardKindsSealed } from '../core/card-kind-registry.ts';
import {
  activeTaskFilters,
  prepareCockpitTaskRowLabels,
  projectCockpitTaskFilters,
  type ActiveCockpitTaskFilters,
  type CockpitTaskRowLabelProject,
  type PreparedCockpitTaskRowLabels,
} from '../core/cockpit-items.ts';
import { delegationFailure } from '../core/delegation-error.ts';
import { currentUsage } from '../core/process-usage.ts';
import type { ProviderId } from '../core/provider-auth.ts';
import { resumeCommand } from '../core/runner-cli.ts';
import { resolveRunnerId, runnerDefinition } from '../core/runner-registry.ts';
import type { CoreSessionController } from '../core/session-controller.ts';
import { shellQuote, withEnvPrefix } from '../core/shell-env.ts';
import { isTaskActor } from '../core/task-actor-policy.ts';
import type { Home } from '../home/home.ts';
import type { RunLookup } from '../runs/ports.ts';
import type { RunRecord } from '../runs/store.ts';
import { supervisorIdOf } from '../runs/task-rights.ts';
import { pendingHumanAskSeq } from '../workflows/run/pending-ask-facts.ts';
import type { AnswerPendingQuestionOptions } from '../workflows/run/pending-question-answer.ts';
import { isNativeQuestionCard, openQuestionCards, questionCardTarget, soleOpenQuestionCard } from '../workflows/run/question-cards.ts';
import { questionCardAskSeq } from '../core/question-card.ts';
import { toPastedContent } from '../workflows/pasted-content.ts';
import { isUntouchedCancelledRun } from '../workflows/run/run-guards.ts';
import { projectWaitDisplay } from '../workflows/run/wait-display.ts';
import type { TaskCleanupFactory, TaskCleanupPort } from '../workspaces/task-cleanup.ts';
import { removeTaskWorkspace } from '../workspaces/task-removal.ts';
import { deletePlainWorkspaceReceipts } from '../workspaces/workspace.ts';
import type { ProjectContext } from './project-context.ts';
import { deleteWorkerFamily } from './delete-worker-family.ts';
import { adoptFallbackControl } from './project-run-files.ts';
import { continueRunProviders } from './provider-action-gate.ts';
import { runCheckout } from './run-checkout.ts';
import type {
  ProjectApiEnv,
  ProviderStatusBundle,
  ResolveWorkspaceProfileFn,
  ServerCapabilitiesFn,
} from './server-types.ts';

export const UNREADABLE_RUN_ERROR = `this run could not be read by this Squawk: its record in runs.db does not fit this version (a newer Squawk may have written it). It is left in the database untouched.`;

export const MAX_QUEUED_MESSAGES = 20;
export const MAX_QUEUED_ATTACHMENTS = 8;
export const MAX_FOLDED_TASK_CHARS = 200_000;

export const IMAGE_TYPES: Record<string, string> = {
  img: 'application/octet-stream',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export const FILE_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
};

export function foldedLength(task: string, stack: Array<{ text: string }>): number {
  return [task, ...stack.map((m) => m.text)]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join('\n\n').length;
}

function withRunSummaryProjections(
  summary: RunSummary,
  active: ActiveCockpitTaskFilters,
  rowLabels: PreparedCockpitTaskRowLabels | undefined,
): RunSummary {
  const usage = currentUsage(summary.id);
  const projected = projectCockpitTaskFilters(summary, process.env, active);
  const cockpitRowLabels = rowLabels?.project(summary);
  if (!usage && !projected.cockpitFilters && !projected.cockpitFilterUnknown && !cockpitRowLabels) {
    if (
      summary.cockpitFilters === undefined
      && summary.cockpitFilterUnknown === undefined
      && summary.cockpitRowLabels === undefined
    ) return summary;
    const { cockpitFilters: _filters, cockpitFilterUnknown: _unknown, cockpitRowLabels: _labels, ...rest } = summary;
    return rest;
  }
  const { cockpitFilters: _filters, cockpitFilterUnknown: _unknown, cockpitRowLabels: _labels, ...base } = summary;
  return {
    ...base,
    ...(usage ? { usage } : {}),
    ...projected,
    ...(cockpitRowLabels ? { cockpitRowLabels } : {}),
  };
}

export function withLiveUsage(
  summary: RunSummary,
  project?: CockpitTaskRowLabelProject,
): RunSummary {
  const rowLabels = project ? prepareCockpitTaskRowLabels(project, process.env) : undefined;
  return withRunSummaryProjections(summary, activeTaskFilters(process.env), rowLabels);
}

export function withLiveUsageList(
  summaries: readonly RunSummary[],
  project?: CockpitTaskRowLabelProject,
  preparedLabels?: PreparedCockpitTaskRowLabels,
): RunSummary[] {
  if (summaries.length === 0) return [];
  const active = activeTaskFilters(process.env);
  const rowLabels = preparedLabels ?? (project ? prepareCockpitTaskRowLabels(project, process.env) : undefined);
  return summaries.map((summary) => withRunSummaryProjections(summary, active, rowLabels));
}

export function listProjectedArchivedRuns(
  project: ProjectContext,
  query: { before?: string | undefined; limit?: number | undefined; q?: string | undefined },
  automationNames: AutomationNames,
): ArchivedRunsResponse | { error: string } {
  const projectInfo: CockpitTaskRowLabelProject = { id: project.id, root: project.root, dataDir: project.dataDir };
  const preparedLabels = query.q?.trim() ? prepareCockpitTaskRowLabels(projectInfo, process.env) : undefined;
  const page = project.store.queries.listArchivedRuns({
    limit: query.limit ?? ARCHIVED_RUNS_PAGE_DEFAULT,
    automationNames,
    ...(preparedLabels?.hasProviders
      ? { rowLabels: (run) => preparedLabels.project(run)?.map((label) => label.searchText ?? label.text) ?? [] }
      : {}),
    ...(query.before !== undefined ? { before: query.before } : {}),
    ...(query.q !== undefined ? { q: query.q } : {}),
  });
  if ('error' in page) return page;
  return { ...page, runs: withLiveUsageList(page.runs, projectInfo, preparedLabels) };
}

export function projectCardUis(run: RunRecord): Record<string, CardUiDescriptor> | undefined {
  if (!run.cards?.length || !cardKindsSealed()) return undefined;
  const cardUis: Record<string, CardUiDescriptor> = {};
  for (const card of run.cards) {
    if (!isOpenCardPhase(card.phase)) continue;
    const def = cardKind(card.kind);
    if (!def) continue;
    const parsedInput = def.inputSchema.safeParse(card.payload);
    if (!parsedInput.success) continue;
    try {
      const ui = def.describeUi(parsedInput.data, { run, card });
      const validated = cardUiDescriptorSchema.safeParse(ui);
      if (validated.success) cardUis[card.id] = validated.data;
    } catch {
      // Omit broken descriptor so one bad card never breaks run projection.
    }
  }
  return Object.keys(cardUis).length > 0 ? cardUis : undefined;
}

export function withCardUis(
  run: RunRecord,
  store?: RunLookup,
): RunRecord & { cardUis?: Record<string, CardUiDescriptor>; waitDisplay?: WaitDisplay } {
  const cardUis = projectCardUis(run);
  const waitDisplay = store ? projectWaitDisplay(run, store) : undefined;
  if (!cardUis && !waitDisplay) return run;
  return {
    ...run,
    ...(cardUis ? { cardUis } : {}),
    ...(waitDisplay ? { waitDisplay } : {}),
  };
}

export function withUsage(run: RunRecord, finishBlocked?: string | null, store?: RunLookup): ApiRun {
  const usage = currentUsage(run.id);
  const { sessionId, backend } = latestSession(run);
  const command = sessionId ? resumeCommand(resolveRunnerId(backend), sessionId) : null;
  const cardUis = projectCardUis(run);
  const waitDisplay = store ? projectWaitDisplay(run, store) : undefined;
  return {
    ...run,
    ...(usage ? { usage } : {}),
    ...(command ? { cliResumeCommand: command } : {}),
    ...(runnerDefinition(resolveRunnerId(backend)).cli.interactive === false ? { cliHandoff: false as const } : {}),
    ...(finishBlocked !== undefined ? { finishBlocked } : {}),
    ...(cardUis ? { cardUis } : {}),
    ...(waitDisplay ? { waitDisplay } : {}),
  };
}

export function openHandoffCheckout(c: Context<ProjectApiEnv>, capabilities: ServerCapabilitiesFn, suffix = '') {
  const checkout = runCheckout(c.get('project'), c.req.param('id')!, 'open');
  if ('status' in checkout) return checkout;
  return !capabilities().localHandoff
    ? { status: 409 as const, body: { error: `local handoff is disabled — this cockpit runs in hosted mode (CEZ_REMOTE)${suffix}` } }
    : checkout;
}

export async function handoffEnv(
  resolveWorkspaceProfile: ResolveWorkspaceProfileFn,
  provider: ProviderId,
  profileId: string | undefined,
): Promise<{ env: Record<string, string> } | { error: string }> {
  const resolved = await resolveWorkspaceProfile(provider, profileId);
  if ('error' in resolved) {
    return { error: `this session belongs to an account that no longer exists (${profileId})` };
  }
  const { profile } = resolved;
  return { env: profile.isDefault ? {} : profileEnv(provider, profile.path) };
}

export function handoffFallbackCommand(cwd: string, command: string, env: Record<string, string>): string | null {
  const prefixed = withEnvPrefix(command, env, process.platform);
  return prefixed === null ? null : `cd ${shellQuote(cwd)} && ${prefixed}`;
}

export async function requireRunControl(c: Context<ProjectApiEnv>, next: Next) {
  if (isTaskActor(c.get('actor'))) return next();
  const id = c.req.param('id');
  const project = c.get('project');
  if (c.req.method === 'GET' || c.req.method === 'HEAD' || id === undefined || !project) return next();
  const { store, manager } = project;
  if (store.claims.runOwnership(id) === 'orphaned') {
    const stop = c.req.method === 'POST' && c.req.path.endsWith('/cancel');
    if (await manager.adoptOrphanedRun(id, { stop }) && stop && store.getRun(id)?.status === 'cancelled') c.set('stoppedOnAdoption', true);
  }
  const refusal = store.claims.writeRefusal(id);
  if (!refusal) return next();
  return c.req.path.endsWith('/worker-destroy')
    ? c.json({ code: 'incompatible_state' as const, error: refusal }, 409)
    : c.json({ error: refusal }, 409);
}

export async function skipFallbackAdoptForTask(c: Context<ProjectApiEnv>, next: Next) {
  if (isTaskActor(c.get('actor'))) return next();
  return adoptFallbackControl(c, next);
}

export function createCleanupResolver(
  sessionController: CoreSessionController | undefined,
  workerCleanup: TaskCleanupFactory | undefined,
) {
  const fallbackCleanups = new Map<string, { project: ProjectContext; port: TaskCleanupPort }>();
  const fallbackSerial = new Map<string, Promise<unknown>>();
  const serializeCleanup = <T>(key: string, operation: () => Promise<T>): Promise<T> => {
    const prior = fallbackSerial.get(key) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(operation);
    const tracked = next.finally(() => { if (fallbackSerial.get(key) === tracked) fallbackSerial.delete(key); });
    fallbackSerial.set(key, tracked);
    return next;
  };
  return (c: Context<ProjectApiEnv>, project: ProjectContext): TaskCleanupPort | undefined => {
    const fromSession = c.get('sessionCleanup') ?? sessionController?.cleanupFor(project.id);
    if (fromSession) return fromSession;
    if (!workerCleanup) return undefined;
    const cached = fallbackCleanups.get(project.id);
    if (cached?.project === project) return cached.port;
    cached?.port.detach();
    const port = workerCleanup(project, () => fallbackCleanups.get(project.id)?.project === project, serializeCleanup);
    fallbackCleanups.set(project.id, { project, port });
    return port;
  };
}

export function taskFailure(c: Context<ProjectApiEnv>, error: unknown) {
  const failure = delegationFailure(error);
  return c.json(failure.body, failure.status);
}

export function admitOperatorRemoval(project: ProjectApiEnv['Variables']['project'], id: string, deletion: 'worktree' | 'record') {
  const checkout = runCheckout(project, id, 'remove', {
    claim: 'publish', checksActive: true, deletion,
    nullClaimError: 'worktree cleanup pending — retry after cleanup is confirmed',
  });
  if ('status' in checkout) {
    if (checkout.status === 404 && project.store.isUnreadable(id)) {
      return { status: 409 as const, body: { error: UNREADABLE_RUN_ERROR } };
    }
    return checkout;
  }
  return checkout;
}

export function checkOperatorQueuedMessageBounds(
  run: RunRecord | undefined,
  data: { text: string; images: readonly unknown[] },
): string | undefined {
  if (run?.status !== 'queued') return undefined;
  const stack = run.queuedMessages ?? [];
  if (stack.length >= MAX_QUEUED_MESSAGES) {
    return `too many queued messages — ${MAX_QUEUED_MESSAGES} message limit`;
  }
  const stackedImages = stack.reduce((n, m) => n + (m.images?.length ?? 0), 0);
  if (stackedImages + data.images.length > MAX_QUEUED_ATTACHMENTS) {
    return `too many queued attachments — ${MAX_QUEUED_ATTACHMENTS} attachment limit across the stack`;
  }
  const prospective = foldedLength(run.task, [...stack, { text: data.text }]);
  if (prospective > MAX_FOLDED_TASK_CHARS) {
    return `prompt too long — ${MAX_FOLDED_TASK_CHARS} character limit across the task and its queued messages (would be ${prospective})`;
  }
  return undefined;
}

export async function checkOperatorContinueGates(
  project: ProjectContext,
  run: RunRecord,
  body: { askSeq?: number | undefined; model?: string | undefined; effort?: string | undefined; runner?: string | undefined },
  home: Home,
  providerActionError: ProviderStatusBundle['providerActionError'],
): Promise<{ status: 409; body: { error: string; code?: 'stale_question' } } | { untouched: boolean; original: ProviderId; target: ProviderId }> {
  const { root: repoRoot, store } = project;
  if (body.askSeq !== undefined && pendingHumanAskSeq(store.transcriptFacts, run.id) !== body.askSeq) {
    return { status: 409, body: { code: 'stale_question', error: 'Question is no longer open' } };
  }
  if (agentModelsLocked(repoRoot, process.env, home) && (body.model?.trim() || body.effort?.trim())) {
    return { status: 409, body: { error: AGENT_MODELS_LOCKED_ERROR } };
  }
  if (run.removedRunner !== undefined && body.runner === undefined) {
    return { status: 409, body: { error: removedRunnerMessage(run.removedRunner) } };
  }
  const untouched = isUntouchedCancelledRun(run);
  const { original, target, required } = await continueRunProviders(
    run, body.runner, untouched, async () => (await loadConfig(repoRoot, home)).defaultRunner,
  );
  const blocked = await providerActionError(required, { repoRoot, run, untouched, runners: { original, target } });
  if (blocked) return { status: 409, body: { error: blocked } };
  if (body.askSeq !== undefined && pendingHumanAskSeq(store.transcriptFacts, run.id) !== body.askSeq) {
    return { status: 409, body: { code: 'stale_question', error: 'Question is no longer open' } };
  }
  return { untouched, original, target };
}

export function removeOperatorWorkspace(
  project: ProjectApiEnv['Variables']['project'],
  id: string,
  home: Home,
  opts: { captureResult: boolean; recordSurvives: boolean; skipRecordUpdate?: boolean; discardWork?: boolean },
) {
  return removeTaskWorkspace(project.root, project.store, id, {
    mode: 'remove',
    home,
    stopActive: false,
    stopScope: true,
    discardWork: opts.discardWork ?? true,
    allowHeadOffTaskBranch: true,
    removeBranch: true,
    ...opts,
  });
}

export async function deleteOperatorRun(
  project: ProjectApiEnv['Variables']['project'],
  id: string,
  discardWork: boolean,
  home: Home,
  cleanup?: TaskCleanupPort | undefined,
): Promise<{ status: 200; body: TaskRemoveResult } | { status: 404 | 409; body: { error: string } }> {
  const fallbackError = project.store.retention.fallbackDeleteError(id, 'record');
  if (fallbackError) return { status: 409, body: { error: fallbackError } };
  const family = await deleteWorkerFamily(project, id, discardWork, cleanup,
    async workerId => {
      const deleted = await deleteOperatorRun(project, workerId, discardWork, home);
      return deleted.status === 200 ? undefined : deleted.body.error;
    });
  if ('refusal' in family) return { status: 409, body: { error: family.refusal } };
  // Release the family's hold and claim the root again in one synchronous step: no Continue fits between.
  family.release?.();
  const checkout = admitOperatorRemoval(project, id, 'record');
  if ('status' in checkout) return checkout;
  const { run, release } = checkout;
  try {
    let teardownWarning: string | undefined;
    let removedWorktree = false;
    if (run.delegation?.role !== 'worker') {
      const outcome = await removeOperatorWorkspace(project, id, home, {
        captureResult: false, recordSurvives: false, skipRecordUpdate: true, discardWork,
      });
      if (outcome.state !== 'complete') {
        return { status: 409, body: { error: outcome.error ?? 'worktree cleanup incomplete — retry deletion' } };
      }
      teardownWarning = outcome.teardownWarning;
      removedWorktree = Boolean(run.worktreePath) || run.workspace?.kind === 'owned';
    }
    if (supervisorIdOf(run) !== undefined) project.manager.retirePendingQuestionNotice?.(id);
    if (!project.store.retention.deleteRun(id)) {
      return { status: 409, body: { error: 'history cleanup incomplete — retry deletion' } };
    }
    await deletePlainWorkspaceReceipts(project.root, run);
    return {
      status: 200,
      body: {
        id,
        state: 'complete',
        removedWorktree,
        removedHistory: true,
        ...(teardownWarning ? { teardownWarning } : {}),
      },
    };
  } finally { release(); }
}

/** A Continue whose text answers a question card submits that card (spec R4), after the operator
 *  Continue gates. With no pick, the answer joins the card barrier's wake, which keeps the
 *  session's runner, model and effort. With a runner, model or effort pick, the answer is the
 *  person's message, delivered by this Continue with the pick: a run whose runner was removed
 *  needs a runner pick. Undefined: it answers no card. */
export async function continueQuestionCardAnswer(
  project: ProjectContext,
  run: RunRecord,
  body: Parameters<typeof checkOperatorContinueGates>[2] & { text?: string | undefined; images?: QuestionCardMessage['images'] | undefined },
  home: Home,
  providerActionError: ProviderStatusBundle['providerActionError'],
): Promise<{ status: 200 } | { status: 409; body: { code?: 'stale_question'; error: string } } | undefined> {
  const message = { text: body.text ?? '', images: body.images ?? [], askSeq: body.askSeq };
  if (questionCardMessageSeq(run, message) === undefined) return undefined;
  const gate = await checkOperatorContinueGates(project, run, { ...body, askSeq: undefined }, home, providerActionError);
  if ('status' in gate) return gate;
  const picked = body.runner !== undefined || body.model !== undefined || body.effort !== undefined;
  const submitted = questionCardMessageAnswer(project.manager, run, message, { resumes: true, ...(picked ? { continueWith: continuePick(gate, body) } : {}) })!;
  return submitted.status === 409 ? submitted : { status: 200 };
}

/** The runner, model and effort an operator Continue carries, after its gates. */
export function continuePick(
  gate: { untouched: boolean; original: ProviderId; target: ProviderId },
  body: { runner?: string | undefined; model?: string | undefined; effort?: string | undefined },
): NonNullable<AnswerPendingQuestionOptions['continueWith']> {
  return {
    runner: gate.untouched || body.runner !== undefined ? gate.target : undefined,
    ...(gate.untouched ? { originalRunner: gate.original } : {}),
    model: body.model,
    effort: body.effort,
  };
}

type QuestionCardMessage = { text: string; images: Parameters<typeof toPastedContent>[0][]; askSeq?: number | undefined };

/** Refusal message when an unbound plain message cannot enter a live session blocked on a native ask
 *  alongside another blocking card (spec R4/R5, hearsay-tools/squawk#5233). */
export function liveNativeQuestionMessageRefusal(manager: Pick<ProjectContext['manager'], 'isActive'>, run: RunRecord | undefined): string | undefined {
  if (!run || !manager.isActive?.(run.id)) return undefined;
  return openQuestionCards(run).some(isNativeQuestionCard)
    ? 'A native question is waiting for an answer; submit its question card.'
    : undefined;
}

/** The `askSeq` of the question card a message answers (spec R3, R4): the card it is bound to, or
 *  the run's one open blocking card when the message has no `askSeq`. Undefined when it answers no
 *  question card: it goes to the run as a message. */
export function questionCardMessageSeq(run: RunRecord, data: QuestionCardMessage): number | undefined {
  const sole = data.askSeq === undefined && (data.text.trim() || data.images.length) ? soleOpenQuestionCard(run) : undefined;
  const askSeq = data.askSeq ?? (sole ? questionCardAskSeq(sole) : undefined);
  return askSeq !== undefined && questionCardTarget(run, askSeq) ? askSeq : undefined;
}

/** A message that answers a question card submits it (`questionCardMessageSeq`). One with images
 *  is delivered as itself; with no live session it is refused as `session closed`, so the client
 *  sends it through Continue and its gates. Undefined when the message answers no question card. */
export function questionCardMessageAnswer(
  manager: ProjectContext['manager'],
  run: RunRecord,
  data: QuestionCardMessage,
  opts: { resumes: boolean; continueWith?: AnswerPendingQuestionOptions['continueWith'] },
): { status: 200; body: { delivered: true } } | { status: 409; body: { code?: 'stale_question'; error: string } } | undefined {
  const askSeq = questionCardMessageSeq(run, data);
  if (askSeq === undefined) return undefined;
  if (data.images.length && !opts.resumes && !manager.isActive(run.id)) return { status: 409, body: { error: 'session closed' } };
  const answered = manager.answerPendingQuestion(run.id, {
    text: data.text, source: 'user', askSeq, images: data.images.map(toPastedContent), ...(opts.continueWith ? { continueWith: opts.continueWith } : {}),
  });
  if (answered.ok) return { status: 200, body: { delivered: true } };
  return { status: 409, body: answered.code === 'stale_question' ? { code: 'stale_question', error: answered.error } : { error: answered.error } };
}
