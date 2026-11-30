/**
 * Minimal pure-Node POSIX ustar + PAX `.tar.gz` writer and strict extractor (`node:zlib`).
 *
 * Used by `runtime-archive.ts` so runtime archives work identically on Linux and macOS without
 * invoking an external `tar` binary, support paths longer than 100 bytes via PAX extended headers,
 * and reject escaping paths, symlinks, hardlinks, and truncated streams on extraction.
 */
import { createReadStream, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';

export type TarEntryInput =
  | { name: string; kind: 'dir'; mode?: number; mtimeSeconds?: number }
  | { name: string; kind: 'file'; mode: number; content: Buffer; mtimeSeconds?: number };

export interface ExtractTarGzOptions {
  maxBytes?: number;
  maxEntries?: number;
}

export class TarArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TarArchiveError';
  }
}

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 100_000;
const BLOCK_SIZE = 512;

function normalizeArchiveName(raw: string): string {
  const cleaned = raw.replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('\\') || cleaned.startsWith('/')) {
    throw new TarArchiveError(`Refusing unsafe archive entry path: ${JSON.stringify(raw)}`);
  }
  const parts = cleaned.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new TarArchiveError(`Refusing traversal archive entry path: ${JSON.stringify(raw)}`);
  }
  return cleaned;
}

function writeOctal(header: Buffer, value: number, offset: number, width: number): void {
  const octal = Math.max(0, Math.floor(value)).toString(8);
  if (octal.length >= width) {
    throw new TarArchiveError(`Tar header value ${value} overflows width ${width}`);
  }
  header.write(`${octal.padStart(width - 1, '0')}\0`, offset, width, 'ascii');
}

function finalizeHeader(header: Buffer): Buffer {
  header.fill(32, 148, 156);
  let checksum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) checksum += header[i]!;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function splitUstarName(name: string): { prefix: string; shortName: string } | undefined {
  if (Buffer.byteLength(name) <= 100) return { prefix: '', shortName: name };
  const slashIndices: number[] = [];
  for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) slashIndices.push(i);
  for (let i = slashIndices.length - 1; i >= 0; i--) {
    const idx = slashIndices[i]!;
    const prefix = name.slice(0, idx);
    const shortName = name.slice(idx + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(shortName) <= 100) {
      return { prefix, shortName };
    }
  }
  return undefined;
}

function formatPaxRecord(key: string, value: string): Buffer {
  const suffix = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(suffix) + 1;
  while (true) {
    const total = Buffer.byteLength(String(len)) + Buffer.byteLength(suffix);
    if (total === len) return Buffer.from(`${len}${suffix}`, 'utf8');
    len = total;
  }
}

function buildHeaderBlock(
  shortName: string,
  prefix: string,
  size: number,
  mode: number,
  typeFlag: string,
  mtimeSeconds: number,
): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE);
  header.write(shortName, 0, 100, 'utf8');
  writeOctal(header, mode & 0o777, 100, 8);
  writeOctal(header, 0, 108, 8);
  writeOctal(header, 0, 116, 8);
  writeOctal(header, size, 124, 12);
  writeOctal(header, mtimeSeconds, 136, 12);
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) header.write(prefix, 345, 155, 'utf8');
  return finalizeHeader(header);
}

function padBlock(size: number): Buffer {
  const rem = size % BLOCK_SIZE;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK_SIZE - rem);
}

/** Encode one entry (with an optional PAX extended header for paths that overflow ustar). */
export function encodeTarEntry(entry: TarEntryInput): Buffer[] {
  const normalized = normalizeArchiveName(entry.name);
  const tarName = entry.kind === 'dir' ? `${normalized}/` : normalized;
  const mtime = entry.mtimeSeconds ?? 0;
  const content = entry.kind === 'file' ? entry.content : Buffer.alloc(0);
  const mode = entry.kind === 'dir' ? (entry.mode ?? 0o755) : entry.mode;
  const typeFlag = entry.kind === 'dir' ? '5' : '0';

  const parts: Buffer[] = [];
  const ustar = splitUstarName(tarName);
  if (ustar) {
    parts.push(buildHeaderBlock(ustar.shortName, ustar.prefix, content.length, mode, typeFlag, mtime));
  } else {
    const paxData = formatPaxRecord('path', tarName);
    parts.push(buildHeaderBlock('PaxHeaders/entry', '', paxData.length, 0o644, 'x', mtime));
    parts.push(paxData, padBlock(paxData.length));
    const fallbackName = Buffer.from(tarName, 'utf8').subarray(0, 100).toString('utf8');
    parts.push(buildHeaderBlock(fallbackName, '', content.length, mode, typeFlag, mtime));
  }

  if (content.length > 0) {
    parts.push(content, padBlock(content.length));
  }
  return parts;
}

