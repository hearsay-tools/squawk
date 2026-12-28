import { stagePrKey } from '@open-mercato/cezar-contract/run-predicates';
import type { RunPullRequest } from '@open-mercato/cezar-contract/runs';
import type { PrWaitEntry } from '@open-mercato/cezar-contract/waits';
import type { CiProgressRegistry } from '../ci-wait/progress.ts';
import type { ForgeRemote } from '../core/forge-registry.ts';
import { parsePullRequestUrl, sameRepository } from './pull-requests.ts';
import type { RepoHandle, RunRecord, RunStore } from './store.ts';
import type { StageHistory, StagePr } from './task-stage.ts';
import { isPrWait } from './wait-helpers.ts';

type Observation = Pick<StagePr, 'state' | 'checks'> & { at: number; headSha?: string | null };
const remoteOf = (repo: RepoHandle) => ({ host: repo.host ?? 'github.com', owner: repo.owner, repo: repo.name });

function ownCreated(entry: RunPullRequest, remote: ForgeRemote): boolean {
  if (entry.source !== 'created') return false;
  if (!entry.url) return true;
  const parsed = parsePullRequestUrl(entry.url);
  return !!parsed && sameRepository(parsed, { ...remote, number: entry.number });
}

function beatsFence(previous: StagePr, at: number): boolean {
  return at >= Math.max(previous.checksAt ?? 0, previous.stateAt ?? 0);
}

function advanceHead(previous: StagePr, { headSha, at }: Observation): StagePr | undefined {
  if (headSha === undefined || headSha === previous.headSha) return { ...previous };
  if (headSha && !previous.headSha) {
    // Learning the SHA is not a push. Keep the refresh facts and any earlier push fence.
    return { ...previous, headSha, headAt: previous.headAt ?? at };
  }
  if (!beatsFence(previous, at)) return;
  const next: StagePr = { headAt: at };
  if (headSha) next.headSha = headSha;
  if (previous.state === 'closed') {
    next.state = previous.state;
    next.stateAt = previous.stateAt;
  }
  return next;
}

/** Each writer supplies only the facts it read. A dash preserves the previous fact.
 * Input                     Lifecycle         Head       Checks
 * Refresh status            observed          —          —
 * Refresh checks            —                 —          all or empty
 * Live checks wait          —                 observed   all or empty
 * Standing summary          observed          observed   full or partial
 * Stored settlement         close/merge only  observed   full or partial
 * Registration/head change  —                 observed   —
 * Push                      —                 unknown    reset
 * Merged is final. A push or a different known SHA clears checks and the proof of open,
 * never a closure. Empty needs open on this head. Partial results cannot prove a pass.
 * Reject older reads per fact and across a head change, including replay after restart. */
function merge(previous: StagePr, observation: Observation): StagePr {
  const { at, headSha, state, checks } = observation;
  if (previous.state === 'merged' || !Number.isFinite(at)) return previous;
  if (at < (previous.headAt ?? 0)) return previous;
  const next = advanceHead(previous, observation);
  if (!next) return previous;
  if (state !== undefined && at >= (next.stateAt ?? 0)) {
    next.state = state;
    next.stateAt = at;
  }
  if (checks !== undefined && at >= (next.checksAt ?? 0) && (headSha || at > (previous.headAt ?? -1))) {
    next.checks = checks;
    next.checksAt = at;
  }
  return next;
}

/** A scoped result can disprove a pass, never prove one. Older waits with no scope
 * watched every check. Live reads publish the full set independently of the wait. */
function storedChecks(wait: PrWaitEntry, checks: StagePr['checks']): StagePr['checks'] {
  return (checks === 'passing' || checks === null) && (wait.checks === 'required' || wait.result?.truncated) ? undefined : checks;
}

function summaryChecks({ checks }: NonNullable<PrWaitEntry['lastObservationSummary']>): StagePr['checks'] {
  if (!checks) return;
  if (checks.failed || checks.cancelled) return 'failing';
  if (checks.pending) return 'pending';
  return checks.total ? 'passing' : null;
}

function waitFacts(wait: PrWaitEntry, previous?: StagePr): Observation[] {
  const facts: Observation[] = [];
  if (!wait.callerHead) facts.push({ headSha: wait.headSha, at: Date.parse(wait.registeredAt) });
  const summary = wait.lastObservationSummary;
  if (summary) {
    const checks = summaryChecks(summary);
    const state = summary.state === 'MERGED' ? 'merged' : summary.state === 'CLOSED' ? 'closed' : 'open';
    facts.push({ headSha: summary.headSha, at: Date.parse(summary.observedAt), state, checks: storedChecks(wait, checks) });
  }
  const result = wait.result;
  if (result) {
    const { outcome, observedAt } = result;
    const at = Date.parse(observedAt);
    const headSha = result.observedHeadSha ?? result.headSha;
    if (outcome === 'closed' || outcome === 'merged') facts.push({ at, headSha, state: outcome });
    else if (outcome === 'head_changed') facts.push({ at, headSha });
    else if (previous?.headAt && previous.headSha !== headSha && Date.parse(wait.registeredAt) < previous.headAt) return facts;
    else if (['failed', 'startup_failure', 'stuck', 'passed', 'no_checks', 'skipped'].includes(outcome)) {
      const checks = ['failed', 'startup_failure', 'stuck'].includes(outcome) ? 'failing' : 'passing';
      facts.push({ at, headSha, checks: storedChecks(wait, checks) });
    }
  }
  return facts;
}

