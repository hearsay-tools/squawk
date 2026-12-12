import { makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import { beforeEach, expect, it, vi } from 'vitest';
import type { DeletionGate, DeletionKind, ReclaimPreparation, ReclaimStore, RemovalCleanup, RemovalRelease } from './removal-slots.ts';

// Each case loads its own copy of the registry module, so it starts empty and unsealed and runs alone.
const calls: string[] = [];
const fresh = async () => { vi.resetModules(); return import('./removal-slots.ts'); };
beforeEach(() => { calls.length = 0; });

const gate = (name: string, refuses: DeletionKind | undefined): DeletionGate => ({
  name, refuse: (runId, kind, dataDir) => { calls.push(`${name}:${runId}:${kind}:${dataDir}`); return kind === refuses ? `${name} refuses` : undefined; },
});
const preparation = (name: string, fails = false): ReclaimPreparation => ({
  name, prepare: async (run) => { calls.push(`${name}:${run.id}`); if (fails) throw new Error(`${name} failed`); },
});
const cleanup = (name: string, fails = false): RemovalCleanup => ({
  name, removed: (runId, dataDir) => { calls.push(`${name}:${runId}:${dataDir}`); if (fails) throw new Error(`${name} failed`); },
});
const first = gate('first', 'history'), second = gate('second', 'archive-tmp');
const run = makeRunRecord({ id: 'run-1' });
// The preparations here read no store.
const context = { repoRoot: '/repo', store: {} as ReclaimStore };

it('throws on every read before the seal, naming the missing registration', async () => {
  const slots = await fresh();
  slots.registerRunSlots({ gates: [first], preparations: [preparation('ready')], cleanups: [cleanup('cleared')] });
  expect(slots.runSlotsSealed()).toBe(false);
  for (const read of [() => slots.assertRunSlotsSealed(), () => slots.deletionRefusal('run-1', 'history', '/data'), () => slots.runRemovalCleanups('run-1', '/data')]) {
    expect(read).toThrow(/No removal slot is registered: call registerBuiltInRunSlots\(\)/);
  }
  await expect(slots.prepareReclaim(run, context)).rejects.toThrow(/No removal slot is registered/);
  expect(calls).toEqual([]);
});

it('asks the gates in registration order and returns the first reason', async () => {
  const slots = await fresh();
  slots.registerRunSlots({ gates: [first, second] });
  slots.sealRunSlots();
  expect(slots.runSlotsSealed()).toBe(true);
  expect(slots.deletionRefusal('run-1', 'history', '/data')).toBe('first refuses');
  expect(slots.deletionRefusal('run-1', 'archive-tmp', '/data')).toBe('second refuses');
  expect(slots.deletionRefusal('run-1', 'worktree', '/data')).toBeUndefined();
  expect(calls).toEqual([
    'first:run-1:history:/data',
    'first:run-1:archive-tmp:/data', 'second:run-1:archive-tmp:/data',
    'first:run-1:worktree:/data', 'second:run-1:worktree:/data',
  ]);
});

it('stops the preparations at the first rejection', async () => {
  const slots = await fresh();
  slots.registerRunSlots({ preparations: [preparation('ready'), preparation('broken', true), preparation('late')] });
  slots.sealRunSlots();
  await expect(slots.prepareReclaim(run, context)).rejects.toThrow('broken failed');
  expect(calls).toEqual(['ready:run-1', 'broken:run-1']);
});

it('runs every cleanup, then throws the first failure', async () => {
  const slots = await fresh();
  slots.registerRunSlots({ cleanups: [cleanup('kept', true), cleanup('cleared')] });
  slots.sealRunSlots();
  expect(() => slots.runRemovalCleanups('run-1', '/data')).toThrow('kept failed');
  expect(calls).toEqual(['kept:run-1:/data', 'cleared:run-1:/data']);
});

it('ignores a slot registered again and refuses a new one after the seal', async () => {
  const slots = await fresh();
  const cleared = cleanup('cleared');
  slots.registerRunSlots({ gates: [first], cleanups: [cleared] });
  slots.sealRunSlots();
  expect(() => slots.registerRunSlots({ gates: [first], cleanups: [cleared] })).not.toThrow();
  expect(() => slots.registerRunSlots({ gates: [gate('new', undefined)] })).toThrow('The removal slots are sealed');
  expect(() => slots.registerRunSlots({ preparations: [preparation('new')] })).toThrow('The removal slots are sealed');
  expect(() => slots.registerRunSlots({ cleanups: [cleanup('new')] })).toThrow('The removal slots are sealed');
});

const release = (name: string, fails = false): RemovalRelease => ({
  name, beforeRemove: async ({ runId }) => { calls.push(`${name}:start:${runId}`); await Promise.resolve(); calls.push(`${name}:end:${runId}`); if (fails) throw new Error(`${name} failed`); },
});
const target = { runId: 'run-1', worktreePath: '/wt/run-1' };

it('awaits each removal release in registration order, and a failure neither blocks the removal nor stops the rest', async () => {
  const slots = await fresh();
  slots.registerRunSlots({ releases: [release('first', true), release('second')] });
  await expect(slots.releaseBeforeRemoval(target)).rejects.toThrow(/No removal slot is registered/);
  expect(calls).toEqual([]);
  slots.sealRunSlots();
  await expect(slots.releaseBeforeRemoval(target)).resolves.toMatchObject({ end: expect.any(Function) });
  expect(calls).toEqual(['first:start:run-1', 'first:end:run-1', 'second:start:run-1', 'second:end:run-1']);
  expect(() => slots.registerRunSlots({ releases: [release('late')] })).toThrow(/sealed/);
});

it('ends every release lifetime once, after the removal settles, even when one end or the removal throws', async () => {
  const slots = await fresh();
  const ended: string[] = [];
  slots.registerRunSlots({ releases: [
    { name: 'a', beforeRemove: async () => () => { ended.push('a'); throw new Error('a end failed'); } },
    { name: 'none', beforeRemove: async () => undefined },
    { name: 'b', beforeRemove: async () => () => { ended.push('b'); } },
  ] });
  slots.sealRunSlots();
  await expect(slots.withRemovalRelease(target, async begin => {
    await begin();
    expect(ended).toEqual([]);
    throw new Error('git refused');
  })).rejects.toThrow('git refused');
  expect(ended).toEqual(['a', 'b']);
  ended.length = 0;
  await expect(slots.withRemovalRelease(target, async () => 'declined before the callback')).resolves.toBe('declined before the callback');
  expect(ended).toEqual([]);
});
