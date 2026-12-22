// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportChangesSchema } from '@open-mercato/cezar-contract/task-report';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import '../core-registries.testkit.ts';
import type { ForgeProjectClient } from '../core/forge-registry.ts';
import { isTaskActorRouteAllowed } from '../core/task-actor-policy.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { overwriteRunColumns, setRunStatus } from '../runs/run-store.testkit.ts';
import { reopenStore, root, store, useScratchCleanupFixture, worker } from '../runs/scratch-cleanup.testkit.ts';
import type { RunRecord } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { readTaskBrief, workerLabel, type TaskBriefSources } from '../workflows/run/task-brief.ts';
import { FAKE_FORGE_REMOTE, fakeForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

useScratchCleanupFixture();
afterEach(() => vi.restoreAllMocks());

const HEAD = 'a'.repeat(40);
type Fingerprint = NonNullable<RunRecord['report']>['fingerprint'];
const report = (fingerprint: Partial<Fingerprint> = {}): NonNullable<RunRecord['report']> =>
  ({ headline: 'Half done', updatedAt: '2099-01-01T00:00:00.000Z', fingerprint: { pullRequests: [], workers: [], ...fingerprint } });

function create(patch: Parameters<typeof setRunStatus>[3] = {}) {
  const run = store.createRun({ title: 'A task', task: 'Build it', workflow: 'quick-task', steps: [] });
  setRunStatus(store, run.id, RUN_STATUS.running, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] }, report: report(), ...patch });
  return run.id;
}

const OPEN: Fingerprint['pullRequests'][number] = { number: 12, headSha: HEAD, state: 'open' };

async function read(id: string, repoRoot = root, client: Partial<ForgeProjectClient> = {}) {
  const app = createApp({
    home: testHome(), repoRoot, store, manager: {} as RunManager, version: '0.0.0-test',
    projectForge: projectForgeOf(fakeForge({ client }), FAKE_FORGE_REMOTE),
  });
  const res = await apiRequest(app, `/api/v1/runs/${encodeURIComponent(id)}/report-changes`);
  return { status: res.status, body: await res.json() };
}

describe('GET /runs/:id/report-changes (hearsay-tools/squawk#5702)', () => {
  it('names what changed since the report, and nothing when nothing did', async () => {
    const id = create();
    expect(await read(id)).toEqual({ status: 200, body: { changes: [] } });
    const started = await worker(id);
    const answer = await read(id);
    expect(answer).toEqual({ status: 200, body: { changes: [`Worker ${workerLabel(started)} was started`] } });
    expect(reportChangesSchema.parse(answer.body)).toEqual(answer.body);
  });

  it('never names an unknown value as a change', async () => {
    const id = create();
    const started = await worker(id);
    store.updateRun(id, { report: report({ branchHead: 'unknown', workers: [{ id: started.id, status: 'unknown' }] }) });
    expect(await read(id)).toEqual({ status: 200, body: { changes: [] } });
  });

  it('answers no change for a task without a report', async () => {
    const id = create({ report: undefined });
    await worker(id);
    expect(await read(id)).toEqual({ status: 200, body: { changes: [] } });
  });

  it('says when a source could not be read, and names the changes of the others', async () => {
    const id = create();
    const started = await worker(id);
    store.updateRun(id, { branch: 'cez/gone' });
    expect(await read(id, join(root, 'missing'))).toEqual({ status: 200, body: { changes: [`Worker ${workerLabel(started)} was started`], partial: true } });
  });

  it('says so when the state of one pull request could not be read, and only then', async () => {
    const id = create({ pullRequests: [{ number: 12, source: 'declared' }], report: report({ pullRequests: [OPEN] }) });
    expect(await read(id)).toEqual({ status: 200, body: { changes: [], partial: true } });
    store.updateRun(id, { report: report({ pullRequests: [{ ...OPEN, state: 'merged' }] }) });
    expect(await read(id)).toEqual({ status: 200, body: { changes: [] } });
  });

  it('says so for a worker whose record does not decode, and not for a deleted one', async () => {
    // What the parent keeps of a worker whose history was deleted: its receipt, and no record.
    const deleted = { requestId: randomUUID(), workerId: randomUUID(), requestHash: 'a'.repeat(64),
      deletion: { phase: 'complete' as const, revision: 1, resourceId: randomUUID(), generation: randomUUID() } };
    const id = create({ delegation: { role: 'root', permissions: ['spawn'], receipts: [deleted] } });
    const kept = await worker(id);
    setRunStatus(store, kept.id, RUN_STATUS.done);
    store.updateRun(id, { report: report({ workers: [kept.id, deleted.workerId].map(one => ({ id: one, status: RUN_STATUS.done })) }) });
    expect(await read(id)).toEqual({ status: 200, body: { changes: [] } });
    store.persistence.flush();
    store.close();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    overwriteRunColumns(join(root, '.ai/squawk'), kept.id, { data: JSON.stringify({ ...makeRunRecord({ id: kept.id }), steps: 'none' }) });
    reopenStore();
    expect(await read(id)).toEqual({ status: 200, body: { changes: [], partial: true } });
    store.updateRun(id, { report: report({ workers: 'unknown' }) });
    expect(await read(id)).toEqual({ status: 200, body: { changes: [] } });
  });

  it('answers 404 for a missing task and for one whose history deletion is pending', async () => {
    const missing = { status: 404, body: { error: 'not found' } };
    expect(await read(randomUUID())).toEqual(missing);
    expect(await read(create({ delegation: { role: 'root', permissions: [], receipts: [], historyDeletion: 'pending' } }))).toEqual(missing);
  });

  it('answers unavailable for a record that does not decode', async () => {
    const id = create();
    setRunStatus(store, id, RUN_STATUS.done);
    store.persistence.flush();
    store.close();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    overwriteRunColumns(join(root, '.ai/squawk'), id, { data: JSON.stringify({ ...makeRunRecord({ id }), steps: 'none' }) });
    reopenStore();
    expect(await read(id)).toMatchObject({ status: 409, body: { code: 'unavailable' } });
  });

  it('is not a route a task may call', () => {
    expect(isTaskActorRouteAllowed('GET', `/api/v1/runs/${randomUUID()}/brief`)).toBe(true);
    expect(isTaskActorRouteAllowed('GET', `/api/v1/runs/${randomUUID()}/report-changes`)).toBe(false);
  });
});

