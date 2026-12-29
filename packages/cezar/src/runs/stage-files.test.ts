import { afterEach, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { taskStage } from '@open-mercato/cezar-contract/run-predicates';
import type { ToolKind } from '../core/ui-events.ts';
import * as git from '../git-worktree.ts';
import { boundaryOrderFixture } from '../workflows/run/boundary-order.testkit.ts';
import { setRunStatus } from './run-store.testkit.ts';

const empty = { files: 0, adds: 0, dels: 0 };
const changed = { ...empty, files: 1 };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture() {
  const { store, run, root } = boundaryOrderFixture();
  vi.useFakeTimers();
  const read = vi.spyOn(git, 'worktreeShortstat').mockResolvedValue(empty);
  store.updateRun(run.id, { worktreePath: root });
  const emit = (toolKind: ToolKind, type = 'item.completed') => store.eventLog.appendEvent(run.id, {
    type, item: { id: 'tool', kind: 'tool', parentToolCallId: 'native', toolKind },
  });
  return { store, run, read, emit };
}

it('sees a native edit on the trailing check at ten seconds, writes once and stops for the turn', async () => {
  const { store, run, read, emit } = fixture();
  const update = vi.spyOn(store, 'updateRun');
  read.mockResolvedValueOnce(null).mockResolvedValue(changed);
  emit('read'); emit('edit', 'item.started');
  await vi.advanceTimersByTimeAsync(1);
  expect(read).not.toHaveBeenCalled();
  emit('execute');
  await vi.advanceTimersByTimeAsync(1);
  vi.setSystemTime(Date.now() - 3_600_000); // A clock correction must not extend the throttle.
  emit('edit'); emit('move'); emit('delete');
  await vi.advanceTimersByTimeAsync(9_998);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(taskStage(run)).toBe('build');
  expect(update).toHaveBeenCalledTimes(1);
  store.updateRun(run.id, { diffStat: empty });
  emit('execute');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(2);
  store.eventLog.appendEvent(run.id, { type: 'turn.started' });
  emit('edit');
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(3);
});

it('checks a long command once per minute and stops at the first changed file', async () => {
  const { run, read, emit } = fixture();
  read.mockResolvedValueOnce(empty).mockResolvedValue(changed);
  emit('execute', 'item.started');
  await vi.advanceTimersByTimeAsync(119_999);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(taskStage(run)).toBe('build');
});

it('serializes a slow probe and turn end and discards the old answer', async () => {
  const { store, run, read, emit } = fixture();
  let resolve!: (value: typeof changed) => void;
  const slow = new Promise<typeof changed>(done => { resolve = done; });
  read.mockReturnValueOnce(slow);
  emit('edit');
  await vi.advanceTimersByTimeAsync(1);
  emit('edit');
  await vi.advanceTimersByTimeAsync(15_000);
  store.eventLog.appendEvent(run.id, { type: 'turn.completed' });
  const end = store.stageFiles.refresh(run.id, 'end', () => true);
  expect(read).toHaveBeenCalledTimes(1);
  const update = vi.spyOn(store, 'updateRun');
  resolve(changed);
  await end;
  expect(update).toHaveBeenCalledTimes(1);
  expect(run.diffStat).toEqual(empty);
});

it.each(['stop', 'close', 'foreign', 'new turn'])('ignores a late probe after %s', async reason => {
  const { store, run, read, emit } = fixture();
  let resolve!: (value: typeof changed) => void;
  const slow = new Promise<typeof changed>(done => { resolve = done; });
  read.mockReturnValueOnce(slow);
  emit('execute', 'item.started'); emit('edit');
  await vi.advanceTimersByTimeAsync(1);
  if (reason === 'stop') setRunStatus(store, run.id, RUN_STATUS.cancelled);
  if (reason === 'close') store.close();
  if (reason === 'foreign') vi.spyOn(store.claims, 'runOwnership').mockReturnValue('foreign');
  if (reason === 'new turn') store.eventLog.appendEvent(run.id, { type: 'turn.started' });
  resolve(changed);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(run.diffStat).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
});

it('never probes a shared workspace, repointed task or one already past Plan', async () => {
  const { store, run, read, emit } = fixture();
  for (const patch of [{ diffStat: changed }, { diffStat: { ...empty, repointed: true } }, { worktreePath: undefined, diffStat: empty }]) {
    store.updateRun(run.id, patch);
    emit('edit');
    await vi.advanceTimersByTimeAsync(15_000);
  }
  expect(read).not.toHaveBeenCalled();
});

it('keeps the ten-second probe gap across turn boundaries', async () => {
  const { store, run, read, emit } = fixture();
  emit('edit');
  await vi.advanceTimersByTimeAsync(1);
  store.eventLog.appendEvent(run.id, { type: 'turn.completed' });
  store.eventLog.appendEvent(run.id, { type: 'turn.started' });
  emit('execute');
  await vi.advanceTimersByTimeAsync(9_998);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(['probe', 'report'] as const)('writes the end stat after a stuck %s, fencing its late result and holding new probes', async kind => {
  const { store, run, read, emit } = fixture();
  let finish!: (value: typeof changed) => void;
  read.mockReturnValueOnce(new Promise(done => { finish = done; }));
  if (kind === 'probe') emit('edit');
  else void store.stageFiles.refresh(run.id, 'report', () => true);
  await vi.advanceTimersByTimeAsync(1);
  store.eventLog.appendEvent(run.id, { type: 'turn.completed' });
  const end = store.stageFiles.refresh(run.id, 'end', () => true);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run.diffStat).toEqual(empty);
  await end;
  store.eventLog.appendEvent(run.id, { type: 'turn.started' });
  emit('edit');
  await vi.advanceTimersByTimeAsync(20_000);
  expect(read).toHaveBeenCalledTimes(2);
  finish(changed);
  await vi.advanceTimersByTimeAsync(1);
  expect(run.diffStat).toEqual(empty);
  expect(read).toHaveBeenCalledTimes(3);
});

it('a queued end timer cannot undo the fence of a later report', async () => {
  const { store, run, read } = fixture();
  let finish!: (value: typeof changed) => void;
  read.mockReturnValueOnce(new Promise(done => { finish = done; }));
  const refresh = (kind: 'report' | 'end') => store.stageFiles.refresh(run.id, kind, () => true);
  void refresh('report');
  await vi.advanceTimersByTimeAsync(1);
  const end = refresh('end');
  const report = refresh('report');
  await vi.advanceTimersByTimeAsync(10_000);
  await end;
  expect(read).toHaveBeenCalledTimes(1);
  finish(changed);
  await report;
  expect(run.diffStat).toEqual(empty);
  expect(read).toHaveBeenCalledTimes(2);
});
