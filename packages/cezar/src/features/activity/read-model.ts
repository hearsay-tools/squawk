import { savedRunTitle } from '@hearsay-tools/squawk/plugin/contract/github-task-title';
import type { ActivityProject, ActivityRun, ActivitySnapshot, ActivityTool, ActivityWorker, ConversationMessage } from '@hearsay-tools/squawk/plugin/contract';
import { ACTIVITY_ERROR_MAX, ACTIVITY_RATE_SECONDS } from '@hearsay-tools/squawk/plugin/contract/activity';
import { deriveAttention } from '@hearsay-tools/squawk/plugin/contract/attention';
import { hasOpenCard, openCardsOf } from '@hearsay-tools/squawk/plugin/contract/cards';
import { SQUAWK_CODE_PATTERN } from '@hearsay-tools/squawk/plugin/contract/run-limits';
import { isLiveStatus, isOpenWorkerStatus, taskStage } from '@hearsay-tools/squawk/plugin/contract/run-predicates';
import { runningStandingPrWatchNumber } from '@hearsay-tools/squawk/plugin/contract/waiting-on';
import { workerRevision } from '../../workflows/run/supervisor-readiness.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { ConversationLedger, RunFamilyReads, RunQueries } from '../../runs/ports.ts';
import { readActivityRequests, type ActivityRequestStore } from './requests.ts';
import { firstLine } from './text.ts';
import { activityWait, type CiProgressSource } from './wait.ts';

export type { CiProgressSource } from './wait.ts';

/** A run's latest tool call and its tool-call rate. The tool activity tracker implements it. */
export interface ToolActivitySource {
  output?(runId: string): RunRecord['lastOutput'];
  read(runId: string, now: number): { tool?: ActivityTool | undefined; rate: readonly number[] } | undefined;
}

/** What the read model needs from a project's run store. It reads; it never writes a run. */
export type ActivityStore = ActivityRequestStore & { readonly queries: Pick<RunQueries, 'listRunSummaries' | 'withReadCache'> & Pick<RunFamilyReads, 'listOwnedWorkers'> } &
  { readonly conversations: Pick<ConversationLedger, 'findMessage'> } &
  /** True once the store was disposed (`RunStore.isClosed`); a test double may omit it. */
  { readonly isClosed?: boolean | undefined };

/** One project to read: its store and run manager when this process has loaded it. `ci` is the
 *  check progress of that project's own CI watchers; without it, `ActivityDeps.ci` is read. */
export interface ActivityProjectSource {
  projectId: string;
  name: string;
  loaded?: { store: ActivityStore; isActive: (runId: string) => boolean; ci?: CiProgressSource | undefined } | undefined;
  /** A loaded project whose run store cannot open. */
  unavailable?: ActivityProject['unavailable'];
}

export interface ActivityDeps {
  now?: () => number;
  tools?: ToolActivitySource;
  ci?: CiProgressSource;
  /** A run whose record could not be read, left out of the snapshot. */
  onUnreadable?: (projectId: string, runId: string) => void;
}

const noTools: ToolActivitySource = { read: () => undefined };
const noProgress: CiProgressSource = { read: () => undefined };

/** Log each unreadable run once per process, not on every read. */
export function unreadableLogger(log: (message: string) => void = console.warn): (projectId: string, runId: string) => void {
  const logged = new Set<string>();
  return (projectId, runId) => {
    const key = `${projectId}/${runId}`;
    if (logged.has(key)) return;
    logged.add(key);
    log(`[hsq] run ${runId} of project ${projectId} could not be read; the activity view leaves it out`);
  };
}

export function buildActivitySnapshot(sources: readonly ActivityProjectSource[], deps: ActivityDeps = {}): ActivitySnapshot {
  const now = (deps.now ?? Date.now)();
  return { generatedAt: new Date(now).toISOString(), projects: sources.map((source) => buildActivityProject(source, deps, { now }).project) };
}

