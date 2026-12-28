import { setTimeout as delay } from 'node:timers/promises';
import { ciWaitSchema, ciWaitResultSchema, type CiPrIdentity, type CiWait, type CiWaitResult, type PrWaitUntil, type PrWatchTrigger } from '@hearsay-tools/squawk/plugin/contract/ci-wait';
import type { PrWaitEntry } from '@hearsay-tools/squawk/plugin/contract/waits';
import { RequestPermits } from '../../core/github-request-gate.ts';
import { PrWaitError, PrWaitRefusal, type ForgeCheck, type ForgeMergeState } from '../../core/forge-pr-wait.ts';
import type { CiWatchPort, StandingWatchHostContext, StandingWatchOutcome } from '../../ci-wait/watch-port.ts';
import { armedPort, checksReads, forgePrWaitPort, prWaitRefusal, standingWatchRefusal, type PrChecksReads, type PrWaitPort } from './pr-wait-port.ts';
import type { ProjectLogins } from '@hearsay-tools/squawk/plugin';
import { CiProgressRegistry } from '../../ci-wait/progress.ts';
import { QueuedCheckClock } from './queued-checks.ts';
import { RequiredChecks } from './required-checks.ts';
import { STANDING_WATCH_LIMIT } from './standing-triggers.ts';
import { runStandingWatch } from './standing-watcher.ts';
import {
  buildBoundedCiWaitResult,
  CI_RESULT_LIMIT,
  cleanCheckText as clean,
  decidingChecks as deciding,
  isTransientPrQuery as transientQuery,
  prWatchFailureDiagnostic,
  settledChecksOutcome as settledOutcome,
  workflowRunsOutcome as runsOutcome,
} from './watch-helpers.ts';

export const CI_WATCHER_LIMIT = 4;
/** PR-head probes, absent-check rechecks, and stale-watch rechecks. Not the discovery deadline. */
export const CI_PROBE_MS = 30_000;
export const CI_DISCOVERY_MS = 60_000;
export const CI_RETRY_MS = [1_000, 5_000, 15_000] as const;
export { CI_RESULT_LIMIT };

function failureDiagnostic(error: unknown): string {
  return prWatchFailureDiagnostic(error, 'unavailable: CI watcher failed; register a new wait.');
}
/** The mergeability fields a read reported, for a result. */
function mergeability(state: Pick<ForgeMergeState, 'mergeable' | 'mergeStateStatus'> | undefined): Pick<ForgeMergeState, 'mergeable' | 'mergeStateStatus'> {
  return { ...(state?.mergeable ? { mergeable: state.mergeable } : {}), ...(state?.mergeStateStatus !== undefined ? { mergeStateStatus: state.mergeStateStatus } : {}) };
}
/** One merge wait read: the PR's merge state. */
async function readMerge(wait: CiWait, port: PrWaitPort, signal: AbortSignal): Promise<{ last: ForgeMergeState }> {
  return { last: await port.readPullRequest(wait, signal) };
}
/** What a `merged` result carries of the merge. */
function mergedFields(state: ForgeMergeState): ObservationExtra {
  return { ...(state.mergedAt ? { mergedAt: state.mergedAt } : {}), ...(state.mergeCommitSha ? { mergeCommitSha: state.mergeCommitSha } : {}) };
}
/**
 * Check records that have a conclusion while their status still reads as running, within `budget`
 * UTF-8 bytes, so the diagnostic beside them stays under the result's 4096-byte limit.
 */
function staleDiagnostic(checks: ForgeCheck[], budget: number): string | undefined {
  return nameList('Stale check records (a conclusion, but a status other than completed): ', checks.filter(c => c.stale).map(c => clean(c.name, 256)), budget);
}
/** `prefix` and `items` joined by "; " within `budget` UTF-8 bytes, or undefined with no item. */
function nameList(prefix: string, items: string[], budget: number): string | undefined {
  if (!items.length) return undefined;
  let text = prefix;
  for (const [index, item] of items.entries()) {
    if (Buffer.byteLength(text + item) > budget) return `${text}; ${items.length - index} more.`;
    text += (index ? '; ' : '') + item;
  }
  return text + '.';
}
/**
 * The checks a checks wait waits on (hearsay-tools/squawk#4392). `narrowed` is true when the wait
 * covers only the required checks and leaves others out; `required` on a PR with no required check
 * covers every check, as `all` does. A required check the head has not shown yet (`missing`) also
 * narrows it (hearsay-tools/squawk#4736).
 */
