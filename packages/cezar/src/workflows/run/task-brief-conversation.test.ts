// real-clock: fixed dates are stored in events, never compared with now.
import '../../core-registries.testkit.ts';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDecodedHistoryCache, historyPaths } from '../../runs/history-file.ts';
import { readBriefConversation } from './task-brief-conversation.ts';

vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>() }));

const KB = 1024;
const CHUNK = 64 * KB;
const LIMITS = { operatorBytes: 24 * KB, assistant: 3 };
const ID = 'run-1';
/** Three bytes for each character, so the borders of a long line's chunks fall inside characters. */
const wide = (bytes: number) => '€'.repeat(Math.ceil(bytes / 3));
const line = (event: Record<string, unknown>) => `${JSON.stringify({ ts: '2098-01-01T00:00:00.000Z', ...event })}\n`;
const operator = (text: string) => line({ type: 'user-message', text });
const OUTPUT = line({ type: 'tool-result', output: wide(150 * KB) });
const WORK = line({ type: 'tool-call', name: 'Read' });

let dataDir: string;
let paths: ReturnType<typeof historyPaths>;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cez-brief-conversation-'));
  mkdirSync(join(dataDir, 'runs'));
  paths = historyPaths(dataDir, ID);
});
afterEach(() => {
  vi.restoreAllMocks();
  clearDecodedHistoryCache();
  rmSync(dataDir, { recursive: true, force: true });
});

const read = () => readBriefConversation(dataDir, ID, LIMITS);
const operatorTexts = async () => (await read())?.operator.map(said => said.text);

/** Watches the transcript's file handle; `onRead` runs before each read. */
function watchFile(onRead: () => void = () => {}) {
  const seen = { lengths: [] as number[], opened: 0, closed: 0 };
  const open = fsPromises.open;
  vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    seen.opened += 1;
    const readAt = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number; buffer: Buffer }>;
    const close = handle.close.bind(handle);
    handle.read = ((buffer: Buffer, offset: number, length: number, position: number) => {
      onRead();
      seen.lengths.push(length);
      return readAt(buffer, offset, length, position);
    }) as typeof handle.read;
    handle.close = () => { seen.closed += 1; return close(); };
    return handle;
  });
  return seen;
}
const total = (lengths: readonly number[]) => lengths.reduce((sum, length) => sum + length, 0);

describe('the transcript read of a brief (hearsay-tools/squawk#5701)', () => {
  it('goes back to an only operator message in the first line, one chunk at a time', async () => {
    writeFileSync(paths.plain, operator('build it') + OUTPUT.repeat(4) + WORK);
    const seen = watchFile();
    expect(await read()).toMatchObject({ worked: true, operator: [{ text: 'build it' }] });
    expect(total(seen.lengths)).toBe(statSync(paths.plain).size);
    expect(Math.max(...seen.lengths)).toBe(CHUNK);
    expect(seen).toMatchObject({ opened: 1, closed: 1 });
  });

  it('stops when it has enough, and closes the file', async () => {
    const enough = operator(wide(LIMITS.operatorBytes)) + line({ type: 'text', text: 'done' }).repeat(40) + WORK;
    writeFileSync(paths.plain, OUTPUT.repeat(4) + enough);
    const seen = watchFile();
    expect(await read()).toMatchObject({ worked: true });
    expect(total(seen.lengths)).toBeLessThan(statSync(paths.plain).size / 2);
    expect(seen).toMatchObject({ opened: 1, closed: 1 });
  });

  it('keeps a line longer than its chunks whole, with characters across their borders', async () => {
    const long = `start ${wide(4 * CHUNK)} end`;
    writeFileSync(paths.plain, operator('older') + operator(long) + OUTPUT + WORK);
    expect((await operatorTexts())?.[0]).toBe(long);
  });

  it('joins the chunks of a long line once', async () => {
    writeFileSync(paths.plain, operator('build it') + line({ type: 'tool-result', output: wide(32 * CHUNK) }) + WORK);
    const concat = vi.spyOn(Buffer, 'concat');
    expect(await operatorTexts()).toEqual(['build it']);
    const joined = concat.mock.results.map(result => (result.value as Buffer).length);
    expect(total(joined)).toBeLessThan(2 * statSync(paths.plain).size);
  });

  it('gives the same from a compressed transcript', async () => {
    const text = operator('build it') + OUTPUT.repeat(2) + line({ type: 'text', text: 'I read the spec.' }) + operator(`go on ${wide(KB)}`) + WORK;
    writeFileSync(paths.plain, text);
    const plain = await read();
    expect(plain?.operator).toHaveLength(2);
    rmSync(paths.plain);
    writeFileSync(paths.compressed, brotliCompressSync(text));
    expect(await read()).toEqual(plain);
  });

  it('lets other work run between the chunks of a compressed transcript', async () => {
    const text = operator('build it') + OUTPUT.repeat(4) + WORK;
    writeFileSync(paths.compressed, brotliCompressSync(text));
    await read();
    // The archive is decoded now, so this read waits for nothing else.
    let turns = 0;
    let counting: NodeJS.Immediate;
    const count = () => { turns += 1; counting = setImmediate(count); };
    counting = setImmediate(count);
    try { await read(); } finally { clearImmediate(counting); }
    expect(turns).toBeGreaterThanOrEqual(Math.floor(Buffer.byteLength(text) / CHUNK));
  });

  it('leaves out a line that is not complete, and lines that come while it reads', async () => {
    const half = operator('not complete').slice(0, -8);
    writeFileSync(paths.plain, operator('build it') + OUTPUT + WORK + half);
    const late = vi.fn(() => { appendFileSync(paths.plain, `${operator('late')}${half}`); });
    watchFile(late);
    expect(await operatorTexts()).toEqual(['build it']);
    expect(late).toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['missing', () => {}],
    ['compressed and damaged', () => { writeFileSync(paths.compressed, Buffer.from([0xff, 0x00, 0x01, 0xaa])); }],
  ])('gives nothing for a transcript that is %s', async (_name, write) => {
    vi.spyOn(console, 'warn').mockReturnValue();
    write();
    expect(await read()).toBeUndefined();
  });
});
