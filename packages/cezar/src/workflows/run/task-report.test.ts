// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import '../../features/pull-requests/boot.testkit.ts';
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
import { TaskReporter } from './task-report.ts';

const HEAD = 'c'.repeat(40);
const STATUS = referenceStatusSchema.enum;
const own: RunPullRequest = { number: 12, url: 'https://github.com/acme/repo/pull/12', source: 'created' };

/** Services that answer from memory; `cached` is what the forge client already holds. */
function forge(cached: Record<number, ReferenceStatus> = {}, over: Partial<CardForgeServices> = {}) {
  const cachedRefStatuses = vi.fn((_numbers: Iterable<number>) => ({ prs: cached, issues: {} }));
  // An async function resolves to this object, so only its parts can refuse an unexpected read.
  const project: CardProjectForge = {
    forge: unused('forge definition'), remote: { host: 'github.com', owner: 'acme', repo: 'repo' },
    client: unused<CardProjectForge['client']>('forge client', { cachedRefStatuses }),
  };
  const services = unused<CardForgeServices>('forge', {
    getBranchHead: async () => HEAD,
    resolveProjectForge: async () => project,
    ...over,
  });
  return { services, cachedRefStatuses };
}

function fixture(services: CardForgeServices | undefined = forge().services, factReadMs?: number) {
  const f = boundaryInputFixture();
  f.state.liveSession.beginCiGeneration('generation');
  const reporter = new TaskReporter(f.context, { active: f.active, cardForge: services }, factReadMs);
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
  async function facts(setup: { cached?: Record<number, ReferenceStatus>; prs?: RunPullRequest[]; waits?: PrWaitEntry[]; lastWaits?: PrWaitEntry[] }) {
    const { services, cachedRefStatuses } = forge(setup.cached);
    const f = fixture(services);
    f.store.updateRun(f.run.id, { branch: 'cez/x', pullRequests: setup.prs ?? [own] });
    seedWaits(f.store, f.run.id, { waits: setup.waits ?? [], lastWaits: setup.lastWaits ?? [] });
    expect(await f.report({ headline: 'h' })).toMatchObject({ ok: true });
    return { fingerprint: f.stored()!.fingerprint, cachedRefStatuses };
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

  it('gives a pull request of another repository neither the cached state nor the wait of the same number', async () => {
    const foreign: RunPullRequest = { number: 12, url: 'https://github.com/other/repo/pull/12', source: 'declared' };
    const { fingerprint, cachedRefStatuses } = await facts({ cached: { 12: STATUS.merged }, prs: [foreign], waits: [makePrWait()] });
    expect(fingerprint.pullRequests).toEqual([{ number: 12, url: foreign.url, headSha: 'unknown', state: 'unknown' }]);
    expect(cachedRefStatuses).toHaveBeenCalledWith([]);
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

  it('records the workers as unknown when the delegation record is unreadable', async () => {
    const f = fixture();
    const run = f.store.getRun(f.run.id)!;
    vi.spyOn(f.store, 'getRun').mockReturnValue({ ...run, delegation: { role: 'invalid' } });
    const update = vi.spyOn(f.store, 'updateRun').mockReturnValue(run);
    expect(await f.report({ headline: 'h' })).toMatchObject({ ok: true });
    expect(update.mock.calls[0]?.[1].report?.fingerprint).toEqual({ pullRequests: [], workers: 'unknown' });
  });
});
