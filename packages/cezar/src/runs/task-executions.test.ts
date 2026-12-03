import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sealTestRunSlots } from './removal-slots.testkit.ts';
import { RunStore, type RunRecord } from './store.ts';
import { taskResourceAuthorized } from './task-resource-holders.ts';
import { workerExecutionSchema, type WorkerExecution } from './worker-execution.ts';

// Core taskExecutions needs no worker-executions factory registered.
sealTestRunSlots();

function baseRun(id: string, patch: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    title: 'task',
    workflow: 'quick-task',
    task: 'do work',
    status: RUN_STATUS.done,
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...patch,
  };
}

describe('workerExecutionSchema.scratchCleanup optional resourceId', () => {
  const generation = randomUUID();
  const resourceId = randomUUID();

  it('decodes existing sidecars with resourceId and new sidecars without resourceId', () => {
    expect(workerExecutionSchema.parse({
      generation,
      phase: 'complete',
      scratchCleanup: { resourceId, path: '/tmp/worktree' },
    })).toEqual({
      generation,
      phase: 'complete',
      scratchCleanup: { resourceId, path: '/tmp/worktree' },
    });

    expect(workerExecutionSchema.parse({
      generation,
      phase: 'complete',
      scratchCleanup: { path: '/tmp/project' },
    })).toEqual({
      generation,
      phase: 'complete',
      scratchCleanup: { path: '/tmp/project' },
    });
  });

  it('rejects malformed resourceId, non-absolute path, or non-complete phase', () => {
    expect(() => workerExecutionSchema.parse({
      generation,
      phase: 'complete',
      scratchCleanup: { resourceId: 'not-a-uuid', path: '/tmp/worktree' },
    })).toThrow();
    expect(() => workerExecutionSchema.parse({
      generation,
      phase: 'starting',
      scratchCleanup: { path: '/tmp/project' },
    })).toThrow();
  });
});

describe('taskResourceAuthorized', () => {
  const id = randomUUID();
  const generation = randomUUID();
  const resourceId = randomUUID();
  const complete: WorkerExecution = { generation, phase: 'complete' };
  const queued: WorkerExecution = { generation, phase: 'queued' };
  const starting: WorkerExecution = { generation, phase: 'starting' };

  it('authorizes workers only when ownerRunId and resourceId match', () => {
    const worker = baseRun(id, {
      delegation: {
        role: 'worker',
        parentRunId: randomUUID(),
        permissions: [],
        workspace: {
          ownerRunId: id,
          resourceId,
          kind: 'owned-isolated',
          path: '/tmp/w',
          branch: 'cez/w',
          baselineSha: 'a'.repeat(40),
        },
      },
    });
    expect(taskResourceAuthorized(worker, complete, id, generation, resourceId)).toBe(true);
    expect(taskResourceAuthorized(worker, queued, id, generation, resourceId, true)).toBe(true);
    expect(taskResourceAuthorized(worker, queued, id, generation, resourceId, false)).toBe(false);
    expect(taskResourceAuthorized(worker, starting, id, generation, resourceId, true)).toBe(false);
    expect(taskResourceAuthorized(worker, complete, id, generation, undefined)).toBe(false);
    expect(taskResourceAuthorized(worker, complete, id, generation, randomUUID())).toBe(false);
  });

  it('authorizes receipted owned/shared tasks with matching resourceId and project/legacy tasks without one', () => {
    const owned = baseRun(id, {
      workspace: { kind: 'owned', resourceId, path: '/tmp/owned', branch: 'cez/o' },
    });
    expect(taskResourceAuthorized(owned, complete, id, generation, resourceId)).toBe(true);
    expect(taskResourceAuthorized(owned, complete, id, generation, undefined)).toBe(false);
    expect(taskResourceAuthorized(owned, complete, id, generation, randomUUID())).toBe(false);

    const project = baseRun(id, { workspace: { kind: 'project', path: '/tmp/repo' } });
    expect(taskResourceAuthorized(project, complete, id, generation, undefined)).toBe(true);
    expect(taskResourceAuthorized(project, complete, id, generation, resourceId)).toBe(false);

    const legacyOwned = baseRun(id, { worktreePath: '/tmp/legacy', branch: 'cez/legacy' });
    expect(taskResourceAuthorized(legacyOwned, complete, id, generation, undefined)).toBe(true);
    expect(taskResourceAuthorized(legacyOwned, complete, id, generation, resourceId)).toBe(false);

    const invalid = baseRun(id, { delegation: { role: 'invalid' } });
    expect(taskResourceAuthorized(invalid, complete, id, generation, undefined)).toBe(false);
  });
});

describe('RunStore.taskExecutions core topic', () => {
  let dataDir: string;
  let store: RunStore;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cez-task-executions-'));
    store = RunStore.open(dataDir);
  });

  afterEach(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('reads tri-state execution records and returns spawnScope for plain, project, shared, and worker tasks', () => {
    const owned = store.createRun({ title: 'plain', workflow: 'quick-task', task: 'work', steps: [] });
    const project = store.createRun({ title: 'project', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    expect(store.taskExecutions.spawnScope(owned.id)).toBeDefined();
    expect(store.taskExecutions.spawnScope(project.id)).toBeDefined();
    expect(store.taskExecutions.spawnScope('not-a-uuid')).toBeUndefined();
    expect(store.taskExecutions.spawnScope(randomUUID())).toBeUndefined();
    expect(store.taskExecutions.readTaskExecutionState(owned.id)).toBe('absent');

    const generation = randomUUID();
    store.taskExecutions.writeTaskExecution(owned.id, { generation, phase: 'complete' }, true);
    expect(store.taskExecutions.readTaskExecutionState(owned.id)).toEqual({ generation, phase: 'complete' });
    expect(store.taskExecutions.listExecutionRunIds()).toEqual([owned.id]);

    const path = store.taskExecutions.executionPath(owned.id);
    chmodSync(path, 0o644);
    expect(store.taskExecutions.readTaskExecutionState(owned.id)).toBe('unknown');
    expect(store.taskExecutions.readTaskExecution(owned.id)).toBeUndefined();
  });

  it('reads scope records with both worker and task Windows job names', () => {
    const id = randomUUID();
    mkdirSync(join(dataDir, 'runs'), { recursive: true });
    const path = join(dataDir, 'runs', `${id}.scope.json`);
    const taskRecord = { workerId: id, cgroups: [], groups: [], jobs: [`Local\\squawk-task-${id}`] };
    writeFileSync(path, JSON.stringify(taskRecord), { mode: 0o600 });
    expect(store.taskExecutions.readTaskScope(id)).toEqual(taskRecord);

    const workerRecord = { workerId: id, cgroups: [], groups: [], jobs: [`Local\\squawk-worker-${id}`] };
    store.taskExecutions.writeTaskScope(id, workerRecord);
    expect(store.taskExecutions.readTaskScope(id)).toEqual(workerRecord);
  });
});
