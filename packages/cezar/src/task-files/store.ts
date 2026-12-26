import { runDataDir } from '../legacy-runs.ts';
import { randomUUID, createHash } from 'node:crypto';
import { constants, mkdirSync, realpathSync, rmSync, statSync, type BigIntStats } from 'node:fs';
import { mkdir, open, opendir, realpath, lstat, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { assertProjectAdmitted, projectWriteRefused } from '../project-fence.ts';
import type { TaskFileKind, TaskFileRecord } from './kind.ts';

const MAX_METADATA_BYTES = 32 * 1024;
const MAX_DIRECTORY_ENTRIES = 1024;
class InvalidTaskFileError extends Error {}
class TaskFileLimitError extends Error {}
class RedirectedTaskFileError extends Error {}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export type TaskFileIndexResult<T> =
  | { state: 'read'; value: T }
  | { state: 'missing' }
  | { state: 'indeterminate'; error: unknown };

function validateContext(kind: Pick<TaskFileKind, 'id' | 'folderSuffix'>, directory: string, runId: string): void {
  z.uuid().parse(runId);
  if (!isAbsolute(directory) || basename(directory) !== `${runId}-${kind.folderSuffix}`) {
    throw new Error(`Invalid task file directory for kind '${kind.id}'`);
  }
}

/** Resolve only the trusted data root; runs and task redirects remain forbidden. */
export function taskFileRunsRoot(dataDir: string): string {
  return join(realpathSync(resolve(dataDir)), 'runs');
}

/** Build the task-file directory for a kind under an already-resolved runs root. */
export function taskFileDirectoryInRunsRoot(kind: Pick<TaskFileKind, 'folderSuffix'>, runsRoot: string, runId: string): string {
  z.uuid().parse(runId);
  return join(runsRoot, `${runId}-${kind.folderSuffix}`);
}

export function taskFileDirectory(kind: Pick<TaskFileKind, 'folderSuffix'>, runsDataDir: string, runId: string): string {
  z.uuid().parse(runId);
  const dataDir = runDataDir(runsDataDir, runId);
  let root: string;
  try { root = taskFileRunsRoot(dataDir); }
  catch { root = join(resolve(dataDir), 'runs'); } // Preserve unavailable-storage behavior for public readers.
  return join(root, `${runId}-${kind.folderSuffix}`);
}

/** Return the stored content file path for one entry inside a kind's run directory. */
export function taskFileContentPath(directory: string, id: string): string {
  z.uuid().parse(id);
  return join(directory, id, 'content');
}

/** Provision a run-owned directory for a kind without following a redirected parent or folder. */
export function provisionTaskFileDirectory(kind: Pick<TaskFileKind, 'folderSuffix'>, dataDir: string, runId: string): string {
  try {
    const directory = taskFileDirectory(kind, dataDir, runId);
    const parent = dirname(directory);
    if (realpathSync(parent) !== parent) return '';
    try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return '';
    }
    return realpathSync(directory) === directory && statSync(directory).isDirectory() ? directory : '';
  } catch { return ''; }
}

/** Remove a run's folder for a kind. A redirected parent throws; a missing folder is not an error. */
export function removeTaskFiles(kind: Pick<TaskFileKind, 'folderSuffix'>, dataDir: string, runId: string): void {
  const directory = taskFileDirectory(kind, dataDir, runId);
  const parent = dirname(directory);
  if (realpathSync(parent) !== parent) throw new Error('Task file storage redirected');
  // rm removes a final symlink itself, never the directory it points at.
  rmSync(directory, { recursive: true, force: true });
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}
function sameSnapshot(a: BigIntStats, b: BigIntStats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;
}

const LIST_BUFFER_BYTES = 512 * 1024;
type Listing = { buffer?: Buffer };
type Verification = { buffer: Buffer; prefix: number; sha256: string };

/** Keep the metadata prefix at the front. Reuse the tail until EOF, including the growth probe. */
async function verifyListing(file: FileHandle, size: number, { buffer, prefix, sha256 }: Verification): Promise<Buffer> {
  const hash = createHash('sha256');
  let count = 0;
  while (count <= size) {
    const offset = Math.min(count, prefix);
    const length = Math.min(buffer.length - offset, size + 1 - count);
    const { bytesRead } = await file.read(buffer, offset, length, count);
    if (!bytesRead) break;
    hash.update(buffer.subarray(offset, offset + bytesRead));
    count += bytesRead;
  }
  if (count !== size || hash.digest('hex') !== sha256) throw new InvalidTaskFileError('Invalid stored task file');
  return buffer.subarray(0, Math.min(count, prefix));
}

