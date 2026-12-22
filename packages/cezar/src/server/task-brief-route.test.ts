// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { GithubPrMergeState } from '@open-mercato/cezar-contract/github';
import '../core-registries.testkit.ts';
import type { ForgeProjectClient } from '../core/forge-registry.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { overwriteRunColumns, setRunStatus } from '../runs/run-store.testkit.ts';
import { reopenStore, root, store, useScratchCleanupFixture, worker } from '../runs/scratch-cleanup.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { FAKE_FORGE_REMOTE, fakeForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

useScratchCleanupFixture();
afterEach(() => vi.restoreAllMocks());

const REPORT: NonNullable<RunRecord['report']> = { headline: 'Half done', updatedAt: '2099-01-01T00:00:00.000Z', fingerprint: { pullRequests: [], workers: [] } };
const DELETION = { phase: 'pending' as const, revision: 0, resourceId: randomUUID(), generation: randomUUID() };
const STATUSES = [RUN_STATUS.queued, RUN_STATUS.running, RUN_STATUS.waiting, RUN_STATUS.review, RUN_STATUS.done, RUN_STATUS.failed, RUN_STATUS.cancelled];

function create(status: RunRecord['status'] = RUN_STATUS.running, patch: Parameters<typeof setRunStatus>[3] = {}) {
  const run = store.createRun({ title: 'A task', task: 'Build it', workflow: 'quick-task', steps: [] });
  setRunStatus(store, run.id, status, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] }, report: REPORT, ...patch });
  return run.id;
}

const cockpit = (from: RunStore, client: Partial<ForgeProjectClient> = {}) => createApp({
  home: testHome(), repoRoot: root, store: from, manager: {} as RunManager, version: '0.0.0-test',
  projectForge: projectForgeOf(fakeForge({ client }), FAKE_FORGE_REMOTE),
});

async function read(id: string, app = cockpit(store)) {
  const res = await apiRequest(app, `/api/v1/runs/${encodeURIComponent(id)}/brief`);
  return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
}

/** GET /runs/:id/brief for an operator, one case per row of the spec's "Both ends" target table. */
describe('operator brief (hearsay-tools/squawk#5700)', () => {
  it.each(STATUSES)('shows the report and the facts of a %s task', async (status) => {
    const { text, ...answer } = await read(create(status));
    expect(answer).toEqual({ status: 200, type: 'text/markdown; charset=utf-8' });
    expect(text).toContain('## Report\n\n**Half done**');
    expect(text).toContain('## Goal\n\n> Build it');
  });

  it.each<[string, Parameters<typeof create>[1]]>([
    ['stopping', { stopping: true }],
    ['with Finish pending', { delegation: { role: 'root', permissions: [], receipts: [], finishRequestedAt: REPORT.updatedAt } }],
    ['with messaging off', { allowMessaging: false }],
  ])('shows the brief of a task %s', async (_name, patch) => {
    expect(await read(create(RUN_STATUS.running, patch))).toMatchObject({ status: 200, text: expect.stringContaining('**Half done**') });
  });

  it('resolves a Squawk code', async () => {
    expect((await read(`@${store.getRun(create())!.squawkCode!}`)).status).toBe(200);
  });

  it('answers 404 for a missing task and for one whose history deletion is pending', async () => {
    const missing = { status: 404, text: '{"error":"not found"}' };
    expect(await read(randomUUID())).toMatchObject(missing);
    expect(await read(create(RUN_STATUS.done, { delegation: { role: 'root', permissions: [], receipts: [], historyDeletion: 'pending' } }))).toMatchObject(missing);
    const parent = create();
    const child = (await worker(parent)).id;
    expect((await read(child)).status).toBe(200);
    const family = store.getRun(parent)!.delegation;
    if (family?.role !== 'root') throw new Error('expected a family record');
    store.commitDelegation([{ id: parent, delegation: { ...family, receipts: family.receipts.map(receipt => ({ ...receipt, deletion: DELETION })) } }]);
    expect(await read(child)).toMatchObject(missing);
  });

  it('answers unavailable for a record that does not decode, and only drops a report that does not', async () => {
    const [broken, badReport] = [create(RUN_STATUS.done), create(RUN_STATUS.done)];
    const stored = store.getRun(badReport)!;
    store.persistence.flush();
    store.close();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    overwriteRunColumns(join(root, '.ai/squawk'), broken, { data: JSON.stringify({ ...makeRunRecord({ id: broken }), steps: 'none' }) });
    overwriteRunColumns(join(root, '.ai/squawk'), badReport, { data: JSON.stringify({ ...stored, report: { headline: 5 } }) });
    reopenStore();
    expect(await read(broken)).toMatchObject({ status: 409, text: expect.stringContaining('"code":"unavailable"') });
    const facts = await read(badReport);
    expect(facts).toMatchObject({ status: 200, text: expect.stringContaining('## Report\n\nNo report yet') });
    expect(facts.text).toContain('> Build it');
  });

  it('reads the same brief after a restart and from another process', async () => {
    const id = create(RUN_STATUS.review);
    const before = await read(id);
    store.persistence.flush();
    const other = RunStore.open(join(root, '.ai/squawk'), { keepLive: true });
    try { expect(await read(id, cockpit(other))).toEqual(before); } finally { other.close(); }
    reopenStore();
    expect(await read(id)).toEqual(before);
  });

  it('asks the forge through the cache: a second brief starts no second request', async () => {
    const mergeState: GithubPrMergeState = {
      number: 42, title: 'PR', url: 'https://github.com/acme/repo/pull/42', state: 'open', isDraft: false, headRef: 'x', baseRef: 'main', headSha: 'a'.repeat(40),
      mergeable: 'mergeable', reviewDecision: 'approved', checks: [], methods: [], defaultMethod: null, eligibility: 'ready', blockers: [], canMerge: true, canOverride: false,
    };
    const prMergeState = vi.fn<NonNullable<ForgeProjectClient['prMergeState']>>().mockResolvedValue({ available: true, mergeState });
    const id = create(RUN_STATUS.review, { pullRequests: [{ number: 42, source: 'declared' }] });
    const app = cockpit(store, { prMergeState });
    for (let n = 0; n < 2; n += 1) expect(await read(id, app)).toMatchObject({ status: 200, text: expect.stringContaining('- #42: open\n') });
    expect(prMergeState).toHaveBeenCalledTimes(1);
  });
});
