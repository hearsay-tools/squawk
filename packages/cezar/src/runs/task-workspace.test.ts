// real-clock: static ISO timestamps are fixture payloads decoded verbatim, never compared to wall clock.
import { describe, expect, it } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import {
  ownedTaskWorkspaceSchema,
  projectTaskWorkspaceSchema,
  sharedTaskWorkspaceSchema,
  taskWorkspaceKindSchema,
  taskWorkspaceRemovalSchema,
  taskWorkspaceSchema,
} from '@open-mercato/cezar-contract/task-workspace';
import { createStoreOwnedRun, type OwnedRunCreateState } from './owned-run-create.ts';
import { decodeRunRow } from './run-decode.ts';
import { isProjectWorkspace, taskWorkspaceFromWorker, taskWorkspaceOf, type TaskWorkspaceInput } from './task-workspace.ts';

const WORKER_ID = '11111111-1111-4111-8111-111111111111';
const PARENT_ID = '22222222-2222-4222-8222-222222222222';
const RESOURCE_ID = '33333333-3333-4333-8333-333333333333';
const SHA = 'a'.repeat(40);
const SHA256 = 'b'.repeat(64);

function baseRun(overrides: Partial<TaskWorkspaceInput> = {}): TaskWorkspaceInput {
  return {
    status: RUN_STATUS.done,
    workspace: undefined,
    delegation: undefined,
    worktree: undefined,
    worktreePath: undefined,
    branch: undefined,
    baseBranch: undefined,
    worktreeReclaimedAt: undefined,
    ...overrides,
  };
}

function serializedRun(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: WORKER_ID,
    title: 'test run',
    workflow: 'quick-task',
    task: 'do work',
    status: RUN_STATUS.done,
    createdAt: '2026-12-03T12:00:00.000Z',
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...overrides,
  });
}

describe('taskWorkspaceSchema contract', () => {
  it('validates all three workspace kinds and enforces strict fields', () => {
    expect(taskWorkspaceKindSchema.options).toEqual(['owned', 'shared', 'project']);

    expect(ownedTaskWorkspaceSchema.parse({
      kind: 'owned',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/squawk/worktrees/run-1',
      branch: 'cez/11111111',
    })).toEqual({
      kind: 'owned',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/squawk/worktrees/run-1',
      branch: 'cez/11111111',
    });

    expect(taskWorkspaceSchema.parse({
      kind: 'owned',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/squawk/worktrees/run-1',
      branch: 'cez/11111111',
      baselineSha: SHA256,
    }).kind).toBe('owned');

    expect(sharedTaskWorkspaceSchema.parse({
      kind: 'shared',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/squawk/worktrees/parent',
      hostRunId: PARENT_ID,
      baselineSha: SHA,
    }).kind).toBe('shared');

    expect(projectTaskWorkspaceSchema.parse({ kind: 'project' })).toEqual({ kind: 'project' });
    expect(projectTaskWorkspaceSchema.parse({ kind: 'project', path: '/repo', baselineSha: SHA })).toEqual({
      kind: 'project',
      path: '/repo',
      baselineSha: SHA,
    });

    expect(taskWorkspaceSchema.safeParse({ kind: 'project', extra: true }).success).toBe(false);
    expect(taskWorkspaceSchema.safeParse({ kind: 'owned', resourceId: 'not-a-uuid', path: '/a', branch: 'cez/1' }).success).toBe(false);
    expect(taskWorkspaceSchema.safeParse({ kind: 'shared', resourceId: RESOURCE_ID, path: '/a', hostRunId: PARENT_ID }).success).toBe(false);
  });

  it('validates minimal additive workspaceRemoval intents', () => {
    expect(taskWorkspaceRemovalSchema.parse({ mode: 'remove' })).toEqual({ mode: 'remove' });
    expect(taskWorkspaceRemovalSchema.parse({ mode: 'reclaim', requestedAt: '2026-12-03T12:00:00.000Z' })).toEqual({
      mode: 'reclaim',
      requestedAt: '2026-12-03T12:00:00.000Z',
    });
    expect(taskWorkspaceRemovalSchema.safeParse({ mode: 'other' }).success).toBe(false);
    expect(taskWorkspaceRemovalSchema.safeParse({ mode: 'remove', extra: 1 }).success).toBe(false);
  });
});

