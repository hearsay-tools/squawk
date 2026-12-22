// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixture } from './service.testkit.ts';
import { discoveredTasksSchema } from '@open-mercato/cezar-contract/discovery';

sealTestRunners();

describe('peer discovery lifecycle', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(async () => { await f.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const create = () => f.store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', steps: [] });
  const tasks = async () => discoveredTasksSchema.parse(await f.service.discover(f.caller, { kind: 'tasks' })).tasks;
  it.each([
    ['queued', true], ['running', true], ['waiting', true], ['review', false], ['done', false], ['failed', false], ['cancelled', false],
  ] as const)('reports %s admission without an active session', async (status, accepts) => {
    const run = create(); setRunStatus(f.store, run.id, status);
    expect(await tasks()).toEqual([expect.objectContaining({ id: run.id, status, accepts })]);
  });
  describe('report fields (hearsay-tools/squawk#5700)', () => {
    const report = { headline: 'The reader is done', state: 'The routes are next.', updatedAt: '2099-01-01T00:00:00.000Z', fingerprint: { pullRequests: [], workers: [] } };
    const shown = { headline: report.headline, state: report.state, reportUpdatedAt: report.updatedAt };
    it.each([
      [RUN_STATUS.queued, true], [RUN_STATUS.running, true], [RUN_STATUS.waiting, true],
      [RUN_STATUS.review, false], [RUN_STATUS.done, false], [RUN_STATUS.failed, false], [RUN_STATUS.cancelled, false],
    ])('shows them for a %s task with messaging on', async (status, accepts) => {
      const run = create(); setRunStatus(f.store, run.id, status, { report });
      expect(await tasks()).toEqual([expect.objectContaining({ id: run.id, accepts, ...shown })]);
    });
    it('shows them for a stopping and a finishing task', async () => {
      setRunStatus(f.store, create().id, RUN_STATUS.running, { stopping: true, report });
      setRunStatus(f.store, create().id, RUN_STATUS.waiting, { report, delegation: { role: 'root', permissions: [], receipts: [], finishRequestedAt: report.updatedAt } });
      expect(await tasks()).toEqual([expect.objectContaining({ accepts: false, ...shown }), expect.objectContaining({ accepts: false, ...shown })]);
    });
    it('shows none of them for a task with messaging off or without a report', async () => {
      f.store.updateRun(create().id, { report, allowMessaging: false });
      create();
      const list = await tasks();
      expect(list).toHaveLength(2);
      for (const entry of list) for (const field of Object.keys(shown)) expect(entry).not.toHaveProperty(field);
    });
    it('leaves out the state of a report that has none', async () => {
      const { state: _state, ...headlineOnly } = report;
      f.store.updateRun(create().id, { report: headlineOnly });
      const [entry] = await tasks();
      expect(entry).toMatchObject({ headline: report.headline, reportUpdatedAt: report.updatedAt });
      expect(entry).not.toHaveProperty('state');
    });
    it('refuses a caller with messaging off', async () => {
      f.store.updateRun(f.parent.id, { allowMessaging: false });
      await expect(tasks()).rejects.toThrow('Task messaging is off');
    });
  });
  it('refuses stopping and finishing peers and omits deletion-pending roots', async () => {
    const stopping = create(); setRunStatus(f.store, stopping.id, RUN_STATUS.running, { stopping: true });
    const finishing = create(); setRunStatus(f.store, finishing.id, RUN_STATUS.waiting, { delegation: { role: 'root', permissions: [], receipts: [], finishRequestedAt: new Date().toISOString() } });
    const deleting = create(); f.store.updateRun(deleting.id, { delegation: { role: 'root', permissions: [], receipts: [], historyDeletion: 'pending' } });
    const list = await tasks();
    expect(list.map(run => run.id)).not.toContain(deleting.id);
    expect(list).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: stopping.id, accepts: false, reason: 'stopping: only its human can continue it' }),
      expect.objectContaining({ id: finishing.id, accepts: false, reason: 'finishing: only its human can continue it' }),
    ]));
  });
  it('uses only the authenticated project store and needs no spawn permission or host discovery', async () => {
    const other = fixture();
    const unregister = f.service.registerProject({ home: testHome(), id: 'other', root: other.root, store: other.store, manager: other.manager });
    try {
      const run = create();
      f.store.updateRun(f.parent.id, { delegation: { role: 'root', permissions: [], receipts: [] } });
      expect((await tasks()).map(task => task.id)).toEqual([run.id]);
      const token = f.credentials.issue('other', other.parent.id, randomUUID());
      expect(discoveredTasksSchema.parse(await f.service.discover(f.credentials.authenticate(token)!, { kind: 'tasks' })).tasks).toEqual([]);
    } finally { unregister(); await other.close(); }
  });
});
