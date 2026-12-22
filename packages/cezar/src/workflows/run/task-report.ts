import { isDeepStrictEqual } from 'node:util';
import type { PrWaitEntry } from '@open-mercato/cezar-contract/waits';
import type { RunPullRequest } from '@open-mercato/cezar-contract/runs';
import type { ReferenceStatus } from '@open-mercato/cezar-contract/reference-status';
import {
  REPORT_FACT_UNKNOWN as UNKNOWN, type SquawkReportAnswer, type TaskReport, type TaskReportFingerprint,
} from '@open-mercato/cezar-contract/task-report';
import { parsePullRequestUrl, sameRepository } from '../../runs/pull-requests.ts';
import { redactTaskReport } from '../../runs/record-write-rules.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { supervisedRunsOf } from '../../runs/supervised.ts';
import { familyRecordOf, supervisedReceipts } from '../../runs/task-rights.ts';
import { isPrWait } from '../../runs/wait-helpers.ts';
import { claimRunFamily } from './run-guards.ts';
import { toolSessionRefusal } from './squawk-tools.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';

/** How long one local fact may hold a report. */
const FACT_READ_MS = 3_000;
type PullRequestFact = TaskReportFingerprint['pullRequests'][number];
type PullRequestState = PullRequestFact['state'];
/** What a PR wait saw of one pull request at one moment. */
type Observation = { at: string; headSha: string; state?: PullRequestState };
type StatusReader = (entry: RunPullRequest) => ReferenceStatus | undefined;

/** `read`'s value, or undefined when it fails or is late: a report never waits on a stuck source. */
async function readFact<T>(read: () => Promise<T>, limitMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([read(), new Promise<undefined>(resolve => {
      // bound: one local read inside a tool call.
      // oxlint-disable-next-line cez/liveness-timer-outside-owner -- A local awaited pause, not a run liveness bound.
      timer = setTimeout(() => resolve(undefined), limitMs);
    })]);
  } catch { return undefined; } finally { clearTimeout(timer); }
}

const OBSERVED_STATES = { OPEN: 'open', CLOSED: 'closed', MERGED: 'merged' } as const;

/** Registration read the head, a standing watch keeps its last summary, and a result names the head
 *  it settled on. Of the results only a merge and a close say the state; an error and a deadline
 *  repeat the registered head. */
function observationsOf(wait: PrWaitEntry): Observation[] {
  const { lastObservationSummary: summary, result } = wait;
  const settled = result && !['error', 'deadline'].includes(result.outcome) ? result : undefined;
  return [
    { at: wait.registeredAt, headSha: wait.headSha },
    ...(summary ? [{ at: summary.observedAt, headSha: summary.headSha, state: OBSERVED_STATES[summary.state] }] : []),
    ...(settled ? [{
      at: settled.observedAt, headSha: settled.observedHeadSha ?? settled.headSha,
      ...(settled.outcome === 'merged' || settled.outcome === 'closed' ? { state: settled.outcome } : {}),
    }] : []),
  ];
}

