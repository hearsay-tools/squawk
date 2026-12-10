import { WORKER_OUTCOME_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { advancePendingHumanAsk } from '@open-mercato/cezar-contract/ask';
import { pendingAskOf } from '@open-mercato/cezar-contract/pending-ask';
import type { RunEvent } from '@open-mercato/cezar-contract';
import { historyPaths } from './history-file.ts';
import { emptyFacts, foldEvent, foldText, hasProjectionId, PROSE_HUMAN_GATE, TranscriptFactsIndex, workerOutcomeKey } from './transcript-facts.ts';
import { countTranscriptReads, restoreTranscriptReads } from './transcript-reads.testkit.ts';

const questions = [{ header: 'Pick', question: 'Which one?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }];
let seq = 0;
const ev = (type: string, fields: Record<string, unknown> = {}): RunEvent => ({ seq: ++seq, ts: '2026-10-07T00:00:00.000Z', type, ...fields });
const ask = (requestId = 'r') => ev('ask.requested', { requestId, questions });

describe('transcript facts fold', () => {
  it('indexes projection ids once', () => {
    const facts = emptyFacts();
    expect(foldEvent(facts, ev('conversation-message', { projectionId: 'p:1' }))).toBe(true);
    expect(foldEvent(facts, ev('request-outcome', { projectionId: 'p:2' }))).toBe(true);
    expect(foldEvent(facts, ev('conversation-message', { projectionId: 'p:1' }))).toBe(false);
    expect(facts.projectionIds).toEqual(['p:1', 'p:2']);
    expect(hasProjectionId(facts, 'p:2')).toBe(true);
    // A facts object read from a sidecar, or grown outside foldEvent, answers from its array.
    facts.projectionIds.push('p:3');
    expect(hasProjectionId(facts, 'p:3')).toBe(true);
    expect(hasProjectionId(facts, 'p:4')).toBe(false);
  });

  it('tracks the pending ask and its delivery receipt', () => {
    const facts = emptyFacts();
    const asked = ask();
    expect(foldEvent(facts, asked)).toBe(true);
    expect(facts.pendingAsk).toEqual({ seq: asked.seq, requestId: 'r', questions });
    expect(foldEvent(facts, ev('human-input-delivered', { askSeq: asked.seq - 1 }))).toBe(false);
    expect(facts.pendingAsk?.seq).toBe(asked.seq);
    expect(foldEvent(facts, ev('human-input-delivered', { askSeq: asked.seq }))).toBe(true);
    expect(facts.pendingAsk).toBeUndefined();
  });

  // hearsay-tools/cezarion#1808: the facts hold the ask as the event stored it. Only the questions are
  // validated, so a context that is not a string, or an empty one, is carried as it came.
  it.each([
    ['carries a context', { context: '## Findings' }, { context: '## Findings' }],
    ['has no context key without one', {}, {}],
    ['carries an empty context as stored', { context: '' }, { context: '' }],
    ['carries a context that is not a string as stored', { context: 42 }, { context: 42 }],
  ])('a pending ask %s', (_name, fields, expected) => {
    const facts = emptyFacts();
    const asked = ev('ask.requested', { requestId: 'r', questions, ...fields });
    expect(foldEvent(facts, asked)).toBe(true);
    expect(facts.pendingAsk).toStrictEqual({ seq: asked.seq, requestId: 'r', questions, ...expected });
  });

  // hearsay-tools/squawk#5226: a squawk_ask question lives in its card, not in the fold.
  it('keeps no card ask, and a card ask leaves the pending native ask and gate as they are', () => {
    const facts = emptyFacts();
    expect(foldEvent(facts, ev('ask.requested', { requestId: 'card', cardId: '00000000-0000-4000-8000-000000000001', questions }))).toBe(false);
    expect(facts.pendingAsk).toBeUndefined();
    expect(facts.pendingGateSeq).toBeUndefined();
    const native = ev('ask.requested', { requestId: 'native', questions });
    foldEvent(facts, native);
    expect(foldEvent(facts, ev('ask.requested', { requestId: 'card', cardId: '00000000-0000-4000-8000-000000000002', questions }))).toBe(false);
    expect(facts.pendingAsk?.seq).toBe(native.seq);
    expect(facts.pendingGateSeq).toBe(native.seq);
  });

  it('keeps no ask whose questions fail the schema, or that has no requestId, and a valid native ask replaces the last', () => {
    const facts = emptyFacts();
    expect(foldEvent(facts, ev('ask.requested', { requestId: 'r', questions: [{ header: 'Far too long a header', question: 'Which?' }] }))).toBe(false);
    expect(foldEvent(facts, ev('ask.requested', { questions }))).toBe(false);
    expect(facts.pendingAsk).toBeUndefined();
    const first = ev('ask.requested', { requestId: 'a', context: 'old', questions });
    foldEvent(facts, first);
    foldEvent(facts, ev('worker-question-routed', { askSeq: first.seq, messageId: 'm' }));
    foldEvent(facts, ev('worker-question-fallback', { askSeq: first.seq, reason: 'x' }));
    const second = ev('ask.requested', { requestId: 'b', questions });
    expect(foldEvent(facts, second)).toBe(true);
    // The new ask starts clean: no routing and no context from the one it replaced.
    expect(facts.pendingAsk).toStrictEqual({ seq: second.seq, requestId: 'b', questions });
  });

  it('records routing and fallback for the current ask only', () => {
    const facts = emptyFacts();
    const asked = ask();
    foldEvent(facts, asked);
    expect(foldEvent(facts, ev('worker-question-routed', { askSeq: asked.seq - 1, messageId: 'old' }))).toBe(false);
    expect(foldEvent(facts, ev('worker-question-routed', { askSeq: asked.seq, messageId: 'm' }))).toBe(true);
    expect(facts.pendingAsk?.routedMessageId).toBe('m');
    // The first routing wins, as routedAsk's `find` did.
    expect(foldEvent(facts, ev('worker-question-routed', { askSeq: asked.seq, messageId: 'later' }))).toBe(false);
    expect(facts.pendingAsk?.routedMessageId).toBe('m');
    expect(foldEvent(facts, ev('worker-question-fallback', { askSeq: asked.seq, reason: 'x' }))).toBe(true);
    expect(facts.pendingAsk?.fallback).toBe(true);
  });

  it('tracks a prose human gate like pendingHumanAskSeq', () => {
    const facts = emptyFacts();
    const gate = ev('note', { code: PROSE_HUMAN_GATE, message: 'need a human' });
    expect(foldEvent(facts, gate)).toBe(true);
    expect(facts.pendingGateSeq).toBe(gate.seq);
    expect(facts.pendingAsk).toBeUndefined();
    expect(foldEvent(facts, ev('human-input-delivered', { askSeq: gate.seq }))).toBe(true);
    expect(facts.pendingGateSeq).toBeUndefined();
  });

  // hearsay-tools/cezarion#1260: an accepted Finish closes the question without answering it.
  it('retires the pending ask and gate when Finish closes that question, and only that one', () => {
    const facts = emptyFacts();
    const asked = ask();
    foldEvent(facts, asked);
    expect(foldEvent(facts, ev('human-ask-closed', { askSeq: asked.seq - 1, reason: 'finish' }))).toBe(false);
    expect(facts.pendingAsk?.seq).toBe(asked.seq);
    const closed = ev('human-ask-closed', { askSeq: asked.seq, reason: 'finish' });
    expect(foldEvent(facts, closed)).toBe(true);
    expect(facts.pendingAsk).toBeUndefined();
    expect(facts.pendingGateSeq).toBeUndefined();
    expect(pendingAskOf([asked, closed])).toBeUndefined();
    const gate = ev('note', { code: PROSE_HUMAN_GATE, message: 'need a human' });
    foldEvent(facts, gate);
    expect(foldEvent(facts, ev('human-ask-closed', { askSeq: gate.seq, reason: 'finish' }))).toBe(true);
    expect(facts.pendingGateSeq).toBeUndefined();
  });

  it('keys worker outcomes by wait, worker and revision', () => {
    const facts = emptyFacts();
    expect(foldEvent(facts, ev('worker-outcome', { waitId: 'w', outcome: { workerId: 'x', status: WORKER_OUTCOME_STATUS.done } }))).toBe(true);
    expect(foldEvent(facts, ev('worker-outcome', { waitId: 'w', outcome: { workerId: 'x', status: WORKER_OUTCOME_STATUS.done, revision: 0 } }))).toBe(false);
    expect(foldEvent(facts, ev('worker-outcome', { waitId: 'w', outcome: { workerId: 'x', status: WORKER_OUTCOME_STATUS.done, revision: 2 } }))).toBe(true);
    expect(facts.workerOutcomeKeys).toEqual([workerOutcomeKey('w', 'x', 0), 'w:x:2']);
    expect(workerOutcomeKey('w', 'x', 0)).toBe('w:x:0');
  });

  it('advances lastSeq without reporting a persisted change', () => {
    const facts = emptyFacts();
    const text = ev('text', { text: 'hello' });
    expect(foldEvent(facts, text)).toBe(false);
    expect(facts.lastSeq).toBe(text.seq);
  });

  it('matches the readEvents derivations on a recorded transcript', () => {
    seq = 0;
    const events: RunEvent[] = [];
    const push = (event: RunEvent) => { events.push(event); return event; };
    for (let i = 0; i < 40; i++) {
      push(ev('text', { text: `token ${i}` }));
      if (i % 7 === 0) push(ev('item.completed', { item: { kind: 'message', role: 'assistant', text: 'x' } }));
      if (i % 9 === 0) push(ev('conversation-message', { projectionId: `conversation-message:${i}:queued` }));
      if (i === 5) { const a = push(ask('a')); push(ev('worker-question-routed', { askSeq: a.seq, messageId: 'ma' })); push(ev('human-input-delivered', { askSeq: a.seq, source: 'parent' })); }
      if (i === 12) push(ev('note', { code: PROSE_HUMAN_GATE, message: 'gate' }));
      if (i === 20) push(ev('worker-outcome', { waitId: 'w1', outcome: { workerId: 'k', revision: 1 } }));
      if (i === 30) { const b = push(ask('b')); push(ev('worker-question-routed', { askSeq: b.seq, messageId: 'mb' })); }
    }
    const text = `${events.map((event) => JSON.stringify(event)).join('\n')}\n{not json\n`;
    const facts = emptyFacts();
    foldText(facts, text);

    expect(facts.bytes).toBe(Buffer.byteLength(text));
    expect(facts.lastSeq).toBe(events.at(-1)!.seq);
    expect(new Set(facts.projectionIds)).toEqual(new Set(events.map((event) => event.projectionId).filter((id) => id !== undefined)));
    // routedAsk's derivation
    const pending = pendingAskOf(events);
    expect(facts.pendingAsk?.seq).toBe(pending?.seq);
    const routed = events.find((event) => event.type === 'worker-question-routed' && event.askSeq === pending?.seq);
    expect(facts.pendingAsk?.routedMessageId).toBe(routed?.messageId);
    expect(!!facts.pendingAsk?.fallback).toBe(events.some((event) => event.type === 'worker-question-fallback' && event.askSeq === pending?.seq));
    // pendingHumanAskSeq's derivation
    let gate: RunEvent | undefined;
    for (const event of events) gate = event.type === 'note' && event.code === PROSE_HUMAN_GATE ? event : advancePendingHumanAsk(gate, event);
    expect(facts.pendingGateSeq).toBe(gate?.seq);
    expect(facts.workerOutcomeKeys).toEqual(['w1:k:1']);
  });
});

describe('transcript facts sidecar', () => {
  let dataDir: string;
  const id = '11111111-2222-4333-8444-555555555555';
  const line = (event: RunEvent) => `${JSON.stringify(event)}\n`;
  const plainPath = () => historyPaths(dataDir, id).plain;
  const factsPath = () => historyPaths(dataDir, id).facts;
  /** Append to the transcript and tell the index, as RunEventLogTopic.appendEvent does. */
  const append = (index: TranscriptFactsIndex, event: RunEvent) => {
    const text = line(event);
    appendFileSync(plainPath(), text);
    index.append(id, event, Buffer.byteLength(text));
  };
  const fresh = () => { const facts = emptyFacts(); foldText(facts, readFileSync(plainPath(), 'utf8')); return facts; };
  /** The index writes a sidecar as a temp file renamed over it; count those renames. */
  const countSidecarWrites = () => {
    const writes = { count: 0 };
    const renameSync = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === factsPath()) writes.count++;
      renameSync(from, to);
    });
    syncBuiltinESMExports();
    return writes;
  };
  /** The index writes changed facts once the current event-loop turn ends. */
  const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

  beforeEach(() => {
    seq = 0;
    dataDir = mkdtempSync(join(tmpdir(), 'cez-facts-'));
    mkdirSync(join(dataDir, 'runs'));
  });
  afterEach(() => { restoreTranscriptReads(); rmSync(dataDir, { recursive: true, force: true }); });

  it.each(['plain', 'compressed'] as const)('shared reader preserves %s sidecar bytes without writing', async (format) => {
    const text = line(ev('conversation-message', { projectionId: 'π:1' }))
      + line(ask('選択')) + '{bad json\n'
      + line(ev('worker-question-routed', { askSeq: 2, messageId: 'route' }))
      + line(ev('worker-question-fallback', { askSeq: 2 }))
      + line(ev('worker-outcome', { waitId: 'wait', outcome: { workerId: 'worker', revision: 2 } }));
    if (format === 'plain') writeFileSync(plainPath(), text);
    else writeFileSync(historyPaths(dataDir, id).compressed, brotliCompressSync(Buffer.from(text)));
    const expected = JSON.stringify(new TranscriptFactsIndex(dataDir).get(id));
    expect(readFileSync(factsPath(), 'utf8')).toBe(expected);
    const literal = {
      version: 1, bytes: Buffer.byteLength(text), lastSeq: 5, projectionIds: ['π:1'],
      workerOutcomeKeys: ['wait:worker:2'],
      pendingAsk: { seq: 2, requestId: '選択', questions, routedMessageId: 'route', fallback: true },
      pendingGateSeq: 2,
    };
    expect(JSON.parse(expected!)).toMatchObject(literal);
    const { loadTranscriptFacts } = await import('./transcript-facts-load.ts');
    const savedStat = statSync(factsPath());
    // Validation has its own existing key order; compare the matching cached-load path.
    expect(JSON.stringify(loadTranscriptFacts(dataDir, id)?.facts)).toBe(JSON.stringify(new TranscriptFactsIndex(dataDir).get(id)));
    expect(statSync(factsPath()).mtimeMs).toBe(savedStat.mtimeMs);
    rmSync(factsPath());
    const loaded = loadTranscriptFacts(dataDir, id);
    expect(JSON.stringify(loaded?.facts)).toBe(expected);
    expect(loaded).toMatchObject({ written: -1, needsWrite: true });
    expect(existsSync(factsPath())).toBe(false);
  });

  it('shared reader distinguishes meaningful tails from byte-only advances', async () => {
    const writer = new TranscriptFactsIndex(dataDir);
    append(writer, ev('conversation-message', { projectionId: 'p:1' }));
    const saved = readFileSync(factsPath(), 'utf8');
    const written = statSync(plainPath()).size;
    appendFileSync(plainPath(), line(ev('text', { text: '尾' })));
    const { loadTranscriptFacts } = await import('./transcript-facts-load.ts');
    expect(loadTranscriptFacts(dataDir, id)).toMatchObject({ written, needsWrite: false, facts: { lastSeq: 2 } });
    const reader = new TranscriptFactsIndex(dataDir);
    reader.get(id);
    expect(readFileSync(factsPath(), 'utf8')).toBe(saved);
    appendFileSync(plainPath(), line(ask('tail')));
    expect(loadTranscriptFacts(dataDir, id)).toMatchObject({ written, needsWrite: true, facts: { pendingAsk: { requestId: 'tail' } } });
    expect(readFileSync(factsPath(), 'utf8')).toBe(saved);
    expect(JSON.stringify(reader.get(id))).toBe(readFileSync(factsPath(), 'utf8'));
  });

  it('shared reader returns unreadable without caching an empty transcript', async () => {
    const { loadTranscriptFacts } = await import('./transcript-facts-load.ts');
    mkdirSync(plainPath());
    expect(loadTranscriptFacts(dataDir, id)).toBeUndefined();
    const index = new TranscriptFactsIndex(dataDir);
    expect(index.get(id)).toBeUndefined();
    expect(existsSync(factsPath())).toBe(false);
    rmSync(plainPath(), { recursive: true });
    writeFileSync(plainPath(), line(ask('recovered')));
    expect(index.get(id)?.pendingAsk?.requestId).toBe('recovered');
  });

  it('shared reader preserves missing-history and undecodable-archive behavior', async () => {
    const { loadTranscriptFacts } = await import('./transcript-facts-load.ts');
    expect(loadTranscriptFacts(dataDir, id)).toEqual({
      facts: { version: 1, bytes: 0, lastSeq: 0, projectionIds: [], workerOutcomeKeys: [] },
      written: 0, needsWrite: false,
    });
    const { compressed } = historyPaths(dataDir, id);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    writeFileSync(compressed, 'not brotli');
    const loaded = loadTranscriptFacts(dataDir, id);
    expect(loaded).toMatchObject({ written: -1, needsWrite: true, facts: { bytes: 0, lastSeq: 0 } });
    expect(loaded?.facts.archive).toEqual({ size: 10, mtimeMs: statSync(compressed).mtimeMs, ino: statSync(compressed).ino });
    expect(existsSync(factsPath())).toBe(false);
    expect(JSON.stringify(new TranscriptFactsIndex(dataDir).get(id))).toBe(JSON.stringify(loaded?.facts));
    expect(warning).toHaveBeenCalledExactlyOnceWith(`[hsq] ignoring undecodable compressed transcript ${compressed}`);
  });

  it.each(['size', 'mtimeMs', 'ino'] as const)('shared reader rejects a mismatched archive %s', async (field) => {
    const text = line(ask('archive'));
    writeFileSync(historyPaths(dataDir, id).compressed, brotliCompressSync(Buffer.from(text)));
    const expected = JSON.stringify(new TranscriptFactsIndex(dataDir).get(id));
    const stale = JSON.parse(readFileSync(factsPath(), 'utf8'));
    stale.archive[field] += 1;
    stale.projectionIds = ['stale'];
    writeFileSync(factsPath(), JSON.stringify(stale));
    const { loadTranscriptFacts } = await import('./transcript-facts-load.ts');
    const loaded = loadTranscriptFacts(dataDir, id);
    expect(JSON.stringify(loaded?.facts)).toBe(expected);
    expect(loaded?.needsWrite).toBe(true);
    expect(readFileSync(factsPath(), 'utf8')).toBe(JSON.stringify(stale));
  });

  it('persists only when an indexed fact changes', async () => {
    const index = new TranscriptFactsIndex(dataDir);
    // The first append loads the run, which saves the facts it built.
    append(index, ev('text', { text: 'hi' }));
    const saved = readFileSync(factsPath(), 'utf8');
    for (let i = 0; i < 5; i++) append(index, ev('text', { text: `t${i}` }));
    await nextTurn();
    expect(readFileSync(factsPath(), 'utf8')).toBe(saved);
    append(index, ev('conversation-message', { projectionId: 'p:1' }));
    await nextTurn();
    expect(statSync(factsPath()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(factsPath(), 'utf8'))).toMatchObject({ version: 1, projectionIds: ['p:1'] });
  });

  // hearsay-tools/squawk#4682: a write per projection serialized every earlier projection ID again.
  it('writes changed facts once per event-loop turn, and answers them before the write', async () => {
    const index = new TranscriptFactsIndex(dataDir);
    append(index, ev('text', { text: 'hi' }));
    const writes = countSidecarWrites();
    for (let i = 0; i < 200; i++) append(index, ev('conversation-message', { projectionId: `p:${i}` }));
    expect(hasProjectionId(index.get(id)!, 'p:199')).toBe(true);
    await nextTurn();
    expect(writes.count).toBe(1);
    expect(JSON.parse(readFileSync(factsPath(), 'utf8')).projectionIds).toHaveLength(200);
    append(index, ev('conversation-message', { projectionId: 'p:200' }));
    index.flush();
    await nextTurn();
    expect(writes.count).toBe(2);
  });

  it('contains a deferred write whose temp file can be neither written nor removed', async () => {
    const index = new TranscriptFactsIndex(dataDir);
    append(index, ev('text', { text: 'hi' }));
    const denied = Object.assign(new Error('read-only facts directory'), { code: 'EACCES' });
    const { writeFileSync: write, rmSync: remove } = fs;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((path, ...args) => {
      if (String(path).endsWith('.tmp')) throw denied;
      return write(path, ...args);
    });
    vi.spyOn(fs, 'rmSync').mockImplementation((path, ...args) => {
      if (String(path).endsWith('.tmp')) throw denied;
      return remove(path, ...args);
    });
    syncBuiltinESMExports();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    append(index, ev('conversation-message', { projectionId: 'p:1' }));
    await nextTurn();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('read-only facts directory'));
    restoreTranscriptReads();
    // The dropped entry is rebuilt from the transcript.
    expect(index.get(id)?.projectionIds).toEqual(['p:1']);
  });

  it('writes no changed facts of a forgotten run', async () => {
    const index = new TranscriptFactsIndex(dataDir);
    append(index, ev('text', { text: 'hi' }));
    const writes = countSidecarWrites();
    append(index, ev('conversation-message', { projectionId: 'p:1' }));
    index.forget(id);
    await nextTurn();
    expect(writes.count).toBe(0);
  });

  it('trusts a sidecar whose size matches', () => {
    const writer = new TranscriptFactsIndex(dataDir);
    append(writer, ev('text', { text: 'hi' }));
    append(writer, ask());
    writer.flush();
    const reads = countTranscriptReads();
    expect(new TranscriptFactsIndex(dataDir).get(id)?.pendingAsk?.requestId).toBe('r');
    expect(reads.counts.files).toEqual([]);
  });

  it('folds an unindexed tail after restart', () => {
    const writer = new TranscriptFactsIndex(dataDir);
    append(writer, ev('conversation-message', { projectionId: 'p:1' }));
    // Another process generation appended without updating the sidecar.
    appendFileSync(plainPath(), line(ev('text', { text: 'tail' })) + line(ask('tail')));
    const reads = countTranscriptReads();
    const facts = new TranscriptFactsIndex(dataDir).get(id)!;
    expect(facts.pendingAsk?.requestId).toBe('tail');
    expect(facts.bytes).toBe(statSync(plainPath()).size);
    expect(reads.counts.files).toEqual([plainPath()]);
  });

  it('rebuilds when the tail does not start on a line boundary', () => {
    appendFileSync(plainPath(), line(ev('conversation-message', { projectionId: 'p:1' })) + line(ask('x')));
    writeFileSync(factsPath(), JSON.stringify({ ...emptyFacts(), bytes: 7 }));
    expect(new TranscriptFactsIndex(dataDir).get(id)).toEqual(fresh());
  });

  it('rebuilds when the transcript shrank', () => {
    appendFileSync(plainPath(), line(ask('x')));
    writeFileSync(factsPath(), JSON.stringify({ ...emptyFacts(), bytes: 10_000, projectionIds: ['stale'] }));
    expect(new TranscriptFactsIndex(dataDir).get(id)).toEqual(fresh());
  });

  it('rebuilds from a corrupt or unknown-version sidecar', () => {
    appendFileSync(plainPath(), line(ev('conversation-message', { projectionId: 'p:1' })));
    writeFileSync(factsPath(), '{not json');
    expect(new TranscriptFactsIndex(dataDir).get(id)).toEqual(fresh());
    writeFileSync(factsPath(), JSON.stringify({ ...fresh(), version: 2, projectionIds: [] }));
    expect(new TranscriptFactsIndex(dataDir).get(id)).toEqual(fresh());
  });

  it('rebuilds after the sidecar is deleted by hand', () => {
    const writer = new TranscriptFactsIndex(dataDir);
    append(writer, ev('conversation-message', { projectionId: 'p:1' }));
    rmSync(factsPath());
    expect(new TranscriptFactsIndex(dataDir).get(id)?.projectionIds).toEqual(['p:1']);
  });

  it('rebuilds from an archive without a sidecar', () => {
    const text = line(ev('conversation-message', { projectionId: 'p:1' })) + line(ask('x'));
    const { compressed } = historyPaths(dataDir, id);
    writeFileSync(compressed, brotliCompressSync(Buffer.from(text)));
    const facts = new TranscriptFactsIndex(dataDir).get(id)!;
    expect(facts.projectionIds).toEqual(['p:1']);
    expect(facts.bytes).toBe(Buffer.byteLength(text));
    const st = statSync(compressed);
    const persisted = JSON.parse(readFileSync(factsPath(), 'utf8'));
    expect(persisted.archive).toEqual({ size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
    const reads = countTranscriptReads();
    expect(new TranscriptFactsIndex(dataDir).get(id)?.pendingAsk?.requestId).toBe('x');
    expect(reads.counts.decompress).toBe(0);
    expect(reads.counts.files).toEqual([]);
  });

  it('answers empty facts for a run with no transcript, without writing', () => {
    expect(new TranscriptFactsIndex(dataDir).get(id)).toEqual(emptyFacts());
    expect(existsSync(factsPath())).toBe(false);
  });

  it('flushes advanced byte counts so the next process reads no tail', () => {
    const writer = new TranscriptFactsIndex(dataDir);
    append(writer, ev('conversation-message', { projectionId: 'p:1' }));
    for (let i = 0; i < 5; i++) append(writer, ev('text', { text: `t${i}` }));
    writer.flush();
    const reads = countTranscriptReads();
    expect(new TranscriptFactsIndex(dataDir).get(id)?.bytes).toBe(statSync(plainPath()).size);
    expect(reads.counts.files).toEqual([]);
  });
});