function checksScope(wait: CiWait, rows: ForgeCheck[], missing: readonly string[]): { scoped: ForgeCheck[]; narrowed: boolean } {
  const narrowed = wait.checks === 'required' && (missing.length > 0 || rows.some(c => c.required));
  return { scoped: narrowed ? rows.filter(c => c.required) : rows, narrowed };
}
/**
 * `text` with the scope diagnostic after it, as a result's `diagnostic`. 4000 leaves room for the
 * "N more." tail and the joining space under 4096 bytes; the scope note is left out when `text`
 * leaves too little room for it.
 */
function scopeNoted(wait: CiWait, rows: ForgeCheck[], narrowed: boolean, text: string): { diagnostic?: string } {
  const room = 4000 - Buffer.byteLength(text);
  const scope = room >= 256 ? scopeDiagnostic(wait, rows, narrowed, room) : undefined;
  const joined = [text, scope].filter(Boolean).join(' ');
  return joined ? { diagnostic: joined } : {};
}
/** What the result says about the scope: the checks it left out that are not done, or the fallback. */
function scopeDiagnostic(wait: CiWait, rows: ForgeCheck[], narrowed: boolean, budget: number): string | undefined {
  if (wait.checks !== 'required') return undefined;
  if (!narrowed) return 'No check is required on this PR, so this wait covered every check.';
  const open = rows.filter(c => !c.required && c.bucket !== 'pass' && c.bucket !== 'skipping')
    .map(c => `${clean(c.name, 256)} (${clean(c.state, 256)})`);
  return nameList('Not waited on, because they are not required: ', open, budget);
}
/**
 * How long a head with no check waits for the next read, or undefined once discovery has ended and
 * nothing holds it: no required check is missing or unknown (hearsay-tools/squawk#4736).
 */
function noChecksDelay(held: boolean, discoveryDeadline: number): number | undefined {
  if (held) return CI_PROBE_MS;
  const left = discoveryDeadline - Date.now();
  return left > 0 ? Math.min(CI_PROBE_MS, left) : undefined;
}
type ObservationExtra = Partial<Pick<CiWaitResult, 'observedHeadSha' | 'diagnostic' | 'mergeable' | 'mergeStateStatus' | 'mergedAt' | 'mergeCommitSha' | 'mergeBlock'>>;
function observation(wait: CiWait, result: CiWaitResult['outcome'], rows: ForgeCheck[], extra: ObservationExtra = {}): CiWaitResult {
  return buildBoundedCiWaitResult(wait.headSha, result, rows, new Date().toISOString(), extra);
}

function malformedWait(wait: CiWait): CiWaitResult {
  const headSha = /^[0-9a-f]{40}$/i.test(wait.headSha ?? '') ? wait.headSha : '0'.repeat(40);
  return observation({ ...wait, headSha }, 'error', [], { diagnostic: 'malformed_data: Persisted CI wait is invalid; an all-zero head denotes an unavailable original identity. Register a new wait.' });
}

/**
 * One shared instance per workspace; queues watchers FIFO without extending their deadlines. Each
 * wait reads its PR through the port of the forge its URL names (hearsay-tools/squawk#4474).
 */
