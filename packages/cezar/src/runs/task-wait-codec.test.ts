// real-clock: fixed fixture timestamps are never compared against Date.now().
import { describe, expect, it } from 'vitest';
import {
  storedPeerWaitEntrySchema,
  storedWorkerWaitEntrySchema,
  type TaskWaitEntry,
  type TaskWaitExtra,
} from '@open-mercato/cezar-contract/waits';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeHumanWait, makePeerWait, makePluginWait, makePrWait, makeProcessWait, makeRequestWait, makeTaskWait, makeTimerWait, WAIT_PHASE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { collectRawExtras, encodeRawRecord } from './raw-record.ts';
import { decodeRunRow, parseRunRecords } from './run-decode.ts';
import { encodeStoredRunRecord, entryBasis } from './task-wait-codec.ts';

const W1 = '20000000-0000-4000-8000-000000000001';
const W2 = '20000000-0000-4000-8000-000000000002';
const P1 = '30000000-0000-4000-8000-000000000001';
const P2 = '30000000-0000-4000-8000-000000000002';
const R1 = '40000000-0000-4000-8000-000000000001';
const MSG_ID = '50000000-0000-4000-8000-000000000001';
const OP1 = '60000000-0000-4000-8000-000000000001';
const opId = (index: number) => `60000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const RESOLVED_AT = '2026-12-03T10:05:00.000Z';

describe('task-wait-codec (schema-16 boundary mapping)', () => {
  it('writes schema-16 worker and peer entries even for task waits with extra conditions', () => {
    const worker = makeTaskWait({ ids: [W1], via: WAIT_VIA.task_wait, for: ['attention'], revisions: [{ taskId: W1, revision: 3 }] });
    const peer = makePeerWait({ ids: [P1, P2], mode: 'all', revisions: [{ taskId: P1, revision: 0 }, { taskId: P2, revision: 0 }] });
    const stored = encodeStoredRunRecord(makeRunRecord({ waits: [worker, peer] }));
    const [workerRow, peerRow] = stored.waits as unknown[];
    expect(storedWorkerWaitEntrySchema.parse(workerRow)).toMatchObject({
      id: worker.id, kind: 'worker', via: WAIT_VIA.cezar_wait, workerIds: [W1], revisions: [{ workerId: W1, revision: 3 }],
    });
    expect(storedPeerWaitEntrySchema.parse(peerRow)).toMatchObject({
      id: peer.id, kind: 'peer', via: WAIT_VIA.cezar_wait, peerIds: [P1, P2],
    });
  });

  it('writes NO taskWaitExtras for standard supervised, standard peer, and request waits', () => {
    const supervised = makeTaskWait({
      ids: [W1],
      mode: 'any',
      for: ['settled'],
      relation: 'supervised',
      revisions: [{ taskId: W1, revision: 1 }],
      phase: WAIT_PHASE.resolved,
      resolvedAt: RESOLVED_AT,
      result: { reason: 'outcome' },
      outcomes: [{ taskId: W1, revision: 1, reason: 'settled', relation: 'supervised', status: RUN_STATUS.done, observedAt: RESOLVED_AT, summary: 'done' }],
    });
    const peerOpen = makePeerWait({ ids: [P1], via: WAIT_VIA.cezar_wait, mode: 'any', for: ['message', 'settled'], revisions: [{ taskId: P1, revision: 0 }], outcomes: [] });
    const peerResolved = makePeerWait({
      id: '60000000-0000-4000-8000-000000000002',
      ids: [P1],
      via: WAIT_VIA.cezar_wait,
      mode: 'any',
      for: ['message', 'settled'],
      revisions: [{ taskId: P1, revision: 0 }],
      phase: WAIT_PHASE.resolved,
      resolvedAt: RESOLVED_AT,
      result: { reason: 'outcome' },
      outcomes: [{ taskId: P1, revision: 0, reason: 'message', relation: 'peer', messageId: MSG_ID, observedAt: RESOLVED_AT }],
    });
    const req = makeRequestWait({
      requestIds: [R1],
      requestOutcomes: [{ requestId: R1, status: 'replied', observedAt: RESOLVED_AT }],
      phase: WAIT_PHASE.resolved,
      resolvedAt: RESOLVED_AT,
      result: { reason: 'outcome' },
    });

    const run = makeRunRecord({ waits: [supervised, peerOpen, peerResolved, req] });
    const stored = encodeStoredRunRecord(run);
    expect(stored.taskWaitExtras).toBeUndefined();
    const storedWaits = stored.waits as unknown[];
    expect(storedWorkerWaitEntrySchema.safeParse(storedWaits[0]).success).toBe(true);
    expect(storedPeerWaitEntrySchema.safeParse(storedWaits[1]).success).toBe(true);
    expect(storedPeerWaitEntrySchema.safeParse(storedWaits[2]).success).toBe(true);
    expect(storedWorkerWaitEntrySchema.safeParse(storedWaits[3]).success).toBe(true);

    const decoded = decodeRunRow(JSON.stringify(stored));
    expect(decoded?.run.waits).toEqual([supervised, peerOpen, peerResolved, req]);
    expect(decoded?.run.taskWaitExtras).toBeUndefined();
    expect(decoded?.extras).toBeUndefined();
  });

  // hearsay-tools/squawk#5866
  it('keeps the note of every wait kind over a save, and loads a saved wait without one', () => {
    const kinds = [makePrWait, makeRequestWait, makeTimerWait, makeProcessWait, makePluginWait];
    for (const make of kinds) {
      const waits = [make({ note: 'read the result' }), make()];
      const decoded = decodeRunRow(JSON.stringify(encodeStoredRunRecord(makeRunRecord({ waits }))));
      expect(decoded?.run.waits?.map(wait => wait.note), make.name).toEqual(['read the result', undefined]);
      expect(decoded?.extras, make.name).toBeUndefined();
    }
  });

  it('keys live wait and receipt separately even when waitId and on-disk bytes are equal (peer mode all with partial outcomes)', () => {
    const partialPeer = makePeerWait({
      ids: [P1, P2],
      via: WAIT_VIA.cezar_wait,
      mode: 'all',
      for: ['attention', 'message', 'settled'],
      revisions: [{ taskId: P1, revision: 0 }, { taskId: P2, revision: 1 }],
      outcomes: [{ taskId: P1, revision: 0, reason: 'attention', relation: 'peer', attention: 'waiting', observedAt: RESOLVED_AT }],
    });
    const run = makeRunRecord({
      waits: [partialPeer],
      waitRegistrations: [{
        operationId: OP1,
        requestHash: 'a'.repeat(64),
        deduplicated: false,
        wait: partialPeer,
      }],
    });

    const stored = encodeStoredRunRecord(run);
    const extras = stored.taskWaitExtras as TaskWaitExtra[];
    expect(extras).toHaveLength(2);
    expect(extras.map((e) => ({ location: e.location, waitId: e.waitId, operationId: e.operationId }))).toEqual([
      { location: 'wait', waitId: partialPeer.id, operationId: undefined },
      { location: 'receipt', waitId: partialPeer.id, operationId: OP1 },
    ]);
    // Both on-disk entries are strict schema-16 peer waits!
    expect(storedPeerWaitEntrySchema.safeParse((stored.waits as unknown[])[0]).success).toBe(true);
    expect(storedPeerWaitEntrySchema.safeParse((stored.waitRegistrations as { wait: unknown }[])[0]!.wait).success).toBe(true);

    const decoded = decodeRunRow(JSON.stringify(stored));
    expect(decoded?.run.waits).toEqual([partialPeer]);
    expect(decoded?.run.waitRegistrations?.[0]?.wait).toEqual(partialPeer);
    expect(decoded?.run.taskWaitExtras).toBeUndefined();
  });

  it('preserves distinct extras for two receipts of one wait before and after an outcome, and >256 receipts without truncation', () => {
    const before = makePeerWait({
      ids: [P1, P2],
      mode: 'all',
      for: ['message', 'settled'],
      revisions: [{ taskId: P1, revision: 0 }, { taskId: P2, revision: 0 }],
      outcomes: [],
    });
    const after: TaskWaitEntry = {
      ...before,
      outcomes: [{ taskId: P1, revision: 0, reason: 'settled', relation: 'peer', status: RUN_STATUS.done, observedAt: RESOLVED_AT }],
    };
    const manyReceipts = Array.from({ length: 270 }, (_, idx) => ({
      operationId: opId(idx),
      requestHash: 'b'.repeat(64),
      deduplicated: idx > 0,
      wait: idx === 0 ? before : after,
    }));
    const run = makeRunRecord({ waits: [after], waitRegistrations: manyReceipts });
    const stored = encodeStoredRunRecord(run);
    expect((stored.taskWaitExtras as TaskWaitExtra[])).toHaveLength(271);

    const decoded = decodeRunRow(JSON.stringify(stored));
    const regs = decoded?.run.waitRegistrations ?? [];
    expect(regs).toHaveLength(270);
    expect((regs[0]?.wait as TaskWaitEntry | undefined)?.outcomes).toEqual([]);
    expect((regs[1]?.wait as TaskWaitEntry | undefined)?.outcomes).toEqual(after.outcomes);
    expect((regs[269]?.wait as TaskWaitEntry | undefined)?.outcomes).toEqual(after.outcomes);
  });

  it('drops stale extra when a schema-16 binary mutates the on-disk entry (basis mismatch)', () => {
    const openAttention = makeTaskWait({
      ids: [W1],
      mode: 'one',
      for: ['attention', 'settled'],
      relation: 'supervised',
      revisions: [{ taskId: W1, revision: 0 }],
      outcomes: [{ taskId: W1, revision: 0, reason: 'attention', relation: 'supervised', attention: 'waiting', observedAt: RESOLVED_AT }],
    });
    const stored = encodeStoredRunRecord(makeRunRecord({ waits: [openAttention] }));
    expect((stored.taskWaitExtras as TaskWaitExtra[])).toHaveLength(1);

    // Simulate a schema-16 binary resolving the on-disk worker wait without updating taskWaitExtras.
    const onDiskWait = (stored.waits as Record<string, unknown>[])[0]!;
    const mutatedWait = {
      ...onDiskWait,
      phase: WAIT_PHASE.resolved,
      resolvedAt: '2026-12-03T10:08:00.000Z',
      result: { reason: 'timeout' },
      outcomes: [],
    };
    expect(entryBasis(mutatedWait)).not.toBe((stored.taskWaitExtras as TaskWaitExtra[])[0]!.basis);
    stored.waits = [mutatedWait];

    const decoded = decodeRunRow(JSON.stringify(stored));
    const wait = decoded?.run.waits?.[0] as TaskWaitEntry;
    expect(wait.phase).toBe(WAIT_PHASE.resolved);
    expect(wait.result).toEqual({ reason: 'timeout' });
    // Stale extra dropped: falls back to schema-16 default `for: ['settled']` and on-disk outcomes `[]`!
    expect(wait.for).toEqual(['settled']);
    expect(wait.outcomes).toEqual([]);
  });

  it('survives schema-16 downgrade: raw-record preserves taskWaitExtras and invalid extras salvage per entry', () => {
    const peerAll = makePeerWait({ ids: [P1, P2], via: WAIT_VIA.cezar_wait, mode: 'all', for: ['attention', 'settled'], revisions: [{ taskId: P1, revision: 0 }, { taskId: P2, revision: 0 }] });
    const run = makeRunRecord({ waits: [peerAll] });
    const stored = encodeStoredRunRecord(run);

    // Simulate a schema-16 binary parsing (ignoring unknown `taskWaitExtras`) and saving via `encodeRawRecord`.
    const { taskWaitExtras: _ignoredBySchema16, ...schema16Parsed } = stored;
    const rawExtras = collectRawExtras(stored, schema16Parsed);
    expect(rawExtras?.kind === 'object' && rawExtras.fields.has('taskWaitExtras')).toBe(true);
    const rewrittenBySchema16 = JSON.parse(encodeRawRecord(schema16Parsed, rawExtras).data) as Record<string, unknown>;
    expect(rewrittenBySchema16.taskWaitExtras).toEqual(stored.taskWaitExtras);

    // Re-reading on E3 restores the exact E3 wait!
    const roundTripped = decodeRunRow(JSON.stringify(rewrittenBySchema16));
    expect(roundTripped?.run.waits).toEqual([peerAll]);

    // Corrupted taskWaitExtras entry is dropped individually without failing the row or good siblings.
    const withBadExtra = {
      ...stored,
      taskWaitExtras: [...(stored.taskWaitExtras as unknown[]), { bad: true }, { waitId: 'not-a-uuid', location: 'wait', basis: 'x' }],
    };
    const parsed = parseRunRecords([withBadExtra]);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data[0]?.waits).toEqual([peerAll]);

    // Unmatched extras are pruned on re-encode.
    const row = structuredClone(stored);
    (row.taskWaitExtras as unknown[]).push({
      waitId: W2,
      location: 'wait',
      basis: 'f'.repeat(64),
      for: ['attention'],
    });
    const decoded = decodeRunRow(JSON.stringify(row));
    expect(decoded?.run.waits).toEqual([peerAll]);
    expect(decoded!.run.taskWaitExtras).toBeUndefined();
    const reencoded = encodeStoredRunRecord(decoded!.run);
    expect(reencoded.taskWaitExtras).toEqual([{
      waitId: peerAll.id, location: 'wait', basis: entryBasis((stored.waits as unknown[])[0]),
      mode: 'all', for: ['attention', 'settled'],
    }]);
  });

  it('drops an extra whose merged wait violates taskWaitEntrySchema while keeping the valid schema-16 wait and receipt', () => {
    const opId = '33333333-3333-4333-8333-333333333333';
    const twoPeers = makePeerWait({
      ids: [P1, P2],
      via: WAIT_VIA.cezar_wait,
      mode: 'any',
      for: ['message', 'settled'],
      revisions: [{ taskId: P1, revision: 0 }, { taskId: P2, revision: 0 }],
    });
    const supervised = makeTaskWait({ id: W2, ids: [W1], for: ['settled'] });
    const run = makeRunRecord({
      waits: [twoPeers, supervised],
      waitRegistrations: [{
        operationId: opId,
        requestHash: 'a'.repeat(64),
        deduplicated: false,
        wait: twoPeers,
      }],
    });
    const stored = encodeStoredRunRecord(run);
    const storedPeer = (stored.waits as unknown[])[0]!;
    const storedSupervised = (stored.waits as unknown[])[1]!;
    const storedReceiptPeer = (stored.waitRegistrations as Array<{ wait: unknown }>)[0]!.wait;

    // Matching-basis extras that individually pass taskWaitExtraSchema but violate taskWaitEntrySchema once merged.
    stored.taskWaitExtras = [
      { waitId: twoPeers.id, location: 'wait', basis: entryBasis(storedPeer), mode: 'one' },
      { waitId: twoPeers.id, location: 'receipt', operationId: opId, basis: entryBasis(storedReceiptPeer), mode: 'one' },
      { waitId: supervised.id, location: 'wait', basis: entryBasis(storedSupervised), for: ['message'] },
    ];

    const parsed = parseRunRecords([stored]);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const decoded = parsed.data[0]!;
    expect(decoded.waits).toEqual([twoPeers, supervised]);
    expect(decoded.waitRegistrations?.[0]?.wait).toEqual(twoPeers);
  });

  it('maps squawk_wait, task_wait and squawk_ask via values to schema-compatible cezar_* values across every wait kind in waits, lastWaits and waitRegistrations', () => {
    const pr = makePrWait({ via: WAIT_VIA.squawk_wait });
    const timer = makeTimerWait({ via: WAIT_VIA.squawk_wait });
    const proc = makeProcessWait({ via: WAIT_VIA.squawk_wait });
    const human = makeHumanWait({ via: WAIT_VIA.squawk_ask });
    const plugin = makePluginWait({ via: WAIT_VIA.squawk_wait });
    const supervised = makeTaskWait({ ids: [W1], relation: 'supervised', via: WAIT_VIA.task_wait, revisions: [{ taskId: W1, revision: 0 }] });
    const peer = makePeerWait({ ids: [P1], via: WAIT_VIA.squawk_wait, revisions: [{ taskId: P1, revision: 0 }] });
    const req = makeRequestWait({ requestIds: [R1], via: WAIT_VIA.squawk_wait });
    const all = [pr, timer, proc, human, plugin, supervised, peer, req];

    const run = makeRunRecord({
      waits: all,
      lastWaits: [pr, human, supervised, req],
      waitRegistrations: all.map((wait, idx) => ({
        operationId: opId(idx + 1),
        requestHash: 'c'.repeat(64),
        deduplicated: false,
        wait,
      })),
    });

    const stored = encodeStoredRunRecord(run);
    const storedWaits = stored.waits as Array<{ via: string }>;
    const storedLast = stored.lastWaits as Array<{ via: string }>;
    const storedRegs = stored.waitRegistrations as Array<{ wait: { via: string } }>;
    expect(storedWaits.map((w) => w.via)).toEqual([
      WAIT_VIA.cezar_wait, WAIT_VIA.cezar_wait, WAIT_VIA.cezar_wait, WAIT_VIA.cezar_ask,
      WAIT_VIA.cezar_wait, WAIT_VIA.cezar_wait, WAIT_VIA.cezar_wait, WAIT_VIA.cezar_wait,
    ]);
    expect(storedLast.map((w) => w.via)).toEqual([
      WAIT_VIA.cezar_wait, WAIT_VIA.cezar_ask, WAIT_VIA.cezar_wait, WAIT_VIA.cezar_wait,
    ]);
    expect(storedRegs.map((r) => r.wait.via)).toEqual(storedWaits.map((w) => w.via));

    const decoded = decodeRunRow(JSON.stringify(stored));
    expect(decoded?.run.waits).toHaveLength(all.length);
    expect(decoded?.run.lastWaits).toHaveLength(4);
    expect(decoded?.run.waitRegistrations).toHaveLength(all.length);
    expect(decoded?.run.waits?.map((w) => w.via)).toEqual(storedWaits.map((w) => w.via));

    // Readers preserve E6 via values if present directly on disk for any wait kind.
    const rawWithE6Via = {
      ...stored,
      waits: (stored.waits as Array<Record<string, unknown>>).map((w, i) => ({
        ...w,
        via: i === 3 ? WAIT_VIA.squawk_ask : i === 5 ? WAIT_VIA.task_wait : WAIT_VIA.squawk_wait,
      })),
    };
    const decodedDirect = decodeRunRow(JSON.stringify(rawWithE6Via));
    expect(decodedDirect?.run.waits?.map((w) => w.via)).toEqual([
      WAIT_VIA.squawk_wait, WAIT_VIA.squawk_wait, WAIT_VIA.squawk_wait, WAIT_VIA.squawk_ask,
      WAIT_VIA.squawk_wait, WAIT_VIA.task_wait, WAIT_VIA.squawk_wait, WAIT_VIA.squawk_wait,
    ]);
  });
});
