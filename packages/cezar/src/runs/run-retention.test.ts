import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processStartToken } from '../core/process-stat.ts';
import { sealTestRunSlots } from './removal-slots.testkit.ts';
import { readPersistedRuns, seedRuns } from './run-store.testkit.ts';
import { RunStore, type RunRecord } from './store.ts';

sealTestRunSlots();

function settledFamily(rootId: string, workerId: string): RunRecord[] {
  return [
    {
      id: rootId,
      title: 'settled root',
      workflow: 'quick-task',
      task: 'root task',
      status: RUN_STATUS.done,
      createdAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:05:00.000Z',
      tokensUsed: 0,
      archived: false,
      steps: [],
      delegation: { role: 'root', permissions: ['spawn'], receipts: [] },
    },
    {
      id: workerId,
      title: 'settled worker',
      workflow: 'quick-task',
      task: 'worker task',
      status: RUN_STATUS.done,
      createdAt: '2026-01-02T00:00:00.000Z',
      finishedAt: '2026-01-02T00:05:00.000Z',
      tokensUsed: 0,
      archived: false,
      steps: [],
      delegation: {
        role: 'worker',
        parentRunId: rootId,
        permissions: [],
        workspace: {
          ownerRunId: workerId,
          resourceId: randomUUID(),
          kind: 'owned-isolated',
          path: '/tmp/worker',
          branch: 'worker',
          baselineSha: 'a'.repeat(40),
        },
      },
    },
  ];
}

function fillerRuns(count: number): RunRecord[] {
  return Array.from({ length: count }, () => ({
    id: randomUUID(),
    title: 'recent',
    workflow: 'quick-task',
    task: 'recent task',
    status: RUN_STATUS.done,
    createdAt: '2026-02-01T00:00:00.000Z',
    finishedAt: '2026-02-01T00:05:00.000Z',
    tokensUsed: 0,
    archived: false,
    steps: [],
  }));
}

describe('RunRetentionTopic.archiveSettledFamily publish re-entrancy (hearsay-tools/squawk#4078)', () => {
  let dataDir: string;
  const stores: RunStore[] = [];

  const open = () => {
    const store = RunStore.open(dataDir);
    stores.push(store);
    return store;
  };
  const persisted = (id: string) => readPersistedRuns(dataDir).find((run: RunRecord) => run.id === id) as RunRecord | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-03-01T00:00:00.000Z') });
    dataDir = mkdtempSync(join(tmpdir(), 'cez-run-retention-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const store of stores.splice(0)) store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('archives workers even when a lifecycle subscriber flushes during the root archive publish', () => {
    const rootId = randomUUID();
    const workerId = randomUUID();
    seedRuns(dataDir, [...settledFamily(rootId, workerId), ...fillerRuns(300)]);
    const store = open();
    store.lifecycle.subscribe({
      'run.updated': ({ run }) => {
        if (run.id === rootId && run.archived) store.persistence.flush();
      },
    });

    store.createRun({ title: 'trigger retention', workflow: 'quick-task', task: 'task', steps: [] });
    store.persistence.flush();

    expect(store.getRun(rootId)?.archived).toBe(true);
    expect(store.getRun(workerId)?.archived).toBe(true);
    expect(persisted(rootId)?.archived).toBe(true);
    expect(persisted(workerId)?.archived).toBe(true);
  });

  it('archives each worker from its current record after a flush during root publish', () => {
    const rootId = randomUUID();
    const workerId = randomUUID();
    seedRuns(dataDir, [...settledFamily(rootId, workerId), ...fillerRuns(300)]);
    const store = open();
    const other = open();
    store.lifecycle.subscribe({
      'run.updated': ({ run }) => {
        if (run.id === rootId && run.archived) {
          store.persistence.flush();
          other.updateRun(workerId, { title: 'updated after root publish' });
          other.persistence.flush();
        }
      },
    });

    store.createRun({ title: 'trigger retention', workflow: 'quick-task', task: 'task', steps: [] });
    store.persistence.flush();

    expect(persisted(rootId)?.archived).toBe(true);
    expect(persisted(workerId)).toMatchObject({ archived: true, title: 'updated after root publish' });
  });

  it('skips archiving a worker pinned by another store after a flush during root publish', () => {
    const rootId = randomUUID();
    const workerId = randomUUID();
    seedRuns(dataDir, [...settledFamily(rootId, workerId), ...fillerRuns(300)]);
    const store = open();
    const other = open();
    store.lifecycle.subscribe({
      'run.updated': ({ run }) => {
        if (run.id === rootId && run.archived) {
          store.persistence.flush();
          other.readFlags.setPinned(workerId, true);
          other.persistence.flush();
        }
      },
    });

    store.createRun({ title: 'trigger retention', workflow: 'quick-task', task: 'task', steps: [] });
    store.persistence.flush();

    expect(persisted(rootId)?.archived).toBe(true);
    expect(persisted(workerId)).toMatchObject({ archived: false, pinned: true });
  });
});

