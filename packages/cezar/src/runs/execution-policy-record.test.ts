// real-clock: a fixed ISO fixture timestamp only; no clock-dependent assertions.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegationState } from '@open-mercato/cezar-contract';
import { resetTestProvider, TEST_PROVIDER, testProvider } from '../core/execution-policy.testkit.ts';
import { setHostScope } from '../task-scope/task-scopes.ts';
import { sealTestRunSlots } from './removal-slots.testkit.ts';
import { readPersistedRuns, seedRuns } from './run-store.testkit.ts';
import { RunStore, type RunRecord } from './store.ts';

sealTestRunSlots();

const policy = { provider: TEST_PROVIDER, config: { network: 'off' } };
const input = { title: 'task', task: 'work', workflow: 'quick-task', steps: [] };
const context = { cwd: '/work', env: {}, purpose: 'workflow-check' as const };

describe('the execution policy of a run', () => {
  let dataDir: string;
  let store: RunStore;

  beforeEach(() => {
    setHostScope({ backend: 'groups', reason: 'test' });
    dataDir = mkdtempSync(join(tmpdir(), 'hsq-policy-record-'));
    store = RunStore.open(dataDir, { keepLive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetTestProvider();
    setHostScope(undefined);
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const reopen = (): RunStore => {
    store.persistence.flush();
    store.close();
    store = RunStore.open(dataDir, { keepLive: true });
    return store;
  };

  function worker(parentId: string, executionPolicy?: RunRecord['executionPolicy']): RunRecord {
    const id = randomUUID();
    const metadata: DelegationState = {
      role: 'worker', parentRunId: parentId, permissions: [],
      workspace: { ownerRunId: id, resourceId: randomUUID(), kind: 'owned-isolated', path: `/managed/${id}`, branch: `cez/${id.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
    };
    return store.createOwnedRun({ ...input, executionPolicy }, parentId, randomUUID(), metadata, 'b'.repeat(64), () => undefined);
  }

  const supervisor = (executionPolicy?: RunRecord['executionPolicy']): RunRecord => {
    const run = store.createRun({ ...input, executionPolicy });
    store.commitDelegation([{ id: run.id, delegation: { role: 'root', permissions: ['spawn'], receipts: [] } }]);
    return run;
  };

  it('survives a restart, unknown fields included, and is a copy of the input', () => {
    const given = { ...policy, config: { ...policy.config }, addedLater: true };
    const run = store.createRun({ ...input, executionPolicy: given });
    given.config.network = 'on';
    expect(run.executionPolicy).toEqual({ ...policy, addedLater: true });
    expect(reopen().getRun(run.id)?.executionPolicy).toEqual({ ...policy, addedLater: true });
    expect(store.createRun(input)).not.toHaveProperty('executionPolicy');
  });

  it('cannot change or go away', () => {
    const run = store.createRun({ ...input, executionPolicy: policy });
    const bare = store.createRun(input);
    for (const id of [run.id, bare.id]) {
      for (const executionPolicy of [{ provider: 'other' }, undefined]) {
        expect(() => store.updateRun(id, { executionPolicy } as never)).toThrow('The execution policy of a task cannot change.');
        expect(() => store.move(id, 'start-held', { executionPolicy } as never)).toThrow('The execution policy of a task cannot change.');
      }
    }
    expect(store.getRun(run.id)?.executionPolicy).toEqual(policy);
    expect(store.getRun(bare.id)).not.toHaveProperty('executionPolicy');
  });

  it.each([
    ['inherits it when the input names none', policy, undefined, policy],
    ['keeps it when the input names another', policy, { provider: 'other' }, policy],
    ['gets none from its input alone', undefined, { provider: 'other' }, undefined],
  ])('a worker %s', (_name, parentPolicy, given, expected) => {
    const child = worker(supervisor(parentPolicy).id, given);
    expect(child.executionPolicy).toEqual(expected);
    expect(reopen().getRun(child.id)?.executionPolicy).toEqual(expected);
  });

  it('does not open a stored run whose policy is malformed as a run without one', () => {
    const run = store.createRun({ ...input, executionPolicy: policy });
    store.persistence.flush();
    const rows = readPersistedRuns(dataDir);
    store.close();
    seedRuns(dataDir, rows.map(row => ({ ...row, executionPolicy: { config: {} } })) as never);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    store = RunStore.open(dataDir, { keepLive: true });
    expect(store.getRun(run.id)).toBeUndefined();
  });

  describe('spawnScope', () => {
    it('wraps the commands of a policy-bound run only', () => {
      const wrap = vi.spyOn(testProvider, 'wrap');
      const run = store.createRun({ ...input, executionPolicy: policy });
      expect(store.taskExecutions.spawnScope(store.createRun(input).id)).not.toHaveProperty('wrap');
      for (const opts of [{}, { recordExecutionProcess: false }]) {
        expect(store.taskExecutions.spawnScope(run.id, opts)!.wrap!('npm', ['test'], context)).toEqual({ file: 'npm', argv: ['test'] });
      }
      expect(wrap).toHaveBeenLastCalledWith('npm', ['test'], { ...context, runId: run.id, config: policy.config });
    });

    it('carries the facts of an agent launch', () => {
      const wrap = vi.spyOn(testProvider, 'wrap');
      const run = store.createRun({ ...input, executionPolicy: policy });
      const launch = { runner: 'claude', additionalDirectories: ['/extra'], prepared: { state: 1 } };
      store.taskExecutions.spawnScope(run.id, { launch })!.wrap!('claude', [], context);
      expect(wrap.mock.calls[0]![2]).toMatchObject(launch);
    });

    it('refuses a policy-bound run that has no process scope', () => {
      const legacy = store.createRun({ ...input, executionPolicy: policy });
      const invalid = store.createRun({ ...input, executionPolicy: policy });
      const bare = store.createRun(input);
      store.commitDelegation([{ id: invalid.id, delegation: { role: 'invalid' } }, { id: bare.id, delegation: { role: 'invalid' } }]);
      store.persistence.flush();
      const rows = readPersistedRuns(dataDir);
      store.close();
      seedRuns(dataDir, rows.map(row => (row.id === legacy.id ? { ...row, id: 'legacy-run' } : row)));
      store = RunStore.open(dataDir, { keepLive: true });
      expect(store.getRun('legacy-run')?.executionPolicy).toEqual(policy);
      for (const id of ['legacy-run', invalid.id]) {
        const scope = store.taskExecutions.spawnScope(id)!;
        expect(() => scope.wrap!('npm', [], context)).toThrow(`Execution policy '${TEST_PROVIDER}' refused to start the process: task ${id} has no process scope`);
        expect(() => scope.command('npm', [])).toThrow('has no process scope');
      }
      expect(store.taskExecutions.spawnScope(bare.id)).toBeUndefined();
    });

    it('admits only teardown commands once the removal has begun', () => {
      const run = store.createRun({ ...input, executionPolicy: policy });
      store.updateRun(run.id, { workspaceRemoval: { mode: 'remove', phase: 'requested', requestedAt: '2026-12-24T10:00:00.000Z' } } as never);
      expect(() => store.taskExecutions.spawnScope(run.id)!.command('npm', [])).toThrow('nothing new starts in its scope');
      const teardown = store.taskExecutions.spawnScope(run.id, { teardown: true })!;
      expect(teardown.command('npm', ['x'])).toEqual(['npm', ['x']]);
      expect(teardown.wrap).toBeTypeOf('function');
    });
  });
});
