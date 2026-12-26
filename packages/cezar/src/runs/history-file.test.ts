import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => ({ ...await importOriginal<typeof import('node:fs')>() }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual };
});

import {
  cachedArchiveSize,
  clearDecodedHistoryCache,
  compressHistory,
  historyPaths,
  openHistorySource,
  readHistoryText,
  removeHistory,
  restoreHistory,
} from './history-file.ts';
import { streamHistoryAfter } from './history-stream.ts';

const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function transcript(n = 2000): string {
  return Array.from({ length: n }, (_, i) => JSON.stringify({ seq: i + 1, type: 'note', message: `line ${i}` })).join('\n') + '\n';
}

function setup(): { dataDir: string; id: string; plain: string; compressed: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'cez-history-file-'));
  dirs.push(dataDir);
  const id = randomUUID();
  mkdirSync(join(dataDir, 'runs'));
  const plain = join(dataDir, 'runs', `${id}.ndjson`);
  return { dataDir, id, plain, compressed: `${plain}.br` };
}

function leftoverTmp(dataDir: string): string[] {
  return readdirSync(join(dataDir, 'runs')).filter((name) => name.endsWith('.tmp'));
}

function br(data: string | Buffer): Buffer {
  return brotliCompressSync(Buffer.from(data), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
  });
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function loadArchive(dataDir: string, id: string): Promise<void> {
  const source = await openHistorySource(dataDir, id);
  await source!.close();
}

async function expectNoReplayStream(dataDir: string, id: string, size: number): Promise<void> {
  const opens = vi.spyOn(fs, 'createReadStream');
  const chunks = streamHistoryAfter(dataDir, id, size, new AbortController().signal);
  expect(await collect(Readable.from(chunks))).toHaveLength(0);
  expect(opens).not.toHaveBeenCalled();
}

