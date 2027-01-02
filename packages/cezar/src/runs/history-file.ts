/**
 * Both on-disk forms of a run transcript: `runs/<id>.ndjson` and `runs/<id>.ndjson.br`.
 *
 * Readers always return the plain file when it exists. restoreHistory drops the `.br` only when
 * its decoded bytes are a byte prefix of the plain file; otherwise it keeps the compressed bytes
 * as `.ndjson.br.orphaned`. compressHistory reads and writes tmp asynchronously, then commits in
 * one synchronous block: re-check stillEligible() and that the plain file's size and mtime are
 * unchanged since the read. An existing `.br` is decoded at job start; the commit re-checks its
 * size, mtime and inode and, if the decoded bytes are not a prefix of plain, moves it to
 * `.ndjson.br.orphaned` (or `.orphaned.<n>` if that name is taken) before renaming. A size/mtime/inode
 * mismatch returns `'changed'` so the compressor can retry; ineligible or missing plain returns `'skipped'`.
 */
import { runDataDir } from '../legacy-runs.ts';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
  type Stats,
} from 'node:fs';
import { open, readdir, readFile, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import {
  createBrotliDecompress,
  brotliCompress,
  brotliDecompress,
  brotliDecompressSync,
  constants as zlibConstants,
} from 'node:zlib';

export const HISTORY_BROTLI_QUALITY = 5;

const brotliCompressAsync = promisify(brotliCompress);
const brotliDecompressAsync = promisify(brotliDecompress);
const brotliParams = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: HISTORY_BROTLI_QUALITY } };
const warnedUndecodable = new Set<string>();
const warnedOrphaned = new Set<string>();

const ARCHIVE_SIZE_MAX_ENTRIES = 64;
const DECODED_CACHE_MAX_ENTRIES = 8;
const DECODED_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const DECODED_CACHE_MAX_ITEM_BYTES = 16 * 1024 * 1024;

interface DecodedCacheEntry {
  stamp: string;
  buffer: Buffer;
}

// Keep EOF checks cheap even when the decoded bytes are too large to retain or were evicted.
const archiveSizes = new Map<string, { stamp: string; size: number }>();
const decodedArchiveCache = new Map<string, DecodedCacheEntry>();
const decodedArchiveInFlight = new Map<string, { stamp: string; promise: Promise<Buffer | undefined> }>();
let decodedArchiveCacheBytes = 0;

function deleteDecodedArchive(path: string): void {
  archiveSizes.delete(path);
  const existing = decodedArchiveCache.get(path);
  if (!existing) return;
  decodedArchiveCache.delete(path);
  decodedArchiveCacheBytes -= existing.buffer.length;
}

function rememberArchiveSize(path: string, stamp: string, size: number): void {
  archiveSizes.set(path, { stamp, size });
  if (archiveSizes.size > ARCHIVE_SIZE_MAX_ENTRIES) archiveSizes.delete(archiveSizes.keys().next().value!);
}

function storeDecodedArchive(path: string, stamp: string, buffer: Buffer): void {
  deleteDecodedArchive(path);
  if (buffer.length > DECODED_CACHE_MAX_ITEM_BYTES) return rememberArchiveSize(path, stamp, buffer.length);
  decodedArchiveCache.set(path, { stamp, buffer });
  decodedArchiveCacheBytes += buffer.length;
  while (decodedArchiveCache.size > DECODED_CACHE_MAX_ENTRIES || decodedArchiveCacheBytes > DECODED_CACHE_MAX_BYTES) {
    const oldestKey = decodedArchiveCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = decodedArchiveCache.get(oldestKey)!;
    deleteDecodedArchive(oldestKey);
    rememberArchiveSize(oldestKey, oldest.stamp, oldest.buffer.length);
  }
}

