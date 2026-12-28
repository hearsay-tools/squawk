// real-clock: report fixtures use fixed ISO timestamps. Ordering and timeout tests pin the clock.
import * as git from '../../git-worktree.ts';
import { taskStage } from '@open-mercato/cezar-contract/run-predicates';
import '../../features/pull-requests/boot.testkit.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrWaitEntry } from '@open-mercato/cezar-contract/waits';
import { referenceStatusSchema, type ReferenceStatus } from '@open-mercato/cezar-contract/reference-status';
import type { RunPullRequest } from '@open-mercato/cezar-contract/runs';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makePrWait, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { CardForgeServices, CardProjectForge } from '../../core/card-kind-registry.ts';
import { seedWaits, setRunStatus } from '../../runs/run-store.testkit.ts';
import { unused } from '../unused.testkit.ts';
import { boundaryInputFixture } from './boundary-input-order.testkit.ts';
import { heldObservations, type HeldPullRequestReader } from './pull-request-facts.ts';
import { TaskReporter } from './task-report.ts';

const HEAD = 'c'.repeat(40);
const STATUS = referenceStatusSchema.enum;
const own: RunPullRequest = { number: 12, url: 'https://github.com/acme/repo/pull/12', source: 'created' };

/** Services that answer from memory; `cached` is what the forge client already holds. */
function forge(cached: Record<number, ReferenceStatus> = {}, over: Partial<CardForgeServices> = {}, cachedAt?: string) {
  const cachedRefStatuses = (_numbers: Iterable<number>) => ({ prs: cached, issues: {} });
  const cachedPullRequestReads = (numbers: Iterable<number>) =>
    Object.fromEntries(cachedAt === undefined ? [] : [...numbers].map(number => [number, { statusAt: Date.parse(cachedAt) }]));
  // An async function resolves to this object, so only its parts can refuse an unexpected read.
  const project: CardProjectForge = {
    forge: unused('forge definition'), remote: { host: 'github.com', owner: 'acme', repo: 'repo' }, login: undefined,
    client: unused<CardProjectForge['client']>('live forge client', {}),
  };
  const services = unused<CardForgeServices>('forge', {
    getBranchHead: async () => HEAD,
    resolveProjectForge: async () => project,
    ...over,
  });
  const heldPullRequests = vi.fn<HeldPullRequestReader>(async (_repository, numbers) => heldObservations({ cachedRefStatuses, cachedPullRequestReads }, numbers));
  return { services, heldPullRequests };
}

function fixture(services: CardForgeServices | undefined = forge().services, heldPullRequests?: HeldPullRequestReader) {
  const f = boundaryInputFixture();
  f.state.liveSession.beginCiGeneration('generation');
  const reporter = new TaskReporter(f.context, { active: f.active, cardForge: services, heldPullRequests });
  const report = (request: Parameters<TaskReporter['accept']>[1], generation = 'generation', signal?: AbortSignal) => reporter.accept(f.run.id, request, generation, signal);
  return { ...f, report, stored: () => f.store.getRun(f.run.id)?.report };
}
const summary = (over: Partial<NonNullable<PrWaitEntry['lastObservationSummary']>> = {}): NonNullable<PrWaitEntry['lastObservationSummary']> => ({
  state: 'OPEN', isDraft: false, headSha: 'b'.repeat(40), baseRefName: 'main', reviewDecision: 'NONE', unresolvedThreads: 0, outdatedThreads: 0,
  answeredThreads: 0, isInMergeQueue: false, autoMergeEnabled: false, observedAt: '2099-01-01T00:00:00.000Z', ...over,
});

afterEach(() => vi.restoreAllMocks());