describe('an incomplete comparison with the report (hearsay-tools/squawk#5702)', () => {
  const REPORTED = '2098-01-01T00:00:00.000Z';
  const [BEFORE, AFTER] = [Date.parse(REPORTED) - 1000, Date.parse(REPORTED) + 1000];
  type Client = Partial<ForgeProjectClient>;
  type Fact = Fingerprint['pullRequests'][number];
  const cached = (state: 'open' | 'merged', at: number): Client => ({
    cachedRefStatuses: numbers => ({ prs: Object.fromEntries([...numbers].map(number => [number, state])), issues: {} }),
    cachedPullRequestReads: numbers => Object.fromEntries([...numbers].map(number => [number, { statusAt: at, merge: { at, headSha: HEAD, state } }])),
  });
  const answers: Client = { prMergeState: async number => ({ available: true, mergeState: {
    number, title: 'PR', url: `https://git.example.com/o/r/pulls/${number}`, state: 'open', isDraft: false, headRef: 'x', baseRef: 'main', headSha: HEAD,
    mergeable: 'mergeable', reviewDecision: 'approved', checks: [], methods: [], defaultMethod: null, eligibility: 'ready', blockers: [], canMerge: true, canOverride: false,
  } }) };
  const fails: Client = { prMergeState: async () => ({ available: false, reason: 'cold' }) };
  const late: Client = { prMergeState: () => new Promise(() => {}) };

  async function compare(reported: Fact[], client: Client | null, numbers = [12]) {
    const id = create({
      pullRequests: numbers.map(number => ({ number, source: 'declared' as const })),
      report: { ...report({ pullRequests: reported }), updatedAt: REPORTED },
    });
    const forge = client && fakeForge({ client: { cachedRefStatuses: () => ({ prs: {}, issues: {} }), cachedPullRequestReads: () => ({}), ...client } });
    const sources: TaskBriefSources = {
      store, projectId: 'shop', repoRoot: root, sourceMs: client === late ? 50 : 3000, resolveForge: async () => forge && await projectForgeOf(forge, FAKE_FORGE_REMOTE)(root),
    };
    const { changes, changesPartial = false } = await readTaskBrief(sources, store.getRun(id)!);
    return { changes, partial: changesPartial };
  }

  it.each<{ when: string; reported?: Fact[]; client: Client | null; partial: boolean }>([
    { when: 'its read failed', client: fails, partial: true },
    { when: 'its read was late', client: late, partial: true },
    { when: 'the project has no forge', client: null, partial: true },
    { when: 'its read failed and only an older state is known', client: { ...fails, ...cached('open', BEFORE) }, partial: true },
    { when: 'its read failed and a newer state is known', client: { ...fails, ...cached('open', AFTER) }, partial: false },
    { when: 'its read succeeded', client: answers, partial: false },
    { when: 'its read succeeded from an older cache', client: { ...answers, ...cached('open', BEFORE) }, partial: false },
    { when: 'the report says merged', reported: [{ ...OPEN, state: 'merged' }], client: fails, partial: false },
    { when: 'the report knew neither its state nor its head', reported: [{ ...OPEN, state: 'unknown', headSha: 'unknown' }], client: fails, partial: false },
    { when: 'its repository is not known', reported: [{ ...OPEN, url: 'https://git.example.com/o/other/pulls/12' }], client: null, partial: true },
  ])('of a pull request when $when: $partial', async ({ reported = [OPEN], client, partial }) => {
    expect(await compare(reported, client)).toEqual({ changes: [], partial });
  });

  it('is not one when a merge was seen before the report, or the pull request is new', async () => {
    expect(await compare([OPEN], { ...fails, ...cached('merged', BEFORE) })).toEqual({ changes: ['Pull request #12 went from open to merged'], partial: false });
    expect(await compare([], fails)).toEqual({ changes: ['Pull request #12 was added'], partial: false });
  });

  it('counts a pull request older than the newest five unless it is merged', async () => {
    const numbers = [1, 2, 3, 4, 5, 6];
    const facts = numbers.map(number => ({ ...OPEN, number }));
    expect(await compare(facts, answers, numbers)).toEqual({ changes: [], partial: true });
    expect(await compare(facts.map(one => one.number === 1 ? { ...one, state: 'merged' as const } : one), answers, numbers)).toEqual({ changes: [], partial: false });
  });

  it('does not count a branch that the report did not know', async () => {
    const sources: TaskBriefSources = { store, projectId: 'shop', repoRoot: join(root, 'missing'), resolveForge: async () => null };
    const partial = async (fingerprint: Partial<Fingerprint>) => (await readTaskBrief(sources, store.getRun(create({ branch: 'cez/gone', report: report(fingerprint) }))!)).changesPartial;
    expect(await partial({ branchHead: HEAD })).toBe(true);
    expect(await partial({ branchHead: 'unknown' })).toBeUndefined();
  });
});
