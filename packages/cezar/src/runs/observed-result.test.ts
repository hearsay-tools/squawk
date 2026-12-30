import { observedResult } from '@open-mercato/cezar-contract/run-predicates';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';
import { makeStepState, RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StaleResultError } from './observed-result.ts';
import { applyExit } from './run-exits.ts';
import { readPersistedRuns, seedRuns } from './run-store.testkit.ts';
import { RunStore, type RunRecord } from './store.ts';

const AT = '2026-03-01T00:00:00.000Z';

describe('an action applies only to the result that the user saw (hearsay-tools/squawk#6111)', () => {
  let dataDir: string;
  const stores: RunStore[] = [];

  const open = () => {
    const store = RunStore.open(dataDir, { keepLive: true });
    stores.push(store);
    return store;
  };
  const persisted = (id: string) => readPersistedRuns(dataDir).find((run: RunRecord) => run.id === id) as RunRecord;
  const saved = (id: string, extra: Partial<RunRecord> = {}): RunRecord => ({
    id, title: id, workflow: 'quick-task', task: id, status: RUN_STATUS.done, createdAt: AT, finishedAt: AT,
    tokensUsed: 0, archived: false, steps: [], ...extra,
  });
  const create = (store: RunStore) => store.createRun({ title: 't', workflow: 'quick-task', task: 't', steps: [] }).id;
  const finish = (store: RunStore, id: string) => {
    if (store.getRun(id)?.finishedAt === undefined) store.move(id, 'start');
    else store.move(id, 'continue-now');
    store.move(id, 'succeed', { finishedAt: AT });
    return observedResult(store.getRun(id)!);
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(AT) });
    dataDir = mkdtempSync(join(tmpdir(), 'cez-observed-result-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const store of stores.splice(0)) store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe('identity', () => {
    it('tells two finishes at the same time apart, and none from both', () => {
      const store = open(), id = create(store);
      expect(observedResult(store.getRun(id)!)).toBe('none');
      const first = finish(store, id);
      store.move(id, 'continue-now');
      expect(observedResult(store.getRun(id)!)).toBe('none');
      store.move(id, 'succeed', { finishedAt: AT });
      const second = observedResult(store.getRun(id)!);
      expect(store.getRun(id)?.finishedAt).toBe(AT);
      expect(second).not.toBe(first);
      expect(observedResult(toRunSummary(store.getRun(id)!))).toBe(second);
    });

    it('names a row saved before the field by its finish time', () => {
      seedRuns(dataDir, [saved('old')]);
      expect(observedResult(open().getRun('old')!)).toBe(`at:${AT}`);
    });

    it('keeps the id when the same hold is written again, and gives the next hold a new one', () => {
      const run = saved('held', { status: RUN_STATUS.running, finishedAt: undefined });
      const held = { ...run, ...applyExit(run, 'hold-failure') };
      expect(held.resultId).toBeDefined();
      expect({ ...held, ...applyExit(held, 'hold') }.resultId).toBe(held.resultId);
      const again = { ...held, ...applyExit(held, 'resume') };
      expect(again.resultId).toBeUndefined();
      expect({ ...again, ...applyExit(again, 'hold-failure') }.resultId).not.toBe(held.resultId);
    });

    it('gives an interrupted row the same id on every read, and the next interruption another', () => {
      const read = (stepStartedAt: string) => {
        rmSync(dataDir, { recursive: true, force: true });
        seedRuns(dataDir, [saved('cut', { status: RUN_STATUS.running, finishedAt: undefined, startedAt: AT,
          steps: [makeStepState({ id: 'work', status: STEP_STATUS.running, startedAt: stepStartedAt })] })]);
        const store = RunStore.open(dataDir);
        const result = observedResult(store.getRun('cut')!);
        store.close();
        return result;
      };
      const first = read(AT);
      expect(first).toMatch(/^id:loaded:/);
      expect(read(AT)).toBe(first);
      expect(read('2026-03-01T01:00:00.000Z')).not.toBe(first);
    });
  });

  describe('Mark read and Archive', () => {
    it('change nothing when the task finished again, also at the same time', () => {
      const store = open(), id = create(store);
      const seen = finish(store, id);
      const current = finish(store, id);
      const before = structuredClone(store.getRun(id));
      expect(() => store.readFlags.setRead(id, seen)).toThrow('The task has a newer result.');
      expect(() => store.archive.setArchived(id, true, { expectedResult: seen })).toThrow(StaleResultError);
      expect(store.getRun(id)).toEqual(before);

      expect(store.readFlags.setRead(id, current)?.seenAt).toBeDefined();
      expect(store.archive.setArchived(id, true, { expectedResult: current })?.archived).toBe(true);
    });

    it('change nothing when the task runs again', () => {
      const store = open(), id = create(store);
      const seen = finish(store, id);
      store.move(id, 'continue-now');
      expect(() => store.readFlags.setRead(id, seen)).toThrow('The task continued after this result.');
      expect(() => store.archive.setArchived(id, true, { expectedResult: seen })).toThrow('The task continued after this result.');
      expect(store.getRun(id)).toMatchObject({ archived: false, status: RUN_STATUS.running });
    });

    it('compare the row that another process wrote', () => {
      seedRuns(dataDir, [saved('shared')]);
      const store = open(), other = open();
      const seen = observedResult(store.getRun('shared')!);
      finish(other, 'shared');
      other.persistence.flush();
      expect(() => store.archive.setArchived('shared', true, { expectedResult: seen })).toThrow(StaleResultError);
      expect(() => store.readFlags.setRead('shared', seen)).toThrow(StaleResultError);
      store.persistence.flush();
      expect(persisted('shared').archived).toBe(false);
      expect(persisted('shared').seenAt).toBeUndefined();
    });

    it('apply without a check when the caller names no result', () => {
      const store = open(), id = create(store);
      finish(store, id);
      finish(store, id);
      expect(store.readFlags.setRead(id)?.seenAt).toBeDefined();
      expect(store.archive.setArchived(id, true)?.archived).toBe(true);
    });
  });

  describe('Undo', () => {
    const receiptOf = (store: RunStore, id: string) => store.getRun(id)!.archiveReceipt!.id;

    it('restores the task and its pin in one write', () => {
      const store = open(), id = create(store);
      finish(store, id);
      store.readFlags.setPinned(id, true);
      store.archive.setArchived(id, true);
      expect(store.getRun(id)?.pinned).toBeUndefined();
      expect(store.archive.setArchived(id, false, { receipt: receiptOf(store, id) })).toMatchObject({ archived: false, pinned: true });
      expect(store.getRun(id)?.archiveReceipt).toBeUndefined();
    });

    it('does not bring back a task that was archived again later', () => {
      const store = open(), id = create(store);
      finish(store, id);
      store.archive.setArchived(id, true);
      const first = receiptOf(store, id);
      store.archive.setArchived(id, false);
      store.archive.setArchived(id, true);
      const before = structuredClone(store.getRun(id));
      expect(() => store.archive.setArchived(id, false, { receipt: first })).toThrow('The task was archived again later.');
      expect(store.getRun(id)).toEqual(before);
      store.archive.setArchived(id, false);
      expect(() => store.archive.setArchived(id, false, { receipt: first })).toThrow('The task is not archived any more.');
    });

    it('does not change a later pin choice', () => {
      const store = open(), id = create(store);
      finish(store, id);
      store.readFlags.setPinned(id, true);
      store.archive.setArchived(id, true);
      const receipt = receiptOf(store, id);
      store.readFlags.setPinned(id, false);
      const back = store.archive.setArchived(id, false, { receipt });
      expect(back?.archived).toBe(false);
      expect(back?.pinned).toBeFalsy();
    });

    it('still works after a restart', () => {
      const store = open(), id = create(store);
      finish(store, id);
      store.archive.setArchived(id, true);
      const receipt = receiptOf(store, id);
      store.persistence.flush();
      store.close();
      stores.splice(0);
      expect(open().archive.setArchived(id, false, { receipt })?.archived).toBe(false);
    });
  });

  it('archives each listed result on its own and says why it left the others', () => {
    const store = open();
    const [taken, newer, running, unread, filed] = Array.from({ length: 5 }, () => create(store)) as [string, string, string, string, string];
    const results = [taken, newer, running, unread, filed].map((id) => {
      const expectedResult = finish(store, id);
      store.readFlags.setRead(id);
      return { id, expectedResult };
    });
    finish(store, newer);
    store.readFlags.setRead(newer);
    store.move(running, 'continue-now');
    store.readFlags.setUnread(unread);
    store.archive.setArchived(filed, true);

    const answer = store.archive.archiveFinished(undefined, undefined, [...results, { id: 'missing', expectedResult: 'none' }]);

    expect(answer).toMatchObject({ archived: 1, ids: [taken] });
    expect(answer.receipts).toEqual({ [taken]: store.getRun(taken)?.archiveReceipt?.id });
    expect(answer.skipped).toEqual([
      { id: newer, reason: 'The task has a newer result.' },
      { id: running, reason: 'The task continued after this result.' },
      { id: unread, reason: 'The result is unread again.' },
      { id: filed, reason: 'The task is already archived.' },
      { id: 'missing', reason: 'The task is not there any more.' },
    ]);
    expect(store.getRun(newer)?.archived).toBe(false);
  });

  it.each([['old', 'new'], ['new', 'old'], ['old', 'new', 'new']])('writes nothing for a task listed with two results (%s, %s, %s), and archives the others', (...order) => {
    const store = open();
    const task = create(store), worker = create(store), other = create(store);
    store.updateRun(worker, {
      supervisorRunId: task,
      delegation: {
        role: 'worker', parentRunId: task, permissions: [],
        workspace: { ownerRunId: worker, resourceId: randomUUID(), kind: 'owned-isolated', path: dataDir, branch: 'b', baselineSha: 'a'.repeat(40) },
      },
    });
    finish(store, worker);
    const seen: Record<string, string> = { old: finish(store, task) };
    seen.new = finish(store, task);
    const expectedResult = finish(store, other);
    store.readFlags.setPinned(task, true);
    for (const id of [task, other]) store.readFlags.setRead(id);
    const before = structuredClone([store.getRun(task), store.getRun(worker)]);

    const answer = store.archive.archiveFinished(undefined, undefined, [
      ...order.map((name) => ({ id: task, expectedResult: seen[name]! })), { id: other, expectedResult }, { id: other, expectedResult },
    ]);

    expect(answer).toMatchObject({ archived: 1, ids: [other], pinnedIds: [], skipped: [{ id: task, reason: 'The request names two results of this task.' }] });
    expect(Object.keys(answer.receipts)).toEqual([other]);
    expect([store.getRun(task), store.getRun(worker)]).toEqual(before);
  });
});
