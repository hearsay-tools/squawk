import { spawnCapacityRefusal } from '../runs/task-capacity.ts';
import {
  RUN_STATUS,
} from '@open-mercato/cezar-contract/test-factories.testkit';
import {
  WAIT_KIND,
  WAIT_PHASE,
  WAIT_SOURCE,
  WAIT_VIA,
} from '@open-mercato/cezar-contract/wait-factories.testkit';
import { readHistoryText, historyPaths } from './history-file.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunStore, type RunRecord } from './store.ts';
import type { ArchiveOnMergeSnapshot } from './run-archive.ts';
import { seedRuns, blockRunWrites, readPersistedRuns } from './run-store.testkit.ts';
import { archivePullRequests } from './pull-requests.ts';
import { registerRunProcess, unregisterRunProcess } from '../core/process-usage.ts';
import { onRunWrite } from './lifecycle-listeners.testkit.ts';

const repo = 'https://github.com/o/r';
const pr = { number: 42, source: 'declared' as const };
const mergedAt = '2026-01-02T00:00:00.000Z';
const dirs: string[] = [];
const stores: RunStore[] = [];
function setup(overrides: Partial<RunRecord> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cez-autoarchive-')); dirs.push(dir);
  const run = { id: randomUUID(), title: 'task', task: 'task', workflow: 'quick-task', status: RUN_STATUS.done, createdAt: '2026-01-01T00:00:00.000Z', tokensUsed: 0, archived: false, steps: [], pullRequests: [pr], ...overrides };
  seedRuns(dir, [run]);
  const store = RunStore.open(dir, { keepLive: true }); stores.push(store);
  return { dir, store, id: run.id };
}
function observations(snapshot: ArchiveOnMergeSnapshot) {
  return snapshot.pullRequests.map(identity => ({ ...identity, mergedAt }));
}
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('authoritative archive associations', () => {
  it('requires all canonical identities and never substitutes a local same-number PR', () => {
    expect(archivePullRequests([{ pullRequests: [pr, { ...pr, url: 'https://github.com/foreign/repo/pull/42' }] }], repo)).toEqual([
      { owner: 'foreign', repo: 'repo', number: 42 }, { owner: 'o', repo: 'r', number: 42 },
    ]);
    expect(archivePullRequests([{ pullRequests: [pr] }])).toBeUndefined();
    expect(archivePullRequests([{ pullRequests: [{ ...pr, url: `${repo}/pull/43` }] }], repo)).toBeUndefined();
  });
  it('accepts only verified local legacy created links and rejects display-only evidence', () => {
    expect(archivePullRequests([{ pullRequestUrl: `${repo}/pull/42` }], repo)).toEqual([{ owner: 'o', repo: 'r', number: 42 }]);
    expect(archivePullRequests([{ pullRequestUrl: 'https://github.com/foreign/repo/pull/42' }], repo)).toBeUndefined();
    expect(archivePullRequests([{ pullRequests: [], pullRequestUrl: `${repo}/pull/42` }], repo)).toBeUndefined();
    expect(archivePullRequests([{ referencedPullRequestUrl: `${repo}/pull/42`, prNumber: 42 }], repo)).toBeUndefined();
  });
});

