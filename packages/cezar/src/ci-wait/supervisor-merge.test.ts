import { afterEach, expect, it, vi } from 'vitest';
import type { CiWait, CiPrIdentity, PrWaitEntry } from '@open-mercato/cezar-contract';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { ForgePrLifecycle } from '../core/forge-pr-wait.ts';
import { CiWatcherSupervisor } from '../features/pull-requests/supervisor.ts';
import { CiGithubError, type GithubCiClient, type GithubCheck, type GithubPrMergeState } from '../features/github/ci-wait/github.ts';
import { ScriptedGithubCiClient } from '../features/github/ci-wait/github-client.testkit.ts';
import type { GithubMergeRequest } from '../features/github/ci-wait/merge-progress.ts';

/** A PR wait with `until: 'merge'` (hearsay-tools/cezarion#1425): it polls the PR's state and ends
 *  only on GitHub's merge or close, a conflict it was asked to wake on, an error, its deadline or
 *  cancellation. Passing checks never end it. */

// Vitest does not virtualize node:timers/promises; keep AbortSignal semantics on the fake clock.
vi.mock('node:timers/promises', () => ({setTimeout: (ms: number, value: unknown, options: {signal: AbortSignal}) => new Promise((resolve, reject) => {
  const signal = options.signal;
  if (signal.aborted) { reject(signal.reason); return; }
  const done = () => { signal.removeEventListener('abort', abort); resolve(value); };
  const timer = setTimeout(done, ms);
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  signal.addEventListener('abort', abort, {once: true});
})}));

const identity: CiPrIdentity = {prUrl: 'https://github.com/org/repo/pull/12', repository: 'org/repo', prNumber: 12, headSha: 'a'.repeat(40)};
const wait = (over: Partial<CiWait> = {}): CiWait => ({...identity, id: crypto.randomUUID(), generation: 'g', turnId: 't', timeoutSeconds: 1800,
  until: 'merge', wakeOnConflict: true, registeredAt: new Date().toISOString(), deadline: new Date(Date.now() + 1_800_000).toISOString(), phase: 'registered', ...over});
const standingWait = (over: Partial<PrWaitEntry> = {}, now = Date.now()): PrWaitEntry => {
  return {
    ...identity, id: crypto.randomUUID(), kind: WAIT_KIND.pr, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, generation: 'g', turnId: 't',
    timeoutSeconds: 1800, until: 'merge', wakeOnConflict: true, registeredAt: new Date(now).toISOString(),
    deadline: new Date(now + 1_800_000).toISOString(), phase: WAIT_PHASE.open,
    watchId: crypto.randomUUID(), wakeOn: ['merge_blocked'], watchWakeCount: 0,
    watchExpiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
    ...over,
  };
};