/** The run's own PR waits' observations of `entry`, newest first. */
function observationsFor(run: RunRecord, entry: RunPullRequest): Observation[] {
  const own = entry.url === undefined ? undefined : parsePullRequestUrl(entry.url);
  return [...run.waits ?? [], ...run.lastWaits ?? []].filter(isPrWait)
    .filter(wait => {
      const identity = parsePullRequestUrl(wait.prUrl);
      return wait.prNumber === entry.number && (!own || !identity || sameRepository(own, identity));
    })
    .flatMap(observationsOf)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

function pullRequestFact(run: RunRecord, entry: RunPullRequest, status: ReferenceStatus | undefined): PullRequestFact {
  const seen = observationsFor(run, entry);
  const cached = status === undefined || status === 'merged' || status === 'closed' ? status : 'open';
  // A merge is final, so a cache that has not seen it yet does not hide it.
  const state = seen.some(one => one.state === 'merged') ? 'merged' : cached ?? seen.find(one => one.state)?.state;
  return {
    number: entry.number, ...(entry.url === undefined ? {} : { url: entry.url }),
    headSha: seen[0]?.headSha ?? UNKNOWN, state: state ?? UNKNOWN,
  };
}

/**
 * `squawk_report` (`.ai/specs/2026-12-22-task-brief.md` §2): stores the report on the calling
 * session's run with what Squawk saw at that moment. It ends no turn and changes no wait, card or
 * run state.
 */
export class TaskReporter {
  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: Pick<FacadeHost, 'active' | 'cardForge'>,
    private readonly factReadMs = FACT_READ_MS,
  ) {}

  async accept(runId: string, request: TaskReport, generation: string, signal?: AbortSignal): Promise<SquawkReportAnswer> {
    const run = this.writableRun(runId, generation, signal);
    if (!run) return { ok: false, code: 'unavailable' };
    if (this.isStored(run, request)) return { ok: true, unchanged: true };
    const fingerprint = await this.fingerprint(run);
    if (!this.writableRun(runId, generation, signal)) return { ok: false, code: 'unavailable' };
    const updatedAt = new Date().toISOString();
    try {
      return this.context.store.updateRun(runId, { report: { ...request, updatedAt, fingerprint } })
        ? { ok: true, updatedAt } : { ok: false, code: 'unavailable' };
    } catch {
      console.warn('[hsq] squawk_report not stored: the run could not be saved');
      return { ok: false, code: 'unavailable' };
    }
  }

  /** The run, while `generation` is its live session and this store may write it. */
  private writableRun(runId: string, generation: string, signal: AbortSignal | undefined): RunRecord | undefined {
    const run = this.context.store.getRun(runId);
    const state = this.facade.active.get(runId);
    if (toolSessionRefusal(run, state, state, generation, signal, this.context.disposed())) return undefined;
    return run && claimRunFamily(this.context.store, run) ? run : undefined;
  }

  private isStored(run: RunRecord, request: TaskReport): boolean {
    if (!run.report) return false;
    const { updatedAt: _updatedAt, fingerprint: _fingerprint, ...stored } = run.report;
    return isDeepStrictEqual(stored, redactTaskReport(request, text => this.context.store.redaction.redactText(text)));
  }

  private async fingerprint(run: RunRecord): Promise<TaskReportFingerprint> {
    const { branch } = run;
    const forge = this.facade.cardForge;
    const [branchHead, statusOf] = await Promise.all([
      branch === undefined ? undefined : readFact(async () => forge?.getBranchHead(branch), this.factReadMs),
      this.pullRequestStatuses(run.pullRequests ?? []),
    ]);
    return {
      ...(branch === undefined ? {} : { branchHead: branchHead ?? UNKNOWN }),
      pullRequests: (run.pullRequests ?? []).map(entry => pullRequestFact(run, entry, statusOf(entry))),
      workers: workerFacts(this.context.store, run),
    };
  }

  /** Statuses the project's forge client already holds; it starts no request. A cached status
   *  answers for a number of this repository only. */
  private async pullRequestStatuses(entries: readonly RunPullRequest[]): Promise<StatusReader> {
    if (!entries.length) return () => undefined;
    const project = await readFact(async () => this.facade.cardForge?.resolveProjectForge(), this.factReadMs);
    const read = project?.client.cachedRefStatuses?.bind(project.client);
    if (!project || !read) return () => undefined;
    const { host, owner, repo } = project.remote;
    const isOwn = (entry: RunPullRequest) => {
      const identity = entry.url === undefined ? undefined : parsePullRequestUrl(entry.url);
      return !identity || sameRepository(identity, { host, owner, repo, number: entry.number });
    };
    try {
      const { prs } = read(entries.filter(isOwn).map(entry => entry.number));
      return entry => isOwn(entry) ? prs[entry.number] : undefined;
    } catch { return () => undefined; }
  }
}

function workerFacts(store: RunStore, run: RunRecord): TaskReportFingerprint['workers'] {
  if (run.delegation?.role === 'invalid') return UNKNOWN;
  const receipts = supervisedReceipts(familyRecordOf(run, id => store.getRun(id)), run.id).map(receipt => receipt.workerId);
  const ids = new Set([...receipts, ...supervisedRunsOf(store, run.id).map(worker => worker.id)]);
  return [...ids].map(id => ({ id, status: store.getRun(id)?.status ?? UNKNOWN }));
}
