// real-clock: legacy metadata fixture holds a static historical timestamp string only; no assertion reads wall time.
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { sealTestRunSlots } from '../runs/removal-slots.testkit.ts';
import { RunStore } from '../runs/store.ts';
import {
  artifactDirectory,
  artifactKind,
  checkArtifactContentForIndex,
  listArtifacts,
  publishArtifact,
  readArtifact,
  readArtifactMetadata,
  scanArtifactsForIndex,
} from './artifact-kind.ts';
import { registerTaskFileKind, sealTaskFileKinds, type TaskFileKind } from './kind.ts';
import { taskFilesRemovalCleanup } from './removal-slot.ts';
import {
  checkTaskFileContentForIndex,
  listTaskFiles,
  provisionTaskFileDirectory,
  publishTaskFile,
  readTaskFile,
  readTaskFileRecord,
  readTaskFileRecordForIndex,
  removeTaskFiles,
  scanTaskFilesForIndex,
  taskFileDirectory,
} from './store.ts';

const bundleRecordSchema = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  label: z.string().min(1).max(64),
  createdAt: z.iso.datetime(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  preview: z.string().max(16).optional(),
}).strict();

type BundleRecord = z.infer<typeof bundleRecordSchema>;

const bundleKind: TaskFileKind<BundleRecord> = {
  id: 'bundle',
  folderSuffix: 'bundles',
  limits: { maxFileBytes: 128, maxFiles: 2, maxRunBytes: 200 },
  recordSchema: bundleRecordSchema,
  buildRecord: ({ id, runId, name, createdAt, size, sha256 }) =>
    bundleRecordSchema.parse({ id, runId, label: `bundle:${name}`, createdAt, size, sha256 }),
  metadataPrefixBytes: () => 8,
  computeOnRead: (record, bytes) => ({ ...record, preview: bytes.subarray(0, 8).toString('utf8') }),
};

registerTaskFileKind(artifactKind);
registerTaskFileKind(bundleKind);
sealTaskFileKinds();
sealTestRunSlots({ cleanups: [taskFilesRemovalCleanup] });

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratchRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cez-fixture-kind-'));
  roots.push(root);
  return root;
}

