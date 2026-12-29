import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cachedRunIndex } from './run-index-cache.ts';

/** The time every file reports, so that two writes always carry equal timestamps. */
const stamp = vi.hoisted(() => ({ ns: 0n }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    statSync: (path: string, options: { bigint: true; throwIfNoEntry: false }) => {
      const stat = real.statSync(path, options);
      return stat && Object.assign(stat, { mtimeNs: stamp.ns, ctimeNs: stamp.ns });
    },
  };
});

const WRITTEN_AT = Date.parse('2026-01-01T00:00:00Z');
const LARGE = 5 * 1024 * 1024;

describe('cachedRunIndex', () => {
  let dir: string;
  let reads: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'run-index-cache-'));
    reads = 0;
    vi.useFakeTimers({ toFake: ['Date'], now: WRITTEN_AT });
    stamp.ns = BigInt(WRITTEN_AT) * 1_000_000n;
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (file: string, text: string, size = text.length) =>
    writeFileSync(join(dir, file), text.padEnd(size));
  /** The first characters of `file`, through the cache. */
  const read = (file: string, during?: () => void) => cachedRunIndex(dir, {}, () => {
    reads++;
    const title = readFileSync(join(dir, file), 'utf8').slice(0, 3);
    during?.();
    return { runs: [{ title }] as never, truncated: false };
  }).runs[0]?.title;
  const elapse = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it.each(['runs.db', 'runs.db-wal', 'runs.json'])('shows a same-size write to %s with equal timestamps', (file) => {
    write(file, 'old');
    expect(read(file)).toBe('old');
    write(file, 'new');
    expect(read(file)).toBe('new');
  });

  it('shows a write with equal timestamps that is first read after the files are old', () => {
    write('runs.json', 'old');
    expect(read('runs.json')).toBe('old');
    write('runs.json', 'new');
    elapse(60_000);
    expect(read('runs.json')).toBe('new');
  });

  it('shows a write with equal timestamps made during the read', () => {
    write('runs.json', 'old');
    expect(read('runs.json', () => write('runs.json', 'new'))).toBe('old');
    expect(read('runs.json')).toBe('new');
  });

  it('reuses an index of unchanged files while they are recent and after', () => {
    write('runs.json', 'old');
    read('runs.json');
    read('runs.json');
    elapse(60_000);
    read('runs.json');
    read('runs.json');
    expect(reads).toBe(1);
  });

  it('shows a write to a large file with equal timestamps and caches it once it is old', () => {
    write('runs.db', 'old', LARGE);
    expect(read('runs.db')).toBe('old');
    write('runs.db', 'new', LARGE);
    expect(read('runs.db')).toBe('new');
    elapse(60_000);
    reads = 0;
    read('runs.db');
    read('runs.db');
    expect(reads).toBe(1);
  });

  it('shows a same-size write when the file time is ahead of the clock', () => {
    elapse(-3_600_000);
    write('runs.json', 'old');
    expect(read('runs.json')).toBe('old');
    write('runs.json', 'new');
    expect(read('runs.json')).toBe('new');
  });
});
