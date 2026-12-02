import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLiveTrace, liveTraceFiles } from './live-trace.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-trace-'));
  dirs.push(dir);
  return dir;
};
const lines = (file: string) => existsSync(file)
  ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
  : [];

describe('createLiveTrace', () => {
  it('traces nothing when the variable is unset or empty', () => {
    const warnings: string[] = [];
    expect(createLiveTrace({}, message => warnings.push(message))).toBeUndefined();
    expect(createLiveTrace({ HSQ_LIVE_TRACE: ' ' }, message => warnings.push(message))).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it('refuses a relative path with one warning', () => {
    const warnings: string[] = [];
    expect(createLiveTrace({ CEZ_LIVE_TRACE: 'trace.ndjson' }, message => warnings.push(message))).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining('must be an absolute file path')]);
  });

  it('writes numbered lines with a payload digest, and empties the file at boot', async () => {
    const file = join(scratch(), 'trace.ndjson');
    writeFileSync(file, 'old boot\n');
    const trace = createLiveTrace({ HSQ_LIVE_TRACE: file })!;
    trace.record('attach', 'home:recovery', { client: 1 });
    trace.record('publish', 'home:recovery', { data: { files: ['x'.repeat(300)] }, sent: [1], held: [] });
    await trace.close();
    const [attach, publish] = lines(file);
    expect(attach).toMatchObject({ seq: 1, event: 'attach', topic: 'home:recovery', client: 1 });
    expect(publish).toMatchObject({ seq: 2, event: 'publish', sent: [1], held: [] });
    const data = publish!.data as { sha256: string; bytes: number; preview: string };
    expect(data.sha256).toMatch(/^[0-9a-f]{16}$/);
    expect(data.bytes).toBe(JSON.stringify({ files: ['x'.repeat(300)] }).length);
    expect(data.preview).toHaveLength(200);
    expect(readFileSync(file, 'utf8')).not.toContain('old boot');
  });

  it('empties both files at boot, so an older boot never mixes into the trace', async () => {
    const file = join(scratch(), 'trace.ndjson');
    writeFileSync(`${file}.1`, `${JSON.stringify({ seq: 900, topic: 'old' })}\n`);
    const trace = createLiveTrace({ HSQ_LIVE_TRACE: file })!;
    trace.record('attach', 'topic', { client: 1 });
    await trace.close();
    expect(lines(`${file}.1`)).toEqual([]);
    expect(lines(file).map(line => line.seq)).toEqual([1]);
  });

  it('never reopens a file before its stream closed, and a burst stays within twice the limit', async () => {
    const file = join(scratch(), 'trace.ndjson');
    const trace = createLiveTrace({ HSQ_LIVE_TRACE: file }, () => undefined, 250)!;
    for (let index = 0; index < 12; index += 1) trace.record('attach', `topic-${index}`, { client: index });
    await trace.close();
    const [first, second] = liveTraceFiles(file).map(path => lines(path));
    for (const path of liveTraceFiles(file)) expect(readFileSync(path).length).toBeLessThanOrEqual(2 * 250 + 200);
    const kept = [...first!, ...second!].filter(line => line.event === 'attach').map(line => line.seq as number);
    const dropped = second!.at(-1)!;
    expect(dropped).toMatchObject({ event: 'dropped', count: 12 - kept.length });
    expect(kept.length).toBeLessThan(12);
    // Nothing is lost silently: kept lines run in order, and the last line counts the rest.
    expect(kept).toEqual(Array.from({ length: kept.length }, (_, index) => index + 1));
  });

  it('after a burst, the dropped count comes right before the next written event', async () => {
    const file = join(scratch(), 'trace.ndjson');
    const trace = createLiveTrace({ HSQ_LIVE_TRACE: file }, () => undefined, 250)!;
    for (let index = 0; index < 12; index += 1) trace.record('attach', `topic-${index}`, { client: index });
    // Once the first file's stream has closed, the next event switches back to it and writes.
    await vi.waitFor(() => { // bound: a closed file stream takes milliseconds; 5 s only ends a hang.
      trace.record('attach', 'late', { client: 99 });
      expect(readFileSync(file, 'utf8')).toContain('"late"');
    }, { timeout: 5_000 });
    await trace.close();
    const all = liveTraceFiles(file).flatMap(lines).sort((a, b) => (a.seq as number) - (b.seq as number));
    const firstLate = all.findIndex(line => line.topic === 'late');
    expect(all[firstLate - 1]).toMatchObject({ event: 'dropped' });
    // Switching back empties the older file, so the trace starts later, but it has no gap.
    const first = all[0]!.seq as number;
    expect(all.map(line => line.seq)).toEqual(Array.from({ length: all.length }, (_, index) => first + index));
  });

  it('continues in its second file at the size limit', async () => {
    const file = join(scratch(), 'trace.ndjson');
    const trace = createLiveTrace({ HSQ_LIVE_TRACE: file }, () => undefined, 250)!;
    for (let index = 0; index < 4; index += 1) trace.record('attach', `topic-${index}`, { client: index });
    await trace.close();
    const [first, second] = liveTraceFiles(file).map(path => lines(path).map(line => line.seq as number));
    expect(first!.length).toBeGreaterThan(0);
    expect(second!.at(-1)).toBe(4);
    expect([...first!, ...second!]).toEqual([1, 2, 3, 4]);
  });

  it('stops after a write error with one warning', async () => {
    const warnings: string[] = [];
    const trace = createLiveTrace({ HSQ_LIVE_TRACE: join(scratch(), 'missing-dir', 'trace.ndjson') }, message => warnings.push(message))!;
    await new Promise<void>((resolve) => {
      const poll = () => (warnings.length ? resolve() : setImmediate(poll));
      poll();
    });
    trace.record('attach', 'topic', { client: 1 });
    expect(warnings).toEqual([expect.stringContaining('the live-topic trace stopped')]);
    await trace.close();
  });
});