class ScriptedGithub extends ScriptedGithubCiClient {
  reads = 0; checksCalls = 0; watchCalls = 0; failures = 0;
  fatal: CiGithubError | undefined;
  /** The state each read returns, by read number; the last one repeats. */
  states: Array<Partial<GithubPrMergeState>> = [{}];
  requests: GithubMergeRequest[] = [{ isInMergeQueue: false, autoMergeEnabled: false }];
  progressCalls = 0;
  override async readLifecycle(): Promise<ForgePrLifecycle> {
    const request = this.requests[Math.min(this.progressCalls++, this.requests.length - 1)]!;
    const base = await this.mergeState();
    return { ...base, mergeRequest: request, isDraft: false, baseRefName: 'main', reviewDecision: 'NONE' };
  }
  override async readFeedback(pr: CiPrIdentity, signal: AbortSignal) {
    const lifecycle = await this.readLifecycle();
    return {
      lifecycle,
      fingerprint: { digest: `d-${this.progressCalls}`, reviewDecision: lifecycle.reviewDecision, reviewThreadsTotal: 0, unresolvedThreads: 0, outdatedThreads: 0, reviewThreads: [], reviews: [], commentsTotal: 0, commentIds: [] },
      changed: false,
    };
  }
  override async mergeProgress() {
    const request = this.requests[Math.min(this.progressCalls++, this.requests.length - 1)]!;
    return { ...await this.mergeState(), mergeRequest: request };
  }
  override async mergeState(): Promise<GithubPrMergeState> {
    this.reads++;
    if (this.fatal) throw this.fatal;
    if (this.failures-- > 0) throw new CiGithubError('command_failed', 'GitHub query failed; check connectivity and GitHub availability, then retry.', true);
    const step = this.states[Math.min(this.reads - 1, this.states.length - 1)]!;
    return {headSha: identity.headSha, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', state: 'OPEN', ...step};
  }
  override async observe() {
    this.checksCalls++;
    const checks: GithubCheck[] = [{name: 'build', state: 'SUCCESS', bucket: 'pass', link: ''}];
    return {headSha: identity.headSha, mergeable: 'MERGEABLE' as const, mergeStateStatus: 'CLEAN', checks};
  }
  override async workflowRuns() { return {active: false, failures: []}; }
  override async watch(): Promise<void> { this.watchCalls++; }
}

const services: CiWatcherSupervisor[] = [];
const controllers: AbortController[] = [];
function start(github: GithubCiClient, over: Partial<CiWait> = {}, supervisor?: CiWatcherSupervisor) {
  const service = supervisor ?? new CiWatcherSupervisor({port: github});
  if (!supervisor) services.push(service);
  const controller = new AbortController(); controllers.push(controller);
  return {service, controller, result: service.watch(wait(over), controller.signal)};
}
afterEach(() => { for (const s of services.splice(0)) s.close(); for (const c of controllers.splice(0)) c.abort(); vi.useRealTimers(); });

const merged = {state: 'MERGED' as const, mergedAt: '2026-10-23T09:00:00Z', mergeCommitSha: 'b'.repeat(40)};

it('resolves an already merged PR on the first read', async () => {
  const github = new ScriptedGithub(); github.states = [merged];
  expect(await start(github).result).toMatchObject({outcome: 'merged', mergedAt: '2026-10-23T09:00:00Z', mergeCommitSha: 'b'.repeat(40), checks: [], totalChecks: 0});
  expect(github.reads).toBe(1);
});

it('polls every thirty seconds until GitHub reports the merge, never reading checks', async () => {
  vi.useFakeTimers(); const github = new ScriptedGithub(); github.states = [{}, {}, merged];
  const {result} = start(github); let settled = false; void result.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(1); expect(github.reads).toBe(1);
  await vi.advanceTimersByTimeAsync(30_000); expect(github.reads).toBe(2); expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await result).toMatchObject({outcome: 'merged'});
  expect(github.checksCalls).toBe(0); expect(github.watchCalls).toBe(0);
});

it('resolves merged without merge facts when GitHub leaves them null', async () => {
  const github = new ScriptedGithub(); github.states = [{state: 'MERGED'}];
  const result = await start(github).result;
  expect(result.outcome).toBe('merged'); expect(result).not.toHaveProperty('mergedAt'); expect(result).not.toHaveProperty('mergeCommitSha');
});

it('reports a PR closed without merge as closed', async () => {
  const github = new ScriptedGithub(); github.states = [{state: 'CLOSED'}];
  expect((await start(github).result).outcome).toBe('closed');
});

it('wakes on a conflict by default, and keeps waiting through one when told not to', async () => {
  const conflicting = {mergeable: 'CONFLICTING' as const, mergeStateStatus: 'DIRTY'};
  const woken = new ScriptedGithub(); woken.states = [conflicting];
  expect(await start(woken).result).toMatchObject({outcome: 'conflicting', mergeable: 'CONFLICTING'});
  vi.useFakeTimers(); const github = new ScriptedGithub(); github.states = [conflicting, conflicting, merged];
  const {result} = start(github, {wakeOnConflict: false});
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await result).toMatchObject({outcome: 'merged'});
});

it('ranks merged above a conflict seen in the same read', async () => {
  const github = new ScriptedGithub(); github.states = [{...merged, mergeable: 'CONFLICTING'}];
  expect((await start(github).result).outcome).toBe('merged');
});

it('keeps waiting through a head change and reports the last head seen', async () => {
  vi.useFakeTimers(); const github = new ScriptedGithub(); github.states = [{headSha: 'c'.repeat(40)}, {...merged, headSha: 'c'.repeat(40)}];
  const {result} = start(github);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await result).toMatchObject({outcome: 'merged', headSha: identity.headSha, observedHeadSha: 'c'.repeat(40)});
});

function startStanding(github: GithubCiClient, over: Partial<PrWaitEntry> = {}, supervisor?: CiWatcherSupervisor, now?: () => number) {
  const service = supervisor ?? new CiWatcherSupervisor({ port: github, ...(now ? { now } : {}) });
  if (!supervisor) services.push(service);
  const controller = new AbortController(); controllers.push(controller);
  return {service, controller, result: service.watchStanding(standingWait(over, now?.()), controller.signal).then(out => out.result)};
}