describe('guarded automatic archive', () => {
  it('durably commits a receipt and suppresses replays after unarchive and restart', () => {
    const { store, id, dir } = setup();
    const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
    expect(store.archive.archiveAfterMerge(snapshot, observations(snapshot), repo)).toBe(true);
    expect(readPersistedRuns(dir)[0]).toMatchObject({ archived: true, autoArchive: { reason: 'pull-requests-merged', fingerprint: snapshot.fingerprint } });
    store.archive.setArchived(id, false); store.persistence.flush();
    expect(store.getRun(id)).toMatchObject({ archived: false, manualUnarchivedAt: expect.any(String), autoArchive: { fingerprint: snapshot.fingerprint } });
    expect(store.archive.archiveOnMergeSnapshot(id, repo)).toBeUndefined();
    store.close(); stores.splice(stores.indexOf(store), 1);
    const reopened = RunStore.open(dir, { keepLive: true }); stores.push(reopened);
    expect(reopened.archive.archiveOnMergeSnapshot(id, repo)).toBeUndefined();
  });
  it('lets a manual restore during lookup win and does not archive old merges after a manual archive', () => {
    const { store, id } = setup();
    const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
    store.archive.setArchived(id, true); store.archive.setArchived(id, false);
    expect(store.archive.archiveAfterMerge(snapshot, observations(snapshot), repo)).toBe(false);
    const fresh = store.archive.archiveOnMergeSnapshot(id, repo)!;
    expect(store.archive.archiveAfterMerge(fresh, observations(fresh), repo)).toBe(false);
  });
  it.each([{ status: RUN_STATUS.waiting }, { activity: 'monitoring' }, { waits: [{ id: '22222222-2222-4222-8222-222222222222', kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
    registeredAt: '2026-12-31T23:55:00.000Z', deadline: '2027-01-01T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn', seconds: 300 }] }, { waits: [{ id: '33333333-3333-4333-8333-333333333333', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask, registeredAt: '2026-12-31T23:55:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn' }] }, { hasPendingPermission: true }, { delegation: { role: 'invalid', reason: 'bad' } }])('defers live/uncertain evidence %j', overrides => {
    const { store, id } = setup(overrides as Partial<RunRecord>);
    expect(store.archive.archiveOnMergeSnapshot(id, repo)).toBeUndefined();
  });
  it('refuses incomplete merge observations, association changes and live pins', () => {
    const { store, id } = setup(); const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
    expect(store.archive.archiveAfterMerge(snapshot, [], repo)).toBe(false);
    store.runPins.pin(id, 'active'); expect(store.archive.archiveOnMergeSnapshot(id, repo)).toBeUndefined(); store.runPins.unpin(id, 'active');
    registerRunProcess(id, process.pid);
    try { expect(store.archive.archiveOnMergeSnapshot(id, repo)).toBeDefined(); } finally { unregisterRunProcess(id); }
    store.updateRun(id, { pullRequests: [pr, { number: 43, source: 'declared' }] });
    expect(store.archive.archiveAfterMerge(snapshot, observations(snapshot), repo)).toBe(false);
  });
  it('publishes neither archive nor receipt when the durable write fails', () => {
    const { store, id, dir } = setup(); const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
    const unblock = blockRunWrites(dir);
    try { expect(() => store.archive.archiveAfterMerge(snapshot, observations(snapshot), repo)).toThrow(); }
    finally { unblock(); }
    expect(store.getRun(id)?.archived).toBe(false);
    expect(readPersistedRuns(dir)[0]).not.toHaveProperty('autoArchive');
  });
  it('allows a new set whose last merge happened after restoration', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-03T00:00:00Z'));
      const { store, id } = setup();
      store.archive.setArchived(id, true); store.archive.setArchived(id, false); store.persistence.flush();
      store.updateRun(id, { pullRequests: [pr, { number: 43, source: 'declared' }] }); store.persistence.flush();
      vi.setSystemTime(new Date('2026-01-05T00:00:00Z'));
      const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
      expect(store.archive.archiveAfterMerge(snapshot, snapshot.pullRequests.map(identity => ({ ...identity, mergedAt: identity.number === 43 ? '2026-01-04T00:00:00Z' : mergedAt })), repo)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('preserves transcript bytes through automatic compression and manual restore', async () => {
    const { store, id, dir } = setup();
    const history = '{"seq":1,"type":"note","text":"keep this history"}\n';
    writeFileSync(historyPaths(dir, id).plain, history);
    await store.archive.prepareArchiveOnMerge(id);
    const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
    expect(store.archive.archiveAfterMerge(snapshot, observations(snapshot), repo)).toBe(true);
    await store.archive.historyIdle();
    expect(existsSync(historyPaths(dir, id).compressed)).toBe(true);
    expect(readHistoryText(dir, id)).toBe(history);
    store.archive.setArchived(id, false);
    expect(existsSync(historyPaths(dir, id).plain)).toBe(true);
    expect(readHistoryText(dir, id)).toBe(history);
  });

  it('includes worker-only PRs, blocks unfinished execution, and commits the whole cascade', () => {
    const { store, id, dir } = setup({ pullRequests: undefined });
    store.updateRun(id, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const workerId = randomUUID();
    const worker = store.createOwnedRun({ title: 'worker', task: 'worker', workflow: 'quick-task', runner: 'claude', steps: [] }, id, randomUUID(), {
      role: 'worker', permissions: [], parentRunId: id, workspace: { ownerRunId: workerId, resourceId: randomUUID(), kind: 'owned-isolated', path: join(dir, 'absent-worktree'), branch: `cez/${workerId.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
    }, 'a'.repeat(64), spawnCapacityRefusal);
    store.updateRun(worker.id, { pullRequests: [pr] }); store.persistence.flush();
    expect(store.archive.archiveOnMergeSnapshot(id, repo)).toBeUndefined();
    store.move(worker.id, 'stop-worker');
    expect(store.archive.archiveOnMergeSnapshot(id, repo)).toBeUndefined();
    expect(store.getRun(id)?.archiveBlocker?.runId).toBe(worker.id);
    const proof = store.workerExecutions.readWorkerExecution(worker.id)!;
    expect(store.workerExecutions.commitWorkerExecutionComplete(worker.id, proof.generation)).toBe(true);
    store.persistence.flush();
    mkdirSync(join(dir, 'absent-worktree'));
    mkdirSync(join(dir, 'root-worktree'));
    store.updateRun(id, { worktreePath: join(dir, 'root-worktree') }); store.persistence.flush();
    const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
    expect(snapshot?.pullRequests).toEqual([{ owner: 'o', repo: 'r', number: 42 }]);
    store.archive.archiveMergeBlocker(snapshot, snapshot.pullRequests[0]!, repo);
    expect(store.getRun(id)?.archiveBlocker).toMatchObject({ runId: worker.id, pullRequestUrl: `${repo}/pull/42` });
    const seen: boolean[][] = [];
    onRunWrite(store.lifecycle, () => seen.push([store.getRun(id)!.archived, store.getRun(worker.id)!.archived]));
    expect(store.archive.archiveAfterMerge(snapshot, observations(snapshot), repo)).toBe(true);
    expect(seen.every(pair => pair.every(Boolean))).toBe(true);
    expect(readPersistedRuns(dir).every(run => run.archived)).toBe(true);
  });

  it('links a PR on another host by its stored URL and keys it with its host (hearsay-tools/squawk#4472)', () => {
    const url = 'https://git.example.com/o/r/pulls/7';
    const { store, id } = setup({ pullRequests: [{ number: 7, url, source: 'created' }] });
    const snapshot = store.archive.archiveOnMergeSnapshot(id, 'https://git.example.com/o/r')!;
    expect(snapshot.pullRequests).toEqual([{ host: 'git.example.com', owner: 'o', repo: 'r', number: 7 }]);
    store.archive.archiveMergeBlocker(snapshot, snapshot.pullRequests[0]!, 'https://git.example.com/o/r');
    expect(store.getRun(id)?.archiveBlocker).toEqual({ runId: id, pullRequestUrl: url,
      message: 'PR git.example.com/o/r#7 is not confirmed merged. Check the PR association or archive manually.' });
    expect(store.archive.archiveAfterMerge(snapshot, [{ owner: 'o', repo: 'r', number: 7, mergedAt }], 'https://git.example.com/o/r')).toBe(false);
    expect(store.archive.archiveAfterMerge(snapshot, observations(snapshot), 'https://git.example.com/o/r')).toBe(true);
  });

  it('enumerates eligible roots in bounded pages', () => {
    const { store, id } = setup();
    expect(store.archive.listArchiveOnMergeCandidates(0, 1)).toEqual([{ id, seq: expect.any(Number) }]);
    const page = store.archive.listArchiveOnMergeCandidates(0, 1);
    expect(store.archive.listArchiveOnMergeCandidates(page[0]!.seq, 1)).toEqual([]);
  });

  it('declines when another store adds a PR between validation and the archive write (hearsay-tools/squawk#4085)', () => {
    const { store, id, dir } = setup();
    const other = RunStore.open(dir, { keepLive: true }); stores.push(other);
    const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
    const secondPr = { number: 43, source: 'declared' as const };
    let mutated = false;
    const archived = store.archive.archiveAfterMerge(snapshot, observations(snapshot), repo, () => {
      if (!mutated) {
        mutated = true;
        other.updateRun(id, { pullRequests: [pr, secondPr] });
        other.persistence.flush();
      }
      return false;
    });
    expect(archived).toBe(false);
    expect(store.getRun(id)).toMatchObject({ archived: false, pullRequests: [pr, secondPr] });
    expect(readPersistedRuns(dir)[0]).toMatchObject({ archived: false, pullRequests: [pr, secondPr] });
    expect(readPersistedRuns(dir)[0]).not.toHaveProperty('autoArchive');
  });

  it('declines when a worker PR set changes between validation and the archive write (hearsay-tools/squawk#4085)', () => {
    const { store, id, dir } = setup();
    store.updateRun(id, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const workerId = randomUUID();
    const worker = store.createOwnedRun({ title: 'worker', task: 'worker', workflow: 'quick-task', runner: 'claude', steps: [] }, id, randomUUID(), {
      role: 'worker', permissions: [], parentRunId: id, workspace: { ownerRunId: workerId, resourceId: randomUUID(), kind: 'owned-isolated', path: join(dir, 'absent-worktree'), branch: `cez/${workerId.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
    }, 'a'.repeat(64), spawnCapacityRefusal);
    store.move(worker.id, 'stop-worker');
    const proof = store.workerExecutions.readWorkerExecution(worker.id)!;
    expect(store.workerExecutions.commitWorkerExecutionComplete(worker.id, proof.generation)).toBe(true);
    store.persistence.flush();
    const other = RunStore.open(dir, { keepLive: true }); stores.push(other);
    const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
    const workerPr = { number: 43, source: 'declared' as const };
    const archived = store.archive.archiveAfterMerge(snapshot, observations(snapshot), repo, (memberId) => {
      if (memberId === worker.id) {
        other.updateRun(worker.id, { pullRequests: [workerPr] });
        other.persistence.flush();
      }
      return false;
    });
    expect(archived).toBe(false);
    const persisted = new Map(readPersistedRuns(dir).map((run: RunRecord) => [run.id, run]));
    expect(persisted.get(id)).toMatchObject({ archived: false });
    expect(persisted.get(id)).not.toHaveProperty('autoArchive');
    expect(persisted.get(worker.id)).toMatchObject({ archived: false, pullRequests: [workerPr] });
  });
});

it('manual archive overrides pending input while automatic archive exposes the blocking task', () => {
  const { store, id } = setup({ hasPendingPermission: true });
  expect(store.archive.archiveOnMergeSnapshot(id, repo)).toBeUndefined();
  expect(store.getRun(id)?.archiveBlocker).toMatchObject({ runId: id, message: expect.stringContaining('permission') });
  store.archive.setArchived(id, true);
  expect(store.getRun(id)).toMatchObject({ archived: true });
  expect(store.getRun(id)?.archiveBlocker).toBeUndefined();
});
it('automatic and manual archive retain registered processes and worktrees', () => {
  const { store, id, dir } = setup({ worktreePath: '/retained/task/worktree' });
  registerRunProcess(id, process.pid);
  try {
    const snapshot = store.archive.archiveOnMergeSnapshot(id, repo)!;
    expect(store.archive.archiveAfterMerge(snapshot, observations(snapshot), repo)).toBe(true);
    expect(readPersistedRuns(dir)[0]).toMatchObject({ archived: true, worktreePath: '/retained/task/worktree' });
    store.archive.setArchived(id, false); store.archive.setArchived(id, true);
    expect(store.getRun(id)?.worktreePath).toBe('/retained/task/worktree');
  } finally { unregisterRunProcess(id); }
});