describe('history-file', () => {
  it('compresses, reads and restores a transcript byte for byte', async () => {
    const { dataDir, id, plain, compressed } = setup();
    const original = Buffer.from(transcript());
    writeFileSync(plain, original);
    expect(await compressHistory(dataDir, id, () => true)).toBe('compressed');
    expect(existsSync(plain)).toBe(false);
    expect(existsSync(compressed)).toBe(true);
    expect(leftoverTmp(dataDir)).toEqual([]);
    expect(readHistoryText(dataDir, id)).toBe(original.toString('utf8'));
    restoreHistory(dataDir, id);
    expect(readFileSync(plain).equals(original)).toBe(true);
    expect(existsSync(compressed)).toBe(false);
    expect(leftoverTmp(dataDir)).toEqual([]);
  });

  it('drops the .br when both exist and the decoded bytes are a prefix of the plain file', () => {
    const { dataDir, id, plain, compressed } = setup();
    const body = Buffer.from('ABCDEF');
    writeFileSync(plain, body);
    writeFileSync(
      compressed,
      brotliCompressSync(body.subarray(0, 3), {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
      }),
    );
    expect(readHistoryText(dataDir, id)).toBe('ABCDEF');
    restoreHistory(dataDir, id);
    expect(existsSync(compressed)).toBe(false);
    expect(existsSync(`${compressed}.orphaned`)).toBe(false);
    expect(readFileSync(plain, 'utf8')).toBe('ABCDEF');
  });

  it('orphans the .br when both exist and the decoded bytes are not a prefix', () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(plain, 'A');
    const encodedB = brotliCompressSync(Buffer.from('B'), {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
    });
    writeFileSync(compressed, encodedB);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(readHistoryText(dataDir, id)).toBe('A');
      restoreHistory(dataDir, id);
      expect(existsSync(compressed)).toBe(false);
      expect(readFileSync(plain, 'utf8')).toBe('A');
      expect(readFileSync(`${compressed}.orphaned`).equals(encodedB)).toBe(true);
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]![0])).toContain(`${compressed}.orphaned`);
      const calls = warn.mock.calls.length;
      restoreHistory(dataDir, id);
      expect(warn).toHaveBeenCalledTimes(calls);
    } finally {
      warn.mockRestore();
    }
  });

  it('skips when eligibility flips mid-job', async () => {
    const { dataDir, id, plain, compressed } = setup();
    const original = transcript();
    writeFileSync(plain, original);
    let ok = true;
    const pending = compressHistory(dataDir, id, () => ok);
    ok = false;
    expect(await pending).toBe('skipped');
    expect(readFileSync(plain, 'utf8')).toBe(original);
    expect(existsSync(compressed)).toBe(false);
    expect(leftoverTmp(dataDir)).toEqual([]);
  });

  it('returns changed when the plain file grows mid-job', async () => {
    const { dataDir, id, plain, compressed } = setup();
    const original = transcript();
    writeFileSync(plain, original);
    const extra = '{"seq":2001,"type":"note"}\n';
    expect(await compressHistory(dataDir, id, () => {
      appendFileSync(plain, extra);
      return true;
    })).toBe('changed');
    expect(readFileSync(plain, 'utf8')).toBe(`${original}${extra}`);
    expect(existsSync(compressed)).toBe(false);
    expect(readdirSync(join(dataDir, 'runs')).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('source reads identically for both forms', async () => {
    const a = setup();
    const b = setup();
    const original = transcript();
    writeFileSync(a.plain, original);
    writeFileSync(b.plain, original);
    expect(await compressHistory(b.dataDir, b.id, () => true)).toBe('compressed');
    const plainSource = await openHistorySource(a.dataDir, a.id);
    const compressedSource = await openHistorySource(b.dataDir, b.id);
    expect(plainSource).toBeDefined();
    expect(compressedSource).toBeDefined();
    try {
      const size = Buffer.byteLength(original);
      expect(plainSource!.size).toBe(compressedSource!.size);
      expect(plainSource!.size).toBe(size);
      expect(await plainSource!.read(100, 500)).toEqual(await compressedSource!.read(100, 500));
      const plainTail = await plainSource!.read(size - 10, 50);
      const compressedTail = await compressedSource!.read(size - 10, 50);
      expect(plainTail).toHaveLength(10);
      expect(compressedTail).toEqual(plainTail);
      expect(await plainSource!.read(size, 10)).toHaveLength(0);
      expect(await compressedSource!.read(size, 10)).toHaveLength(0);
      expect(await plainSource!.read(size + 5, 10)).toHaveLength(0);
      expect(await compressedSource!.read(size + 5, 10)).toHaveLength(0);
      expect((await collect(plainSource!.stream(1234))).equals(await collect(compressedSource!.stream(1234)))).toBe(true);
    } finally {
      await plainSource!.close();
      await compressedSource!.close();
    }
  });

  it('removeHistory removes the transcript facts sidecar and its tmp leftovers', () => {
    const { dataDir, id } = setup();
    const { facts } = historyPaths(dataDir, id);
    writeFileSync(facts, '{}');
    writeFileSync(`${facts}.${process.pid}.abc123.tmp`, '{}');
    removeHistory(dataDir, id);
    expect(existsSync(facts)).toBe(false);
    expect(existsSync(`${facts}.${process.pid}.abc123.tmp`)).toBe(false);
  });

  it('removeHistory removes both forms, orphaned files, and tmp leftovers of any name', () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(plain, 'plain');
    writeFileSync(compressed, 'br');
    writeFileSync(`${plain}.tmp`, 'plain-tmp');
    writeFileSync(`${compressed}.tmp`, 'br-tmp');
    writeFileSync(`${compressed}.${process.pid}.abc123.tmp`, 'pid-tmp');
    writeFileSync(`${plain}.${process.pid}.def456.tmp`, 'plain-pid-tmp');
    writeFileSync(`${compressed}.corrupt`, 'br-corrupt');
    writeFileSync(`${compressed}.orphaned`, 'br-orphaned');
    writeFileSync(`${compressed}.orphaned.1`, 'br-orphaned-1');
    writeFileSync(`${compressed}.orphaned.2`, 'br-orphaned-2');
    removeHistory(dataDir, id);
    expect(existsSync(plain)).toBe(false);
    expect(existsSync(compressed)).toBe(false);
    expect(existsSync(`${plain}.tmp`)).toBe(false);
    expect(existsSync(`${compressed}.tmp`)).toBe(false);
    expect(existsSync(`${compressed}.${process.pid}.abc123.tmp`)).toBe(false);
    expect(existsSync(`${plain}.${process.pid}.def456.tmp`)).toBe(false);
    expect(existsSync(`${compressed}.corrupt`)).toBe(false);
    expect(existsSync(`${compressed}.orphaned`)).toBe(false);
    expect(existsSync(`${compressed}.orphaned.1`)).toBe(false);
    expect(existsSync(`${compressed}.orphaned.2`)).toBe(false);
  });

  it('readHistoryText and openHistorySource return undefined when neither form exists', async () => {
    const { dataDir, id } = setup();
    expect(readHistoryText(dataDir, id)).toBeUndefined();
    expect(await openHistorySource(dataDir, id)).toBeUndefined();
  });

  it('streams from an open plain source after the file is compressed away', async () => {
    const { dataDir, id, plain } = setup();
    const original = transcript();
    writeFileSync(plain, original);
    const source = await openHistorySource(dataDir, id);
    expect(source).toBeDefined();
    try {
      expect(await compressHistory(dataDir, id, () => true)).toBe('compressed');
      expect(existsSync(plain)).toBe(false);
      expect((await collect(source!.stream(0))).toString('utf8')).toBe(original);
    } finally {
      await source!.close();
    }
  });

  it.each([
    ['corrupt', Buffer.from([0xff, 0x00, 0x01, 0xaa])],
    ['0-byte', Buffer.alloc(0)],
  ] as const)('treats a %s compressed transcript as missing', async (_label, bytes) => {
    const { dataDir, id, compressed } = setup();
    writeFileSync(compressed, bytes);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(readHistoryText(dataDir, id)).toBeUndefined();
      expect(await openHistorySource(dataDir, id)).toBeUndefined();
      expect(readFileSync(compressed).equals(bytes)).toBe(true);
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]![0])).toContain(compressed);
      const calls = warn.mock.calls.length;
      expect(readHistoryText(dataDir, id)).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(calls);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['corrupt', Buffer.from([0xff, 0x00, 0x01, 0xaa])],
    ['0-byte', Buffer.alloc(0)],
  ] as const)('renames an undecodable %s .br so restore does not throw', (_label, bytes) => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(compressed, bytes);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => restoreHistory(dataDir, id)).not.toThrow();
      expect(existsSync(plain)).toBe(false);
      expect(existsSync(compressed)).toBe(false);
      expect(readFileSync(`${compressed}.corrupt`).equals(bytes)).toBe(true);
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]![0])).toContain(compressed);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps successive undecodable .br restores as unique .corrupt files', () => {
    const { dataDir, id, plain, compressed } = setup();
    const first = Buffer.from([0xff, 0x00, 0x01, 0xaa]);
    const second = Buffer.from([0xbb, 0xcc, 0xdd, 0xee]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      writeFileSync(compressed, first);
      restoreHistory(dataDir, id);
      writeFileSync(compressed, second);
      restoreHistory(dataDir, id);
      expect(existsSync(plain)).toBe(false);
      expect(existsSync(compressed)).toBe(false);
      expect(readFileSync(`${compressed}.corrupt`).equals(first)).toBe(true);
      expect(readFileSync(`${compressed}.corrupt.1`).equals(second)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('writes a per-process tmp name during compress and never overwrites .br.orphaned', async () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(plain, 'keep');
    const orphaned = `${compressed}.orphaned`;
    writeFileSync(orphaned, 'old-orphan');
    let sawPidTmp = false;
    expect(await compressHistory(dataDir, id, () => {
      sawPidTmp = readdirSync(join(dataDir, 'runs')).some(
        (name) => name.startsWith(`${id}.ndjson.br.${process.pid}.`) && name.endsWith('.tmp'),
      );
      return true;
    })).toBe('compressed');
    expect(sawPidTmp).toBe(true);
    expect(existsSync(plain)).toBe(false);
    expect(existsSync(compressed)).toBe(true);
    expect(readFileSync(orphaned, 'utf8')).toBe('old-orphan');
    expect(historyPaths(dataDir, id).orphaned).toBe(orphaned);
  });

  it('orphans a non-prefix .br instead of renaming over it', async () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(plain, 'new');
    const encodedOld = br('old');
    writeFileSync(compressed, encodedOld);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await compressHistory(dataDir, id, () => true)).toBe('compressed');
      expect(existsSync(plain)).toBe(false);
      expect(brotliDecompressSync(readFileSync(compressed)).toString()).toBe('new');
      expect(readFileSync(`${compressed}.orphaned`).equals(encodedOld)).toBe(true);
      expect(leftoverTmp(dataDir)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('uses a unique orphan suffix when .orphaned already exists', async () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(plain, 'new');
    const encodedOld = br('old');
    writeFileSync(compressed, encodedOld);
    writeFileSync(`${compressed}.orphaned`, 'already');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await compressHistory(dataDir, id, () => true)).toBe('compressed');
      expect(readFileSync(`${compressed}.orphaned`, 'utf8')).toBe('already');
      expect(readFileSync(`${compressed}.orphaned.1`).equals(encodedOld)).toBe(true);
      expect(brotliDecompressSync(readFileSync(compressed)).toString()).toBe('new');
      expect(existsSync(plain)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('overwrites a .br whose decoded bytes are a prefix of the plain file', async () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(plain, 'ABCDEF');
    writeFileSync(compressed, br('ABC'));
    expect(await compressHistory(dataDir, id, () => true)).toBe('compressed');
    expect(existsSync(plain)).toBe(false);
    expect(existsSync(`${compressed}.orphaned`)).toBe(false);
    expect(brotliDecompressSync(readFileSync(compressed)).toString()).toBe('ABCDEF');
  });

  it('returns changed when an existing .br is replaced mid-job', async () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(plain, 'new');
    writeFileSync(compressed, br('old'));
    const replacement = br('other');
    expect(await compressHistory(dataDir, id, () => {
      writeFileSync(compressed, replacement);
      return true;
    })).toBe('changed');
    expect(readFileSync(plain, 'utf8')).toBe('new');
    expect(readFileSync(compressed).equals(replacement)).toBe(true);
    expect(existsSync(`${compressed}.orphaned`)).toBe(false);
    expect(leftoverTmp(dataDir)).toEqual([]);
  });

  it('returns changed when a same-size .br is rename-replaced with mtime restored', async () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(plain, 'new');
    const originalBr = br('old');
    writeFileSync(compressed, originalBr);
    const stamp = Math.floor(Date.now() / 1000);
    utimesSync(compressed, stamp, stamp);
    const inoBefore = statSync(compressed).ino;
    const replacement = Buffer.alloc(originalBr.length, 0x7e);
    expect(await compressHistory(dataDir, id, () => {
      const swap = `${compressed}.swap`;
      writeFileSync(swap, replacement);
      utimesSync(swap, stamp, stamp);
      renameSync(swap, compressed);
      expect(statSync(compressed).ino).not.toBe(inoBefore);
      expect(statSync(compressed).size).toBe(originalBr.length);
      return true;
    })).toBe('changed');
    expect(readFileSync(plain, 'utf8')).toBe('new');
    expect(readFileSync(compressed).equals(replacement)).toBe(true);
    expect(existsSync(`${compressed}.orphaned`)).toBe(false);
    expect(leftoverTmp(dataDir)).toEqual([]);
  });

  it('restore uses a unique orphan suffix so a non-prefix .br is never left in place', () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(plain, 'A');
    const encodedB = br('B');
    writeFileSync(compressed, encodedB);
    writeFileSync(`${compressed}.orphaned`, 'already');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      restoreHistory(dataDir, id);
      expect(existsSync(compressed)).toBe(false);
      expect(readFileSync(plain, 'utf8')).toBe('A');
      expect(readFileSync(`${compressed}.orphaned`, 'utf8')).toBe('already');
      expect(readFileSync(`${compressed}.orphaned.1`).equals(encodedB)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('fills a positional read across short handle reads', async () => {
    const a = setup();
    const b = setup();
    const original = transcript();
    writeFileSync(a.plain, original);
    writeFileSync(b.plain, original);
    expect(await compressHistory(b.dataDir, b.id, () => true)).toBe('compressed');
    const actualOpen = fsPromises.open;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const file = await actualOpen(...args);
      if (args[0] === a.plain) {
        const actualRead = file.read.bind(file);
        Object.defineProperty(file, 'read', {
          value: async (buffer: Buffer, offset?: number, length?: number, position?: number | null) => {
            const limited = Math.min(length ?? buffer.length, 7);
            return actualRead(buffer, offset ?? 0, limited, position ?? 0);
          },
        });
      }
      return file;
    });
    const plainSource = await openHistorySource(a.dataDir, a.id);
    const compressedSource = await openHistorySource(b.dataDir, b.id);
    expect(plainSource).toBeDefined();
    expect(compressedSource).toBeDefined();
    try {
      const expected = await compressedSource!.read(100, 500);
      expect(expected).toHaveLength(500);
      expect(await plainSource!.read(100, 500)).toEqual(expected);
    } finally {
      await plainSource!.close();
      await compressedSource!.close();
    }
  });

  it('loops short reads until the .br decodes to the full original', async () => {
    const { dataDir, id, plain, compressed } = setup();
    const original = 'abcdefghijklmnopqrstuvwxyz\n'.repeat(20);
    writeFileSync(plain, original);
    const actualOpen = fsPromises.open;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const file = await actualOpen(...args);
      if (args[0] === plain) {
        const actualRead = file.read.bind(file);
        Object.defineProperty(file, 'read', {
          value: async (buffer: Buffer, offset?: number, length?: number, position?: number | null) => {
            const limited = Math.min(length ?? buffer.length, 7);
            return actualRead(buffer, offset ?? 0, limited, position ?? 0);
          },
        });
      }
      return file;
    });
    expect(await compressHistory(dataDir, id, () => true)).toBe('compressed');
    expect(existsSync(plain)).toBe(false);
    expect(brotliDecompressSync(readFileSync(compressed)).equals(Buffer.from(original))).toBe(true);
    expect(leftoverTmp(dataDir)).toEqual([]);
  });

  it('returns changed and writes nothing when a read hits EOF early', async () => {
    const { dataDir, id, plain, compressed } = setup();
    const original = 'keep-this-transcript-intact\n';
    writeFileSync(plain, original);
    const actualOpen = fsPromises.open;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const file = await actualOpen(...args);
      if (args[0] === plain) {
        Object.defineProperty(file, 'read', {
          value: async (buffer: Buffer) => ({ bytesRead: 0, buffer }),
        });
      }
      return file;
    });
    expect(await compressHistory(dataDir, id, () => true)).toBe('changed');
    expect(readFileSync(plain, 'utf8')).toBe(original);
    expect(existsSync(compressed)).toBe(false);
    expect(leftoverTmp(dataDir)).toEqual([]);
  });

  it('remembers oversized decoded lengths but reads the bytes again for random access', async () => {
    const { dataDir, id, compressed } = setup();
    const size = 16 * 1024 * 1024 + 1;
    writeFileSync(compressed, br(Buffer.alloc(size)));
    const stamp = statSync(compressed, { bigint: true });
    const reads = vi.spyOn(fsPromises, 'readFile');
    await loadArchive(dataDir, id);
    await expectNoReplayStream(dataDir, id, size);
    await loadArchive(dataDir, id);
    expect(reads.mock.calls.filter(([path]) => path === compressed)).toHaveLength(2);
    clearDecodedHistoryCache();
    expect(cachedArchiveSize(compressed, stamp)).toBeUndefined();
  });

  it('bounds size-only records after the eight decoded buffers fill', async () => {
    clearDecodedHistoryCache();
    const { dataDir } = setup();
    const bytes = br('🌍');
    for (let i = 0; i < 73; i++) {
      writeFileSync(historyPaths(dataDir, String(i)).compressed, bytes);
      await loadArchive(dataDir, String(i));
    }
    const cached = (id: string) => {
      const path = historyPaths(dataDir, id).compressed;
      return cachedArchiveSize(path, statSync(path, { bigint: true }));
    };
    expect(cached('0')).toBeUndefined();
    expect(cached('1')).toBe(4);
    expect(cached('72')).toBe(4);
  });

  it('revalidates an evicted archive and streams non-EOF cursors and plain history', async () => {
    const { dataDir, id, plain, compressed } = setup();
    writeFileSync(compressed, br('first'));
    await loadArchive(dataDir, id);
    for (let i = 0; i < 8; i++) {
      writeFileSync(historyPaths(dataDir, String(i)).compressed, br('other'));
      await loadArchive(dataDir, String(i));
    }
    const read = (offset: number, signal = new AbortController().signal) =>
      collect(Readable.from(streamHistoryAfter(dataDir, id, offset, signal)));
    expect(cachedArchiveSize(compressed, statSync(compressed, { bigint: true }))).toBe(5);
    await expectNoReplayStream(dataDir, id, 5);
    expect((await read(1)).toString()).toBe('irst');
    await expect(read(6)).rejects.toMatchObject({ status: 409 });
    await expect(read(5, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    writeFileSync(plain, 'first plain');
    expect((await read(5)).toString()).toBe(' plain');
    rmSync(plain);
    writeFileSync(plain, br('first replacement'));
    renameSync(plain, compressed);
    expect((await read(5)).toString()).toBe(' replacement');
    writeFileSync(compressed, Buffer.from([255]));
    await expect(read(5)).rejects.toThrow();
  });

  it('caches and deduplicates decoded .ndjson.br reads until the archive stamp changes', async () => {
    clearDecodedHistoryCache();
    const { dataDir, id, plain, compressed } = setup();
    const first = '{"seq":1,"ts":"2026-07-30T00:00:00.000Z","type":"note","message":"v1"}\n';
    writeFileSync(plain, first);
    expect(await compressHistory(dataDir, id, () => true)).toBe('compressed');

    const readSpy = vi.spyOn(fsPromises, 'readFile');
    try {
      const [a, b] = await Promise.all([openHistorySource(dataDir, id), openHistorySource(dataDir, id)]);
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      expect((await collect(a!.stream(0))).toString('utf8')).toBe(first);
      expect((await collect(b!.stream(0))).toString('utf8')).toBe(first);
      await a!.close();
      await b!.close();

      // A third open reuses the cached decoded buffer without reading disk again.
      const c = await openHistorySource(dataDir, id);
      expect((await collect(c!.stream(0))).toString('utf8')).toBe(first);
      await c!.close();
      expect(readSpy.mock.calls.filter(([path]) => path === compressed)).toHaveLength(1);

      // Replacing the archive changes its stat stamp and invalidates the cache.
      const second = `${first}{"seq":2,"ts":"2026-07-30T00:00:01.000Z","type":"note","message":"v2"}\n`;
      writeFileSync(compressed, brotliCompressSync(Buffer.from(second)));
      const d = await openHistorySource(dataDir, id);
      expect((await collect(d!.stream(0))).toString('utf8')).toBe(second);
      await d!.close();
      expect(readSpy.mock.calls.filter(([path]) => path === compressed)).toHaveLength(2);
    } finally {
      readSpy.mockRestore();
      clearDecodedHistoryCache();
    }
  });
});