/**
 * One project's activity (spec 2026-11-05-live-activity-view, Read model). The cards are the
 * active roots (D8): root tasks that are queued, running or waiting, and any root with an open
 * worker, from the store's summaries. `carryOver` and `openLedgers` are the publisher's
 * carry-over of ledgers that held an open request.
 */
export function buildActivityProject(source: ActivityProjectSource, deps: ActivityDeps, options: { now: number; carryOver?: Iterable<string> }):
  { project: ActivityProject; openLedgers: Set<string> } {
  const empty = { projectId: source.projectId, name: source.name, inReview: 0, tasks: [], requests: [], closed: [] };
  if (source.unavailable) return { project: { ...empty, loaded: true, unavailable: source.unavailable }, openLedgers: new Set() };
  if (!source.loaded) return { project: { ...empty, loaded: false }, openLedgers: new Set() };
  const loaded = source.loaded;
  // One snapshot decodes each cold record once: claims, cards, workers, reconcile lookups and
  // request titles all read the same runs (hearsay-tools/cezarion#2378).
  const store = loggingUnreadable(loaded.store, (runId) => deps.onUnreadable?.(source.projectId, runId));
  const ci = loaded.ci ?? deps.ci;
  return loaded.store.queries.withReadCache(() => loadedProject(store, loaded.isActive, { ...deps, ...(ci ? { ci } : {}) }, options, empty));
}

/**
 * The store as the snapshot reads it: every record that cannot be read is reported to `log` and
 * left out (spec, Unreadable records), whichever read met it — a card, a worker, a reconcile
 * lookup, a request title or a carry-over root.
 */
function loggingUnreadable(store: ActivityStore, log: (runId: string) => void): ActivityStore {
  const getRun = (id: string) => {
    const run = store.getRun(id);
    if (!run && store.isUnreadable(id)) log(id);
    return run;
  };
  return {
    getRun,
    isUnreadable: (id) => store.isUnreadable(id),
    get claims() { return store.claims; },
    get taskExecutions() { return store.taskExecutions; },
    get conversations() { return store.conversations; },
    queries: {
      listRuns: () => store.queries.listRuns(),
      listRunSummaries: (options) => store.queries.listRunSummaries(options),
      withReadCache: (fn) => store.queries.withReadCache(fn),
      // The store skips a worker it cannot read: the receipts name it.
      listOwnedWorkers: (parentId) => {
        const workers = store.queries.listOwnedWorkers(parentId);
        const parent = getRun(parentId);
        if (parent?.delegation?.role === 'root') for (const receipt of parent.delegation.receipts) if (store.isUnreadable(receipt.workerId)) log(receipt.workerId);
        return workers;
      },
    },
  };
}

function loadedProject(store: ActivityStore, isActive: (runId: string) => boolean, deps: ActivityDeps,
  options: { now: number; carryOver?: Iterable<string> }, empty: Omit<ActivityProject, 'loaded'>): { project: ActivityProject; openLedgers: Set<string> } {
  const { active, inReview } = activeRoots(store);
  const ci = deps.ci ?? noProgress;
  const context: RunContext = { now: options.now, tools: deps.tools ?? noTools, ci };
  const roots: RunRecord[] = [];
  for (const id of active) {
    const root = store.getRun(id);
    if (root && root.delegation?.role !== 'worker') roots.push(root);
  }
  const tasks = roots.sort(byCreation).map((root) => activityRoot(store, root, context));
  const read = readActivityRequests(store, { now: options.now, isActive, roots: active, ...(options.carryOver ? { carryOver: options.carryOver } : {}) });
  return { project: { ...empty, loaded: true, inReview, tasks, requests: read.requests, closed: read.closed }, openLedgers: read.openLedgers };
}

/** Roots shown on Live Activity: live roots, parents of open workers, and unarchived human-blocking
 *  `review` and `failed` roots for the top Attention queue (hearsay-tools/squawk#4376). */