async function readBytes(file: FileHandle, size: number, prefixBytes?: number): Promise<Buffer> {
  const expectedRead = Math.min(size, prefixBytes ?? size);
  const buffer = Buffer.alloc(prefixBytes === undefined ? expectedRead + 1 : expectedRead);
  let count = 0;
  while (count < buffer.length) {
    const { bytesRead } = await file.read(buffer, count, buffer.length - count, count);
    if (bytesRead === 0) break;
    count += bytesRead;
  }
  if (count !== expectedRead) throw new Error('File changed while publishing or reading task file');
  return buffer.subarray(0, count);
}

/** Never use readFile on untrusted descriptors: a growing file otherwise bypasses the size check. */
async function boundedRead(path: string, limit: number, stored = false, mode?: number | Verification, expectedSize?: number, kindId?: string): Promise<Buffer> {
  const file = await open(path, readFlags);
  try {
    const before = await file.stat({ bigint: true });
    if (before.size > BigInt(limit)) {
      throw new TaskFileLimitError(`Task file exceeds byte limit${kindId ? ` for kind '${kindId}'` : ''} (${limit} bytes)`);
    }
    if (!before.isFile() || (stored && before.nlink !== 1n)) throw new InvalidTaskFileError('Task file must be a bounded regular file');
    if (expectedSize !== undefined && before.size !== BigInt(expectedSize)) throw new InvalidTaskFileError('Task file size mismatch');
    const bytes = typeof mode === 'object'
      ? await verifyListing(file, Number(before.size), mode)
      : await readBytes(file, Number(before.size), mode);
    const after = await file.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (!sameSnapshot(before, after) || !sameFile(after, current) || current.isSymbolicLink()) {
      throw new Error('File changed while publishing or reading task file');
    }
    return bytes;
  } finally { await file.close(); }
}

type Directory = { path: string; check: () => Promise<void>; close: () => Promise<void>; admit: () => void; writable: () => boolean };
/** Reject symlinks in every storage component. Linux operations stay anchored to open directory
 * descriptors; other platforms revalidate identity before/after use, not a same-user sandbox. */
async function storageDirectory(path: string, create = false): Promise<Directory> {
  const absolute = resolve(path);
  // A writer re-checks the migration fence of `<dataDir>/runs/<task>-<suffix>` before each write.
  const admitted = () => { if (create) assertProjectAdmitted(dirname(dirname(absolute))); };
  let file: FileHandle | undefined;
  const root = parse(absolute).root;
  let current = root;
  try {
    file = await open(root, readFlags | constants.O_DIRECTORY);
    for (const part of absolute.slice(root.length).split(sep).filter(Boolean)) {
      current = join(current, part);
      const anchored = process.platform === 'linux' ? join(`/proc/self/fd/${file.fd}`, part) : current;
      admitted();
      if (create) await mkdir(anchored, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const next = await open(anchored, readFlags | constants.O_DIRECTORY);
      await file.close(); file = next;
    }
    const handle = file;
    const original = await handle.stat({ bigint: true });
    const check = async () => {
      admitted();
      if (await realpath(absolute) !== absolute || !sameFile(original, await lstat(absolute, { bigint: true }))) {
        throw new RedirectedTaskFileError('Redirected task file storage');
      }
    };
    await check();
    return { path: process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : absolute, check, close: () => handle.close(), admit: admitted,
      writable: () => !create || !projectWriteRefused(dirname(dirname(absolute))) };
  } catch (error) { await file?.close(); throw error; }
}

/** Internal index access uses the reader's anchored, no-follow storage validation. */
async function inspectStorageForIndex<T>(directory: string, inspect: (root: Directory) => Promise<T>): Promise<TaskFileIndexResult<T>> {
  let root: Directory | undefined;
  try {
    root = await storageDirectory(directory);
    const value = await inspect(root);
    await root.check();
    return { state: 'read', value };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'indeterminate', error };
  } finally { await root?.close(); }
}

