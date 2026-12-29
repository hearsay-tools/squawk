import { afterEach, expect, it, vi } from 'vitest';
import type { ServerPluginContext } from '@hearsay-tools/squawk/plugin';
import { CHECKS_MAX, REFERENCE_STATUS_MAX } from '@hearsay-tools/squawk/plugin/contract/github';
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
function statuses(prs: Record<number, 'closed' | 'open' | 'merged'>) {
  return { available: true as const, prs, issues: {}, recheckAfterMs: 600_000 };
}
function fixture() {
  const { store, run, root } = boundaryOrderFixture();
  store.updateRun(run.id, { pullRequests: [created(1)] });
  const project = { store, root, id: 'one' } as LoadedProject;
  const checks = vi.fn<NonNullable<Port['client']['checks']>>().mockResolvedValue({ available: true, checks: { 1: 'passing' } });
  const refStatus = vi.fn<NonNullable<Port['client']['refStatus']>>().mockResolvedValue(statuses({}));
  const client: Port['client'] = { checks, refStatus };
  vi.useFakeTimers();
  const demand = new ActivityDemand();
  const resolve = vi.fn(async () => ({ remote, client }));
  const refresh = new StageRefresh(demand, resolve);
  refresh.loaded(project);
  return { store, run, client, checks, refStatus, demand, refresh, resolve, stage: () => taskStage(run) };
}

it('no watcher costs nothing; three tasks with four PRs cost one batch a minute until the last watcher leaves during a read', async () => {
  const { store, run, checks, refStatus, demand, resolve, stage } = fixture();
  for (const numbers of [[1, 2], [3, 4], [5]]) {
    const task = store.createRun({ task: 't', title: 'T', workflow: 'test', steps: [] });
    setRunStatus(store, task.id, numbers[0] === 5 ? RUN_STATUS.done : RUN_STATUS.waiting);
    store.updateRun(task.id, { pullRequests: numbers.map(created) });
  }
  await vi.advanceTimersByTimeAsync(120_000);
  expect(resolve).not.toHaveBeenCalled();
  expect(refStatus).not.toHaveBeenCalled();
  const stop = demand.watch();
  const stopProject = demand.watch('one');
  expect(checks).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(refStatus).toHaveBeenCalledExactlyOnceWith({ prs: [1, 2, 3, 4] }, { refresh: true });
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
  expect(refStatus).toHaveBeenCalledTimes(2);
  expect(run.stageHistory).toEqual(history);
});

it('a known open PR with no checks yet shows Deliver until registration; a missing PR stays Verify', async () => {
  const { refStatus, checks, demand, stage } = fixture();
  checks.mockResolvedValue({ available: true, checks: { 1: null } });
  demand.watch();
  await vi.advanceTimersByTimeAsync(1);
  expect(stage()).toBe('verify');
  refStatus.mockResolvedValue(statuses({ 1: 'open' }));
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
  const { store, run, checks, refStatus, refresh, demand } = fixture();
  store.updateRun(run.id, { pullRequests: [created(1), created(2), created(3), { number: 4, source: 'declared' }, { ...created(5), url: 'https://github.com/acme/other/pull/5' }] });
  refStatus.mockResolvedValue(statuses({ 2: 'closed', 3: 'merged' }));
  demand.markRead('one');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(checks).toHaveBeenCalledExactlyOnceWith([1], { refresh: true });
  demand.watch();
  refresh.release();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(checks).toHaveBeenCalledTimes(1);
});

it('reads status on a cold cache; no checks pass, closed falls back to Build, merged ends both reads', async () => {
  const { store, run, refStatus, checks, demand, stage } = fixture();
  store.updateRun(run.id, { worktreePath: 'work', diffStat: { files: 1, adds: 1, dels: 0 } });
  checks.mockResolvedValue({ available: true, checks: { 1: null } });
  refStatus.mockResolvedValueOnce(statuses({ 1: 'open' }))
    .mockResolvedValueOnce(statuses({ 1: 'closed' }))
    .mockResolvedValueOnce(statuses({ 1: 'merged' }));
  demand.watch();
  await vi.advanceTimersByTimeAsync(1);
  expect(stage()).toBe('deliver');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(stage()).toBe('build');
  await vi.advanceTimersByTimeAsync(599_998);
  expect(refStatus).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(stage()).toBe('deliver');
  expect(refStatus).toHaveBeenCalledTimes(3);
  expect(checks).toHaveBeenCalledTimes(1);
});

