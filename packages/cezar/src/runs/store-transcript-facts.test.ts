import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { historyPaths } from './history-file.ts';
import { TranscriptFactsQueue } from './transcript-facts-queue.ts';
import { ColdReadCache } from './cold-reads.ts';
import { RUNS_DB_FILE, RunDatabase } from './run-database.ts';
import { RunQueriesTopic, type QueriesState } from './run-queries.ts';
import { RunStore } from './store.ts';
import { countTranscriptReads, restoreTranscriptReads } from './transcript-reads.testkit.ts';
import { seedSettledFamily } from '../workflows/delegation-reconcile.testkit.ts';
import { setRunStatus, hasPendingAsk } from './run-store.testkit.ts';
import { sealTestRunSlots } from './removal-slots.testkit.ts';

// Runs are deleted or reclaimed here; no feature's slot is part of what these cases check.
sealTestRunSlots();

const questions = [{ header: 'Pick', question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }];
const dirs: string[] = [];
const stores: RunStore[] = [];

function openStore(dir = mkdtempSync(join(tmpdir(), 'cez-store-facts-'))): { dir: string; store: RunStore } {
  if (!dirs.includes(dir)) dirs.push(dir);
  const store = RunStore.open(dir);
  stores.push(store);
  return { dir, store };
}