async function* entries(path: string): AsyncGenerator<string> {
  const stream = await opendir(path);
  let count = 0;
  for await (const entry of stream) {
    if (++count > MAX_DIRECTORY_ENTRIES) throw new Error('Task file directory entry limit exceeded');
    yield entry.name;
  }
}

const ownerSchema = z.object({ pid: z.number().int().positive().max(2147483647), host: z.string().min(1).max(255) }).strict();
async function reclaimDeadLock(root: Directory): Promise<void> {
  let lock: FileHandle | undefined;
  try {
    const path = join(root.path, '.publish.lock');
    lock = await open(path, readFlags | constants.O_DIRECTORY);
    const pinned = process.platform === 'linux' ? `/proc/self/fd/${lock.fd}` : path;
    const owner = ownerSchema.parse(JSON.parse((await boundedRead(join(pinned, 'owner.json'), 1024, true)).toString('utf8')));
    if (owner.host !== hostname()) return;
    try { process.kill(owner.pid, 0); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return; }
    // Only one reaper can claim this inode. Keep its marker through the rename, so another
    // observer of the old lock cannot remove a newly acquired lock (the stale-unlink race).
    root.admit();
    await mkdir(join(pinned, '.reaping'), { mode: 0o700 });
    if (!sameFile(await lock.stat({ bigint: true }), await lstat(path, { bigint: true }))) return;
    await root.check();
    const retired = join(root.path, `.retired-lock-${randomUUID()}`);
    root.admit();
    await rename(path, retired);
    root.admit();
    await rm(retired, { recursive: true, force: true });
  } catch { /* Unknown owner, permission failure, or another reaper: fail closed and retry. */ }
  finally { await lock?.close(); }
}
async function acquireLock(root: Directory): Promise<() => Promise<void>> {
  const candidate = join(root.path, `.lock-candidate-${randomUUID()}`);
  const path = join(root.path, '.publish.lock');
  root.admit();
  await mkdir(candidate, { mode: 0o700 });
  try {
    root.admit();
    await writeFile(join(candidate, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname() }), { flag: 'wx', mode: 0o600 });
    const identity = await lstat(candidate, { bigint: true });
    const deadline = performance.now() + 5000;
    for (;;) {
      await root.check();
      try {
        // rename may replace an empty directory; an existing ownerless lock is not permission
        // to publish. Cooperating publishers only introduce non-empty locks atomically.
        const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        });
        if (!exists) {
          root.admit();
          await rename(candidate, path);
          return async () => {
            if (root.writable() && sameFile(identity, await lstat(path, { bigint: true }))) await rm(path, { recursive: true, force: true });
          };
        }
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      if (performance.now() >= deadline) throw new Error('Task file publication lock is busy or has an unverifiable owner');
      await reclaimDeadLock(root);
      await delay(20);
    }
  } finally { if (root.writable()) await rm(candidate, { recursive: true, force: true }); }
}

