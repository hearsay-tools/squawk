import * as fs from 'node:fs/promises';
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>() }));
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { artifactDirectory, publishArtifact, readArtifact } from '../task-files/artifact-kind.ts';
import { spawnCapacityRefusal } from './task-capacity.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { RunStoreOpenError } from './store-open-error.ts';
import { RunStore } from './store.ts';
import { artifactIndex, type ArtifactVersionGroup } from './artifact-index.ts';
import { ARTIFACTS_BACKFILL_KEY } from './artifact-rows.ts';
// Its runs are deleted, reclaimed or archived, or start worker executions: the shipped removal slots.
import '../built-in-run-slots.testkit.ts';

/**
 * The core cases of the shared artifact index (ADR 0080): SQLite backfill, settlement and live
 * reconciliation, retry markers, content checks and version groups, read through `artifactIndex`
 * with no plugin loaded. `server/reports-api.test.ts` drives the same cases through Reports routes.
 */
const HTML = ['.htm', '.html'];

describe('the shared artifact index', () => {
  let root: string, dataDir: string, store: RunStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'artifact-index-api-'));
    dataDir = join(root, '.ai/squawk');
    store = RunStore.open(dataDir);
  });
  afterEach(() => { vi.restoreAllMocks(); store.close(); rmSync(root, { recursive: true, force: true }); });

  const task = (title = 'Source task') => store.createRun({ title, workflow: 'quick-task', task: 'Searchable source prompt', steps: [] });
  const publish = async (id: string, name = 'analysis.html', title = 'Quarterly results') => {
    const source = join(root, name); writeFileSync(source, `<title>${title}</title><p>report</p>`);
    return publishArtifact(artifactDirectory(dataDir, id), id, source);
  };
  const settle = (id: string) => { setRunStatus(store, id, RUN_STATUS.done); store.persistence.flush(); };
  const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  /** What a reader of the index lists: backfill, reconcile, then each HTML group whose newest present version survives. */
  async function visible(runId?: string): Promise<ArtifactVersionGroup[]> {
    const index = artifactIndex(store);
    await index.backfill();
    await index.reconcile();
    for (;;) {
      const rows: ArtifactVersionGroup[] = [];
      let promoted = false;
      for (const row of [...index.groups(HTML, runId)]) {
        const alive = await index.present(row);
        if (alive === false && row.versionCount > 1) { promoted = true; break; }
        if (alive !== false) rows.push(row);
      }
      if (!promoted) return rows;
    }
  }
  const ids = async (runId?: string) => (await visible(runId)).map(row => row.id);
  function meta(key: string, write = false): unknown {
    const raw = new DatabaseSync(join(dataDir, 'runs.db'), { readOnly: !write });
    try { return raw.prepare('SELECT value FROM meta WHERE key = ?').get(key); }
    finally { raw.close(); }
  }
  function sql<T>(work: (raw: DatabaseSync) => T, readOnly = false): T {
    const raw = new DatabaseSync(join(dataDir, 'runs.db'), { readOnly });
    try { return work(raw); } finally { raw.close(); }
  }
  const cachedIds = (runId: string) => sql(raw => raw.prepare('SELECT id FROM artifacts WHERE run_id = ?').all(runId).map(row => row.id), true);
  const dirty = (runId: string) => meta(`reports-dirty:${runId}`);

  it('backfills HTML from archived and terminal tasks, records completion, and keeps files after worktree removal', async () => {
    const run = task();
    const artifact = await publish(run.id);
    await publish(run.id, 'notes.txt');
    setRunStatus(store, run.id, RUN_STATUS.done, { archived: true, worktreeReclaimedAt: new Date().toISOString() });
    expect(await visible()).toEqual([expect.objectContaining({ id: artifact.id, title: 'Quarterly results', summary: expect.objectContaining({ title: 'Source task', status: RUN_STATUS.done }) })]);
    expect((await artifactIndex(store).list()).map(row => row.name).sort()).toEqual(['analysis.html', 'notes.txt']);
    expect(meta(ARTIFACTS_BACKFILL_KEY)).toBeTruthy();
  });

  it('rebuilds cache rows after removing the backfill marker, without losing snapshots or task history', async () => {
    const run = task(); const artifact = await publish(run.id); await visible();
    store.close();
    sql(raw => { raw.prepare('DELETE FROM meta WHERE key = ?').run(ARTIFACTS_BACKFILL_KEY); raw.exec('DELETE FROM artifacts'); });
    store = RunStore.open(dataDir);
    expect(await ids()).toEqual([artifact.id]);
  });

  it('indexes publications made by live tasks on committed settlement without a read', async () => {
    const run = task();
    await visible();
    const first = await publish(run.id);
    expect(await ids()).toContain(first.id);
    const second = await publish(run.id, 'second.htm');
    settle(run.id);
    // The status write queued the settlement refresh on the index's serial queue; wait for that queue only.
    await artifactIndex(store).idle();
    expect(cachedIds(run.id)).toContain(second.id);
  });

  it('reconciles a run that was live in another process and settled between reads', async () => {
    await visible();
    const writer = RunStore.open(dataDir, { keepLive: true });
    let artifactId: string;
    try {
      const run = writer.createRun({ title: 'Between reads', task: 'Publish', workflow: 'quick-task', steps: [] });
      writer.persistence.flush();
      artifactId = (await publish(run.id)).id;
      setRunStatus(writer, run.id, RUN_STATUS.done);
      writer.persistence.flush();
    } finally { writer.close(); }
    expect(await ids()).toContain(artifactId);
  });

  it('indexes only the settling task and ignores archive events from finished tasks', async () => {
    const settled = task('Settling'), active = task('Still running');
    await visible();
    const a = await publish(settled.id), b = await publish(active.id);
    settle(settled.id);
    await artifactIndex(store).reconcile(false);
    expect(sql(raw => raw.prepare('SELECT id FROM artifacts').all().map(row => row.id), true)).toEqual([a.id]);
    store.updateRun(settled.id, { archived: true }); store.persistence.flush();
    await artifactIndex(store).reconcile(false);
    expect(cachedIds(active.id)).not.toContain(b.id);
  });

  it('reads group summaries without full-record reads and drops a row whose content went missing', async () => {
    const run = task();
    for (const name of ['first.html', 'second.html', 'third.html']) await publish(run.id, name);
    settle(run.id);
    const [missing] = await visible();
    rmSync(join(artifactDirectory(dataDir, run.id), missing!.id, 'content'));
    const getRun = vi.spyOn(store, 'getRun');
    quiet();
    const rows = await visible();
    expect(rows.map(row => row.id)).not.toContain(missing!.id);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.summary?.title === 'Source task')).toBe(true);
    expect(getRun).not.toHaveBeenCalled();
  });

  it('yields an unreadable summary as undefined without losing its cached snapshot, then reads it after repair', async () => {
    const broken = task('Broken'), good = task('Readable');
    const cached = await publish(broken.id, 'broken.html');
    const artifact = await publish(good.id, 'good.html');
    for (const run of [broken, good]) settle(run.id);
    await visible();
    const summary = sql(raw => raw.prepare('SELECT summary FROM runs WHERE id = ?').get(broken.id)!.summary);
    sql(raw => raw.prepare('UPDATE runs SET summary = ? WHERE id = ?').run('{broken', broken.id));
    const rows = await visible();
    expect(rows.find(row => row.id === cached.id)?.summary).toBeUndefined();
    expect(rows.find(row => row.id === artifact.id)?.summary).toEqual(expect.objectContaining({ title: 'Readable' }));
    expect(cachedIds(broken.id)).toEqual([cached.id]);
    sql(raw => raw.prepare('UPDATE runs SET summary = ? WHERE id = ?').run(summary!, broken.id));
    const open = vi.spyOn(fs, 'open');
    expect((await visible()).find(row => row.id === cached.id)?.summary).toEqual(expect.objectContaining({ title: 'Broken' }));
    // Content checks read directories; no metadata rescan was needed.
    expect(open.mock.calls.filter(([path]) => String(path).endsWith('/metadata.json'))).toHaveLength(0);
  });

  it('preserves cached rows and retries a directory redirected to an empty target', async () => {
    const run = task(); const artifact = await publish(run.id);
    await visible();
    const directory = artifactDirectory(dataDir, run.id), saved = directory + '-saved';
    const empty = join(root, 'empty'); mkdirSync(empty);
    renameSync(directory, saved); symlinkSync(empty, directory, 'dir');
    quiet();
    settle(run.id);
    await artifactIndex(store).refresh(run.id);
    sql(raw => raw.prepare('DELETE FROM meta WHERE key = ?').run(ARTIFACTS_BACKFILL_KEY));
    expect(await ids()).toEqual([artifact.id]);
    expect(await readArtifact(artifactDirectory(dataDir, run.id), run.id, artifact.id)).toBeNull();
    expect(cachedIds(run.id)).toEqual([artifact.id]);
    expect(meta(ARTIFACTS_BACKFILL_KEY)).toBeUndefined();
    expect(dirty(run.id)).toBeTruthy();
    rmSync(directory); writeFileSync(directory, 'not a directory');
    await artifactIndex(store).backfill();
    expect(meta(ARTIFACTS_BACKFILL_KEY)).toBeUndefined();
    expect(await ids()).toEqual([artifact.id]);
    rmSync(directory); renameSync(saved, directory);
    expect(await ids()).toEqual([artifact.id]);
    expect(dirty(run.id)).toBeUndefined();
  });

  it('keeps redirected cached metadata reachable while refusing same-sized outside content', async () => {
    const run = task(); const artifact = await publish(run.id);
    settle(run.id); await visible();
    const directory = join(dataDir, 'runs'), saved = directory + '-saved', outside = join(root, 'outside');
    cpSync(directory, outside, { recursive: true });
    renameSync(directory, saved); symlinkSync(outside, directory, 'dir');
    quiet();
    expect(await ids()).toEqual([artifact.id]);
    expect(await artifactIndex(store).present((await visible())[0]!)).toBeNull();
    expect(await readArtifact(artifactDirectory(dataDir, run.id), run.id, artifact.id)).toBeNull();
    expect(cachedIds(run.id)).toEqual([artifact.id]);
    expect(dirty(run.id)).toBeTruthy();
    rmSync(directory); renameSync(saved, directory);
    expect(await ids()).toEqual([artifact.id]);
  });

  it('keeps cached rows and a durable retry marker after metadata I/O failure, then indexes a recovered publication', async () => {
    const run = task(); const cached = await publish(run.id);
    settle(run.id); await visible();
    const recovered = await publish(run.id, 'recovered.html');
    const actualOpen = fs.open;
    const fault = vi.spyOn(fs, 'open').mockImplementation((...args) => {
      if (String(args[0]).endsWith('/metadata.json')) return Promise.reject(Object.assign(new Error('temporarily unreadable'), { code: 'EIO' }));
      return actualOpen(...args);
    });
    quiet();
    await artifactIndex(store).refresh(run.id);
    expect(cachedIds(run.id)).toEqual([cached.id]);
    expect(dirty(run.id)).toBeTruthy();
    expect(await ids()).toEqual([cached.id]);
    expect((await visible(run.id)).map(row => row.id)).toEqual([cached.id]);
    fault.mockRestore();
    expect(new Set(await ids())).toEqual(new Set([cached.id, recovered.id]));
    expect(dirty(run.id)).toBeUndefined();
  });

  it('leaves backfill incomplete after an indeterminate scan and retries after restart', async () => {
    const run = task(); const artifact = await publish(run.id);
    settle(run.id);
    const actualOpen = fs.open;
    const fault = vi.spyOn(fs, 'open').mockImplementation((...args) => {
      if (String(args[0]).endsWith('/metadata.json')) return Promise.reject(Object.assign(new Error('temporarily unreadable'), { code: 'EACCES' }));
      return actualOpen(...args);
    });
    quiet();
    await artifactIndex(store).backfill();
    expect(meta(ARTIFACTS_BACKFILL_KEY)).toBeUndefined();
    fault.mockRestore(); store.close(); store = RunStore.open(dataDir);
    expect(await ids()).toEqual([artifact.id]);
    expect(meta(ARTIFACTS_BACKFILL_KEY)).toBeTruthy();
  });

  it('keeps a row when its directory or content check is indeterminate and retries later', async () => {
    const run = task(); const artifact = await publish(run.id);
    settle(run.id); await visible();
    const directoryFault = vi.spyOn(fs, 'opendir').mockRejectedValue(Object.assign(new Error('busy directory'), { code: 'EACCES' }));
    quiet();
    await artifactIndex(store).refresh(run.id);
    expect(await ids()).toEqual([artifact.id]);
    directoryFault.mockRestore(); await visible();
    const actualStat = fs.lstat;
    const contentFault = vi.spyOn(fs, 'lstat').mockImplementation((...args) => {
      if (String(args[0]).endsWith('/content')) return Promise.reject(Object.assign(new Error('busy content'), { code: 'EIO' }));
      return actualStat(...args);
    });
    const [row] = [...artifactIndex(store).groups(HTML)];
    expect(await artifactIndex(store).present(row!)).toBeNull();
    expect(dirty(run.id)).toBeTruthy();
    contentFault.mockRestore();
    expect(await ids()).toEqual([artifact.id]);
  });

  it.each(['bad metadata', 'foreign metadata', 'size mismatch'])('drops a known-invalid snapshot: %s', async kind => {
    const run = task(); const artifact = await publish(run.id); await visible();
    const directory = join(artifactDirectory(dataDir, run.id), artifact.id);
    const metadata = join(directory, 'metadata.json');
    if (kind === 'bad metadata') writeFileSync(metadata, '{broken');
    else if (kind === 'foreign metadata') writeFileSync(metadata, JSON.stringify({ ...JSON.parse(readFileSync(metadata, 'utf8')), runId: randomUUID() }));
    else writeFileSync(join(directory, 'content'), 'changed size');
    quiet();
    expect(await visible()).toEqual([]);
    expect(cachedIds(run.id)).toEqual([]);
  });

  it('never indexes the artifact directories of another project store', async () => {
    const foreign = RunStore.open(join(root, 'other'));
    try {
      const run = foreign.createRun({ title: 'Foreign', task: 'secret', workflow: 'quick-task', steps: [] });
      await publish(run.id);
      expect(await visible()).toEqual([]);
      expect(await artifactIndex(store).list()).toEqual([]);
    } finally { foreign.close(); }
  });

  it('reports missing content and drops its cache row instead of listing it', async () => {
    const run = task(); const artifact = await publish(run.id);
    await visible(); settle(run.id);
    await artifactIndex(store).reconcile();
    rmSync(join(artifactDirectory(dataDir, run.id), artifact.id, 'content'));
    const warning = quiet();
    expect(await visible()).toEqual([]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(`Artifact missing or deleted: ${run.id}/${artifact.id}`));
    expect(cachedIds(run.id)).toEqual([]);
  });

  it('removes cache rows atomically with history deletion and cannot restore them during reconciliation', async () => {
    const run = task(); await publish(run.id); await visible();
    settle(run.id);
    await artifactIndex(store).reconcile();
    expect(store.retention.deleteRun(run.id)).toBe(true); store.persistence.flush();
    expect(sql(raw => raw.prepare('SELECT id FROM runs WHERE id = ?').get(run.id), true)).toBeUndefined();
    expect(cachedIds(run.id)).toEqual([]);
    expect(await visible()).toEqual([]);
  });

  it('indexes owned workers under the worker task', async () => {
    const parent = task('Parent');
    store.updateRun(parent.id, { delegation: { role: 'root', permissions: ['spawn', 'wait'], receipts: [] } });
    const id = randomUUID();
    const worker = store.createOwnedRun({ title: 'Worker report', task: 'Analyze', workflow: 'quick-task', steps: [] }, parent.id, randomUUID(), {
      role: 'worker', parentRunId: parent.id, permissions: [],
      workspace: { ownerRunId: id, resourceId: randomUUID(), kind: 'owned-isolated', path: join(root, 'worker'), branch: `cez/${id.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
    }, 'b'.repeat(64), spawnCapacityRefusal);
    const artifact = await publish(worker.id);
    expect(await visible()).toEqual([expect.objectContaining({ id: artifact.id, runId: worker.id, summary: expect.objectContaining({ title: 'Worker report' }) })]);
  });

  it('refuses an unavailable store with its RunStoreOpenError instead of an empty index', () => {
    const failure = new RunStoreOpenError('corrupt', join(dataDir, 'runs.db'), 'Run history is damaged');
    const unavailable = RunStore.unavailable(dataDir, failure);
    expect(() => artifactIndex(unavailable)).toThrow(failure);
    expect(() => artifactIndex(unavailable)).toThrow(RunStoreOpenError);
  });

  it('backfills through a trusted data-root ancestor alias while preserving below-root redirect checks', async () => {
    const run = task(); const artifact = await publish(run.id);
    settle(run.id); store.close();
    const alias = root + '-alias'; symlinkSync(root, alias, 'dir');
    try {
      dataDir = join(alias, '.ai/squawk'); store = RunStore.open(dataDir);
      expect(await ids()).toEqual([artifact.id]);
      expect(meta(ARTIFACTS_BACKFILL_KEY)).toBeTruthy();
      const runs = join(dataDir, 'runs'), saved = runs + '-saved', empty = join(root, 'empty-alias');
      mkdirSync(empty); renameSync(runs, saved); symlinkSync(empty, runs, 'dir');
      quiet();
      await artifactIndex(store).refresh(run.id);
      expect(await ids()).toEqual([artifact.id]);
      expect(await readArtifact(artifactDirectory(dataDir, run.id), run.id, artifact.id)).toBeNull();
      rmSync(runs); renameSync(saved, runs);
      expect(await ids()).toEqual([artifact.id]);
    } finally { store.close(); rmSync(alias); dataDir = join(root, '.ai/squawk'); store = RunStore.open(dataDir); }
  });

  it('keeps an indeterminate row reachable before and after recovery', async () => {
    const run = task();
    for (const name of ['first.html', 'second.html', 'third.html']) await publish(run.id, name);
    settle(run.id);
    const baseline = await ids();
    const target = baseline[0]!;
    const actual = fs.lstat;
    const fault = vi.spyOn(fs, 'lstat').mockImplementation((...args) => {
      if (String(args[0]).endsWith('/content') && realpathSync(String(args[0])) === join(artifactDirectory(dataDir, run.id), target, 'content')) return Promise.reject(Object.assign(new Error('temporary stat failure'), { code: 'EIO' }));
      return actual(...args);
    });
    quiet();
    expect(await ids()).toEqual(baseline);
    expect(dirty(run.id)).toBeTruthy();
    fault.mockRestore();
    expect(await ids()).toEqual(baseline);
    expect(baseline).toHaveLength(3);
  });

  it.each(['directory entries', 'artifact count', 'metadata bytes', 'file bytes', 'task bytes'])('retains the full cache and retry state after exceeding the store cap: %s', async cap => {
    const run = task(); const artifact = await publish(run.id);
    settle(run.id); await visible();
    const directory = artifactDirectory(dataDir, run.id), entry = join(directory, artifact.id);
    const metadata = JSON.parse(readFileSync(join(entry, 'metadata.json'), 'utf8'));
    const added: string[] = [];
    if (cap === 'directory entries') {
      for (let i = 0; i < 1024; i++) {
        const file = join(directory, `junk-${i}`); writeFileSync(file, ''); added.push(file);
      }
    } else if (cap === 'artifact count' || cap === 'task bytes') {
      for (let i = 0; i < (cap === 'artifact count' ? 64 : 7); i++) {
        const id = randomUUID(), copy = join(directory, id); cpSync(entry, copy, { recursive: true }); added.push(copy);
        const size = cap === 'task bytes' ? 10 * 1024 * 1024 : metadata.size;
        if (cap === 'task bytes') truncateSync(join(copy, 'content'), size);
        writeFileSync(join(copy, 'metadata.json'), JSON.stringify({ ...metadata, id, size }));
      }
    } else if (cap === 'metadata bytes') writeFileSync(join(entry, 'metadata.json'), ' '.repeat(32 * 1024 + 1));
    else truncateSync(join(entry, 'content'), 10 * 1024 * 1024 + 1);
    quiet();
    sql(raw => raw.prepare('DELETE FROM meta WHERE key = ?').run(ARTIFACTS_BACKFILL_KEY));
    expect(await ids()).toEqual([artifact.id]);
    expect(cachedIds(run.id)).toEqual([artifact.id]);
    expect(dirty(run.id)).toBeTruthy();
    expect(meta(ARTIFACTS_BACKFILL_KEY)).toBeUndefined();
    for (const path of added) rmSync(path, { recursive: true });
    writeFileSync(join(entry, 'metadata.json'), JSON.stringify(metadata));
    writeFileSync(join(entry, 'content'), '<title>Quarterly results</title><p>report</p>');
    expect(await ids()).toEqual([artifact.id]);
    expect(dirty(run.id)).toBeUndefined();
    expect(meta(ARTIFACTS_BACKFILL_KEY)).toBeTruthy();
  });

  it('retains a cached row and retries when its content becomes a symlink', async () => {
    const run = task(); const artifact = await publish(run.id);
    settle(run.id); await visible();
    const content = join(artifactDirectory(dataDir, run.id), artifact.id, 'content'), saved = content + '-saved';
    renameSync(content, saved); symlinkSync(saved, content);
    quiet();
    expect(await ids()).toEqual([artifact.id]);
    expect(await readArtifact(artifactDirectory(dataDir, run.id), run.id, artifact.id)).toBeNull();
    expect(dirty(run.id)).toBeTruthy();
    rmSync(content); renameSync(saved, content);
    expect(await ids()).toEqual([artifact.id]);
  });

  it('ignores live legacy task IDs and clears their impossible retry markers', async () => {
    const good = task(), legacy = task('Legacy');
    const report = await publish(good.id);
    setRunStatus(store, legacy.id, RUN_STATUS.running); store.persistence.flush(); store.close();
    sql(raw => {
      raw.prepare("UPDATE runs SET id = ?, data = json_set(data, '$.id', ?), summary = json_set(summary, '$.id', ?) WHERE id = ?").run('run-1', 'run-1', 'run-1', legacy.id);
      raw.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('reports-dirty:run-1', '1');
    });
    store = RunStore.open(dataDir);
    expect(await ids()).toEqual([report.id]);
    expect(dirty('run-1')).toBeUndefined();
  });

  it('filters groups by task, newest first, each equal to its unfiltered row', async () => {
    const mine = task('Mine'), other = task('Other');
    await publish(mine.id, 'one.html', 'One'); await publish(other.id, 'foreign.html', 'Foreign');
    await publish(mine.id, 'two.html', 'Two'); await publish(mine.id, 'three.html', 'Three');
    const all = await visible();
    const filtered = await visible(mine.id);
    expect(filtered).toEqual(all.filter(row => row.runId === mine.id));
    expect(filtered).toHaveLength(3);
    const times = filtered.map(row => row.createdAt);
    expect(times).toEqual(times.slice().sort().reverse());
    expect(await visible(randomUUID())).toEqual([]);
  });

  it('groups republished HTML snapshots by sourcePath and explicit key, and promotes the older version when the latest goes missing', async () => {
    const run = task('Grouped reports');
    const source = join(root, 'auto-merge-plan.html');
    writeFileSync(source, '<!doctype html><title>Plan v1</title><p>v1</p>');
    const v1 = await publishArtifact(artifactDirectory(dataDir, run.id), run.id, source);
    writeFileSync(source, '<!doctype html><title>Plan v2</title><p>v2</p>');
    const v2 = await publishArtifact(artifactDirectory(dataDir, run.id), run.id, source);
    const altA = join(root, 'plan-a.html'), altB = join(root, 'plan-b.html');
    writeFileSync(altA, '<!doctype html><title>Keyed v1</title>');
    const k1 = await publishArtifact(artifactDirectory(dataDir, run.id), run.id, altA, { key: 'release-plan' });
    writeFileSync(altB, '<!doctype html><title>Keyed v2</title>');
    const k2 = await publishArtifact(artifactDirectory(dataDir, run.id), run.id, altB, { key: 'release-plan' });

    const listed = await visible(run.id);
    expect(listed).toHaveLength(2);
    expect(listed.find(row => row.groupKey === `path:${source}`)).toMatchObject({ id: v2.id, title: 'Plan v2', versionCount: 2, versionIds: [v1.id, v2.id] });
    expect(listed.find(row => row.groupKey === 'key:release-plan')).toMatchObject({ id: k2.id, title: 'Keyed v2', versionCount: 2, versionIds: [k1.id, k2.id] });

    rmSync(join(artifactDirectory(dataDir, run.id), v2.id, 'content'));
    quiet();
    const promoted = (await visible(run.id)).find(row => row.groupKey === `path:${source}`);
    expect(promoted).toMatchObject({ id: v1.id, title: 'Plan v1', versionCount: 1, versionIds: [v1.id] });
  });

  it('orders groups by created time then id, and a promoted version sorts after its missing newest version', async () => {
    const run = task('Promotion order');
    const sourceA = join(root, 'a.html'), sourceB = join(root, 'b.html');
    const stamp = (seconds: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, seconds)).toISOString();
    const rewriteCreatedAt = (runId: string, id: string, createdAt: string) => {
      const path = join(artifactDirectory(dataDir, runId), id, 'metadata.json');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), createdAt }));
    };
    writeFileSync(sourceA, '<!doctype html><title>A v1</title>');
    const a10 = await publishArtifact(artifactDirectory(dataDir, run.id), run.id, sourceA); rewriteCreatedAt(run.id, a10.id, stamp(10));
    writeFileSync(sourceB, '<!doctype html><title>B v1</title>');
    const b20 = await publishArtifact(artifactDirectory(dataDir, run.id), run.id, sourceB); rewriteCreatedAt(run.id, b20.id, stamp(20));
    writeFileSync(sourceA, '<!doctype html><title>A v2</title>');
    const a30 = await publishArtifact(artifactDirectory(dataDir, run.id), run.id, sourceA); rewriteCreatedAt(run.id, a30.id, stamp(30));
    settle(run.id);
    expect(await ids(run.id)).toEqual([a30.id, b20.id]);
    rmSync(join(artifactDirectory(dataDir, run.id), a30.id, 'content'));
    quiet();
    expect(await ids(run.id)).toEqual([b20.id, a10.id]);

    // Tied timestamps: (created_at DESC, id DESC) ordering, and a promoted version keeps its own place.
    const tied = task('Tied promotion');
    const sourceC = join(root, 'c.html'), sourceD = join(root, 'd.html'), sourceE = join(root, 'e.html');
    for (const [path, title] of [[sourceC, 'C'], [sourceD, 'D'], [sourceE, 'E']] as const) writeFileSync(path, `<!doctype html><title>${title}</title>`);
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    for (const [targetId, source] of [[id(1), sourceA], [id(2), sourceC], [id(3), sourceB], [id(4), sourceA], [id(5), sourceD], [id(6), sourceE]] as const) {
      const created = await publishArtifact(artifactDirectory(dataDir, tied.id), tied.id, source);
      const toDir = join(artifactDirectory(dataDir, tied.id), targetId);
      renameSync(join(artifactDirectory(dataDir, tied.id), created.id), toDir);
      const path = join(toDir, 'metadata.json');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), id: targetId, createdAt: stamp(50) }));
    }
    settle(tied.id);
    expect(await ids(tied.id)).toEqual([id(6), id(5), id(4), id(3), id(2)]);
    rmSync(join(artifactDirectory(dataDir, tied.id), id(4), 'content'));
    expect(await ids(tied.id)).toEqual([id(6), id(5), id(3), id(2), id(1)]);
  });
});