describe('taskWorkspaceOf — Decision 1 saved-runs table', () => {
  it('prefers explicit top-level run.workspace when present', () => {
    const ownedInput = { kind: 'owned' as const, resourceId: RESOURCE_ID, path: '/wt', branch: 'cez/11111111', baselineSha: SHA };
    const owned = taskWorkspaceOf(baseRun({ workspace: ownedInput }));
    expect(owned).toEqual({
      ...ownedInput,
      origin: 'record',
    });
    expect(isProjectWorkspace(baseRun({ workspace: ownedInput }))).toBe(false);

    const shared = taskWorkspaceOf(baseRun({
      workspace: { kind: 'shared', resourceId: RESOURCE_ID, path: '/host', hostRunId: PARENT_ID, baselineSha: SHA },
    }));
    expect(shared).toEqual({
      kind: 'shared',
      resourceId: RESOURCE_ID,
      path: '/host',
      hostRunId: PARENT_ID,
      baselineSha: SHA,
      origin: 'record',
    });

    const project = taskWorkspaceOf(baseRun({
      workspace: { kind: 'project', path: '/repo', baselineSha: SHA },
    }));
    expect(project).toEqual({ kind: 'project', path: '/repo', baselineSha: SHA, origin: 'record' });
    expect(isProjectWorkspace(baseRun({ workspace: { kind: 'project' } }))).toBe(true);
  });

  it('row 1: worker delegation.workspace owned-isolated derives owned with resourceId', () => {
    const workerWorkspace = {
      ownerRunId: WORKER_ID,
      resourceId: RESOURCE_ID,
      kind: 'owned-isolated' as const,
      path: '/repo/.ai/cezar/worktrees/worker-1',
      branch: 'cez/11111111',
      baselineSha: SHA,
    };
    const run = baseRun({
      delegation: {
        role: 'worker',
        parentRunId: PARENT_ID,
        permissions: [],
        workspace: workerWorkspace,
      },
    });
    expect(taskWorkspaceFromWorker(workerWorkspace)).toEqual({
      kind: 'owned',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/cezar/worktrees/worker-1',
      branch: 'cez/11111111',
      baselineSha: SHA,
    });
    expect(taskWorkspaceOf(run)).toEqual({
      kind: 'owned',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/cezar/worktrees/worker-1',
      branch: 'cez/11111111',
      baselineSha: SHA,
      origin: 'delegation',
    });
    expect(isProjectWorkspace(run)).toBe(false);
  });

  it('row 2: worker delegation.workspace shared derives shared with hostRunId and resourceId', () => {
    const workerWorkspace = {
      ownerRunId: WORKER_ID,
      resourceId: RESOURCE_ID,
      kind: 'shared' as const,
      path: '/repo/.ai/cezar/worktrees/parent-1',
      hostRunId: PARENT_ID,
      baselineSha: SHA,
    };
    const run = baseRun({
      delegation: {
        role: 'worker',
        parentRunId: PARENT_ID,
        permissions: [],
        workspace: workerWorkspace,
      },
    });
    expect(taskWorkspaceFromWorker(workerWorkspace)).toEqual({
      kind: 'shared',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/cezar/worktrees/parent-1',
      hostRunId: PARENT_ID,
      baselineSha: SHA,
    });
    expect(taskWorkspaceOf(run)).toEqual({
      kind: 'shared',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/cezar/worktrees/parent-1',
      hostRunId: PARENT_ID,
      baselineSha: SHA,
      origin: 'delegation',
    });
    expect(isProjectWorkspace(run)).toBe(false);
  });

  it('row 3: plain task with worktree === false derives project', () => {
    const run = baseRun({ worktree: false, baseBranch: SHA });
    expect(taskWorkspaceOf(run)).toEqual({ kind: 'project', baselineSha: SHA, origin: 'legacy' });
    expect(isProjectWorkspace(run)).toBe(true);

    const branchBase = baseRun({ worktree: false, baseBranch: 'main' });
    expect(taskWorkspaceOf(branchBase)).toEqual({ kind: 'project', origin: 'legacy' });
    expect(isProjectWorkspace(branchBase)).toBe(true);
  });

  it('row 4: plain task with worktreePath, branch, or worktreeReclaimedAt derives legacy owned without resourceId', () => {
    expect(taskWorkspaceOf(baseRun({ worktreePath: '/repo/.ai/cezar/worktrees/r1', branch: 'cez/r1', baseBranch: SHA }))).toEqual({
      kind: 'owned',
      path: '/repo/.ai/cezar/worktrees/r1',
      branch: 'cez/r1',
      baselineSha: SHA,
      origin: 'legacy',
    });
    expect(taskWorkspaceOf(baseRun({ branch: 'cez/r1' }))).toEqual({
      kind: 'owned',
      branch: 'cez/r1',
      origin: 'legacy',
    });
    expect(taskWorkspaceOf(baseRun({ worktreeReclaimedAt: '2026-12-01T00:00:00.000Z' }))).toEqual({
      kind: 'owned',
      origin: 'legacy',
    });
    expect(isProjectWorkspace(baseRun({ worktreeReclaimedAt: '2026-12-01T00:00:00.000Z' }))).toBe(false);
  });

  it('row 5: queued plain task with worktree and worktreePath absent derives pending owned', () => {
    const run = baseRun({ status: RUN_STATUS.queued });
    expect(taskWorkspaceOf(run)).toEqual({ kind: 'owned', origin: 'pending' });
    expect(isProjectWorkspace(run)).toBe(false);
  });

  it.each([RUN_STATUS.running, RUN_STATUS.waiting, RUN_STATUS.review, RUN_STATUS.done, RUN_STATUS.failed, RUN_STATUS.cancelled])(
    'row 6: started/terminal (%s) plain task with worktree, worktreePath, branch, and worktreeReclaimedAt absent derives removed owned, never project',
    (status) => {
      const run = baseRun({ status });
      expect(taskWorkspaceOf(run)).toEqual({ kind: 'owned', origin: 'removed' });
      expect(isProjectWorkspace(run)).toBe(false);
    },
  );

  it('treats family root and quarantined delegation runs using plain-task rules', () => {
    const rootRun = baseRun({
      delegation: { role: 'root', permissions: ['spawn'], receipts: [] },
      worktreePath: '/repo/.ai/cezar/worktrees/root',
      branch: 'cez/root',
    });
    expect(taskWorkspaceOf(rootRun)).toEqual({
      kind: 'owned',
      path: '/repo/.ai/cezar/worktrees/root',
      branch: 'cez/root',
      origin: 'legacy',
    });

    const invalidRun = baseRun({
      delegation: { role: 'invalid', reason: 'corrupt' },
      status: RUN_STATUS.done,
    });
    expect(taskWorkspaceOf(invalidRun)).toEqual({ kind: 'owned', origin: 'removed' });
    expect(isProjectWorkspace(invalidRun)).toBe(false);
  });
});