async function checkCapacity(kind: Pick<TaskFileKind, 'id' | 'limits'>, root: Directory, incomingBytes: number): Promise<void> {
  if (incomingBytes > kind.limits.maxRunBytes) {
    throw new TaskFileLimitError(`Task file byte limit exceeded for kind '${kind.id}' (${kind.limits.maxRunBytes} bytes)`);
  }
  let count = 0;
  let bytes = 0;
  for await (const id of entries(root.path)) {
    if (!z.uuid().safeParse(id).success && !/^\.pending-[0-9a-f-]{36}$/i.test(id)) continue;
    if (++count >= kind.limits.maxFiles) {
      throw new TaskFileLimitError(`Task file count limit exceeded for kind '${kind.id}' (${kind.limits.maxFiles} files)`);
    }
    let entry: FileHandle | undefined;
    try {
      entry = await open(join(root.path, id), readFlags | constants.O_DIRECTORY);
      const pinned = process.platform === 'linux' ? `/proc/self/fd/${entry.fd}` : join(root.path, id);
      const stat = await lstat(join(pinned, 'content'), { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(kind.limits.maxFileBytes)) {
        throw new Error('Unsafe stored task file');
      }
      bytes += Number(stat.size);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    finally { await entry?.close(); }
    if (bytes + incomingBytes > kind.limits.maxRunBytes) {
      throw new TaskFileLimitError(`Task file byte limit exceeded for kind '${kind.id}' (${kind.limits.maxRunBytes} bytes)`);
    }
  }
}

export async function publishTaskFile<TRecord extends TaskFileRecord, TOptions = void>(
  kind: TaskFileKind<TRecord, TOptions>,
  directory: string,
  runId: string,
  source: string,
  options?: TOptions,
): Promise<TRecord> {
  validateContext(kind, directory, runId);
  const root = await storageDirectory(directory, true);
  let release: (() => Promise<void>) | undefined;
  let pending: string | undefined;
  let staging: FileHandle | undefined;
  try {
    release = await acquireLock(root);
    // With the publication lock held, no cooperating writer can own a temporary entry.
    // Completed UUID entries are never evicted, even if their metadata is corrupt.
    for await (const id of entries(root.path)) {
      if (/^\.pending-[0-9a-f-]{36}$/i.test(id)) { root.admit(); await rm(join(root.path, id), { recursive: true, force: true }); }
    }
    const bytes = await boundedRead(source, kind.limits.maxFileBytes, false, undefined, undefined, kind.id);
    // A same-size rewrite inside one timestamp tick leaves the stat snapshot above
    // unchanged, so reread and compare: any mutation that landed before this second
    // read surfaces as differing bytes. Later mutations stay covered by the snapshot.
    const reread = await boundedRead(source, kind.limits.maxFileBytes, false, undefined, undefined, kind.id);
    if (!bytes.equals(reread)) throw new InvalidTaskFileError('File changed while publishing or reading task file');
    await checkCapacity(kind, root, bytes.length);
    const metadata = kind.recordSchema.parse(kind.buildRecord({
      id: randomUUID(),
      runId,
      name: basename(source),
      sourcePath: resolve(source),
      createdAt: new Date().toISOString(),
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes,
    }, options));
    pending = join(root.path, `.pending-${metadata.id}`);
    await root.check();
    root.admit();
    await mkdir(pending, { mode: 0o700 });
    staging = await open(pending, readFlags | constants.O_DIRECTORY);
    const pinned = process.platform === 'linux' ? `/proc/self/fd/${staging.fd}` : pending;
    root.admit();
    await writeFile(join(pinned, 'content'), bytes, { mode: 0o600, flag: 'wx' });
    root.admit();
    await writeFile(join(pinned, 'metadata.json'), JSON.stringify(metadata), { mode: 0o600, flag: 'wx' });
    if (!sameFile(await staging.stat({ bigint: true }), await lstat(pending, { bigint: true }))) {
      throw new Error('Redirected task file staging');
    }
    await root.check();
    root.admit();
    await rename(pending, join(root.path, metadata.id));
    await root.check();
    return metadata;
  } finally {
    try { await staging?.close(); if (pending && root.writable()) await rm(pending, { recursive: true, force: true }); }
    finally { try { await release?.(); } finally { await root.close(); } }
  }
}

type ReadableTaskFileKind<TRecord extends TaskFileRecord> = Pick<
  TaskFileKind<TRecord, never>,
  'id' | 'folderSuffix' | 'limits' | 'recordSchema' | 'metadataPrefixBytes' | 'computeOnRead'
>;

function prefixLimit<TRecord extends TaskFileRecord>(kind: ReadableTaskFileKind<TRecord>, metadata: TRecord): number {
  const requested = kind.metadataPrefixBytes?.(metadata) ?? 0;
  return Math.max(0, Math.min(kind.limits.maxFileBytes, requested));
}

function contentReadMode<TRecord extends TaskFileRecord>(
  kind: ReadableTaskFileKind<TRecord>, metadata: TRecord, mode: boolean | Listing,
): number | Verification | undefined {
  if (mode === true) return prefixLimit(kind, metadata);
  if (!mode || metadata.size <= LIST_BUFFER_BYTES) return undefined;
  const prefix = prefixLimit(kind, metadata);
  if (prefix >= LIST_BUFFER_BYTES) return undefined;
  mode.buffer ??= Buffer.alloc(LIST_BUFFER_BYTES);
  return { buffer: mode.buffer, prefix, sha256: metadata.sha256 };
}

async function readEntry<TRecord extends TaskFileRecord>(
  kind: ReadableTaskFileKind<TRecord>,
  root: Directory,
  runId: string,
  id: string,
  mode: boolean | Listing = false,
  strict = false,
): Promise<{ metadata: TRecord; bytes: Buffer } | null> {
  if (!z.uuid().safeParse(id).success) return null;
  let entry: FileHandle | undefined;
  try {
    await root.check();
    entry = await open(join(root.path, id), readFlags | constants.O_DIRECTORY);
    const path = process.platform === 'linux' ? `/proc/self/fd/${entry.fd}` : join(root.path, id);
    const metadata = kind.recordSchema.parse(JSON.parse((await boundedRead(join(path, 'metadata.json'), MAX_METADATA_BYTES, true)).toString('utf8')));
    if (metadata.runId !== runId || metadata.id !== id) return null;
    if (metadata.size > kind.limits.maxFileBytes) {
      throw new TaskFileLimitError(`Task file byte limit exceeded for kind '${kind.id}' (${kind.limits.maxFileBytes} bytes)`);
    }
    const readMode = contentReadMode(kind, metadata, mode);
    const bytes = await boundedRead(join(path, 'content'), kind.limits.maxFileBytes, true, readMode, metadata.size, kind.id);
    if (readMode === undefined && createHash('sha256').update(bytes).digest('hex') !== metadata.sha256) return null;
    if (!sameFile(await entry.stat({ bigint: true }), await lstat(join(root.path, id), { bigint: true }))) {
      throw new RedirectedTaskFileError('Redirected task file storage');
    }
    await root.check();
    return { metadata: kind.computeOnRead ? kind.computeOnRead(metadata, bytes) : metadata, bytes };
  } catch (error) { if (strict) throw error; return null; } finally { await entry?.close(); }
}

async function readStoredTaskFile<TRecord extends TaskFileRecord>(
  kind: ReadableTaskFileKind<TRecord>,
  directory: string,
  runId: string,
  id: string,
  metadataOnly: boolean,
  strict = false,
): Promise<{ metadata: TRecord; bytes: Buffer } | null> {
  let root: Directory | undefined;
  try {
    validateContext(kind, directory, runId);
    root = await storageDirectory(directory);
    return await readEntry(kind, root, runId, id, metadataOnly, strict);
  } catch (error) { if (strict) throw error; return null; } finally { await root?.close(); }
}

export type TaskFileReadStatus<TRecord extends TaskFileRecord> =
  | { state: 'available'; metadata: TRecord; bytes: Buffer }
  | { state: 'missing' }
  | { state: 'unreadable' };

async function isEntryAbsent(root: Directory, id: string): Promise<boolean> {
  return lstat(join(root.path, id)).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  );
}

/** Read a stored task file while distinguishing confirmed absence from unreadable or corrupt storage. */
export async function readTaskFileStatus<TRecord extends TaskFileRecord>(
  kind: ReadableTaskFileKind<TRecord>,
  directory: string,
  runId: string,
  id: string,
): Promise<TaskFileReadStatus<TRecord>> {
  let root: Directory | undefined;
  try {
    validateContext(kind, directory, runId);
    if (!z.uuid().safeParse(id).success) return { state: 'unreadable' };
    try {
      root = await storageDirectory(directory);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'unreadable' };
    }
    try {
      const entry = await readEntry(kind, root, runId, id, false, true);
      return entry ? { state: 'available', ...entry } : { state: 'unreadable' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && await isEntryAbsent(root, id)) {
        return { state: 'missing' };
      }
      return { state: 'unreadable' };
    }
  } catch {
    return { state: 'unreadable' };
  } finally {
    await root?.close();
  }
}