/** Stream tar entries as gzipped bytes into `destination`. */
export async function streamTarGz(
  destination: Writable,
  entries: Iterable<TarEntryInput>,
): Promise<void> {
  const gzip = createGzip({ level: 6 });
  const finished = new Promise<void>((resolveDone, rejectDone) => {
    gzip.once('error', rejectDone);
    destination.once('error', rejectDone);
    destination.once('finish', resolveDone);
  });
  gzip.pipe(destination);

  const writeChunk = async (chunk: Buffer): Promise<void> => {
    if (chunk.length === 0) return;
    if (!gzip.write(chunk)) {
      await new Promise<void>((res) => gzip.once('drain', res));
    }
  };

  for (const entry of entries) {
    for (const part of encodeTarEntry(entry)) {
      await writeChunk(part);
    }
  }
  // Two 512-byte zero blocks mark end of archive.
  await writeChunk(Buffer.alloc(BLOCK_SIZE * 2));
  gzip.end();
  await finished;
}

/** Build a `.tar.gz` buffer from entries. */
export async function buildTarGzBuffer(entries: Iterable<TarEntryInput>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const gzip = createGzip({ level: 6 });
  const done = new Promise<Buffer>((resolveDone, rejectDone) => {
    gzip.on('data', (chunk: Buffer) => chunks.push(chunk));
    gzip.once('error', rejectDone);
    gzip.once('end', () => resolveDone(Buffer.concat(chunks)));
  });
  for (const entry of entries) {
    for (const part of encodeTarEntry(entry)) {
      if (part.length > 0) gzip.write(part);
    }
  }
  gzip.write(Buffer.alloc(BLOCK_SIZE * 2));
  gzip.end();
  return done;
}

function readTarString(header: Buffer, start: number, end: number): string {
  return header.subarray(start, end).toString('utf8').replace(/\0.*$/s, '');
}

function parseOctalField(header: Buffer, start: number, end: number, label: string): number {
  const raw = readTarString(header, start, end).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new TarArchiveError(`Invalid octal ${label} in tar header: ${JSON.stringify(raw)}`);
  }
  return parseInt(raw, 8);
}

function verifyHeaderChecksum(header: Buffer): void {
  const expected = parseOctalField(header, 148, 156, 'checksum');
  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    sum += i >= 148 && i < 156 ? 32 : header[i]!;
  }
  if (sum !== expected) {
    throw new TarArchiveError('Corrupt tar header checksum');
  }
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const text = data.toString('utf8');
  const records: Record<string, string> = {};
  let pos = 0;
  while (pos < text.length) {
    const space = text.indexOf(' ', pos);
    if (space === -1) break;
    const len = Number(text.slice(pos, space));
    if (!Number.isInteger(len) || len <= 0) break;
    const recordBytes = Buffer.from(text.slice(pos), 'utf8').subarray(0, len).toString('utf8');
    const eq = recordBytes.indexOf('=', space - pos + 1);
    if (eq !== -1) {
      const key = recordBytes.slice(space - pos + 1, eq);
      const value = recordBytes.slice(eq + 1).replace(/\n$/, '');
      records[key] = value;
    }
    pos += recordBytes.length;
  }
  return records;
}

function safeTargetPath(destRoot: string, rawPath: string): string {
  const normalized = normalizeArchiveName(rawPath);
  const target = resolve(destRoot, normalized);
  const rel = relative(destRoot, target);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new TarArchiveError(`Archive entry escapes destination: ${rawPath}`);
  }
  return target;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

async function gunzipToBuffer(
  input: string | Buffer | NodeJS.ReadableStream,
  maxBytes: number,
): Promise<Buffer> {
  const source: NodeJS.ReadableStream =
    typeof input === 'string'
      ? createReadStream(input)
      : Buffer.isBuffer(input)
        ? Readable.from([input])
        : input;
  const gunzip = createGunzip();
  source.pipe(gunzip);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of gunzip) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.length;
      if (total > maxBytes) {
        throw new TarArchiveError(`Archive exceeds maximum uncompressed size (${maxBytes} bytes)`);
      }
      chunks.push(buf);
    }
  } catch (error) {
    gunzip.destroy();
    if (error instanceof TarArchiveError) throw error;
    throw new TarArchiveError(`Failed to decompress archive: ${error instanceof Error ? error.message : String(error)}`);
  }
  return Buffer.concat(chunks);
}