export class CiWatcherSupervisor {
  private readonly lifetime = new AbortController();
  private readonly slots = new RequestPermits(CI_WATCHER_LIMIT);
  private readonly portFor: (url: string, logins?: ProjectLogins) => PrWaitPort;
  private readonly current = new Map<string, { signal: AbortSignal; promise: Promise<CiWaitResult> }>();
  /** Active Standing PR Watch chains keyed by `watchId` -> current `wait.id` (process-wide cap = 16). */
  private readonly standingWatches = new Map<string, string>();
  private readonly standingCurrent = new Map<string, { signal: AbortSignal; promise: Promise<StandingWatchOutcome> }>();
  /** The check progress of each watched wait, for the activity view. It never decides an outcome. */
  private readonly progress: CiProgressRegistry;
  private readonly pausedUntil: (() => number | undefined) | undefined;
  private readonly isAncestor: ((worktreeDir: string, sha: string, signal?: AbortSignal) => Promise<boolean>) | undefined;
  private readonly now: (() => number) | undefined;
  /** `port` serves every URL, for a test; the default is the forge that serves the URL's host. */
  constructor(options: {
    port?: PrWaitPort;
    progress?: CiProgressRegistry;
    pausedUntil?: () => number | undefined;
    isAncestor?: (worktreeDir: string, sha: string, signal?: AbortSignal) => Promise<boolean>;
    now?: () => number;
  } = {}) {
    const { port } = options;
    this.portFor = port ? () => port : forgePrWaitPort;
    this.progress = options.progress ?? new CiProgressRegistry();
    this.pausedUntil = options.pausedUntil;
    this.isAncestor = options.isAncestor;
    this.now = options.now;
  }

  /** The watcher as one project uses it: each read takes the login of that project. */
  forProject(logins: ProjectLogins): CiWatchPort {
    return {
      resolve: (pr, signal, until) => this.resolve(pr, signal, until, logins),
      watch: (wait, signal) => this.watch(wait, signal, logins),
      resolveStanding: (pr, wakeOn, signal, existingWatchId) => this.resolveStanding(pr, wakeOn, signal, existingWatchId, logins),
      watchStanding: (wait, signal, context) => this.watchStanding(wait, signal, context, logins),
      canRegisterStandingWatch: watchId => this.canRegisterStandingWatch(watchId),
      releaseStandingWatch: (watchId, waitId) => this.releaseStandingWatch(watchId, waitId),
      supportedStandingTriggers: (pr, triggers) => this.supportedStandingTriggers(pr, triggers),
      close: () => this.close(),
    };
  }

  /** Number of active Standing PR Watch chains in this cockpit process. */
  activeStandingWatchCount(): number {
    return this.standingWatches.size;
  }

  /** True if this cockpit process can accept a Standing PR Watch (existing chain or under 16 cap). */
  canRegisterStandingWatch(watchId?: string): boolean {
    if (watchId && this.standingWatches.has(watchId)) return true;
    return this.standingWatches.size < STANDING_WATCH_LIMIT;
  }

  /** Release a standing watch chain's 16-watch slot once the chain ends or withdraws without a successor. */
  releaseStandingWatch(watchId: string, waitId?: string): void {
    const currentWaitId = this.standingWatches.get(watchId);
    if (currentWaitId === undefined) {
      this.progress.remove(watchId);
      return;
    }
    if (waitId !== undefined && currentWaitId !== waitId) return;
    this.standingWatches.delete(watchId);
    this.progress.remove(watchId);
  }