function activeRoots(store: ActivityStore): { active: Set<string>; inReview: number } {
  const active = new Set<string>();
  const parents = new Set<string>();
  let inReview = 0;
  for (const summary of store.queries.listRunSummaries({ archivedWindow: 0 }).runs) {
    if (summary.delegation?.role === 'worker') {
      if (isOpenWorkerStatus(summary.status)) parents.add(summary.delegation.parentRunId);
      continue;
    }
    if (isLiveStatus(summary.status) || summary.status === 'review' || summary.status === 'failed' || hasOpenCard(summary)) active.add(summary.id);
    if (summary.status === 'review') inReview++;
  }
  for (const id of parents) active.add(id);
  return { active, inReview };
}

const byCreation = (a: RunRecord, b: RunRecord) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

type RunContext = { now: number; tools: ToolActivitySource; ci: CiProgressSource };

function activityRoot(store: ActivityStore, root: RunRecord, context: RunContext): ActivityRun {
  const ledger = (id: string) => (root.delegation?.role === 'root' ? store.conversations.findMessage(root.id, id) : undefined);
  const acknowledgements = root.workerAcknowledgements ?? [];
  const legacyResults = root.delegation?.role === 'root' ? root.delegation.results ?? [] : [];
  const workers = store.queries.listOwnedWorkers(root.id).sort(byCreation)
    .map((worker): ActivityWorker => {
      const revision = workerRevision(worker);
      const collected = acknowledgements.some((entry) => entry.workerId === worker.id && entry.revision === revision) ||
        legacyResults.some((result) => result.workerId === worker.id && result.revision === revision);
      return { ...activityRunBase(worker, ledger, context), revision, collected };
    });
  return {
    ...activityRunBase(root, ledger, context),
    ...(root.report ? { reportHeadline: root.report.headline } : {}),
    workers,
  };
}

const validSquawkCode = (code: string | undefined): string | undefined =>
  code && SQUAWK_CODE_PATTERN.test(code) ? code : undefined;

function outputFields(run: RunRecord, tools: ToolActivitySource) {
  const saved = run.lastOutput;
  const live = tools.output?.(run.id);
  const output = live && (!saved || Date.parse(live.at) >= Date.parse(saved.at)) ? live : saved;
  if (!output) return {};
  return { lastOutputAt: output.at, ...(output.lines.length ? { outputs: [...output.lines] } : {}) };
}

function activityRunBase(run: RunRecord, ledger: (id: string) => ConversationMessage | undefined, context: RunContext): Omit<ActivityRun, 'workers'> {
  // Only a live run shows tool activity: a session can still report a tool after its run stopped,
  // and a stopped run never looks busy, whatever the tracker holds.
  const activity = isLiveStatus(run.status) ? context.tools.read(run.id, context.now) : undefined;
  const stage = taskStage(run);
  const wait = activityWait(run, ledger, context.ci);
  const error = firstLine(run.error, ACTIVITY_ERROR_MAX);
  const openCards = openCardsOf(run);
  const watchingPrNumber = runningStandingPrWatchNumber(run);
  const squawkCode = validSquawkCode(run.squawkCode);
  return {
    runId: run.id,
    ...(squawkCode === undefined ? {} : { squawkCode }),
    title: savedRunTitle(run),
    status: run.status,
    rung: deriveAttention(run).rung,
    ...(run.runner === undefined ? {} : { runner: run.runner }),
    ...(run.model === undefined ? {} : { model: run.model }),
    ...(run.currentStepId === undefined ? {} : { currentStepId: run.currentStepId }),
    ...(run.createdAt === undefined ? {} : { createdAt: run.createdAt }),
    ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    ...(stage ? { stage } : {}),
    ...outputFields(run, context.tools),
    ...(wait === undefined ? {} : { wait }),
    ...(activity?.tool === undefined ? {} : { tool: activity.tool }),
    rate: activity?.rate.length === ACTIVITY_RATE_SECONDS ? [...activity.rate] : Array.from({ length: ACTIVITY_RATE_SECONDS }, () => 0),
    ...(error === undefined ? {} : { error }),
    ...(openCards.length > 0 ? { openCards } : {}),
    ...(run.pendingFinish ? { pendingFinish: true as const } : {}),
    ...(watchingPrNumber === undefined ? {} : { watchingPrNumber }),
  };
}
