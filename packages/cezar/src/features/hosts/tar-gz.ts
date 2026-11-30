/**
 * Minimal streaming POSIX ustar + PAX `.tar.gz` writer (`node:zlib`).
 *
 * Unlike `home/migration-files.ts` (which synchronously tars a single directory tree with a
 * 255-byte ustar limit), runtime archives assemble files from multiple resolved package roots
 * into virtual `node_modules/...` paths that may exceed 255 bytes and stream asynchronously
 * into an SSH child's stdin. Standard GNU and BSD `tar -xzf -` extract the output directly.
 */
import type { Writable } from 'node:stream';
import { createGzip } from 'node:zlib';

export type TarEntryInput =
  | { name: string; kind: 'dir'; mode?: number; mtimeSeconds?: number }
  | { name: string; kind: 'file'; mode: number; content: Buffer; mtimeSeconds?: number };

export class TarArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TarArchiveError';
  }
}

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