it('retries a transient merge query failure and names it at the deadline', async () => {
  vi.useFakeTimers(); const github = new ScriptedGithub(); github.failures = Infinity;
  const deadline = new AbortController(); const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  const {result} = start(github, { until: 'merge' }); timeout.mockRestore();
  await vi.advanceTimersByTimeAsync(21_000); expect(github.reads).toBeGreaterThan(2);
  deadline.abort();
  expect(await result).toMatchObject({outcome: 'deadline', diagnostic: expect.stringMatching(/^command_failed: /)});
});

it('ends merge with error on a fatal query failure', async () => {
  const github = new ScriptedGithub(); github.fatal = new CiGithubError('authentication', 'GitHub authentication failed');
  expect(await start(github, { until: 'merge' }).result).toMatchObject({outcome: 'error', diagnostic: 'authentication: GitHub authentication failed'});
});

it('reports merge cancellation when the caller aborts', async () => {
  vi.useFakeTimers(); const github = new ScriptedGithub();
  github.requests = [{ isInMergeQueue: true, autoMergeEnabled: false }];
  const {result, controller} = start(github, { until: 'merge' });
  await vi.advanceTimersByTimeAsync(1); controller.abort();
  expect((await result).outcome).toBe('cancelled');
});

it('holds no watcher slot, so a checks wait settles beside many open merge waits', async () => {
  vi.useFakeTimers(); const github = new ScriptedGithub();
  const supervisor = new CiWatcherSupervisor({port: github}); services.push(supervisor);
  const merges = Array.from({length: 5}, () => start(github, {}, supervisor));
  await vi.advanceTimersByTimeAsync(1);
  const checks = start(github, {until: 'checks'}, supervisor);
  await vi.advanceTimersByTimeAsync(1);
  expect((await checks.result).outcome).toBe('passed');
  for (const merge of merges) merge.controller.abort();
  for (const merge of merges) expect((await merge.result).outcome).toBe('cancelled');
});

// Preserved merge-supervision guarantees now served by Standing PR Watch `wake_on: ['merge_blocked']` (hearsay-tools/squawk#5189).
it('wakes the standing watch when a queued merge is removed, within one poll', async () => {
  vi.useFakeTimers(); const github = new ScriptedGithub();
  const event = { kind: 'queue_removal' as const, reason: 'failed_checks', createdAt: new Date(Date.now() + 1_000).toISOString() };
  github.requests = [{ isInMergeQueue: true, autoMergeEnabled: false }, { isInMergeQueue: false, autoMergeEnabled: false, event }];
  const { result } = startStanding(github);
  let settled = false; void result.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(1); expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await result).toMatchObject({ outcome: 'blocked', watchTrigger: 'merge_blocked', mergeBlock: { reason: 'no_pending_merge', event } });
  expect(github.progressCalls).toBe(2);
});

it('observes auto_merge_disabled on a standing merge_blocked watch without inventing a missing reason', async () => {
  const removed = new ScriptedGithub();
  const disabledAt = '2026-11-04T06:33:39Z';
  removed.requests = [{ isInMergeQueue: false, autoMergeEnabled: false,
    event: { kind: 'auto_merge_disabled', reason: 'Disabled by GitHub', createdAt: disabledAt } }];
  expect(await startStanding(removed, {}, undefined, () => Date.parse(disabledAt) - 39_000).result).toMatchObject({ outcome: 'blocked', watchTrigger: 'merge_blocked',
    mergeBlock: { reason: 'no_pending_merge', event: { kind: 'auto_merge_disabled', reason: 'Disabled by GitHub' } } });
});

it.each([{ isInMergeQueue: true, autoMergeEnabled: false }, { isInMergeQueue: false, autoMergeEnabled: true }])(
  'ignores historical rejection while a merge remains pending: %j', async pending => {
    vi.useFakeTimers(); const github = new ScriptedGithub();
    github.requests = [{ ...pending, event: { kind: 'queue_removal', reason: 'failed_checks', createdAt: '2026-11-04T06:33:39Z' } }];
    github.states = [{}, merged];
    const { result } = startStanding(github);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toMatchObject({ outcome: 'merged' });
    expect(github.checksCalls).toBe(0);
  });