describe('TaskReporter.accept (hearsay-tools/squawk#5690)', () => {
  it('stores the report on the run and answers the stored time; the same fields again change nothing', async () => {
    const f = fixture();
    const request = { headline: 'The plan is settled', done: ['Read the code'] };
    const answer = await f.report(request);
    expect(answer).toEqual({ ok: true, updatedAt: expect.any(String) });
    const stored = f.stored();
    expect(stored).toEqual({ ...request, updatedAt: 'updatedAt' in answer && answer.updatedAt, fingerprint: { pullRequests: [], workers: [] } });

    expect(await f.report({ done: ['Read the code'], headline: 'The plan is settled' })).toEqual({ ok: true, unchanged: true });
    expect(f.stored()).toEqual(stored);

    expect(await f.report({ headline: 'The plan is settled' })).toMatchObject({ ok: true, updatedAt: expect.any(String) });
    expect(f.stored()).not.toHaveProperty('done');
  });

  it('answers unchanged for a repeat of a report whose secret was redacted', async () => {
    const f = fixture();
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const request = { headline: `Rotate ${secret} today`, evidence: [{ label: 'Log', href: `https://example.org/?token=${secret}` }] };
    expect(await f.report(request)).toMatchObject({ ok: true, updatedAt: expect.any(String) });
    expect(JSON.stringify(f.stored())).not.toContain(secret);
    expect(await f.report(request)).toEqual({ ok: true, unchanged: true });
  });

  it('answers unavailable when the store cannot save, and keeps the earlier report', async () => {
    const f = fixture();
    await f.report({ headline: 'First' });
    const before = f.stored();
    vi.spyOn(f.store, 'updateRun').mockImplementationOnce(() => { throw new Error('disk full'); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await f.report({ headline: 'Second' })).toEqual({ ok: false, code: 'unavailable' });
    expect(f.stored()).toEqual(before);
    expect(await f.report({ headline: 'Second' })).toMatchObject({ ok: true });
  });

  it('refuses a replaced session, a revoked capability and an ended run', async () => {
    const f = fixture();
    const revoked = new AbortController();
    revoked.abort();
    expect(await f.report({ headline: 'h' }, 'older')).toEqual({ ok: false, code: 'unavailable' });
    expect(await f.report({ headline: 'h' }, 'generation', revoked.signal)).toEqual({ ok: false, code: 'unavailable' });
    setRunStatus(f.store, f.run.id, RUN_STATUS.done);
    expect(await f.report({ headline: 'h' })).toEqual({ ok: false, code: 'unavailable' });
    expect(f.stored()).toBeUndefined();
  });

  it('stores nothing when the session is revoked while the facts are read', async () => {
    const lifetime = new AbortController();
    const f = fixture(forge({}, { getBranchHead: async () => { lifetime.abort(); return HEAD; } }).services);
    f.store.updateRun(f.run.id, { branch: 'cez/x' });
    expect(await f.report({ headline: 'h' }, 'generation', lifetime.signal)).toEqual({ ok: false, code: 'unavailable' });
    expect(f.stored()).toBeUndefined();
  });
});

describe('report fingerprint', () => {
  async function facts(setup: { cached?: Record<number, ReferenceStatus>; cachedAt?: string; forge?: Partial<CardForgeServices>; prs?: RunPullRequest[]; waits?: PrWaitEntry[]; lastWaits?: PrWaitEntry[] }) {
    const { services, heldPullRequests } = forge(setup.cached, setup.forge, setup.cachedAt);
    const f = fixture(services, heldPullRequests);
    f.store.updateRun(f.run.id, { branch: 'cez/x', pullRequests: setup.prs ?? [own] });
    seedWaits(f.store, f.run.id, { waits: setup.waits ?? [], lastWaits: setup.lastWaits ?? [] });
    expect(await f.report({ headline: 'h' })).toMatchObject({ ok: true });
    return { fingerprint: f.stored()!.fingerprint, heldPullRequests };
  }

  it('records the branch head and the cached state; a head that no wait observed is unknown', async () => {
    const { fingerprint } = await facts({ cached: { 12: STATUS['checks-pending'] } });
    expect(fingerprint).toEqual({ branchHead: HEAD, pullRequests: [{ number: 12, url: own.url, headSha: 'unknown', state: 'open' }], workers: [] });
  });

  it.each<[string, Parameters<typeof facts>[0], { headSha: string; state: string }]>([
    ['the head an open wait registered', { waits: [makePrWait()] }, { headSha: 'a'.repeat(40), state: 'unknown' }],
    ['the newer summary of a standing watch', { waits: [makePrWait({ lastObservationSummary: summary() })] }, { headSha: 'b'.repeat(40), state: 'open' }],
    ['a closed pull request in the cache over an older open one', { cached: { 12: STATUS.closed }, waits: [makePrWait({ lastObservationSummary: summary() })] }, { headSha: 'b'.repeat(40), state: 'closed' }],
    ['a merge a settled wait saw over a stale cache', {
      cached: { 12: STATUS.ready },
      lastWaits: [makePrWait({ phase: WAIT_PHASE.delivered, result: { outcome: 'merged', headSha: 'a'.repeat(40), observedHeadSha: 'd'.repeat(40), observedAt: '2099-01-01T00:00:00.000Z', checks: [], totalChecks: 0, truncated: false } })],
    }, { headSha: 'd'.repeat(40), state: 'merged' }],
  ])('takes %s', async (_name, setup, expected) => {
    expect((await facts(setup)).fingerprint.pullRequests).toEqual([{ number: 12, url: own.url, ...expected }]);
  });

  const settled = (over: Partial<NonNullable<PrWaitEntry['result']>>): Partial<PrWaitEntry> => ({
    phase: WAIT_PHASE.delivered,
    result: { outcome: 'passed', headSha: 'a'.repeat(40), observedAt: '2099-01-01T00:00:00.000Z', checks: [], totalChecks: 0, truncated: false, ...over },
  });

  it.each<[string, Parameters<typeof facts>[0], string]>([
    ['the close over an older cached open state', { cachedAt: '2098-12-31T00:00:00.000Z' }, 'closed'],
    ['a newer cached open state over the close, for a reopened pull request', { cachedAt: '2099-01-02T00:00:00.000Z' }, 'open'],
    ['the close over a cached open state of unknown time', {}, 'closed'],
  ])('takes %s', async (_name, setup, state) => {
    const { fingerprint } = await facts({ cached: { 12: STATUS.ready }, lastWaits: [makePrWait(settled({ outcome: 'closed' }))], ...setup });
    expect(fingerprint.pullRequests[0]?.state).toBe(state);
  });

  describe('a pull request declared only by number', () => {
    const declared: RunPullRequest = { number: 12, source: 'declared' };
    const elsewhere = makePrWait({ ...settled({ outcome: 'merged' }), prUrl: 'https://github.com/other/repo/pull/12', repository: 'other/repo' });
    it.each<[string, Parameters<typeof facts>[0], { headSha: string; state: string }]>([
      ['takes nothing from a wait on another repository', { lastWaits: [elsewhere] }, { headSha: 'unknown', state: 'unknown' }],
      ['takes the wait on the project repository', { lastWaits: [makePrWait(settled({ outcome: 'merged' })), elsewhere] }, { headSha: 'a'.repeat(40), state: 'merged' }],
      ['takes no wait while the project repository is unknown', { lastWaits: [makePrWait(settled({ outcome: 'merged' }))], forge: { resolveProjectForge: async () => null } }, { headSha: 'unknown', state: 'unknown' }],
    ])('%s', async (_name, setup, expected) => {
      expect((await facts({ prs: [declared], ...setup })).fingerprint.pullRequests).toEqual([{ number: 12, ...expected }]);
    });
  });

  describe('a head the caller pushed and GitHub has not shown', () => {
    const pushed = 'a'.repeat(40);
    const checks = { total: 1, passed: 1, failed: 0, pending: 0, skipped: 0, cancelled: 0 };
    it.each<[string, Partial<PrWaitEntry>, string]>([
      ['is not taken from the registration', {}, 'unknown'],
      ['is not taken from a summary without checks', { lastObservationSummary: summary({ headSha: pushed }) }, 'unknown'],
      ['is not taken from a cancelled wait', settled({ outcome: 'cancelled' }), 'unknown'],
      ['is not taken from a close', settled({ outcome: 'closed' }), 'unknown'],
      ['is taken once a summary has checks for it', { lastObservationSummary: summary({ headSha: pushed, checks }) }, pushed],
      ['is taken from the merge that a merge wait saw', { until: 'merge', ...settled({ outcome: 'merged' }) }, pushed],
      ['is not taken from the merge that a standing watch saw', { until: 'merge', watchId: randomUUID(), ...settled({ outcome: 'merged' }) }, 'unknown'],
      ['gives way to the other head a merge wait saw', { until: 'merge', ...settled({ outcome: 'closed', observedHeadSha: 'e'.repeat(40) }) }, 'e'.repeat(40)],
      ['is taken once a result has checks for it', settled({ checks: [{ name: 'ci', state: 'SUCCESS', link: '' }], totalChecks: 1 }), pushed],
      ['gives way to the head GitHub showed instead', settled({ outcome: 'head_changed', observedHeadSha: 'e'.repeat(40) }), 'e'.repeat(40)],
      ['gives way to the other head of a summary', { lastObservationSummary: summary() }, 'b'.repeat(40)],
    ])('%s', async (_name, over, headSha) => {
      const { fingerprint } = await facts({ waits: [], lastWaits: [makePrWait({ callerHead: true, headSha: pushed, ...over })] });
      expect(fingerprint.pullRequests[0]?.headSha).toBe(headSha);
    });
  });

  it('gives a pull request of another repository neither the cached state nor the wait of the same number', async () => {
    const foreign: RunPullRequest = { number: 12, url: 'https://github.com/other/repo/pull/12', source: 'declared' };
    const { fingerprint, heldPullRequests } = await facts({ cached: { 12: STATUS.merged }, prs: [foreign], waits: [makePrWait()] });
    expect(fingerprint.pullRequests).toEqual([{ number: 12, url: foreign.url, headSha: 'unknown', state: 'unknown' }]);
    expect(heldPullRequests).not.toHaveBeenCalled();
  });

  it.each<[string, CardForgeServices | undefined]>([
    ['is missing', undefined],
    ['throws', forge({}, { getBranchHead: async () => { throw new Error('no git'); }, resolveProjectForge: async () => { throw new Error('no forge'); } }).services],
    ['never answers', forge({}, { getBranchHead: () => new Promise(() => {}), resolveProjectForge: () => new Promise(() => {}) }).services],
  ])('stores unknown facts when the source %s', async (_name, services) => {
    const f = boundaryInputFixture();
    f.state.liveSession.beginCiGeneration('generation');
    f.store.updateRun(f.run.id, { branch: 'cez/x', pullRequests: [own] });
    const reporter = new TaskReporter(f.context, { active: f.active, cardForge: services }, 5);
    expect(await reporter.accept(f.run.id, { headline: 'h' }, 'generation')).toMatchObject({ ok: true });
    expect(f.store.getRun(f.run.id)?.report?.fingerprint).toEqual({ branchHead: 'unknown', pullRequests: [{ number: 12, url: own.url, headSha: 'unknown', state: 'unknown' }], workers: [] });
  });

  it.each<[string, HeldPullRequestReader | undefined]>([
    ['is missing', undefined],
    ['throws', async () => { throw new Error('no cache'); }],
    ['never answers', () => new Promise(() => {})],
  ])('stores the report with an unknown state when the forge cache %s', async (_name, heldPullRequests) => {
    const f = boundaryInputFixture();
    f.state.liveSession.beginCiGeneration('generation');
    f.store.updateRun(f.run.id, { pullRequests: [own] });
    const reporter = new TaskReporter(f.context, { active: f.active, cardForge: forge().services, heldPullRequests }, 5);
    expect(await reporter.accept(f.run.id, { headline: 'h' }, 'generation')).toMatchObject({ ok: true });
    expect(f.store.getRun(f.run.id)?.report?.fingerprint.pullRequests).toEqual([{ number: 12, url: own.url, headSha: 'unknown', state: 'unknown' }]);
  });

  it('records the workers as unknown when the delegation record is unreadable', async () => {
    const f = fixture();
    const run = f.store.getRun(f.run.id)!;
    vi.spyOn(f.store, 'getRun').mockReturnValue({ ...run, delegation: { role: 'invalid' } });
    const update = vi.spyOn(f.store, 'updateRun').mockReturnValue(run);
    expect(await f.report({ headline: 'h' })).toMatchObject({ ok: true });
    expect(update.mock.calls[0]?.[1].report?.fingerprint).toEqual({ pullRequests: [], workers: 'unknown' });
  });
});

describe('stage declarations', () => {
  const request = { headline: 'Checking', stage: 'verify' as const };
  const empty = { files: 0, adds: 0, dels: 0 };
  const changed = { ...empty, files: 1 };
  it('records a changed file before a report in the same turn, then a later revert wins', async () => {
    const f = fixture();
    const read = vi.spyOn(git, 'worktreeShortstat').mockResolvedValue(changed);
    f.store.updateRun(f.run.id, { worktreePath: f.root });
    await f.report(request);
    expect(f.run.stageHistory?.derived?.value).toBe('build');
    expect(taskStage(f.run)).toBe('verify');
    await f.store.stageFiles.refresh(f.run.id, 'end', () => true);
    expect(taskStage(f.run)).toBe('verify');
    read.mockResolvedValue(empty);
    await f.store.stageFiles.refresh(f.run.id, 'end', () => true);
    expect(taskStage(f.run)).toBe('plan');
    expect(await f.report(request)).toHaveProperty('updatedAt');
    expect(taskStage(f.run)).toBe('verify');
    expect(await f.report(request)).toEqual({ ok: true, unchanged: true });
  });
  it('dates two declarations in a millisecond and preserves the declaration on a report without stage', async () => {
    const f = fixture();
    using _clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(f.run.createdAt));
    await f.report(request);
    await f.report({ ...request, stage: 'build' });
    const history = f.run.stageHistory;
    expect(taskStage(f.run)).toBe('build');
    await f.report({ headline: 'Progress' });
    expect(f.run.stageHistory).toEqual(history);
    expect(taskStage(f.run)).toBe('build');
  });
  it('a repoint after a report clears the stage; a report after the repoint wins again', async () => {
    const f = fixture();
    vi.spyOn(git, 'worktreeShortstat').mockResolvedValue(null);
    f.store.updateRun(f.run.id, { worktreePath: f.root });
    await f.report(request);
    f.store.updateRun(f.run.id, { diffStat: { ...changed, repointed: true } });
    expect(taskStage(f.run)).toBeUndefined();
    await f.report(request);
    expect(taskStage(f.run)).toBe('verify');
  });
  it.each(['report', 'probe'])('bounds a slow %s read and never lets its late result hide the report', async kind => {
    const f = fixture();
    let resolve!: (value: typeof changed) => void;
    const slow = new Promise<typeof changed>(done => { resolve = done; });
    vi.spyOn(git, 'worktreeShortstat').mockReturnValue(slow);
    f.store.updateRun(f.run.id, { worktreePath: f.root });
    vi.useFakeTimers();
    try {
      if (kind === 'probe') f.store.eventLog.appendEvent(f.run.id, { type: 'item.completed', item: { kind: 'tool', id: 'tool', toolKind: 'edit' } });
      const report = f.report(request);
      await vi.advanceTimersByTimeAsync(3_001);
      expect(await report).toHaveProperty('updatedAt');
      resolve(changed);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.run.diffStat).toBeUndefined();
      expect(taskStage(f.run)).toBe('verify');
    } finally { vi.useRealTimers(); }
  });
});
