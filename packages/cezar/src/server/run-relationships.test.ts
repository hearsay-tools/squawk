import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runRelationshipsSchema, type WorkerSpawnResult } from '@open-mercato/cezar-contract/delegation';
import { createApp } from './server.ts';
import { runRelationships } from './run-relationships.ts';
import { fixture } from '../features/workers/service.testkit.ts';
import { workerCleanups } from '../workspaces/task-cleanup.ts';

sealTestRunners();
let f: ReturnType<typeof fixture>;
beforeEach(() => { f = fixture(workerCleanups()); });
afterEach(async () => { await f.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
// Exercise all 32 real durable creations; this is not a 5s filesystem throughput assertion.
it('reads all owned workers including archived records through each human project alias with the parent workers switch off', { timeout: 30_000 }, async () => {
  const workers: WorkerSpawnResult[] = [];
  for (let i = 0; i < 32; i++) workers.push(await f.service.spawn(f.caller, { task: `worker ${i}`, baseline: 'HEAD', requestId: randomUUID() }));
  const owned = f.store.getRun(workers[0]!.workerId)!.delegation;
  if (owned?.role !== 'worker') throw new Error('missing worker fixture');
  setRunStatus(f.store, workers[0]!.workerId, RUN_STATUS.cancelled, { archived: true, delegation: { ...owned, destroy: { requestedAt: '2026-09-06T00:00:00.000Z', phase: 'incomplete', remaining: ['branch'], error: 'Branch checked out' } } });
  f.store.updateRun(f.parent.id, { allowWorkers: false, allowMessaging: false });
  const app = createApp({ home: testHome(), repoRoot: f.root, store: f.store, manager: f.manager, version: 'test', bootProjectId: 'project' });
  let expected: unknown;
  for (const prefix of ['/api/v1', '/api/v1/p/project', '/api/v1/p/default']) {
    const res = await app.request(`http://127.0.0.1${prefix}/runs/${f.parent.id}/relationships`, { headers: { host: '127.0.0.1' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    const data = runRelationshipsSchema.parse(body);
    expect(body).toEqual(data);
    expect(data.workers.map(worker => worker.workerId).sort()).toEqual(workers.map(worker => worker.workerId).sort());
    expect(data.workers.find(worker => worker.workerId === workers[0]!.workerId)?.status).toBe('cancelled');
    if (expected) expect(data).toEqual(expected); else expected = data;
    expect(data.workers.find(worker => worker.workerId === workers[0]!.workerId)?.destroy).toMatchObject({ phase: 'incomplete', remaining: ['branch'] });
    expect(JSON.stringify(body)).not.toMatch(/token|identity|claudeLayout/);
  }
});
it('retains parent identity without a parent record and distinguishes unknown runs from empty ordinary runs', async () => {
  const { workerId } = await f.service.spawn(f.caller, { task: 'child', baseline: 'HEAD', requestId: randomUUID() });
  const app = createApp({ home: testHome(), repoRoot: f.root, store: f.store, manager: f.manager, version: 'test', bootProjectId: 'project' });
  const read = (id: string) => app.request(`http://127.0.0.1/api/v1/runs/${id}/relationships`, { headers: { host: '127.0.0.1' } });
  const originalGet = f.store.getRun.bind(f.store);
  vi.spyOn(f.store, 'getRun').mockImplementation(id => id === f.parent.id ? undefined : originalGet(id));
  const childResponse = await read(workerId); expect(childResponse.status).toBe(200);
  expect(await childResponse.json()).toEqual({ parentRunId: f.parent.id, workers: [] });
  const ordinary = f.store.createRun({ title: 'ordinary', task: 'ordinary', workflow: 'quick-task', steps: [] });
  expect(await (await read(ordinary.id)).json()).toEqual({ workers: [] });
  expect((await read(randomUUID())).status).toBe(404);
  expect((await read('bad%20id')).status).toBe(400);
  expect((await app.request(`http://127.0.0.1/api/v1/runs/${workerId}/relationships?parentRunId=forged`, { headers: { host: '127.0.0.1' } })).status).toBe(400);
  expect((await app.request(`http://127.0.0.1/api/v1/p/other/runs/${workerId}/relationships`, { headers: { host: '127.0.0.1' } })).status).toBe(404);
});
// #659: the human read is O(receipts), never a walk of the whole project index. A store with
// many unrelated (and archived) records must cost the same as one with none.
it('serves a parent\'s workers off its receipts without walking the run index', async () => {
  const spawned = await f.service.spawn(f.caller, { task: 'child', baseline: 'HEAD', requestId: randomUUID() });
  const unrelated = f.store.createRun({ title: 'unrelated', task: 'unrelated', workflow: 'quick-task', steps: [] });
  setRunStatus(f.store, unrelated.id, RUN_STATUS.done, { archived: true });
  const app = createApp({ home: testHome(), repoRoot: f.root, store: f.store, manager: f.manager, version: 'test', bootProjectId: 'project' });
  const scan = vi.spyOn(f.store.queries, 'listRuns');
  const read = (id: string) => app.request(`http://127.0.0.1/api/v1/runs/${id}/relationships`, { headers: { host: '127.0.0.1' } });
  expect(await (await read(f.parent.id)).json()).toEqual({ workers: [expect.objectContaining({ workerId: spawned.workerId, parentRunId: f.parent.id, settled: false })],
    capacity: { outstanding: 1, limit: 32, created: 1, creationLimit: 1024 }, titles: [expect.objectContaining({ id: spawned.workerId })] });
  // A worker owns no workers, and an ordinary run owns none: neither reads a single other record.
  expect(await (await read(spawned.workerId)).json()).toEqual({ parentRunId: f.parent.id, workers: [], titles: [expect.objectContaining({ id: f.parent.id })] });
  expect(await (await read(unrelated.id)).json()).toEqual({ workers: [] });
  expect(scan).not.toHaveBeenCalled();
  // A receipt whose record is gone is skipped, not invented.
  const root = f.store.getRun(f.parent.id)!.delegation;
  if (root?.role !== 'root') throw new Error('missing root fixture');
  const stale = { ...root.receipts[0]!, requestId: randomUUID(), workerId: randomUUID() };
  f.store.updateRun(f.parent.id, { delegation: { ...root, receipts: [...root.receipts, stale] } });
  // The stale receipt still holds its slot: no deletion marker proves its resources are gone.
  expect(await (await read(f.parent.id)).json()).toEqual({ workers: [expect.objectContaining({ workerId: spawned.workerId })],
    capacity: { outstanding: 2, limit: 32, created: 2, creationLimit: 1024 }, titles: [expect.objectContaining({ id: spawned.workerId })] });
});
// #816: history beyond the old 32 is listed in full, never sliced, with the parent's capacity.
it('lists all 33 owned workers and the parent capacity after a verified destroy frees a slot', { timeout: 60_000 }, async () => {
  const workers: WorkerSpawnResult[] = [];
  for (let i = 0; i < 32; i++) workers.push(await f.service.spawn(f.caller, { task: `worker ${i}`, baseline: 'HEAD', requestId: randomUUID() }));
  expect(await f.service.destroy(f.caller, { workerId: workers[0]!.workerId })).toMatchObject({ state: 'complete' });
  workers.push(await f.service.spawn(f.caller, { task: 'worker 33', baseline: 'HEAD', requestId: randomUUID() }));
  const app = createApp({ home: testHome(), repoRoot: f.root, store: f.store, manager: f.manager, version: 'test', bootProjectId: 'project' });
  const read = (id: string) => app.request(`http://127.0.0.1/api/v1/runs/${id}/relationships`, { headers: { host: '127.0.0.1' } });
  const data = runRelationshipsSchema.parse(await (await read(f.parent.id)).json());
  expect(data.workers.map(worker => worker.workerId).sort()).toEqual(workers.map(worker => worker.workerId).sort());
  expect(data.capacity).toEqual({ outstanding: 32, limit: 32, created: 33, creationLimit: 1024 });
  expect(await (await read(workers[32]!.workerId)).json()).not.toHaveProperty('capacity');
});
// #864: the cockpit's run list no longer carries archived workers, so the relationships answer
// names its own runs — the parent's title for a worker, each worker's for a parent.
it('carries the titles of the parent and of every worker, archived ones included', async () => {
  const { workerId } = await f.service.spawn(f.caller, { task: 'child', baseline: 'HEAD', requestId: randomUUID() });
  setRunStatus(f.store, workerId, RUN_STATUS.done, { title: 'Child task', titleSummary: 'Fix the child', archived: true });
  f.store.updateRun(f.parent.id, { title: 'Parent task' });
  const app = createApp({ home: testHome(), repoRoot: f.root, store: f.store, manager: f.manager, version: 'test', bootProjectId: 'project' });
  const read = async (id: string) => runRelationshipsSchema.parse(await (await app.request(`http://127.0.0.1/api/v1/runs/${id}/relationships`, { headers: { host: '127.0.0.1' } })).json());
  const parentCode = f.store.codes.squawkCode(f.parent.id);
  expect(parentCode).toMatch(/^\d{4}$/);
  expect((await read(f.parent.id)).titles).toEqual([{ id: workerId, squawkCode: `${parentCode}.1`, title: 'Child task', titleSummary: 'Fix the child' }]);
  expect((await read(workerId)).titles).toEqual([{ id: f.parent.id, squawkCode: parentCode, title: 'Parent task' }]);
});

it('keeps supervisorRunId distinct from parentRunId on new E5 workers and deduplicates titles', async () => {
  const { workerId } = await f.service.spawn(f.caller, { task: 'direct child', baseline: 'HEAD', requestId: randomUUID() });
  const workerRun = f.store.getRun(workerId)!;
  expect(workerRun.supervisorRunId).toBe(f.parent.id);
  const directRel = runRelationships(f.store, workerRun);
  expect(directRel.parentRunId).toBe(f.parent.id);
  expect(directRel.supervisorRunId).toBeUndefined();
  expect(directRel.titles?.map(entry => entry.id)).toEqual([f.parent.id]);

  // Worker-supervised sub-worker keeps supervisorRunId distinct from parentRunId and carries both titles once.
  setRunStatus(f.store, workerId, RUN_STATUS.running);
  const workerCaller = f.credentials.authenticate(f.credentials.issue('project', workerId, randomUUID()))!;
  const { workerId: subWorkerId } = await f.service.spawn(workerCaller, { task: 'sub child', workspace: 'shared', requestId: randomUUID() });
  const subRun = f.store.getRun(subWorkerId)!;
  expect(subRun.supervisorRunId).toBe(workerId);
  const subRel = runRelationships(f.store, subRun);
  expect(subRel.parentRunId).toBe(f.parent.id);
  expect(subRel.supervisorRunId).toBe(workerId);
  expect(subRel.titles?.map(entry => entry.id)).toEqual([f.parent.id, workerId]);
  const rootRel = runRelationships(f.store, f.store.getRun(f.parent.id)!);
  expect(rootRel.workers.find(entry => entry.workerId === workerId)?.supervisorRunId).toBeUndefined();
  expect(rootRel.workers.find(entry => entry.workerId === subWorkerId)?.supervisorRunId).toBe(workerId);

  // Non-delegation run with top-level supervisorRunId resolves its supervisor and title without parentRunId.
  const plain = f.store.createRun({ title: 'plain supervised', task: 'plain', workflow: 'quick-task', steps: [] });
  f.store.updateRun(plain.id, { supervisorRunId: f.parent.id });
  const plainRel = runRelationships(f.store, f.store.getRun(plain.id)!);
  expect(plainRel.parentRunId).toBeUndefined();
  expect(plainRel.supervisorRunId).toBe(f.parent.id);
  expect(plainRel.titles?.map(entry => entry.id)).toEqual([f.parent.id]);

  // Explicit title deduplication when listed workers repeat a parent/supervisor entry.
  const duplicateStore = {
    getRun: (id: string) => f.store.getRun(id),
    queries: { listOwnedWorkers: () => [f.store.getRun(workerId)!, f.store.getRun(workerId)!] },
    taskExecutions: { readTaskExecution: () => undefined },
  };
  const deduped = runRelationships(duplicateStore, f.store.getRun(f.parent.id)!);
  expect(deduped.titles?.map(entry => entry.id)).toEqual([workerId]);
});

it('populates worker backend, model, and effort from the worker record and falls back to step backend', async () => {
  const explicit = await f.service.spawn(f.caller, { task: 'explicit model', baseline: 'HEAD', requestId: randomUUID() });
  f.store.updateRun(explicit.workerId, { runner: 'codex', model: 'gpt-6.1-sol', effort: 'high' });

  const stepOnly = await f.service.spawn(f.caller, { task: 'step backend only', baseline: 'HEAD', requestId: randomUUID() });
  f.store.updateRun(stepOnly.workerId, { runner: undefined, model: 'gemini-4-neon' });
  const firstStepId = f.store.getRun(stepOnly.workerId)!.steps[0]!.id;
  f.store.updateStep(stepOnly.workerId, firstStepId, { backend: 'antigravity' });

  const rel = runRelationshipsSchema.parse(runRelationships(f.store, f.store.getRun(f.parent.id)!));
  expect(rel.workers.find(entry => entry.workerId === explicit.workerId)).toMatchObject({
    backend: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'high',
  });
  expect(rel.workers.find(entry => entry.workerId === stepOnly.workerId)).toMatchObject({
    backend: 'antigravity',
    model: 'gemini-4-neon',
  });
});