interface ExtractState {
  nextPax?: Record<string, string> | undefined;
  nextLongName?: string | undefined;
  entryCount: number;
  fileCount: number;
}

function readEntryPayload(tar: Buffer, offset: number, header: Buffer, pax: Record<string, string> | undefined): { payload: Buffer; nextOffset: number } {
  const headerSize = parseOctalField(header, 124, 136, 'size');
  const size = pax?.size !== undefined ? Number(pax.size) : headerSize;
  if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
    throw new TarArchiveError('Truncated archive: entry payload exceeds stream length');
  }
  const padded = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
  if (offset + padded > tar.length) {
    throw new TarArchiveError('Truncated archive: incomplete padding block');
  }
  return { payload: tar.subarray(offset, offset + size), nextOffset: offset + padded };
}

function resolveEntryName(header: Buffer, state: ExtractState): string {
  const prefix = readTarString(header, 345, 500);
  const shortName = readTarString(header, 0, 100);
  const rawName = state.nextPax?.path ?? state.nextLongName ?? (prefix ? `${prefix}/${shortName}` : shortName);
  state.nextPax = undefined;
  state.nextLongName = undefined;
  return rawName;
}

function writeExtractedEntry(destRoot: string, header: Buffer, payload: Buffer, typeFlag: string, state: ExtractState, maxEntries: number): void {
  const rawName = resolveEntryName(header, state);
  if (++state.entryCount > maxEntries) {
    throw new TarArchiveError(`Archive exceeds maximum entry count (${maxEntries})`);
  }
  const mode = parseOctalField(header, 100, 108, 'mode');
  const target = safeTargetPath(destRoot, rawName);
  if (typeFlag === '5') {
    mkdirSync(target, { recursive: true, mode: 0o755 });
    return;
  }
  if (typeFlag === '0' || typeFlag === '\0') {
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
    writeFileSync(target, payload);
    chmodSync(target, mode & 0o100 ? 0o755 : 0o644);
    state.fileCount++;
    return;
  }
  throw new TarArchiveError(`Unsupported tar entry type ${JSON.stringify(typeFlag)} for ${rawName}`);
}

/**
 * Extract a `.tar.gz` archive strictly into `destDir`.
 * Only regular files (`'0'` / `'\0'`) and directories (`'5'`) are accepted; links, special files,
 * absolute paths, and `..` traversals are rejected.
 */
export async function extractTarGz(
  input: string | Buffer | NodeJS.ReadableStream,
  destDir: string,
  options: ExtractTarGzOptions = {},
): Promise<{ fileCount: number }> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const tar = await gunzipToBuffer(input, maxBytes);
  if (tar.length === 0 || tar.length % BLOCK_SIZE !== 0) {
    throw new TarArchiveError('Archive tar stream is empty or truncated');
  }

  const destRoot = resolve(destDir);
  mkdirSync(destRoot, { recursive: true, mode: 0o700 });

  let offset = 0;
  const state: ExtractState = { entryCount: 0, fileCount: 0 };

  while (offset + BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;
    if (isZeroBlock(header)) {
      if (state.nextPax || state.nextLongName) {
        throw new TarArchiveError('Truncated archive: orphaned extended header before EOF');
      }
      return { fileCount: state.fileCount };
    }

    verifyHeaderChecksum(header);
    const typeFlag = String.fromCharCode(header[156]!);
    const { payload, nextOffset } = readEntryPayload(tar, offset, header, state.nextPax);
    offset = nextOffset;

    if (typeFlag === 'x') {
      state.nextPax = parsePaxRecords(payload);
    } else if (typeFlag === 'L') {
      state.nextLongName = payload.toString('utf8').replace(/\0.*$/s, '');
    } else if (typeFlag !== 'g') {
      writeExtractedEntry(destRoot, header, payload, typeFlag, state, maxEntries);
    }
  }

  throw new TarArchiveError('Truncated archive: missing end-of-archive blocks');
}
