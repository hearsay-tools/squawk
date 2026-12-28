import { afterEach, expect, it, vi } from 'vitest';
import type { ServerPluginContext } from '@hearsay-tools/squawk/plugin';
import { taskStage } from '@hearsay-tools/squawk/plugin/contract/run-predicates';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { boundaryOrderFixture } from '../../workflows/run/boundary-order.testkit.ts';
import type { LoadedProject } from './sources.ts';
import { ActivityDemand } from './demand.ts';
import { StageRefresh } from './stage-refresh.ts';

type Port = NonNullable<Awaited<ReturnType<ServerPluginContext['resolveCachedProjectForge']>>>;
const remote = { host: 'github.com', owner: 'acme', repo: 'repo' };
const created = (number: number) => ({ number, source: 'created' as const });

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
function fixture() {
  const { store, run, root } = boundaryOrderFixture();
  store.updateRun(run.id, { pullRequests: [created(1)] });
  const project = { store, root, id: 'one' } as LoadedProject;
  const checks = vi.fn<NonNullable<Port['client']['checks']>>().mockResolvedValue({ available: true, checks: { 1: 'passing' } });
  const client: Port['client'] = { checks };
  vi.useFakeTimers();
  const demand = new ActivityDemand();
  const resolve = vi.fn(async () => ({ remote, client }));
  const refresh = new StageRefresh(demand, resolve);
  refresh.loaded(project);
  return { store, run, client, checks, demand, refresh, resolve, stage: () => taskStage(run) };
}

it('no watcher costs nothing; three tasks with four PRs cost one batch a minute until the last watcher leaves during a read', async () => {
  const { store, run, checks, demand, resolve, stage } = fixture();
  for (const numbers of [[1, 2], [3, 4], [5]]) {
    const task = store.createRun({ task: 't', title: 'T', workflow: 'test', steps: [] });
    setRunStatus(store, task.id, numbers[0] === 5 ? RUN_STATUS.done : RUN_STATUS.waiting);
    store.updateRun(task.id, { pullRequests: numbers.map(created) });
  }
  await vi.advanceTimersByTimeAsync(120_000);
  expect(resolve).not.toHaveBeenCalled();
  const stop = demand.watch();
  const stopProject = demand.watch('one');
  expect(checks).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(checks).toHaveBeenCalledExactlyOnceWith([1, 2, 3, 4], { refresh: true });
  expect(stage()).toBe('deliver');
  const history = run.stageHistory;
  stopProject();
  let finish!: () => void;
  checks.mockImplementationOnce(() => new Promise(done => { finish = () => done({ available: false, reason: 'failed' }); }));
  await vi.advanceTimersByTimeAsync(125_000);
  expect(checks).toHaveBeenCalledTimes(2);
  stop();
  finish();
  await vi.advanceTimersByTimeAsync(125_000);
  expect(checks).toHaveBeenCalledTimes(2);
  expect(run.stageHistory).toEqual(history);
});

it('a known open PR with no checks yet shows Deliver until registration; a missing PR stays Verify', async () => {
  const { client, checks, demand, stage } = fixture();
  checks.mockResolvedValue({ available: true, checks: { 1: null } });
  demand.watch();
  await vi.advanceTimersByTimeAsync(1);
  expect(stage()).toBe('verify');
  client.cachedRefStatuses = () => ({ prs: { 1: 'open' }, issues: {} });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(stage()).toBe('deliver');
  checks.mockResolvedValue({ available: true, checks: { 1: 'pending' } });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(stage()).toBe('verify');
});

it('keeps state across a batch change and failed reads; stale cache and a flight started before a push cannot lift the fence', async () => {
  const { store, run, checks, demand, stage } = fixture();
  demand.watch();
  await vi.advanceTimersByTimeAsync(1);
  const history = run.stageHistory;
  store.updateRun(run.id, { pullRequests: [created(1), created(3)] });
  checks.mockRejectedValueOnce(new Error('offline'));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(checks).toHaveBeenLastCalledWith([1, 3], { refresh: true });
  expect(run.stageHistory?.prs).toEqual(history?.prs);
  const pushed = Date.now();
  store.stagePrs.pushed(run.id, remote, [1], pushed);
  const answer = { available: true as const, checks: { 1: 'passing' as const, 3: 'passing' as const } };
  checks.mockResolvedValueOnce({ ...answer, sync: { status: 'stale', syncedAt: new Date(pushed + 10).toISOString() } })
    .mockResolvedValueOnce({ ...answer, startedAt: pushed - 1 })
    .mockResolvedValueOnce({ ...answer, startedAt: pushed + 1 });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(stage()).toBe('verify');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(stage()).toBe('deliver');
});

it('HTTP demand expires; skips declared, foreign, closed and merged entries and never refreshes after shutdown', async () => {
  const { store, run, checks, client, refresh, demand } = fixture();
  store.updateRun(run.id, { pullRequests: [created(1), created(2), created(3), { number: 4, source: 'declared' }, { ...created(5), url: 'https://github.com/acme/other/pull/5' }] });
  client.cachedRefStatuses = () => ({ prs: { 2: 'closed', 3: 'merged' }, issues: {} });
  demand.markRead('one');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(checks).toHaveBeenCalledExactlyOnceWith([1], { refresh: true });
  demand.watch();
  refresh.release();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(checks).toHaveBeenCalledTimes(1);
});