describe('createStoreOwnedRun mirrors top-level workspace on workers', () => {
  const REQUEST_HASH = 'c'.repeat(64);
  const REQUEST_ID = '66666666-6666-4666-8666-666666666666';

  function createFakeOwnedState() {
    const held = new Map<string, ReturnType<OwnedRunCreateState<{ worktree?: false }>['buildRun']>>();
    const parent = {
      id: PARENT_ID,
      title: 'parent',
      workflow: 'quick-task',
      task: 'root',
      status: RUN_STATUS.running,
      createdAt: '2026-12-03T12:00:00.000Z',
      tokensUsed: 0,
      archived: false,
      steps: [],
      delegation: { role: 'root' as const, permissions: ['spawn' as const], receipts: [] },
    };
    held.set(PARENT_ID, parent);
    const committed = new Map<string, ReturnType<OwnedRunCreateState<{ worktree?: false }>['buildRun']> | null>();
    const state: OwnedRunCreateState<{ worktree?: false }> = {
      peek: (id) => held.get(id),
      hasRun: (id) => held.has(id),
      held,
      deleted: new Set<string>(),
      db: null,
      buildRun: (_input, id) => ({
        id,
        title: 'worker',
        workflow: 'quick-task',
        task: 'work',
        status: RUN_STATUS.queued,
        createdAt: '2026-12-03T12:00:00.000Z',
        tokensUsed: 0,
        archived: false,
        steps: [],
      }),
      writeWorkerIdentity: () => {},
      writeWorkerExecution: () => {},
      commitIndex: (input) => {
        for (const [id, rec] of input) {
          committed.set(id, rec);
          if (rec) held.set(id, rec);
        }
      },
    };
    return { state, committed };
  }

  it('mirrors owned workspace beside unchanged owned-isolated delegation.workspace', () => {
    const { state, committed } = createFakeOwnedState();
    const delegationWorkspace = {
      ownerRunId: WORKER_ID,
      resourceId: RESOURCE_ID,
      kind: 'owned-isolated' as const,
      path: '/repo/.ai/squawk/worktrees/w1',
      branch: 'cez/11111111',
      baselineSha: SHA,
    };
    const run = createStoreOwnedRun(
      state,
      {},
      PARENT_ID,
      REQUEST_ID,
      { role: 'worker', parentRunId: PARENT_ID, permissions: [], workspace: delegationWorkspace },
      REQUEST_HASH,
      () => undefined,
      { kind: 'internal' },
    );
    expect(run.delegation).toEqual({
      role: 'worker',
      parentRunId: PARENT_ID,
      permissions: [],
      workspace: delegationWorkspace,
    });
    expect(run.workspace).toEqual({
      kind: 'owned',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/squawk/worktrees/w1',
      branch: 'cez/11111111',
      baselineSha: SHA,
    });
    expect(committed.get(WORKER_ID)?.workspace).toEqual(run.workspace);
  });

  it('mirrors shared workspace beside unchanged shared delegation.workspace', () => {
    const { state, committed } = createFakeOwnedState();
    const delegationWorkspace = {
      ownerRunId: WORKER_ID,
      resourceId: RESOURCE_ID,
      kind: 'shared' as const,
      path: '/repo/.ai/squawk/worktrees/parent',
      hostRunId: PARENT_ID,
      baselineSha: SHA,
    };
    const run = createStoreOwnedRun(
      state,
      {},
      PARENT_ID,
      REQUEST_ID,
      { role: 'worker', parentRunId: PARENT_ID, permissions: [], workspace: delegationWorkspace },
      REQUEST_HASH,
      () => undefined,
      { kind: 'internal' },
    );
    expect(run.delegation).toEqual({
      role: 'worker',
      parentRunId: PARENT_ID,
      permissions: [],
      workspace: delegationWorkspace,
    });
    expect(run.workspace).toEqual({
      kind: 'shared',
      resourceId: RESOURCE_ID,
      path: '/repo/.ai/squawk/worktrees/parent',
      hostRunId: PARENT_ID,
      baselineSha: SHA,
    });
    expect(committed.get(WORKER_ID)?.workspace).toEqual(run.workspace);
  });
});