export async function readTaskFile<TRecord extends TaskFileRecord>(
  kind: ReadableTaskFileKind<TRecord>,
  directory: string,
  runId: string,
  id: string,
): Promise<{ metadata: TRecord; bytes: Buffer } | null> {
  return readStoredTaskFile(kind, directory, runId, id, false);
}

export async function readTaskFileRecord<TRecord extends TaskFileRecord>(
  kind: ReadableTaskFileKind<TRecord>,
  directory: string,
  runId: string,
  id: string,
): Promise<TRecord | null> {
  return (await readStoredTaskFile(kind, directory, runId, id, true))?.metadata ?? null;
}

function indexReadFailure(error: unknown): Exclude<TaskFileIndexResult<never>, { state: 'read' }> {
  if (error instanceof InvalidTaskFileError || error instanceof SyntaxError || error instanceof z.ZodError || (error as NodeJS.ErrnoException).code === 'ENOENT') {
    return { state: 'missing' };
  }
  return { state: 'indeterminate', error };
}

/** Internal index read: an I/O failure cannot prove that a published snapshot is gone. */
export async function readTaskFileRecordForIndex<TRecord extends TaskFileRecord>(
  kind: ReadableTaskFileKind<TRecord>,
  directory: string,
  runId: string,
  id: string,
): Promise<TaskFileIndexResult<TRecord>> {
  try {
    const entry = await readStoredTaskFile(kind, directory, runId, id, true, true);
    return entry ? { state: 'read', value: entry.metadata } : { state: 'missing' };
  } catch (error) { return indexReadFailure(error); }
}