it('reports conflicts for standing merge_blocked watch', async () => {
  const github = new ScriptedGithub(); github.states = [{ mergeable: 'CONFLICTING' }];
  github.requests = [{ isInMergeQueue: true, autoMergeEnabled: true }];
  expect(await startStanding(github).result)
    .toMatchObject({ outcome: 'blocked', watchTrigger: 'merge_blocked', mergeBlock: { reason: 'conflict' } });
});

it.each([merged, { state: 'CLOSED' as const }])('ranks terminal PR state above blocked: %j', async state => {
  const github = new ScriptedGithub(); github.states = [{ ...state, mergeable: 'CONFLICTING' }];
  expect((await startStanding(github).result).outcome).toBe(state.state === 'MERGED' ? 'merged' : 'closed');
});

it('keeps a dependency merge wait independent from a rejected merge', async () => {
  vi.useFakeTimers(); const github = new ScriptedGithub(); github.states = [{}, merged];
  const { result } = start(github, { until: 'merge', wakeOnConflict: false });
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await result).outcome).toBe('merged');
  expect(github.progressCalls).toBe(0);
});

/** hearsay-tools/squawk#3844 as GitHub reported it: the queue removed it with reason `merged` at
 *  23:18:30Z, a read at 23:18:31.887Z still returned `OPEN`, and `mergedAt` is 23:18:31Z. */
const queued: CiPrIdentity = { prUrl: 'https://github.com/hearsay-tools/squawk/pull/3844', repository: 'hearsay-tools/squawk',
  prNumber: 3844, headSha: '4263aace10dd9e98ab662f502bc13aefcb12bbc7' };
const recordedRemovedAt = '2026-11-17T23:18:30Z';
const recordedRead = (state: 'OPEN' | 'MERGED', reason: string) => JSON.stringify({ data: { repository: { pullRequest: {
  url: queued.prUrl, number: queued.prNumber, headRefOid: queued.headSha, baseRefName: 'main', isDraft: false, state, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN',
  reviewDecision: 'NONE',
  mergedAt: state === 'MERGED' ? '2026-11-17T23:18:31Z' : null,
  mergeCommit: state === 'MERGED' ? { oid: 'F645796E7D9B533CC3E9D98DF9556B78C80C7ACC' } : null,
  isInMergeQueue: false, autoMergeRequest: null,
  timelineItems: { nodes: [{ __typename: 'RemovedFromMergeQueueEvent', createdAt: recordedRemovedAt, reason }] },
  reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  reviews: { nodes: [] },
  comments: { totalCount: 0, nodes: [] },
} } } });

/** Replays recorded `gh api graphql` responses through the client's own parsing; the last one repeats. */
class RecordedGithub extends ScriptedGithubCiClient {
  private readonly count: { calls: number };
  constructor(responses: string[]) {
    const count = { calls: 0 };
    super({ reply: () => ({ code: 0, stdout: responses[Math.min(count.calls++, responses.length - 1)]!, stderr: '' }) });
    this.count = count;
  }
  get calls(): number { return this.count.calls; }
}

it('reads again after a queue removal for a merge until GitHub reports the PR merged', async () => {
  vi.useFakeTimers();
  const github = new RecordedGithub([recordedRead('OPEN', 'merged'), recordedRead('OPEN', 'merged'), recordedRead('MERGED', 'merged')]);
  const { result } = startStanding(github, { ...queued });
  let settled = false; void result.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(1); expect(github.calls).toBe(1);
  await vi.advanceTimersByTimeAsync(1_000); expect(github.calls).toBe(2); expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await result).toMatchObject({ outcome: 'merged', mergedAt: '2026-11-17T23:18:31Z',
    mergeCommitSha: 'f645796e7d9b533cc3e9d98df9556b78c80c7acc' });
  expect(github.calls).toBe(3);
});

it('blocks on the first read after a queue removal for any other reason', async () => {
  const github = new RecordedGithub([recordedRead('OPEN', 'failed_checks')]);
  expect(await startStanding(github, { ...queued }, undefined, () => Date.parse(recordedRemovedAt) - 30_000).result).toMatchObject({ outcome: 'blocked', watchTrigger: 'merge_blocked',
    mergeBlock: { reason: 'no_pending_merge', event: { kind: 'queue_removal', reason: 'failed_checks' } } });
  expect(github.calls).toBe(1);
});
