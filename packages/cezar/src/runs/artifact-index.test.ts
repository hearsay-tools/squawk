import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { artifactDirectory, publishArtifact } from '../task-files/artifact-kind.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { RunStore } from './store.ts';
import { artifactIndex } from './artifact-index.ts';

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