/** Shares the public list's validated bounded walk and per-entry reader, preserving uncertain IDs. */
export async function scanTaskFilesForIndex<TRecord extends TaskFileRecord>(
  kind: ReadableTaskFileKind<TRecord>,
  directory: string,
  runId: string,
): Promise<TaskFileIndexResult<{ records: TRecord[]; indeterminate: string[] }>> {
  validateContext(kind, directory, runId);
  return inspectStorageForIndex(directory, async root => {
    const records: TRecord[] = [], indeterminate: string[] = [];
    let bytes = 0;
    for await (const id of entries(root.path)) {
      let entry;
      try { entry = await readEntry(kind, root, runId, id, true, true); }
      catch (error) {
        if (error instanceof TaskFileLimitError) throw error; // A cap failure invalidates the whole scan.
        if (indexReadFailure(error).state === 'indeterminate') indeterminate.push(id);
        continue;
      }
      if (!entry) continue;
      records.push(entry.metadata); bytes += entry.metadata.size;
      if (records.length > kind.limits.maxFiles || bytes > kind.limits.maxRunBytes) {
        throw new TaskFileLimitError(`Task file capacity limit exceeded for kind '${kind.id}' (${kind.limits.maxFiles} files, ${kind.limits.maxRunBytes} bytes)`);
      }
    }
    return { records, indeterminate };
  });
}

/** Page checks use the same validated storage components and per-file cap as the reader. */
export async function checkTaskFileContentForIndex(
  kind: Pick<TaskFileKind, 'id' | 'folderSuffix' | 'limits'>,
  directory: string,
  runId: string,
  id: string,
  size: number,
): Promise<TaskFileIndexResult<boolean>> {
  validateContext(kind, directory, runId); z.uuid().parse(id);
  return inspectStorageForIndex(join(directory, id), async root => {
    const file = await lstat(join(root.path, 'content'));
    if (file.isSymbolicLink()) throw new RedirectedTaskFileError('Redirected task file storage');
    if (file.size > kind.limits.maxFileBytes) {
      throw new TaskFileLimitError(`Task file byte limit exceeded for kind '${kind.id}' (${kind.limits.maxFileBytes} bytes)`);
    }
    return file.isFile() && file.nlink === 1 && file.size === size;
  });
}

export async function listTaskFiles<TRecord extends TaskFileRecord>(
  kind: ReadableTaskFileKind<TRecord>,
  directory: string,
  runId: string,
  strategy: 'full' | 'reuse-prefix' = 'full',
): Promise<TRecord[]> {
  let root: Directory | undefined;
  try {
    validateContext(kind, directory, runId);
    root = await storageDirectory(directory);
    // Opt in only for kinds whose transform consumes a bounded prefix and never retains the bytes.
    const listing: Listing | false = strategy === 'reuse-prefix' ? {} : false;
    const records: TRecord[] = [];
    let bytes = 0;
    for await (const id of entries(root.path)) {
      const entry = await readEntry(kind, root, runId, id, listing);
      if (entry) {
        bytes += entry.metadata.size;
        records.push(entry.metadata);
        if (records.length > kind.limits.maxFiles || bytes > kind.limits.maxRunBytes) return [];
      }
    }
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  } catch { return []; } finally { await root?.close(); }
}
