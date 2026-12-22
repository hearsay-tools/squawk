// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportChangesSchema } from '@open-mercato/cezar-contract/task-report';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import '../core-registries.testkit.ts';
import { isTaskActorRouteAllowed } from '../core/task-actor-policy.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { overwriteRunColumns, setRunStatus } from '../runs/run-store.testkit.ts';
import { reopenStore, root, store, useScratchCleanupFixture, worker } from '../runs/scratch-cleanup.testkit.ts';
import type { RunRecord } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { workerLabel } from '../workflows/run/task-brief.ts';
import { FAKE_FORGE_REMOTE, fakeForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

useScratchCleanupFixture();
afterEach(() => vi.restoreAllMocks());

type Fingerprint = NonNullable<RunRecord['report']>['fingerprint'];
const report = (fingerprint: Partial<Fingerprint> = {}): NonNullable<RunRecord['report']> =>
  ({ headline: 'Half done', updatedAt: '2099-01-01T00:00:00.000Z', fingerprint: { pullRequests: [], workers: [], ...fingerprint } });

function create(patch: Parameters<typeof setRunStatus>[3] = {}) {
  const run = store.createRun({ title: 'A task', task: 'Build it', workflow: 'quick-task', steps: [] });
  setRunStatus(store, run.id, RUN_STATUS.running, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] }, report: report(), ...patch });
  return run.id;
}

async function read(id: string, repoRoot = root) {
  const app = createApp({
    home: testHome(), repoRoot, store, manager: {} as RunManager, version: '0.0.0-test',
    projectForge: projectForgeOf(fakeForge({ client: {} }), FAKE_FORGE_REMOTE),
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
