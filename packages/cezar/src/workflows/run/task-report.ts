import { isDeepStrictEqual } from 'node:util';
import { declarationWins } from '@open-mercato/cezar-contract/run-predicates';
import type { RunPullRequest } from '@open-mercato/cezar-contract/runs';
import {
  REPORT_FACT_UNKNOWN as UNKNOWN, type SquawkReportAnswer, type TaskReport, type TaskReportFingerprint,
} from '@open-mercato/cezar-contract/task-report';
import { redactTaskReport } from '../../runs/record-write-rules.ts';
import type { RunRecord } from '../../runs/store.ts';
import {
  isProjectPullRequest, pullRequestFact, pullRequestWaits, waitObservations, type PullRequestFact,
} from './pull-request-facts.ts';
import { claimRunFamily } from './run-guards.ts';
import { toolSessionRefusal } from './squawk-tools.ts';
import { readFact, workerFacts } from './task-facts.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';

/** How long one local fact may hold a report. */
const FACT_READ_MS = 3_000;

/**
 * `squawk_report` (`.ai/specs/2026-12-22-task-brief.md` §2): stores the report on the calling
 * session's run with what Squawk saw at that moment. It ends no turn and changes no wait, card or
 * run state.
 */
export class TaskReporter {
  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: Pick<FacadeHost, 'active' | 'cardForge' | 'heldPullRequests'>,
    private readonly factReadMs = FACT_READ_MS,
  ) {}

  async accept(runId: string, request: TaskReport, generation: string, signal?: AbortSignal): Promise<SquawkReportAnswer> {
    const run = this.writableRun(runId, generation, signal);
    if (!run) return { ok: false, code: 'unavailable' };
    if (!request.stage && this.isStored(run, request)) return { ok: true, unchanged: true };
    const fingerprint = await this.fingerprint(run);
    const writable = () => this.writableRun(runId, generation, signal);
    if (request.stage && run.worktreePath) {
      let live = true;
      await readFact(() => this.context.store.stageFiles.refresh(runId, 'report', () => live && !!writable()), this.factReadMs);
      live = false;
    }
    const current = writable();
    if (!current) return { ok: false, code: 'unavailable' };
    if (declarationWins(current) && this.isStored(current, request)) return { ok: true, unchanged: true };
    const last = current.report ? Date.parse(current.report.updatedAt) : 0;
    const updatedAt = new Date(Math.max(Date.now(), last + 1)).toISOString();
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
    const [branchHead, pullRequests] = await Promise.all([
      branch === undefined ? undefined : readFact(async () => forge?.getBranchHead(branch), this.factReadMs),
      this.pullRequestFacts(run),
    ]);
    return {
      ...(branch === undefined ? {} : { branchHead: branchHead ?? UNKNOWN }),
      pullRequests,
      workers: workerFacts(this.context.store, run),
    };
  }

  /** What the run's waits saw and the forge cache already holds; it starts no request. */
  private async pullRequestFacts(run: RunRecord): Promise<PullRequestFact[]> {
    const entries = run.pullRequests ?? [];
    if (!entries.length) return [];
    const project = (await readFact(async () => this.facade.cardForge?.resolveProjectForge(), this.factReadMs))?.remote;
    const isOwn = (entry: RunPullRequest) => project !== undefined && isProjectPullRequest(entry, project);
    const own = entries.filter(isOwn).map(entry => entry.number);
    const held = project && own.length ? await readFact(async () => this.facade.heldPullRequests?.(project, own), this.factReadMs) : undefined;
    return entries.map(entry => {
      const cached = isOwn(entry) ? held?.get(entry.number) ?? [] : [];
      return pullRequestFact(entry, [...waitObservations(pullRequestWaits(run, entry, project)), ...cached]);
    });
  }
}