function readCachedDecodedArchive(path: string, stamp: string): Buffer | undefined {
  const entry = decodedArchiveCache.get(path);
  if (!entry) return undefined;
  if (entry.stamp !== stamp) {
    deleteDecodedArchive(path);
    return undefined;
  }
  // Refresh LRU order.
  decodedArchiveCache.delete(path);
  decodedArchiveCache.set(path, entry);
  return entry.buffer;
}

function stampFromStat(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

/** A live cursor from the newest page can already be at EOF. Never decode on a miss. */
export function cachedArchiveSize(path: string, st: BigIntStats): number | undefined {
  if (!st.isFile()) return undefined;
  const stamp = stampFromStat(st);
  const entry = archiveSizes.get(path);
  if (!entry) return readCachedDecodedArchive(path, stamp)?.length;
  if (entry.stamp === stamp) return entry.size;
  archiveSizes.delete(path);
  return undefined;
}

async function readArchiveStamp(path: string): Promise<string | undefined> {
  try {
    const st = await stat(path, { bigint: true });
    if (!st.isFile()) return undefined;
    return stampFromStat(st);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function decodeCompressedArchive(path: string, stamp: string): Promise<Buffer | undefined> {
  const cached = readCachedDecodedArchive(path, stamp);
  if (cached !== undefined) return cached;
  const inFlight = decodedArchiveInFlight.get(path);
  if (inFlight && inFlight.stamp === stamp) return inFlight.promise;
  const promise = (async () => {
    let encoded: Buffer;
    try {
      encoded = await readFile(path);
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    try {
      const decoded = await brotliDecompressAsync(encoded);
      storeDecodedArchive(path, stamp, decoded);
      return decoded;
    } catch {
      warnUndecodable(path);
      return undefined;
    }
  })();
  const entry = { stamp, promise };
  decodedArchiveInFlight.set(path, entry);
  try {
    return await promise;
  } finally {
    if (decodedArchiveInFlight.get(path) === entry) decodedArchiveInFlight.delete(path);
  }
}

/** Test seam: clear the decoded `.ndjson.br` buffer cache between isolated tests. */
export function clearDecodedHistoryCache(): void {
  archiveSizes.clear();
  decodedArchiveCache.clear();
  decodedArchiveInFlight.clear();
  decodedArchiveCacheBytes = 0;
}

export function historyPaths(dataDir: string, id: string): { plain: string; compressed: string; orphaned: string; facts: string } {
  const directory = runDataDir(dataDir, id);
  const plain = join(directory, 'runs', `${id}.ndjson`);
  const compressed = `${plain}.br`;
  // The transcript-facts sidecar (transcript-facts.ts) is a cache of the transcript and goes with it.
  return { plain, compressed, orphaned: `${compressed}.orphaned`, facts: join(directory, 'runs', `${id}.facts.json`) };
}

export function hasPlainHistory(dataDir: string, id: string): boolean {
  return existsSync(historyPaths(dataDir, id).plain);
}

export function readHistoryText(dataDir: string, id: string): string | undefined {
  const { plain, compressed } = historyPaths(dataDir, id);
  try {
    return readFileSync(plain, 'utf8');
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  let encoded: Buffer;
  try {
    encoded = readFileSync(compressed);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const decoded = tryDecompressSync(encoded);
  if (decoded === undefined) {
    warnUndecodable(compressed);
    return undefined;
  }
  return decoded.toString('utf8');
}

/** Stream full-history reads without keeping the whole decoded transcript. A late read or
 * decompression error rejects the operation: callers must discard any partial results. */
export async function readHistoryLines(dataDir: string, id: string, visit: (line: string) => void): Promise<void> {
  const { plain, compressed } = historyPaths(dataDir, id);
  const consume = async (input: AsyncIterable<Buffer>) => {
    // Split only at LF, just like the synchronous reader. Join a spanning line once.
    const decoder = new StringDecoder('utf8');
    const fragments: string[] = [];
    for await (const chunk of input) {
      const text = decoder.write(chunk);
      let start = 0;
      for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
        const line = text.slice(start, end);
        if (fragments.length) {
          fragments.push(line);
          visit(fragments.join(''));
          fragments.length = 0;
        } else visit(line);
        start = end + 1;
      }
      if (start < text.length) fragments.push(text.slice(start));
    }
    fragments.push(decoder.end());
    visit(fragments.join(''));
  };
  let handle: FileHandle;
  try {
    handle = await open(plain, 'r');
  } catch (error) {
    if (!isNotFound(error)) throw error;
    const archive = await open(compressed, 'r');
    const decoder = createBrotliDecompress();
    decoder.once('error', () => warnUndecodable(compressed));
    await pipeline(archive.createReadStream(), decoder, consume);
    return;
  }
  await pipeline(handle.createReadStream(), consume);
}

/** Identity for a recovery check, including same-length replacements and rewrites. */
export function fileStamp(path: string): string | undefined {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('Not a regular file');
  return stampFromStat(stat);
}

/** Require both a transcript and its index. A change to either form invalidates recovery. */
export function recoveryHistoryStamp(dataDir: string, id: string): string | undefined {
  const paths = historyPaths(dataDir, id);
  const plain = fileStamp(paths.plain);
  const archive = fileStamp(paths.compressed);
  const facts = fileStamp(paths.facts);
  if ((!plain && !archive) || !facts) return undefined;
  return `${plain}:${archive}:${facts}`;
}

/** Which form exists, without reading either: the plain byte length, or the archive's stat. */
export function historyStat(dataDir: string, id: string): { plainSize?: number; archive?: Stats } {
  const { plain, compressed } = historyPaths(dataDir, id);
  try {
    return { plainSize: statSync(plain).size };
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  try {
    return { archive: statSync(compressed) };
  } catch (error) {
    if (isNotFound(error)) return {};
    throw error;
  }
}

/** When the plain transcript was last written; undefined when there is none. An archive keeps no such time. */
export function historyWrittenAt(dataDir: string, id: string): Date | undefined {
  return statSync(historyPaths(dataDir, id).plain, { throwIfNoEntry: false })?.mtime;
}

/** Bytes `[from, to)` of the plain transcript; short only if it ends before `to`. */
export function readPlainHistoryRange(dataDir: string, id: string, from: number, to: number): Buffer {
  const fd = openSync(historyPaths(dataDir, id).plain, 'r');
  try {
    const buffer = Buffer.alloc(Math.max(0, to - from));
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, from + offset);
      if (count === 0) break;
      offset += count;
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/** Random-access transcript bytes. `read` is short only at EOF. */
export interface HistorySource {
  /** Decoded byte length. */
  size: number;
  /** Random access; short only at EOF (or if the file shrank). */
  read(position: number, length: number): Promise<Buffer>;
  stream(start?: number): Readable;
  close(): Promise<void>;
}

export function emptyHistorySource(): HistorySource {
  return {
    size: 0,
    async read() {
      return Buffer.alloc(0);
    },
    stream() {
      return Readable.from([]);
    },
    async close() {},
  };
}

export async function openHistorySource(dataDir: string, id: string): Promise<HistorySource | undefined> {
  const { plain, compressed } = historyPaths(dataDir, id);
  try {
    const handle = await open(plain, 'r');
    try {
      const size = (await handle.stat()).size;
      return plainSource(size, handle);
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  const stamp = await readArchiveStamp(compressed);
  if (stamp === undefined) return undefined;
  const decoded = await decodeCompressedArchive(compressed, stamp);
  return decoded === undefined ? undefined : bufferSource(decoded);
}

export async function compressHistory(
  dataDir: string,
  id: string,
  stillEligible: () => boolean,
  /** Called once the archive replaced the plain file, with the bytes archived and its stat. */
  onCommitted?: (plain: Buffer, archive: Stats) => void,
): Promise<'compressed' | 'skipped' | 'changed'> {
  const { plain, compressed, orphaned } = historyPaths(dataDir, id);
  let handle: FileHandle;
  try {
    handle = await open(plain, 'r');
  } catch (error) {
    if (isNotFound(error)) return 'skipped';
    throw error;
  }
  let st: Stats;
  let bytes: Buffer;
  try {
    st = await handle.stat();
    bytes = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await handle.read(bytes, offset, st.size - offset, offset);
      if (bytesRead === 0) return 'changed';
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const existing = await snapshotCompressed(compressed);
  const encoded = await brotliCompressAsync(bytes, brotliParams);
  const tmp = `${compressed}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeTmpAsync(tmp, encoded);
    if (!stillEligible()) {
      rmSync(tmp, { force: true });
      return 'skipped';
    }
    let current: Stats;
    try {
      current = statSync(plain);
    } catch {
      rmSync(tmp, { force: true });
      return 'skipped';
    }
    if (current.size !== st.size || current.mtimeMs !== st.mtimeMs) {
      rmSync(tmp, { force: true });
      return 'changed';
    }
    if (!commitCompressedReplace(compressed, orphaned, existing, bytes)) {
      rmSync(tmp, { force: true });
      return 'changed';
    }
    renameSync(tmp, compressed);
    deleteDecodedArchive(compressed);
    unlinkSync(plain);
    if (onCommitted) {
      try { onCommitted(bytes, statSync(compressed)); } catch { /* a cache: its next reader rebuilds */ }
    }
    return 'compressed';
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function restoreHistory(dataDir: string, id: string): void {
  const { plain, compressed, orphaned } = historyPaths(dataDir, id);
  if (existsSync(plain)) {
    disposeCompressedBesidePlain(plain, compressed, orphaned);
    return;
  }
  let encoded: Buffer;
  try {
    encoded = readFileSync(compressed);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  const decoded = tryDecompressSync(encoded);
  if (decoded === undefined) {
    const dest = uniqueOrphanPath(`${compressed}.corrupt`);
    renameSync(compressed, dest);
    warnUndecodable(compressed, `; renamed to ${dest}`);
    return;
  }
  const tmp = `${plain}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeTmpSync(tmp, decoded);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  renameSync(tmp, plain);
  deleteDecodedArchive(compressed);
  unlinkSync(compressed);
}

export function removeHistory(dataDir: string, id: string): void {
  // A task the project move left in `.ai/cezar/` keeps its history there (`legacy-runs.ts`).
  const { compressed } = historyPaths(dataDir, id);
  deleteDecodedArchive(compressed);
  const dir = join(runDataDir(dataDir, id), 'runs');
  const prefix = `${id}.ndjson`;
  const facts = `${id}.facts.json`;
  try {
    for (const name of readdirSync(dir)) {
      if (name === prefix || name.startsWith(`${prefix}.`) || name === facts || name.startsWith(`${facts}.`)) rmSync(join(dir, name), { force: true });
    }
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** True when Squawk set aside a saved archive that it could not decode, or that the live transcript does not continue. */
export async function hasSetAsideHistory(dataDir: string, id: string): Promise<boolean> {
  const archive = `${id}.ndjson.br`;
  try {
    return (await readdir(join(runDataDir(dataDir, id), 'runs'))).some(name => name.startsWith(`${archive}.orphaned`) || name.startsWith(`${archive}.corrupt`));
  } catch {
    return false;
  }
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function tryDecompressSync(encoded: Buffer): Buffer | undefined {
  try {
    return brotliDecompressSync(encoded);
  } catch {
    return undefined;
  }
}

function warnUndecodable(path: string, extra = ''): void {
  if (warnedUndecodable.has(path)) return;
  warnedUndecodable.add(path);
  console.warn(`[hsq] ignoring undecodable compressed transcript ${path}${extra}`);
}

function warnOrphaned(path: string): void {
  if (warnedOrphaned.has(path)) return;
  warnedOrphaned.add(path);
  console.warn(`[hsq] keeping non-prefix compressed transcript as ${path}`);
}

function isDecodedPrefix(decoded: Buffer, plain: Buffer): boolean {
  return decoded.length <= plain.length && plain.subarray(0, decoded.length).equals(decoded);
}

interface CompressedSnapshot {
  size: number;
  mtimeMs: number;
  ino: number;
  decoded: Buffer | undefined;
}

async function snapshotCompressed(compressed: string): Promise<CompressedSnapshot | undefined> {
  let st: Stats;
  try {
    st = statSync(compressed);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  let encoded: Buffer;
  try {
    encoded = await readFile(compressed);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  let decoded: Buffer | undefined;
  try {
    decoded = await brotliDecompressAsync(encoded);
  } catch {
    decoded = undefined;
  }
  return { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, decoded };
}

/** False means the existing `.br` changed; caller must not rename over it. */
function commitCompressedReplace(
  compressed: string,
  orphaned: string,
  existing: CompressedSnapshot | undefined,
  plainBytes: Buffer,
): boolean {
  let current: Stats | undefined;
  try {
    current = statSync(compressed);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  if (!current) return true;
  if (
    !existing ||
    current.size !== existing.size ||
    current.mtimeMs !== existing.mtimeMs ||
    current.ino !== existing.ino
  ) {
    return false;
  }
  if (existing.decoded === undefined || !isDecodedPrefix(existing.decoded, plainBytes)) {
    moveCompressedToOrphan(compressed, orphaned);
  }
  return true;
}

function uniqueOrphanPath(orphaned: string): string {
  if (!existsSync(orphaned)) return orphaned;
  for (let n = 1; ; n++) {
    const candidate = `${orphaned}.${n}`;
    if (!existsSync(candidate)) return candidate;
  }
}

function moveCompressedToOrphan(compressed: string, orphaned: string): void {
  const dest = uniqueOrphanPath(orphaned);
  renameSync(compressed, dest);
  warnOrphaned(dest);
}

function disposeCompressedBesidePlain(plain: string, compressed: string, orphaned: string): void {
  if (!existsSync(compressed)) return;
  let encoded: Buffer;
  try {
    encoded = readFileSync(compressed);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  const decoded = tryDecompressSync(encoded);
  if (decoded !== undefined && isDecodedPrefix(decoded, readFileSync(plain))) {
    rmSync(compressed, { force: true });
    return;
  }
  moveCompressedToOrphan(compressed, orphaned);
}

async function writeTmpAsync(tmp: string, data: Buffer): Promise<void> {
  const handle = await open(tmp, 'w');
  try {
    let offset = 0;
    while (offset < data.length) {
      const { bytesWritten } = await handle.write(data, offset, data.length - offset);
      offset += bytesWritten;
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function writeTmpSync(tmp: string, data: Buffer): void {
  const fd = openSync(tmp, 'w');
  try {
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function plainSource(size: number, handle: FileHandle): HistorySource {
  return {
    size,
    async read(position, length) {
      if (length <= 0 || position >= size) return Buffer.alloc(0);
      const toRead = Math.min(length, size - position);
      const buffer = Buffer.allocUnsafe(toRead);
      let offset = 0;
      while (offset < toRead) {
        const { bytesRead } = await handle.read(buffer, offset, toRead - offset, position + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return offset === toRead ? buffer : buffer.subarray(0, offset);
    },
    stream(start = 0) {
      return handle.createReadStream({ encoding: 'utf8', start, autoClose: false });
    },
    async close() {
      await handle.close();
    },
  };
}

function bufferSource(buffer: Buffer): HistorySource {
  return {
    size: buffer.length,
    async read(position, length) {
      if (length <= 0 || position >= buffer.length) return Buffer.alloc(0);
      return buffer.subarray(position, Math.min(position + length, buffer.length));
    },
    stream(start = 0) {
      return Readable.from([buffer.subarray(start)], { encoding: 'utf8' });
    },
    async close() {},
  };
}