describe('run-decode salvage for workspace and workspaceRemoval', () => {
  it('decodes valid top-level workspace and workspaceRemoval fields', () => {
    const decoded = decodeRunRow(serializedRun({
      workspace: { kind: 'owned', resourceId: RESOURCE_ID, path: '/wt', branch: 'cez/11111111', baselineSha: SHA },
      workspaceRemoval: { mode: 'reclaim', requestedAt: '2026-12-03T12:00:00.000Z' },
    }));
    expect(decoded).toBeDefined();
    expect(decoded!.run.workspace).toEqual({
      kind: 'owned',
      resourceId: RESOURCE_ID,
      path: '/wt',
      branch: 'cez/11111111',
      baselineSha: SHA,
    });
    expect(decoded!.run.workspaceRemoval).toEqual({
      mode: 'reclaim',
      requestedAt: '2026-12-03T12:00:00.000Z',
    });
  });

  it('salvages malformed workspace and workspaceRemoval as absent without failing the row', () => {
    const malformed = decodeRunRow(serializedRun({
      workspace: { kind: 'owned', resourceId: 'bad-id', path: '' },
      workspaceRemoval: { mode: 'bogus', requestedAt: 'not-a-date' },
    }));
    expect(malformed).toBeDefined();
    expect(malformed!.run.workspace).toBeUndefined();
    expect(malformed!.run.workspaceRemoval).toBeUndefined();

    const unknownField = decodeRunRow(serializedRun({
      workspace: { kind: 'project', unexpected: true },
      workspaceRemoval: 'remove',
    }));
    expect(unknownField).toBeDefined();
    expect(unknownField!.run.workspace).toBeUndefined();
    expect(unknownField!.run.workspaceRemoval).toBeUndefined();
  });
});