  private async resolveWithTimeout(port: PrWaitPort, pr: string, signal?: AbortSignal): Promise<CiPrIdentity> {
    const bounded = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : []), AbortSignal.timeout(10_000)]);
    try { return await port.resolve(pr, bounded); }
    catch (error) {
      if (bounded.aborted && !this.lifetime.signal.aborted && !signal?.aborted) {
        throw new PrWaitError('query_timeout', `PR registration exceeded ten seconds; retry when ${port.label} is available.`);
      }
      throw error;
    }
  }

  /** A PR URL's identity, or the refusal of decision 4 when its forge cannot serve `until`. */
  async resolve(pr: string, signal?: AbortSignal, until: PrWaitUntil = 'checks', logins?: ProjectLogins): Promise<CiPrIdentity> {
    const port = this.portFor(pr, logins);
    const refusal = prWaitRefusal(port, until);
    if (refusal) throw refusal;
    return this.resolveWithTimeout(port, pr, signal);
  }

  /** Filter standing watch triggers to the subset supported by the forge serving `pr`. */
  supportedStandingTriggers(pr: string, triggers: readonly PrWatchTrigger[]): PrWatchTrigger[] {
    try {
      const port = this.portFor(pr);
      return triggers.filter((trigger) => standingWatchRefusal(port, [trigger]) === undefined);
    } catch {
      return [...triggers];
    }
  }

  /** Resolve a PR URL and verify forge capabilities + 16-watch cockpit capacity for Standing PR Watch. */
  async resolveStanding(pr: string, wakeOn: readonly PrWatchTrigger[], signal?: AbortSignal, existingWatchId?: string, logins?: ProjectLogins): Promise<CiPrIdentity> {
    if (!this.canRegisterStandingWatch(existingWatchId)) {
      throw new PrWaitRefusal('capacity', `Standing PR watch limit (${STANDING_WATCH_LIMIT}) reached for this cockpit; cancel an unused PR watch with squawk_cancel_wait or wait for one to finish.`);
    }
    const port = this.portFor(pr, logins);
    const refusal = standingWatchRefusal(port, wakeOn);
    if (refusal) throw refusal;
    return this.resolveWithTimeout(port, pr, signal);
  }

  private standingErrorOutcome(wait: PrWaitEntry, diagnostic: string): Promise<StandingWatchOutcome> {
    const observedAt = new Date((this.now ?? Date.now)()).toISOString();
    return Promise.resolve({
      result: ciWaitResultSchema.parse({
        outcome: 'error', headSha: wait.headSha, observedAt, checks: [], totalChecks: 0, truncated: false, diagnostic,
      }),
      nextState: { headSha: wait.headSha, lastObservedAt: observedAt, terminal: true },
    });
  }

  /** Poll-only Standing PR Watch (never acquires a `CI_WATCHER_LIMIT = 4` permit or spawns `gh --watch`). */
  watchStanding(wait: PrWaitEntry, callerSignal: AbortSignal, hostContext: StandingWatchHostContext = {}, logins?: ProjectLogins): Promise<StandingWatchOutcome> {
    const existing = this.standingCurrent.get(wait.id);
    // An upsert disarms the previous signal and synchronously re-arms the same wait.id with a fresh signal:
    // never reuse a superseded or aborted promise (otherwise its `cancelled` result would end the refreshed watch).
    if (existing && !existing.signal.aborted && existing.signal === callerSignal) return existing.promise;
    const watchId = wait.watchId!;
    const alreadyTracked = this.standingWatches.has(watchId);
    if (!alreadyTracked && this.standingWatches.size >= STANDING_WATCH_LIMIT) {
      return this.standingErrorOutcome(wait, `capacity: Standing PR watch limit (${STANDING_WATCH_LIMIT}) reached for this cockpit.`);
    }
    let port: PrWaitPort;
    try {
      port = this.portFor(wait.prUrl, logins);
      const refusal = standingWatchRefusal(port, wait.wakeOn ?? []);
      if (refusal) throw refusal;
    } catch (error) {
      if (alreadyTracked) this.releaseStandingWatch(watchId);
      return this.standingErrorOutcome(wait, failureDiagnostic(error));
    }
    this.standingWatches.set(watchId, wait.id);
    const task = runStandingWatch({
      wait,
      port,
      callerSignal,
      lifetimeSignal: this.lifetime.signal,
      progress: this.progress,
      ...(this.pausedUntil ? { pausedUntil: this.pausedUntil } : {}),
      ...(this.isAncestor ? { isAncestor: this.isAncestor } : {}),
      ...(this.now ? { now: this.now } : {}),
      worktreeDir: hostContext.worktreeDir,
      ...(hostContext.onPersistProgress ? { onPersistProgress: hostContext.onPersistProgress } : {}),
    });
    const cleanup = (releaseSlotNow: boolean, outcome?: StandingWatchOutcome) => {
      if (this.standingCurrent.get(wait.id)?.promise !== task) return;
      this.standingCurrent.delete(wait.id);
      // Standing watch progress is keyed by `watchId` so it survives same-head chain wakes and
      // clears when the watch chain terminates, cancels, is released, or advances to a new head.
      if (releaseSlotNow) {
        this.releaseStandingWatch(watchId, wait.id);
        return;
      }
      if (outcome && outcome.nextState.headSha !== wait.headSha) {
        const nextSummary = outcome.nextState.lastObservationSummary;
        if (nextSummary) this.progress.publishSummary(watchId, nextSummary, { clearChecks: true });
        else this.progress.remove(watchId);
      }
    };
    void task.then(
      outcome => cleanup(outcome.nextState.terminal || callerSignal.aborted || this.lifetime.signal.aborted, outcome),
      () => cleanup(true),
    );
    this.standingCurrent.set(wait.id, { signal: callerSignal, promise: task });
    return task;
  }
  watch(wait: CiWait, signal: AbortSignal, logins?: ProjectLogins): Promise<CiWaitResult> {
    const existing = this.current.get(wait.id);
    if (existing && !existing.signal.aborted && existing.signal === signal) return existing.promise;
    const task = this.run(wait, signal, logins).finally(() => {
      if (this.current.get(wait.id)?.promise === task) {
        this.current.delete(wait.id);
        this.progress.remove(wait.id);
      }
    });
    this.current.set(wait.id, { signal, promise: task });
    return task;
  }
  close(): void {
    this.lifetime.abort();
    for (const watchId of this.standingWatches.keys()) this.progress.remove(watchId);
    this.standingWatches.clear();
  }

  /**
   * Poll a merge wait every `CI_PROBE_MS`, the first read at once, taking the client's query permit
   * per read and never a watcher slot. `MERGED` → `merged`, `CLOSED` → `closed`, a conflict →
   * `conflicting` when the wait wakes on one; a head change and green checks keep it open.
   * Transient failures retry inside the deadline, which then names the last one.
   */
  private async runMerge(wait: CiWait, port: PrWaitPort, caller: AbortSignal, signal: AbortSignal): Promise<CiWaitResult> {
    let last: ForgeMergeState | undefined;
    let lastQueryError: PrWaitError | undefined;
    let retry = 0;
    const observe = (result: CiWaitResult['outcome'], extra: ObservationExtra = {}) => observation(wait, result, [], {
      ...mergeability(last),
      ...(last && last.headSha !== wait.headSha ? { observedHeadSha: last.headSha } : {}),
      ...extra,
    });
    const failed = (error: unknown) => observe('error', {diagnostic: failureDiagnostic(error)});
    const stopped = () => {
      const cancelled = caller.aborted || this.lifetime.signal.aborted;
      return observe(cancelled ? 'cancelled' : 'deadline', !cancelled && lastQueryError ? { diagnostic: `${lastQueryError.code}: ${lastQueryError.message}` } : {});
    };
    while (!signal.aborted) {
      try {
        const read = await readMerge(wait, port, signal);
        last = read.last;
        signal.throwIfAborted();
        retry = 0; lastQueryError = undefined;
        if (last.state === 'MERGED') return observe('merged', mergedFields(last));
        if (last.state === 'CLOSED') return observe('closed', {diagnostic: 'The pull request was closed without merging.'});
        if (wait.wakeOnConflict && last.mergeable === 'CONFLICTING') {
          return observe('conflicting', {diagnostic: 'The pull request conflicts with its base and cannot merge until someone resolves it.'});
        }
        await delay(CI_PROBE_MS, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return stopped();
        if (transientQuery(error)) {
          lastQueryError = error;
          const retryMs = CI_RETRY_MS[retry] ?? CI_PROBE_MS;
          retry = Math.min(retry + 1, CI_RETRY_MS.length);
          try { await delay(retryMs, undefined, { signal }); } catch { return stopped(); }
          continue;
        }
        return failed(error);
      }
    }
    return stopped();
  }

  /**
   * Own one checks watcher until it exits, including abort cleanup, while taking a full snapshot
   * every `CI_PROBE_MS`: a check whose record keeps a running status after it concluded never ends
   * the watcher (hearsay-tools/squawk#3972). A forge without `watchChecks` only takes the snapshots.
   */
  private async watchChecks(wait: CiWait, reads: PrChecksReads, signal: AbortSignal, snapshot: () => Promise<CiWaitResult | undefined>,
    queuedDeadline: number): Promise<CiWaitResult | undefined> {
    const watchAbort = new AbortController();
    const watchSignal = AbortSignal.any([signal, watchAbort.signal]);
    // Attach a rejection handler immediately; the watcher may finish during a head probe.
    const watcher = reads.watchChecks(wait, watchSignal).then(() => ({ done: true as const }), error => ({ done: true as const, error }));
    try {
      while (!signal.aborted) {
        const tick = new AbortController();
        const next = await Promise.race([watcher, delay(Math.min(CI_PROBE_MS, Math.max(0, queuedDeadline - Date.now())), { done: false as const },
          { signal: AbortSignal.any([signal, tick.signal]) }).catch(() => ({ done: false as const }))]);
        tick.abort();
        signal.throwIfAborted();
        // Reap the owned child before the outer loop takes the confirming snapshot.
        if (Date.now() >= queuedDeadline) return undefined;
        if (next.done) {
          if ('error' in next) throw next.error;
          const final = await snapshot();
          if (final) return final;
          // A stale CLI watch completion never turns a pending snapshot into success.
          await delay(CI_PROBE_MS, undefined, { signal });
          break;
        }
        const changed = await snapshot();
        if (changed) return changed;
      }
      return undefined;
    } finally {
      watchAbort.abort();
      // Capacity is retained until the owned child (including forced termination) exits.
      await watcher;
    }
  }

  private async run(wait: CiWait, caller: AbortSignal, logins: ProjectLogins | undefined): Promise<CiWaitResult> {
    const remaining = Date.parse(wait.deadline) - Date.now();
    if (!ciWaitSchema.safeParse(wait).success) return malformedWait(wait);
    const deadline = AbortSignal.timeout(Math.max(0, Math.min(remaining, 7_200_000)));
    const signal = AbortSignal.any([caller, this.lifetime.signal, deadline]);
    let rows: ForgeCheck[] = [];
    let workflowActive = false;
    /** GitHub has shown the watched head as the PR's head at least once. */
    let headSeen = !wait.callerHead;
    let release: (() => void) | undefined;
    let retry = 0;
    let lastQueryError: PrWaitError | undefined;
    const discoveryDeadline = Math.min(Date.parse(wait.deadline), Date.now() + CI_DISCOVERY_MS);
    let metadata: Pick<ForgeMergeState, 'headSha' | 'mergeable' | 'mergeStateStatus'> | undefined;
    const observe = (result: CiWaitResult['outcome'], extra: Partial<Pick<CiWaitResult, 'observedHeadSha' | 'diagnostic'>> = {}) =>
      observation(wait, result, rows, { ...mergeability(metadata), ...extra });
    const queued = new QueuedCheckClock();
    const required = new RequiredChecks();
    // A PR the agent does not own may conflict without ending its wait (hearsay-tools/cezarion#1425).
    const conflict = () => wait.wakeOnConflict !== false && metadata?.mergeable === 'CONFLICTING'
      ? observe('conflicting', {diagnostic: 'The pull request conflicts with its base. Inspect the PR; this observation does not authorize a repair or merge.'})
      : undefined;
    const stopped = () => {
      const cancelled = caller.aborted || this.lifetime.signal.aborted;
      if (cancelled) return observe('cancelled');
      const readError = lastQueryError ?? required.readError;
      const queryError = readError ? `${readError.code}: ${readError.message}` : '';
      const unreported = nameList('Required checks not reported on this head: ', required.missing.map(name => clean(name, 256)), 1500) ?? '';
      // 4000 leaves room for the "N more." tail and the joining space under 4096 bytes.
      const lead = [queryError, unreported].filter(Boolean).join(' ');
      const diagnostic = [lead, staleDiagnostic(rows, 4000 - Buffer.byteLength(lead))].filter(Boolean).join(' ');
      return observe('deadline', diagnostic ? { diagnostic } : {});
    };
    // A head the caller pushed may reach GitHub after the registration (hearsay-tools/squawk#3972).
    const awaitingHead = () => !headSeen && Date.now() < Date.parse(wait.registeredAt) + CI_DISCOVERY_MS;
    if (remaining <= 0 || signal.aborted) return stopped();
    // A stored wait finds its forge again; with the forge or the method gone it ends with an error.
    const armed = armedPort(url => this.portFor(url, logins), wait.prUrl, wait.until);
    if ('failure' in armed) return observe('error', { diagnostic: failureDiagnostic(armed.failure) });
    const reads = checksReads(armed.port, wait.until);
    // A merge wait polls the PR's state and holds no watcher slot (hearsay-tools/cezarion#1425).
    if (!reads) return this.runMerge(wait, armed.port, caller, signal);
    /**
     * One observation: the PR head and the watched commit's checks in one query, then, once the
     * checks have settled or none exist, the head's workflow runs (hearsay-tools/squawk#3972).
     */
    const snapshot = async (): Promise<CiWaitResult | undefined> => {
      const at = Date.now();
      const seen = await reads.readChecks(wait, signal);
      signal.throwIfAborted();
      metadata = { headSha: seen.headSha, ...mergeability(seen) };
      if (seen.headSha !== wait.headSha.toLowerCase()) {
        return awaitingHead() ? undefined : observe('head_changed', { observedHeadSha: seen.headSha });
      }
      headSeen = true;
      rows = seen.checks;
      await required.observe(rows, read => reads.requiredContexts(wait, read), signal);
      signal.throwIfAborted();
      this.progress.publish(wait.id, [...rows, ...required.pendingRows()], { at, headSha: seen.headSha });
      const conflicting = conflict();
      if (conflicting) return conflicting;
      const { scoped, narrowed } = checksScope(wait, rows, required.missing);
      const noted = (text = '') => scopeNoted(wait, rows, narrowed, text);
      queued.observe(scoped);
      const diagnostic = queued.diagnostic();
      if (diagnostic) return observe('stuck', noted(diagnostic));
      if (deciding(rows).some(c => c.bucket === 'fail')) return observe('failed', noted());
      workflowActive = false;
      if (scoped.some(c => c.bucket === 'pending')) return undefined;
      const runs = await reads.workflowRuns(wait, signal);
      signal.throwIfAborted();
      // A narrowed wait ignores a running workflow and a failed run: its settled required checks decide.
      workflowActive = runs.active && !narrowed;
      if (workflowActive) return undefined;
      const forced = runsOutcome(runs);
      if (forced && (forced.outcome === 'startup_failure' || (rows.length && !narrowed))) return observe(forced.outcome, noted(forced.diagnostic));
      if (!rows.length) return undefined;
      // A required check the head has not shown yet holds success open; a failure or a cancellation
      // still ends the wait (hearsay-tools/squawk#4736).
      const outcome = settledOutcome(scoped, required.knownNames());
      return required.holds() && (outcome === 'passed' || outcome === 'skipped') ? undefined : observe(outcome, noted());
    };
    try {
      release = await this.slots.acquire(signal);
      while (!signal.aborted) {
        try {
          const settled = await snapshot();
          retry = 0; lastQueryError = undefined;
          if (settled) return settled;
          // A rerun may hide all its checks, making gh --watch exit immediately.
          // Probe the workflow itself without spinning or spending model turns.
          // A head the caller pushed and GitHub has not shown yet has nothing to watch either.
          if (workflowActive || !headSeen) {
            await delay(CI_PROBE_MS, undefined, { signal });
            continue;
          }
          if (!rows.length) {
            const wake = noChecksDelay(required.holds(), discoveryDeadline);
            if (wake === undefined) return observe('no_checks');
            await delay(wake, undefined, { signal });
            continue;
          }
          const final = await this.watchChecks(wait, reads, signal, snapshot, queued.deadline());
          if (final) return final;
        } catch (error) {
          if (signal.aborted) return stopped();
          if (transientQuery(error)) {
            lastQueryError = error;
            // Retain the initial backoff, then use the normal probe interval.
            // The original deadline and cancellation signal bound every retry.
            const retryMs = CI_RETRY_MS[retry] ?? CI_PROBE_MS;
            retry = Math.min(retry + 1, CI_RETRY_MS.length);
            await delay(retryMs, undefined, {signal});
            continue;
          }
          return observe('error', {diagnostic:failureDiagnostic(error)});
        }
      }
      return stopped();
    } catch (error) {
      if (signal.aborted) return stopped();
      return observe('error', {diagnostic:failureDiagnostic(error)});
    } finally { release?.(); }
  }
}
