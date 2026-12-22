import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { artifactDirectory, publishArtifact } from '../task-files/artifact-kind.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { RunStore } from './store.ts';
import { artifactIndex } from './artifact-index.ts';
import { CountedLifecycle } from './counted-lifecycle.testkit.ts';
import { snapshotRun } from './lifecycle.ts';

it('rebuilds completed HTML-only history without a reports plugin and keeps published files across cache rollback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'artifact-index-'));
  const data = join(root, '.ai/squawk');
  let store = RunStore.open(data);
  try {
    const run = store.createRun({ title: 'Files', workflow: 'quick-task', task: 'Publish', steps: [] });
    for (const name of ['page.html', 'notes.txt']) {
      const source = join(root, name);
      writeFileSync(source, 'content');
      await publishArtifact(artifactDirectory(data, run.id), run.id, source, { key: 'mixed' });
    }
    setRunStatus(store, run.id, RUN_STATUS.done);
    store.close();
    const raw = new DatabaseSync(join(data, 'runs.db'));
    try {
      raw.exec(`DELETE FROM meta WHERE key LIKE 'reports-dirty:%';
        INSERT OR REPLACE INTO meta VALUES ('reports-backfill-complete', 'done')`);
    } finally { raw.close(); }
    store = RunStore.open(data);
    const index = artifactIndex(store);
    expect(artifactIndex(store)).toBe(index);
    expect((await index.list()).map(row => row.name).sort()).toEqual(['notes.txt', 'page.html']);
    store.close();
    const rollback = new DatabaseSync(join(data, 'runs.db'));
    try {
      rollback.exec(`BEGIN; DELETE FROM artifacts;
        DELETE FROM meta WHERE key IN ('reports-backfill-complete', 'artifacts-backfill-complete'); COMMIT`);
      expect(rollback.prepare('SELECT id FROM runs').all()).toEqual([{ id: run.id }]);
    } finally { rollback.close(); }
    store = RunStore.open(data);
    expect(await artifactIndex(store).list()).toHaveLength(2);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

/** An index over a real store whose lifecycle events the test sends itself. */
function observed() {
  const root = mkdtempSync(join(tmpdir(), 'artifact-index-'));
  const store = RunStore.open(join(root, '.ai/squawk'));
  onTestFinished(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const lifecycle = new CountedLifecycle();
  const index = artifactIndex({ getRun: id => store.getRun(id), claims: store.claims, persistence: store.persistence, lifecycle });
  const observer = { run: vi.fn(), deleted: vi.fn(), closed: vi.fn(), scanned: vi.fn(), changed: vi.fn() };
  index.subscribe(observer);
  const run = store.createRun({ title: 'Source', workflow: 'quick-task', task: 'Publish', steps: [] });
  return { store, lifecycle, index, observer, run };
}

it('scans a settlement at once and once: only from a live status to one that is not live', async () => {
  const { lifecycle, index, observer, run } = observed();
  lifecycle.publish('run.status-changed', { run, exit: 'patch', from: RUN_STATUS.review, to: RUN_STATUS.done });
  await index.idle();
  expect(observer.scanned).not.toHaveBeenCalled();
  lifecycle.publish('run.status-changed', { run, exit: 'patch', from: RUN_STATUS.running, to: RUN_STATUS.done });
  await index.idle();
  expect(observer.scanned).toHaveBeenCalledExactlyOnceWith(run.id);
});

it('sends the run as it stands now when an older snapshot of it arrives last, except from a conflict', () => {
  const { store, lifecycle, observer, run } = observed();
  const older = snapshotRun(store.getRun(run.id)!);
  store.updateRun(run.id, { title: 'Newer' });
  // An outer write's snapshot, delivered after the nested write that renamed the run.
  lifecycle.publish('run.updated', { run: { ...older }, before: older });
  // A conflict's payload is the other writer's record, and it counts.
  lifecycle.publish('run.updated', { run: { ...older, title: 'Theirs' }, before: older, source: 'conflict' });
  expect(observer.run.mock.calls.map(([summary]) => summary.title)).toEqual(['Newer', 'Theirs']);
});

it('unsubscribes from the lifecycle and tells its observers once when the store closes', () => {
  const { lifecycle, observer } = observed();
  expect(lifecycle.subscriptions).toBe(1);
  lifecycle.publish('store.closed', {});
  lifecycle.publish('store.closed', {});
  expect(lifecycle.subscriptions).toBe(0);
  expect(observer.closed).toHaveBeenCalledOnce();
});