it('keeps the successful half of a refresh; stale and pre-push status cannot validate a null answer', async () => {
  const { store, run, refStatus, checks, demand, stage } = fixture();
  refStatus.mockRejectedValueOnce(new Error('offline'));
  demand.watch();
  await vi.advanceTimersByTimeAsync(1);
  expect(stage()).toBe('deliver');
  const at = Date.now();
  store.stagePrs.pushed(run.id, remote, [1], at);
  checks.mockResolvedValue({ available: true, checks: { 1: null } });
  const open = statuses({ 1: 'open' });
  refStatus.mockResolvedValueOnce({ ...open, startedAt: at - 1 })
    .mockResolvedValueOnce({ ...open, sync: { status: 'stale', syncedAt: new Date(at + 1).toISOString() } })
    .mockResolvedValueOnce({ ...open, startedAt: at + 1 });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(stage()).toBe('verify');
  checks.mockRejectedValueOnce(new Error('offline'));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(stage()).toBe('deliver');
});

it('warns once per project on unexpected errors and retries on later ticks', async () => {
  const { store, demand, stage } = fixture();
  const failure = new Error('unexpected');
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const own = vi.spyOn(store.stagePrs, 'own').mockImplementation(() => { throw failure; });
  demand.watch();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('project one'), failure);
  own.mockRestore();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(stage()).toBe('deliver');
});

it('decodes the working set once before, between and after the two forge reads', async () => {
  const { store, demand, refStatus, stage } = fixture();
  refStatus.mockResolvedValue(statuses({ 1: 'open' }));
  const summaries = vi.spyOn(store.queries, 'listRunSummaries');
  demand.watch();
  await vi.advanceTimersByTimeAsync(1);
  expect(stage()).toBe('deliver');
  expect(summaries).toHaveBeenCalledTimes(3);
});

it('rotates both reads across a large project, once per PR in each round', async () => {
  const { store, run, demand, refStatus, checks } = fixture();
  const limit = Math.min(CHECKS_MAX, REFERENCE_STATUS_MAX);
  const numbers = Array.from({ length: limit + 1 }, (_, i) => i + 1);
  store.updateRun(run.id, { pullRequests: numbers.map(created) });
  demand.watch();
  await vi.advanceTimersByTimeAsync(180_001);
  const round = [numbers.slice(0, limit), numbers.slice(limit)];
  expect(refStatus.mock.calls.map(([request]) => request.prs)).toEqual([...round, ...round]);
  expect(checks.mock.calls.map(([batch]) => batch)).toEqual([...round, ...round]);
});

it('discards a status read if the store closes before it answers', async () => {
  const { store, demand, refStatus, checks } = fixture();
  const observe = vi.spyOn(store.stagePrs, 'observe');
  let finish!: () => void;
  refStatus.mockImplementationOnce(() => new Promise(done => { finish = () => done(statuses({ 1: 'open' })); }));
  demand.watch();
  await vi.advanceTimersByTimeAsync(1);
  store.close();
  finish();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(observe).not.toHaveBeenCalled();
  expect(checks).not.toHaveBeenCalled();
  expect(refStatus).toHaveBeenCalledTimes(1);
});

it('neither refreshes nor writes a run that another process owns', async () => {
  const { store, demand, refStatus, checks } = fixture();
  vi.spyOn(store.claims, 'runOwnership').mockReturnValue('foreign');
  const update = vi.spyOn(store, 'updateRun');
  demand.watch();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(refStatus).not.toHaveBeenCalled();
  expect(checks).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});