describe('second task file kind through the unchanged core store', () => {
  it('publishes, lists, reads, indexes and removes into its own folder with its own schema', async () => {
    const root = scratchRoot();
    const runId = randomUUID();
    const dir = taskFileDirectory(bundleKind, root, runId);
    expect(dir).toBe(join(root, 'runs', `${runId}-bundles`));

    const source = join(root, 'notes.txt');
    writeFileSync(source, '0123456789abcdef');

    const published = await publishTaskFile(bundleKind, dir, runId, source);
    expect(published.label).toBe('bundle:notes.txt');
    expect(published.size).toBe(16);

    const listed = await listTaskFiles(bundleKind, dir, runId);
    expect(listed).toEqual([{ ...published, preview: '01234567' }]);

    const full = await readTaskFile(bundleKind, dir, runId, published.id);
    expect(full?.bytes.toString('utf8')).toBe('0123456789abcdef');
    expect(full?.metadata.preview).toBe('01234567');

    const record = await readTaskFileRecord(bundleKind, dir, runId, published.id);
    expect(record).toEqual({ ...published, preview: '01234567' });

    expect(await readTaskFileRecordForIndex(bundleKind, dir, runId, published.id)).toEqual({
      state: 'read',
      value: { ...published, preview: '01234567' },
    });
    expect(await scanTaskFilesForIndex(bundleKind, dir, runId)).toEqual({
      state: 'read',
      value: { records: [{ ...published, preview: '01234567' }], indeterminate: [] },
    });
    expect(await checkTaskFileContentForIndex(bundleKind, dir, runId, published.id, 16)).toEqual({
      state: 'read',
      value: true,
    });

    // Artifacts stay isolated in their own folder.
    expect(await listArtifacts(artifactDirectory(root, runId), runId)).toEqual([]);

    removeTaskFiles(bundleKind, root, runId);
    expect(existsSync(dir)).toBe(false);
    // Removing a missing folder is not an error.
    expect(() => removeTaskFiles(bundleKind, root, runId)).not.toThrow();
  });

  it('refuses publishes that exceed the kind limits and names the kind numbers', async () => {
    const root = scratchRoot();
    const runId = randomUUID();
    const dir = taskFileDirectory(bundleKind, root, runId);

    // 1. Per-file byte limit (128 bytes)
    const tooBig = join(root, 'too-big.bin');
    writeFileSync(tooBig, 'a'.repeat(129));
    await expect(publishTaskFile(bundleKind, dir, runId, tooBig)).rejects.toThrow(/exceeds byte limit for kind 'bundle' \(128 bytes\)/);

    // 2. Per-run byte limit (200 bytes across entries: 110 + 110 > 200)
    const medium = join(root, 'medium.bin');
    writeFileSync(medium, 'b'.repeat(110));
    await publishTaskFile(bundleKind, dir, runId, medium);
    await expect(publishTaskFile(bundleKind, dir, runId, medium)).rejects.toThrow(/byte limit exceeded for kind 'bundle' \(200 bytes\)/);

    // 3. Per-run file count limit (2 files)
    const tiny = join(root, 'tiny.bin');
    writeFileSync(tiny, 'c'.repeat(10));
    await publishTaskFile(bundleKind, dir, runId, tiny);
    await expect(publishTaskFile(bundleKind, dir, runId, tiny)).rejects.toThrow(/count limit exceeded for kind 'bundle' \(2 files\)/);
  });

  it('removes both the artifact folder and the second kind folder via the one removal cleanup', async () => {
    const root = scratchRoot();
    const dataDir = join(root, '.ai/squawk');
    const store = RunStore.open(dataDir);
    const run = store.createRun({ title: 'cleanup', task: 'cleanup', workflow: 'quick-task', steps: [] });

    const artifactDir = provisionTaskFileDirectory(artifactKind, dataDir, run.id);
    const bundleDir = provisionTaskFileDirectory(bundleKind, dataDir, run.id);
    const source = join(root, 'data.txt');
    writeFileSync(source, 'payload');

    await publishArtifact(artifactDir, run.id, source);
    await publishTaskFile(bundleKind, bundleDir, run.id, source);
    expect(existsSync(artifactDir)).toBe(true);
    expect(existsSync(bundleDir)).toBe(true);

    setRunStatus(store, run.id, RUN_STATUS.done);
    expect(store.retention.deleteRun(run.id)).toBe(true);
    store.persistence.flush();
    store.close();

    expect(existsSync(artifactDir)).toBe(false);
    expect(existsSync(bundleDir)).toBe(false);
  });

  it('throws when removing task files from a redirected parent directory', () => {
    const root = scratchRoot();
    const runId = randomUUID();
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(root, 'runs'));

    expect(() => removeTaskFiles(bundleKind, root, runId)).toThrow(/redirected/i);
  });

  it('reads an artifact folder written in the pre-change on-disk format without moving files', async () => {
    const root = scratchRoot();
    const runId = randomUUID();
    const artifactId = randomUUID();
    const dir = artifactDirectory(root, runId);
    const entryDir = join(dir, artifactId);
    mkdirSync(entryDir, { recursive: true });

    const body = Buffer.from('<title>Saved Report</title><p>body</p>', 'utf8');
    const sha256 = createHash('sha256').update(body).digest('hex');
    const legacyMetadata = {
      id: artifactId,
      runId,
      name: 'saved.html',
      sourcePath: join(root, 'saved.html'),
      createdAt: '2026-10-01T12:00:00.000Z',
      size: body.length,
      sha256,
    };
    writeFileSync(join(entryDir, 'content'), body);
    writeFileSync(join(entryDir, 'metadata.json'), JSON.stringify(legacyMetadata));

    expect(await listArtifacts(dir, runId)).toEqual([{ ...legacyMetadata, title: 'Saved Report' }]);
    const full = await readArtifact(dir, runId, artifactId);
    expect(full?.bytes.equals(body)).toBe(true);
    expect(full?.metadata.title).toBe('Saved Report');
    expect(await readArtifactMetadata(dir, runId, artifactId)).toEqual({ ...legacyMetadata, title: 'Saved Report' });
    expect(await scanArtifactsForIndex(dir, runId)).toEqual({
      state: 'read',
      value: { artifacts: [{ ...legacyMetadata, title: 'Saved Report' }], indeterminate: [] },
    });
    expect(await checkArtifactContentForIndex(dir, runId, artifactId, body.length)).toEqual({
      state: 'read',
      value: true,
    });
  });
});