function waitInputsChanged(run: RunRecord, before: Readonly<RunRecord> | undefined): boolean {
  return !before || run.waits !== before.waits || run.lastWaits !== before.lastWaits || run.pullRequests !== before.pullRequests;
}

function applyWaits(start: StagePr | undefined, waits: PrWaitEntry[], number: number, remote: ForgeRemote): StagePr | undefined {
  let next = start;
  for (const wait of waits) {
    if (wait.prNumber !== number || !ownCreated({ number, source: 'created', url: wait.prUrl }, remote)) continue;
    for (const fact of waitFacts(wait, next)) next = merge(next ?? {}, fact);
  }
  return next;
}

/** Keep one entry per created PR, migrating a project number to its URL. Only the wait's
 * own timestamps count, not the time another write happens to see a stored wait. */
export function foldWaits(run: RunRecord, before: Readonly<RunRecord> | undefined, repo: RepoHandle | null | undefined,
  latest: (fact: StagePr) => StagePr): StageHistory | undefined {
  const history = run.stageHistory;
  if (!repo || !run.pullRequests?.length) return history;
  if (!waitInputsChanged(run, before)) return history;
  const remote = remoteOf(repo);
  const waits = [...run.waits ?? [], ...run.lastWaits ?? []].filter(isPrWait);
  const prs = { ...history?.prs };
  let dirty = false;
  for (const entry of run.pullRequests) {
    if (!ownCreated(entry, remote)) continue;
    const key = stagePrKey(entry);
    const previous = prs[key];
    const stored = previous ?? prs[entry.number];
    const next = applyWaits(stored && latest(stored), waits, entry.number, remote);
    if (next && previous !== next) {
      if (entry.url) delete prs[entry.number];
      prs[key] = next;
      dirty = true;
    }
  }
  return dirty ? { ...history, prs } : history;
}

/** The active store writes only its own records. Equal reads advance an in-memory watermark
 * to reject older in-flight reads, but never write a run or send a summary frame. */
export class StagePullRequests {
  private readonly watermarks = new WeakMap<StagePr, StagePr>();
  constructor(private readonly store: RunStore) {}

  /** A wait write may replace the fact object. Carry the latest times into its replacement. */
  readonly latest = (stored: StagePr): StagePr => this.watermarks.get(stored) ?? stored;

  own(entry: RunPullRequest, remote: ForgeRemote): boolean { return ownCreated(entry, remote); }

  pushed(id: string, remote: ForgeRemote, numbers: readonly number[], at = Date.now()): void {
    try {
      for (const number of numbers) this.observe(id, remote, number, { at, headSha: null });
    } catch { /* A stage write cannot fail a successful push. */ }
  }

  observe(id: string, remote: ForgeRemote, number: number, observation: Observation): void {
    if (this.store.isClosed || this.store.claims.runOwnership(id) !== 'held') return;
    const run = this.store.getRun(id);
    const entry = run?.pullRequests?.find(pr => pr.number === number && ownCreated(pr, remote));
    if (!entry || !run || run.stopping) return;
    const key = stagePrKey(entry);
    const prs = run.stageHistory?.prs;
    const previous = prs?.[key] ?? {};
    const latest = this.latest(previous);
    const next = merge(latest, observation);
    if (next === latest) return;
    if (observation.headSha !== null && next.state === previous.state && next.headSha === previous.headSha && next.checks === previous.checks) {
      this.watermarks.set(previous, next);
      return;
    }
    this.store.updateRun(id, { stageHistory: { ...run.stageHistory, prs: { ...prs, [key]: next } } });
  }

  follow(progress: CiProgressRegistry, id: string, wait: PrWaitEntry, signal: AbortSignal): void {
    const off = progress.onRead(wait.watchId ?? wait.id, read => {
      const repo = this.store.repoScope.repoHandle;
      if (!repo || !ownCreated({ url: wait.prUrl, number: wait.prNumber, source: 'created' }, remoteOf(repo))) return;
      this.observe(id, remoteOf(repo), wait.prNumber, read);
    });
    const close = () => { off(); detach(); signal.removeEventListener('abort', close); };
    const detach = this.store.lifecycle.subscribe({
      'store.closed': close,
      'run.deleted': ({ runId }) => { if (runId === id) close(); },
      'run.updated': ({ run, source }) => {
        if (run.id === id && (source === 'conflict' || run.stopping || !run.waits?.some(item => item.id === wait.id))) close();
      },
    });
    signal.addEventListener('abort', close, { once: true });
  }
}