describe('RunRetentionTopic non-worker sidecar rules (E4 Decision 4)', () => {
  let dataDir: string;
  let store: RunStore;

  const sidecarPath = (id: string, kind: 'identity' | 'execution' | 'processes' | 'scope') =>
    join(dataDir, 'runs', `${id}.${kind}.json`);

  const writeSidecar = (id: string, kind: 'identity' | 'execution' | 'processes' | 'scope', value: unknown, mode = 0o600) => {
    mkdirSync(join(dataDir, 'runs'), { recursive: true });
    const path = sidecarPath(id, kind);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), { mode });
    chmodSync(path, mode);
    return path;
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cez-run-retention-sidecars-'));
    store = RunStore.open(dataDir);
  });

  afterEach(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('refuses deletion when a non-worker (plain or root) has an orphan .identity.json', () => {
    const plain = store.createRun({ title: 'plain', workflow: 'quick-task', task: 'work', steps: [] });
    writeSidecar(plain.id, 'identity', { kind: 'internal' });
    expect(store.retention.canDeleteRun(plain.id)).toBe(false);
    expect(store.retention.deleteRun(plain.id)).toBe(false);
    expect(store.getRun(plain.id)).toBeDefined();

    const root = store.createRun({ title: 'root', workflow: 'quick-task', task: 'root work', steps: [] });
    store.commitDelegation([{ id: root.id, delegation: { role: 'root', permissions: ['spawn'], receipts: [] } }]);
    writeSidecar(root.id, 'identity', { kind: 'internal' });
    expect(store.retention.canDeleteRun(root.id)).toBe(false);
    expect(store.retention.deleteRun(root.id)).toBe(false);
    expect(store.getRun(root.id)).toBeDefined();
  });

  it('refuses plain-task deletion while .execution.json is non-complete, unreadable, or wrongly permissioned', () => {
    const run = store.createRun({ title: 'plain', workflow: 'quick-task', task: 'work', steps: [] });
    const generation = randomUUID();

    writeSidecar(run.id, 'execution', { generation, phase: 'starting' });
    expect(store.retention.canDeleteRun(run.id)).toBe(false);
    expect(store.retention.deleteRun(run.id)).toBe(false);

    writeSidecar(run.id, 'execution', { generation, phase: 'queued' });
    expect(store.retention.canDeleteRun(run.id)).toBe(false);
    expect(store.retention.deleteRun(run.id)).toBe(false);

    writeSidecar(run.id, 'execution', '{corrupt');
    expect(store.retention.canDeleteRun(run.id)).toBe(false);
    expect(store.retention.deleteRun(run.id)).toBe(false);

    writeSidecar(run.id, 'execution', { generation, phase: 'complete' }, 0o644);
    expect(store.retention.canDeleteRun(run.id)).toBe(false);
    expect(store.retention.deleteRun(run.id)).toBe(false);
  });

  it('refuses plain-task deletion when scope is non-empty/unreadable or .processes.json is live/unreadable', () => {
    const run = store.createRun({ title: 'plain', workflow: 'quick-task', task: 'work', steps: [] });
    const generation = randomUUID();
    const token = processStartToken(process.pid);
    writeSidecar(run.id, 'execution', { generation, phase: 'complete' });

    // Non-empty scope (current process recorded without pgid so startToken check matches on all POSIX hosts)
    if (token !== undefined) {
      writeSidecar(run.id, 'scope', { workerId: run.id, cgroups: [], jobs: [], groups: [{ pid: process.pid, startToken: token }] });
      expect(store.retention.canDeleteRun(run.id)).toBe(false);
      expect(store.retention.deleteRun(run.id)).toBe(false);
    }

    // Unreadable scope
    writeSidecar(run.id, 'scope', '{corrupt');
    expect(store.retention.canDeleteRun(run.id)).toBe(false);
    expect(store.retention.deleteRun(run.id)).toBe(false);

    // Empty scope, but unreadable / mismatched .processes.json
    writeSidecar(run.id, 'scope', { workerId: run.id, cgroups: [], jobs: [], groups: [] });
    writeSidecar(run.id, 'processes', '{corrupt');
    expect(store.retention.canDeleteRun(run.id)).toBe(false);
    expect(store.retention.deleteRun(run.id)).toBe(false);

    writeSidecar(run.id, 'processes', {
      generation: randomUUID(),
      controller: { pid: process.pid, ...(token === undefined ? {} : { startToken: token }) },
      processes: [],
    });
    expect(store.retention.canDeleteRun(run.id)).toBe(false);

    // Live recorded process in .processes.json
    if (token !== undefined) {
      writeSidecar(run.id, 'processes', {
        generation,
        controller: { pid: process.pid, startToken: token },
        processes: [{ pid: process.pid, startToken: token }],
      });
      expect(store.retention.canDeleteRun(run.id)).toBe(false);
      expect(store.retention.deleteRun(run.id)).toBe(false);
    }
  });

  it('allows plain-task deletion with complete .execution.json, safe .processes.json, and empty scope, and deletes all three sidecars on flush', () => {
    const run = store.createRun({ title: 'plain', workflow: 'quick-task', task: 'work', steps: [] });
    const generation = randomUUID();
    const token = processStartToken(process.pid);
    writeSidecar(run.id, 'execution', { generation, phase: 'complete' });
    writeSidecar(run.id, 'processes', {
      generation,
      controller: { pid: process.pid, ...(token === undefined ? {} : { startToken: token }) },
      processes: [],
    });
    writeSidecar(run.id, 'scope', { workerId: run.id, cgroups: [], jobs: [], groups: [] });

    expect(store.retention.canDeleteRun(run.id)).toBe(true);
    expect(store.retention.deleteRun(run.id)).toBe(true);
    store.persistence.flush();

    expect(store.getRun(run.id)).toBeUndefined();
    expect(existsSync(sidecarPath(run.id, 'execution'))).toBe(false);
    expect(existsSync(sidecarPath(run.id, 'processes'))).toBe(false);
    expect(existsSync(sidecarPath(run.id, 'scope'))).toBe(false);
  });

  it('deletes the notes folder and the retired handoff file of a run, and no other run\'s (hearsay-tools/squawk#5693)', () => {
    const create = () => store.createRun({ title: 'plain', workflow: 'quick-task', task: 'work', steps: [] }).id;
    const [gone, kept] = [create(), create()];
    const filesOf = (id: string) => [join(dataDir, 'runs', `${id}-notes`), join(dataDir, 'runs', `${id}.handoff.md`)];
    for (const id of [gone, kept]) {
      const [folder, file] = filesOf(id) as [string, string];
      mkdirSync(join(folder, 'nested'), { recursive: true });
      writeFileSync(join(folder, 'nested', 'plan.md'), 'plan');
      writeFileSync(file, 'notes');
    }
    expect(store.retention.deleteRun(gone)).toBe(true);
    store.persistence.flush();
    expect(filesOf(gone).map(path => existsSync(path))).toEqual([false, false]);
    expect(filesOf(kept).map(path => existsSync(path))).toEqual([true, true]);
  });

  it('refuses deletion when .execution.json is absent and .processes.json exists or is unreadable, but allows clean legacy runs', () => {
    const run = store.createRun({ title: 'plain', workflow: 'quick-task', task: 'work', steps: [] });
    const token = processStartToken(process.pid);
    expect(store.retention.canDeleteRun(run.id)).toBe(true);
    writeSidecar(run.id, 'scope', '{corrupt');
    expect(store.retention.canDeleteRun(run.id)).toBe(false);

    writeSidecar(run.id, 'scope', { workerId: run.id, cgroups: [], jobs: [], groups: [] });
    writeSidecar(run.id, 'processes', '{corrupt');
    expect(store.retention.canDeleteRun(run.id)).toBe(false);
    expect(store.retention.canDeleteRun(run.id, 'worktree')).toBe(false);

    writeSidecar(run.id, 'processes', {
      generation: randomUUID(),
      controller: { pid: process.pid, ...(token === undefined ? {} : { startToken: token }) },
      processes: token === undefined ? [] : [{ pid: process.pid, startToken: token }],
    });
    expect(store.retention.canDeleteRun(run.id)).toBe(false);
    expect(store.retention.deleteRun(run.id)).toBe(false);

    rmSync(sidecarPath(run.id, 'processes'), { force: true });
    expect(store.retention.canDeleteRun(run.id)).toBe(true);
    expect(store.retention.deleteRun(run.id)).toBe(true);
    store.persistence.flush();

    expect(existsSync(sidecarPath(run.id, 'scope'))).toBe(false);
  });

  it('checks and deletes .execution.json, .processes.json, and .scope.json in deleteDelegatedRun for role === root', () => {
    const root = store.createRun({ title: 'root', workflow: 'quick-task', task: 'root work', steps: [] });
    store.commitDelegation([{ id: root.id, delegation: { role: 'root', permissions: ['spawn'], receipts: [] } }]);
    const generation = randomUUID();
    const token = processStartToken(process.pid);

    writeSidecar(root.id, 'execution', { generation, phase: 'starting' });
    expect(store.retention.canDeleteRun(root.id)).toBe(false);
    expect(store.retention.deleteRun(root.id)).toBe(false);

    writeSidecar(root.id, 'execution', { generation, phase: 'complete' });
    writeSidecar(root.id, 'processes', {
      generation,
      controller: { pid: process.pid, ...(token === undefined ? {} : { startToken: token }) },
      processes: [],
    });
    writeSidecar(root.id, 'scope', { workerId: root.id, cgroups: [], jobs: [], groups: [] });

    expect(store.retention.canDeleteRun(root.id)).toBe(true);
    expect(store.retention.deleteRun(root.id)).toBe(true);

    expect(store.getRun(root.id)).toBeUndefined();
    expect(existsSync(sidecarPath(root.id, 'execution'))).toBe(false);
    expect(existsSync(sidecarPath(root.id, 'processes'))).toBe(false);
    expect(existsSync(sidecarPath(root.id, 'scope'))).toBe(false);
  });

  it('deletes legacy non-UUID plain runs without failing UUID sidecar checks', () => {
    store.close();
    seedRuns(dataDir, [{
      id: 'legacy-plain',
      title: 'legacy',
      workflow: 'quick-task',
      task: 'legacy task',
      status: RUN_STATUS.done,
      createdAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: [],
    }]);
    store = RunStore.open(dataDir);

    expect(store.retention.canDeleteRun('legacy-plain')).toBe(true);
    expect(store.retention.deleteRun('legacy-plain')).toBe(true);
    store.persistence.flush();
    expect(store.getRun('legacy-plain')).toBeUndefined();
  });
});