afterEach(() => {
  restoreTranscriptReads();
  while (stores.length > 0) stores.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('RunStore transcript facts (#880)', () => {
  // hearsay-tools/cezarion#1059: reopening a store with runs that never emitted booted a facts
  // Worker for nothing; across runs/store.test.ts that was ~200 workers outliving their tests.
  it('warms runs that have no transcript without starting a worker', async () => {
    const { dir, store } = openStore();
    for (let i = 0; i < 3; i++) store.createRun({ title: `t${i}`, workflow: 'w', task: 'task', steps: [] });
    store.close();
    stores.pop();
    const dispatch = vi.spyOn(Worker.prototype, 'postMessage');
    try {
      const reopened = openStore(dir).store;
      await reopened.transcriptFacts.factsWarmIdle();
      expect(reopened.queries.listRunSummaries().runs).toHaveLength(3);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      dispatch.mockRestore();
    }
  });

  it('appendEvent keeps the pending-ask fact without re-reading the transcript', () => {
    const { store } = openStore();
    const run = store.createRun({ title: 't', workflow: 'w', task: 'task', steps: [] });
    for (let i = 0; i < 200; i++) store.eventLog.appendEvent(run.id, { type: 'text', text: `token ${i}` });
    const reads = countTranscriptReads();
    const ask = store.eventLog.appendEvent(run.id, { type: 'ask.requested', requestId: 'q', questions });
    expect(hasPendingAsk(store, run.id)).toBe(true);
    store.eventLog.appendEvent(run.id, { type: 'human-input-delivered', askSeq: ask.seq });
    expect(hasPendingAsk(store, run.id)).toBe(false);
    expect(reads.counts.files).toEqual([]);
    expect(store.transcriptFacts.transcriptFacts(run.id).pendingAsk).toBeUndefined();
  });

  it('answers projection lookups from the index', () => {
    const { store } = openStore();
    const run = store.createRun({ title: 't', workflow: 'w', task: 'task', steps: [] });
    store.eventLog.appendEvent(run.id, { type: 'conversation-message', projectionId: 'conversation-message:m:queued' });
    expect(store.eventLog.hasProjection(run.id, 'conversation-message:m:queued')).toBe(true);
    expect(store.eventLog.hasProjection(run.id, 'conversation-message:m:delivered')).toBe(false);
  });

  it('rehydrates seq from the facts after reopen', () => {
    const { dir, store } = openStore();
    const run = store.createRun({ title: 't', workflow: 'w', task: 'task', steps: [] });
    for (let i = 0; i < 3; i++) store.eventLog.appendEvent(run.id, { type: 'text', text: `t${i}` });
    store.close(); stores.pop();
    const reopened = openStore(dir).store;
    const reads = countTranscriptReads();
    expect(reopened.eventLog.appendEvent(run.id, { type: 'text', text: 'after' }).seq).toBe(4);
    expect(reads.counts.files).toEqual([]);
  });

  it('appending to an archived run keeps facts without a rebuild', async () => {
    const { dir, store } = openStore();
    const run = store.createRun({ title: 't', workflow: 'w', task: 'task', steps: [] });
    store.eventLog.appendEvent(run.id, { type: 'conversation-message', projectionId: 'p:before' });
    setRunStatus(store, run.id, RUN_STATUS.done, { finishedAt: new Date().toISOString() });
    store.archive.setArchived(run.id, true);
    await store.archive.historyIdle();
    expect(existsSync(historyPaths(dir, run.id).plain)).toBe(false);
    const reads = countTranscriptReads();
    store.archive.setArchived(run.id, false);
    store.eventLog.appendEvent(run.id, { type: 'conversation-message', projectionId: 'p:after' });
    expect(store.transcriptFacts.transcriptFacts(run.id).projectionIds).toEqual(['p:before', 'p:after']);
    // Only restoreHistory decodes the archive; the facts never re-read it.
    expect(reads.counts.decompress).toBe(1);
  });

  it('deleting a run removes its facts sidecar', async () => {
    const { dir, store } = openStore();
    const run = store.createRun({ title: 't', workflow: 'w', task: 'task', steps: [] });
    store.eventLog.appendEvent(run.id, { type: 'conversation-message', projectionId: 'p:1' });
    // The index writes changed facts once the current event-loop turn ends.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(existsSync(historyPaths(dir, run.id).facts)).toBe(true);
    store.retention.deleteRun(run.id);
    store.close(); stores.pop();
    expect(existsSync(historyPaths(dir, run.id).facts)).toBe(false);
  });
});

describe('RunStore transcript facts across processes (#880 review)', () => {
  it('sees appends another store made after it cached the facts', () => {
    const { dir, store: a } = openStore();
    const run = a.createRun({ title: 't', workflow: 'w', task: 'task', steps: [] });
    a.eventLog.appendEvent(run.id, { type: 'text', text: 'one' });
    const b = openStore(dir).store;
    expect(b.transcriptFacts.transcriptFacts(run.id).lastSeq).toBe(1); // cached, as warm-up caches a family
    a.eventLog.appendEvent(run.id, { type: 'conversation-message', projectionId: 'p:two' });
    a.eventLog.appendEvent(run.id, { type: 'text', text: 'three' });
    a.close(); stores.splice(stores.indexOf(a), 1);
    expect(b.transcriptFacts.transcriptFacts(run.id).projectionIds).toEqual(['p:two']);
    expect(b.claims.adoptFamily(run.id)).toBeDefined();
    expect(b.eventLog.appendEvent(run.id, { type: 'text', text: 'four' }).seq).toBe(4);
  });
});

describe('RunStore transcript facts off the request path (#880)', () => {
  it('stamps the archive when the compressor runs', async () => {
    const { dir, store } = openStore();
    const run = store.createRun({ title: 't', workflow: 'w', task: 'task', steps: [] });
    store.eventLog.appendEvent(run.id, { type: 'conversation-message', projectionId: 'p:1' });
    setRunStatus(store, run.id, RUN_STATUS.done, { finishedAt: new Date().toISOString() });
    store.archive.setArchived(run.id, true);
    await store.archive.historyIdle();
    const { compressed, facts } = historyPaths(dir, run.id);
    const st = statSync(compressed);
    expect(JSON.parse(readFileSync(facts, 'utf8')).archive).toEqual({ size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
    store.close(); stores.pop();
    const reopened = openStore(dir).store;
    const reads = countTranscriptReads();
    expect(reopened.transcriptFacts.transcriptFacts(run.id).projectionIds).toEqual(['p:1']);
    expect(reads.counts.decompress).toBe(0);
  });

  it('warms conversation families without sync brotli', async () => {
    const { dir, store } = openStore();
    const { parentId, workerId } = seedSettledFamily(store, dir);
    store.eventLog.appendEvent(workerId, { type: 'conversation-message', projectionId: 'p:worker' });
    store.close(); stores.pop();
    // An archive an older Squawk wrote: no sidecar describes it.
    const paths = historyPaths(dir, workerId);
    writeFileSync(paths.compressed, brotliCompressSync(readFileSync(paths.plain)));
    rmSync(paths.plain); rmSync(paths.facts, { force: true });
    rmSync(historyPaths(dir, parentId).facts, { force: true });
    const reads = countTranscriptReads();
    const reopened = openStore(dir).store;
    await reopened.transcriptFacts.factsWarmIdle();
    expect(existsSync(paths.facts)).toBe(true);
    expect(reads.counts.decompress).toBe(0);
    expect(reopened.transcriptFacts.transcriptFacts(workerId).projectionIds).toEqual(['p:worker']);
    expect(reads.counts.decompress).toBe(0);
  });

  it('streams plain and archived events across UTF-8 boundaries and discards a broken archive', async () => {
    const { dir, store } = openStore();
    const run = store.createRun({ title: 't', workflow: 'w', task: 'task', steps: [] });
    const paths = historyPaths(dir, run.id);
    const prefix = '{"seq":1,"ts":"x","type":"text","text":"';
    const text = 'a'.repeat(65_535 - prefix.length) + '🍊' + 'b'.repeat(80_000);
    const expected = [{ seq: 1, ts: 'x', type: 'text', text }, { seq: 2, ts: 'x', type: 'note' }];
    const raw = `${prefix}${text}"}\r\nnot json\n\n${JSON.stringify(expected[1])}`;
    writeFileSync(paths.plain, raw);
    expect(await store.eventLog.readEventsAsync(run.id)).toEqual(expected);
    const encoded = brotliCompressSync(Buffer.from(raw));
    writeFileSync(paths.compressed, encoded);
    rmSync(paths.plain);
    const reads = countTranscriptReads();
    expect(await store.eventLog.readEventsAsync(run.id)).toEqual(expected);
    expect(reads.counts.decompress).toBe(0);
    expect(reads.counts.files).toEqual([]);
    writeFileSync(paths.compressed, encoded.subarray(0, -1));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await store.eventLog.readEventsAsync(run.id)).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('undecodable compressed transcript'));
    } finally { warn.mockRestore(); }
  });
});


describe('off-loop store readiness (hearsay-tools/cezarion#906)', () => {
  it('yields between selected ready sidecars instead of chaining all work in microtasks', async () => {
    const { store } = openStore();
    const run = store.createRun({ title: 'ready', task: 'task', workflow: 'w', steps: [] });
    store.eventLog.appendEvent(run.id, { type: 'text', text: 'cached' });
    let ticked = false;
    const tick = new Promise<void>(resolve => setImmediate(() => { ticked = true; resolve(); }));
    await store.transcriptFacts.prepareTranscriptFacts([run.id]);
    expect(ticked).toBe(true);
    await tick;
  });

  it('shares one worker across stale family members and releases it before the next batch', async () => {
    const { store, dir } = openStore();
    await store.transcriptFacts.factsWarmIdle();
    const ids = ['first', 'second', 'later'];
    for (const id of ids) writeFileSync(historyPaths(dir, id).plain, JSON.stringify({ type: 'text', seq: 2 }) + '\n');
    const dispatch = vi.spyOn(Worker.prototype, 'postMessage');
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    try {
      await store.transcriptFacts.prepareTranscriptFacts(['first', 'second']);
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(new Set(dispatch.mock.contexts).size).toBe(1);
      expect(terminate).toHaveBeenCalledTimes(1);
      await store.transcriptFacts.prepareTranscriptFacts(ids);
      expect(dispatch).toHaveBeenCalledTimes(3);
      expect(new Set(dispatch.mock.contexts).size).toBe(2);
      expect(terminate).toHaveBeenCalledTimes(2);
      for (const id of ids) expect(store.transcriptFacts.knownTranscriptFacts(id)?.lastSeq).toBe(2);
    } finally { dispatch.mockRestore(); terminate.mockRestore(); }
  });

  it('warms live complete families before historical families and other IDs, once each', async () => {
    const { dir, store } = openStore();
    const historical = seedSettledFamily(store, dir);
    const other = store.createRun({ title: 'other', task: 'task', workflow: 'w', steps: [] });
    setRunStatus(store, other.id, RUN_STATUS.done);
    const live = seedSettledFamily(store, dir);
    setRunStatus(store, live.parentId, RUN_STATUS.waiting);
    const ids = [historical.parentId, historical.workerId, other.id, live.parentId, live.workerId];
    for (const id of ids) store.eventLog.appendEvent(id, { type: 'text', text: id });
    store.close(); stores.pop();
    for (const id of ids) rmSync(historyPaths(dir, id).facts, { force: true });
    const completed: string[] = [];
    const request = TranscriptFactsQueue.prototype.request;
    vi.spyOn(TranscriptFactsQueue.prototype, 'request').mockImplementation(function (this: TranscriptFactsQueue<unknown>, id, demand) {
      return request.call(this, id, demand).then(value => { completed.push(id); return value; });
    });
    const reopened = RunStore.open(dir, { keepLive: true }); stores.push(reopened);
    await reopened.transcriptFacts.factsWarmIdle();
    expect(completed).toEqual([live.parentId, live.workerId, historical.parentId, historical.workerId, other.id]);
    for (const id of ids) expect(existsSync(historyPaths(dir, id).facts)).toBe(true);
  });

  it('lists every conversation family with one read, as the per-root listing does (hearsay-tools/squawk#3355)', async () => {
    const { dir, store } = openStore();
    // Each seeded parent is a conversation root (it holds a committed conversation).
    const families = [seedSettledFamily(store, dir), seedSettledFamily(store, dir)];
    const roots = [...families.map(family => family.parentId), 'no-such-root'];
    // Held records and SQLite rows both count.
    expect(store.queries.listFamiliesRunIds(roots)).toEqual(roots.map(root => store.queries.listFamilyRunIds(root)));
    store.close(); stores.pop();
    const perRoot = vi.spyOn(RunQueriesTopic.prototype, 'listFamilyRunIds');
    const bulk = vi.spyOn(RunQueriesTopic.prototype, 'listFamiliesRunIds');
    const reopened = RunStore.open(dir); stores.push(reopened);
    await reopened.transcriptFacts.factsWarmIdle();
    expect(bulk).toHaveBeenCalledOnce();
    expect(bulk.mock.calls[0]![0]).toEqual(expect.arrayContaining(families.map(family => family.parentId)));
    expect(perRoot).not.toHaveBeenCalled();
    expect(reopened.queries.listFamiliesRunIds(roots)).toEqual([
      [families[0]!.parentId, families[0]!.workerId], [families[1]!.parentId, families[1]!.workerId], ['no-such-root']]);
  });

  it('family listings let held records move workers and drop deleted runs, one root or many', () => {
    const { dir, store } = openStore();
    const [a, b] = [seedSettledFamily(store, dir), seedSettledFamily(store, dir)];
    store.persistence.flush();
    const moved = store.getRun(a.workerId)!;
    if (moved.delegation?.role !== 'worker') throw new Error('expected worker');
    const db = RunDatabase.openReadOnly(join(dir, RUNS_DB_FILE))!;
    try {
      const state: QueriesState = {
        dataDir: dir, referenceScope: () => undefined, db: () => db, held: new Map(), pins: new Map(), deleted: new Set(), unreadable: new Set(), base: new Map(),
        coldReads: new ColdReadCache(), getRun: id => store.getRun(id),
        rows: { coldBase: new Map(), loadCold: vi.fn(), decodeCold: vi.fn(), fromRow: vi.fn() },
      };
      const queries = new RunQueriesTopic(state);
      const roots = [a.parentId, b.parentId];
      expect(queries.listFamiliesRunIds(roots)).toEqual([[a.parentId, a.workerId], [b.parentId, b.workerId]]);
      // A held record ahead of its row moves worker a to root b; worker b awaits deletion.
      state.held.set(a.workerId, { ...moved, delegation: { ...moved.delegation, parentRunId: b.parentId } });
      state.deleted.add(b.workerId);
      const expected = [[a.parentId], [b.parentId, a.workerId]];
      expect(roots.map(root => queries.listFamilyRunIds(root))).toEqual(expected);
      expect(queries.listFamiliesRunIds(roots)).toEqual(expected);
    } finally { db.close(); }
  });

  it('enumerates a large store across event-loop turns, after open, and skips runs deleted meanwhile (hearsay-tools/cezarion#949)', async () => {
    const { dir, store } = openStore();
    const family = seedSettledFamily(store, dir);
    const others = Array.from({ length: 120 }, () => store.createRun({ title: 'other', task: 'task', workflow: 'w', steps: [] }).id);
    for (const id of others) setRunStatus(store, id, RUN_STATUS.done);
    store.close(); stores.pop();
    const requested: string[] = [];
    const request = TranscriptFactsQueue.prototype.request;
    vi.spyOn(TranscriptFactsQueue.prototype, 'request').mockImplementation(function (this: TranscriptFactsQueue<unknown>, id, demand) {
      requested.push(id);
      return request.call(this, id, demand);
    });
    const scans = vi.spyOn(RunQueriesTopic.prototype, 'listConversationRootIds');
    const reopened = RunStore.open(dir); stores.push(reopened);
    // Drain every microtask open() queued: the scan must wait for a later turn of the loop.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(scans).not.toHaveBeenCalled();
    expect(reopened.retention.deleteRun(others[0]!)).toBe(true);
    await reopened.transcriptFacts.factsWarmIdle();
    expect(scans).toHaveBeenCalledTimes(1);
    expect(requested.slice(0, 2)).toEqual([family.parentId, family.workerId]);
    expect(requested).not.toContain(others[0]);
    expect(new Set(requested)).toEqual(new Set([family.parentId, family.workerId, ...others.slice(1)]));
  });
});
