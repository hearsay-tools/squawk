import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import * as history from './event-history.ts';
import { readHistoryContext } from './history-context-cache.ts';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function plan(seq: number, text = 'first') {
  return JSON.stringify({ seq, ts: new Date(0).toISOString(), type: 'plan.updated', plan: [{ text }] }) + '\n';
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'history-context-'));
  roots.push(root);
  mkdirSync(join(root, 'runs'));
  const file = join(root, 'runs', 'task.ndjson');
  writeFileSync(file, plan(1));
  const projection = history.transcriptFor(() => root);
  const read = (asks: number[] = []) => readHistoryContext(root, 'task', asks, projection);
  return { root, file, projection, read };
}

it('reuses the scan, not mutable events or the previous projection', async () => {
  const { read, projection } = fixture();
  const scan = vi.spyOn(history, 'deriveRunContextEvents');
  const project = vi.spyOn(projection, 'events');
  const first = await read();
  first.contextEvents[0]!.plan = [];
  project.mockResolvedValueOnce([]);
  expect((await read()).contextEvents).toEqual([]);
  expect((await read()).contextEvents).toMatchObject([{ plan: [{ text: 'first' }] }]);
  expect(project).toHaveBeenLastCalledWith('task', expect.any(Array), false);
  expect(scan).toHaveBeenCalledTimes(1);
});

it('tracks appends, same-size replacements, deletion and plain precedence over an archive', async () => {
  const { file, read } = fixture();
  expect((await read()).asOfSeq).toBe(1);
  appendFileSync(file, plan(2));
  expect((await read()).asOfSeq).toBe(2);
  writeFileSync(`${file}.tmp`, plan(3) + plan(4));
  renameSync(`${file}.tmp`, file);
  expect((await read()).asOfSeq).toBe(4);
  rmSync(file);
  expect((await read()).asOfSeq).toBe(0);
  writeFileSync(`${file}.br`, brotliCompressSync(plan(5)));
  expect((await read()).asOfSeq).toBe(5);
  writeFileSync(file, plan(6));
  expect((await read()).asOfSeq).toBe(6);
});

it('rechecks open question sequences without a transcript write', async () => {
  const { file, read } = fixture();
  writeFileSync(file, JSON.stringify({ type: 'ask.requested', seq: 1, ts: new Date(0).toISOString(), requestId: 'ask',
    cardId: '00000000-0000-4000-8000-000000000001', questions: [{ header: 'Choice', question: 'Choose?' }] }));
  expect((await read()).contextEvents).toEqual([]);
  expect((await read([1])).contextEvents).toMatchObject([{ seq: 1 }]);
  expect((await read()).contextEvents).toEqual([]);
});

it('retries failed scans and does not publish a result under a racing append', async () => {
  const { file, read } = fixture();
  const derive = history.deriveRunContextEvents;
  const scan = vi.spyOn(history, 'deriveRunContextEvents').mockResolvedValueOnce({ contextEvents: [], asOfSeq: 0 });
  expect((await read()).asOfSeq).toBe(0);
  scan.mockImplementationOnce(async (...args) => {
    const result = await derive(...args);
    appendFileSync(file, plan(2));
    return result;
  });
  expect((await read()).asOfSeq).toBe(1);
  expect((await read()).asOfSeq).toBe(2);
  expect(scan).toHaveBeenCalledTimes(3);
});

it('skips oversized snapshots and evicts old runs', async () => {
  const { root, file, projection, read } = fixture();
  const scan = vi.spyOn(history, 'deriveRunContextEvents');
  writeFileSync(file, plan(1, 'x'.repeat(65536)));
  await read();
  await read();
  expect(scan).toHaveBeenCalledTimes(2);
  writeFileSync(file, plan(2));
  await read();
  for (let i = 0; i < 16; i++) {
    writeFileSync(join(root, 'runs', `${i}.ndjson`), plan(1));
    await readHistoryContext(root, String(i), [], projection);
  }
  scan.mockClear();
  await read();
  expect(scan).toHaveBeenCalledTimes(1);
});
