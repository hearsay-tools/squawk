import { z } from 'zod';
import { LIVE_BYTE_LIMIT, LIVE_EVENT_LIMIT } from '@open-mercato/cezar-contract/live-limits';
import type { LiveRunBatch, LiveRunDemand, RunEvent } from '@open-mercato/cezar-contract';
import { decodeLiveCursor, transcriptFor } from '../runs/event-history.ts';
import { streamHistoryAfter } from '../runs/history-stream.ts';
import type { ProjectContext } from './project-context.ts';

export class LiveFeedReset extends Error {
  readonly status = 413;
}

function parsePersistedRunEvent(line: string): RunEvent | undefined {
  try {
    const value = JSON.parse(line) as RunEvent;
    if (Number.isSafeInteger(value.seq) && typeof value.type === 'string' && typeof value.ts === 'string') return value;
  } catch { /* Malformed historical lines have never belonged to replay. */ }
  return undefined;
}

interface RunEventBatchScan {
  project(event: RunEvent): Promise<RunEvent | null>;
  offset: number;
  afterSeq: number;
  lowSnapshotCount: number;
  snapshotSeq: number;
  events: LiveRunBatch['events'];
  bytes: number;
  hasMore: boolean;
  laterWrites: boolean;
  snapshots: RunEvent[];
  snapshotIndex: number;
  snapshot?: ReturnType<ProjectContext['store']['liveReadSnapshot']>;
}

function acceptRunEvent(scan: RunEventBatchScan, event: RunEvent, length: number, byteLimit: number): boolean {
  if (event.seq <= scan.afterSeq) return true;
  if (length > byteLimit) throw new LiveFeedReset('event exceeds live batch limit — reload history');
  if (scan.events.length + scan.lowSnapshotCount >= LIVE_EVENT_LIMIT || scan.bytes + length > byteLimit) {
    scan.hasMore = true;
    return false;
  }
  scan.events.push(event);
  scan.bytes += length;
  scan.afterSeq = event.seq;
  return true;
}

function acceptSnapshotsBefore(scan: RunEventBatchScan, seq: number, byteLimit: number): boolean {
  while (scan.snapshotIndex < scan.snapshots.length && scan.snapshots[scan.snapshotIndex]!.seq < seq) {
    const snapshot = scan.snapshots[scan.snapshotIndex]!;
    if (!acceptRunEvent(scan, snapshot, Buffer.byteLength(JSON.stringify(snapshot)) + 1, byteLimit)) return false;
    scan.snapshotSeq = Math.max(scan.snapshotSeq, snapshot.seq);
    scan.snapshotIndex++;
  }
  return true;
}

/** Accept or skip one complete history line and advance the offset, or stop the scan when the batch is full. */
async function consumePersistedLine(
  scan: RunEventBatchScan,
  line: Buffer,
  byteLimit: number,
): Promise<'continue' | 'stop'> {
  const length = line.length + 1;
  const event = parsePersistedRunEvent(line.toString('utf8'));
  if (event && scan.snapshot && event.seq > scan.snapshot.throughSeq) {
    scan.laterWrites = true;
    return 'stop';
  }
  if (event && event.seq > scan.afterSeq) {
    if (!acceptSnapshotsBefore(scan, event.seq, byteLimit)) return 'stop';
    const visible = await scan.project(event);
    if (!visible) scan.afterSeq = event.seq;
    else if (!acceptRunEvent(scan, visible, visible === event ? length : Buffer.byteLength(JSON.stringify(visible)) + 1, byteLimit)) return 'stop';
  }
  scan.offset += length;
  return 'continue';
}

/** Charge each low snapshot once; the cursor records progress independently of disk replay. */
function collectLowSnapshots(scan: RunEventBatchScan, byteLimit: number): RunEvent[] {
  const lowSeqSnapshots: RunEvent[] = [];
  for (const event of scan.snapshots) {
    if (event.seq > scan.afterSeq || event.seq <= scan.snapshotSeq) continue;
    const bytes = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (bytes > byteLimit) throw new LiveFeedReset('snapshot exceeds live batch limit — reload history');
    if (scan.bytes + bytes > byteLimit || lowSeqSnapshots.length >= LIVE_EVENT_LIMIT) {
      scan.hasMore = true;
      break;
    }
    lowSeqSnapshots.push(event);
    scan.bytes += bytes;
    scan.snapshotSeq = event.seq;
  }
  scan.lowSnapshotCount = lowSeqSnapshots.length;
  scan.snapshots = scan.snapshots.filter(event => event.seq > scan.afterSeq);
  return lowSeqSnapshots;
}

// Independent progress lets low-sequence snapshots span pages without moving afterSeq.
const snapshotProgressSchema = z.object({ snapshotSeq: z.number().int().nonnegative().safe().default(0) });

/** The returned cursor covers exactly the accepted prefix, including complete ignored lines.
 * Capture sorted live snapshots and their sequence boundary together BEFORE disk IO.
 * Later writes wait for the next capture: otherwise a newer persisted event could
 * acknowledge live content emitted during the scan but absent from the snapshots.
 * Keep the byte offset at the first unaccepted persisted record. */
async function scanRunEventBatch(dataDir: string, demand: LiveRunDemand, signal: AbortSignal, byteLimit = LIVE_BYTE_LIMIT, snapshot?: ReturnType<ProjectContext['store']['liveReadSnapshot']>, projection = transcriptFor(() => dataDir)): Promise<{ batch: LiveRunBatch; sizeLimited: boolean }> {
  signal.throwIfAborted();
  const start = demand.cursor ? decodeLiveCursor(demand.cursor) : { offset: 0, boundarySeq: 0 };
  const scan: RunEventBatchScan = {
    project: projection.reader(demand.runId),
    offset: start.offset,
    afterSeq: Math.max(demand.afterSeq, start.boundarySeq),
    events: [],
    lowSnapshotCount: 0,
    snapshotSeq: demand.cursor ? snapshotProgressSchema.parse(JSON.parse(Buffer.from(demand.cursor, 'base64url').toString())).snapshotSeq : 0,
    bytes: 0,
    hasMore: false,
    laterWrites: false,
    snapshots: await projection.events(demand.runId, snapshot?.events ?? [], false),
    snapshotIndex: 0,
    ...(snapshot ? { snapshot } : {}),
  };
  const lowSeqSnapshots = collectLowSnapshots(scan, byteLimit);
  const fragments: Buffer[] = [];
  let pendingBytes = 0;
  outer: for await (const chunk of streamHistoryAfter(dataDir, demand.runId, scan.offset, signal)) {
    if (scan.hasMore) break;
    let offset = 0;
    let boundary: number;
    while ((boundary = chunk.indexOf(10, offset)) !== -1) {
      signal.throwIfAborted();
      let line = chunk.subarray(offset, boundary);
      if (pendingBytes) {
        fragments.push(line);
        line = Buffer.concat(fragments, pendingBytes + line.length);
        fragments.length = 0;
        pendingBytes = 0;
      }
      if (await consumePersistedLine(scan, line, byteLimit) === 'stop') break outer;
      offset = boundary + 1;
    }
    if (offset < chunk.length) {
      fragments.push(chunk.subarray(offset));
      pendingBytes += chunk.length - offset;
    }
    if (pendingBytes > Math.max(LIVE_BYTE_LIMIT, byteLimit)) throw new LiveFeedReset('event exceeds live batch limit — reload history');
  }
  signal.throwIfAborted();
  if (!scan.hasMore) acceptSnapshotsBefore(scan, Infinity, byteLimit);
  // No newline means a writer is still appending: do not acknowledge that partial record.
  return { sizeLimited: scan.hasMore, batch: {
    ...(lowSeqSnapshots.length ? { snapshots: lowSeqSnapshots } : {}),
    type: 'batch', projectId: demand.projectId, runId: demand.runId, events: scan.events, afterSeq: scan.afterSeq, hasMore: scan.hasMore || scan.laterWrites, replayComplete: !scan.hasMore && !scan.laterWrites && pendingBytes === 0,
    cursor: Buffer.from(JSON.stringify({ v: 1, kind: 'live', offset: scan.offset, boundarySeq: scan.afterSeq, snapshotSeq: scan.snapshotSeq })).toString('base64url'),
  } };
}

export async function readRunEventBatch(...args: Parameters<typeof scanRunEventBatch>): Promise<LiveRunBatch> {
  return (await scanRunEventBatch(...args)).batch;
}

/** Freeze the finite scan even for a cold store with no in-memory sequence yet.
 * Observing its first new write gives the upper boundary without rebuilding an
 * entire cold/compressed transcript just to discover its final sequence. */
export async function readFiniteRunFeed(
  context: Pick<ProjectContext, 'store' | 'dataDir'>, demand: LiveRunDemand, signal: AbortSignal,
): Promise<LiveRunBatch> {
  const snapshot = context.store.liveReadSnapshot(demand.runId);
  const unsubscribe = context.store.lifecycle.subscribe({
    'run.event': ({ runId, event }) => {
      if (runId === demand.runId) snapshot.throughSeq = Math.min(snapshot.throughSeq, event.seq - 1);
    },
  });
  try {
    return await readRunEventBatch(context.store.claims.sourceDataDir(demand.runId), demand, signal, LIVE_BYTE_LIMIT, snapshot, context.store.eventLog.transcript);
  } finally { unsubscribe(); }
}

/** Snapshot delivery restores open items without acknowledging any event sequence. */
async function replaySnapshots(events: RunEvent[], write: (event: RunEvent) => Promise<void>): Promise<void> {
  for (const event of events) await write(event);
}

async function writeVisible(event: RunEvent, visible: RunEvent | null, byteLimit: number, write: (event: RunEvent) => Promise<void>) {
  if (!visible) return;
  if (visible !== event && Buffer.byteLength(JSON.stringify(visible)) > byteLimit) throw new LiveFeedReset('event exceeds live batch limit — reload history');
  await write(visible);
}

/** Attach before reading; serialize replay and live writes; bound slow-client memory. */
export async function subscribeRunFeed(
  context: Pick<ProjectContext, 'store' | 'dataDir'>,
  demand: LiveRunDemand,
  handlers: { snapshot?(event: RunEvent): Promise<void>; event(event: RunEvent): Promise<void>; replayComplete?(): Promise<void>; reset(reason: string, status?: 409 | 413): void },
  signal: AbortSignal,
  byteLimit = LIVE_BYTE_LIMIT,
): Promise<void> {
  if (signal.aborted) return;
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.addEventListener('abort', stop, { once: true });
  // Writes are serial. Keep only the active resolver: racing a shared stop
  // promise retains one reaction per completed write until disconnect.
  let cancelWrite: (() => void) | undefined;
  const writeUntilAborted = async (send: () => Promise<void>) => {
    controller.signal.throwIfAborted();
    try {
      await new Promise<void>((resolve, reject) => {
        cancelWrite = resolve;
        // Observe a late rejection even if the handler aborts synchronously.
        send().then(resolve, reject);
      });
    } finally { cancelWrite = undefined; }
    controller.signal.throwIfAborted();
  };
  const write = async (event: RunEvent, kind: 'event' | 'snapshot' = 'event') => {
    const handler = handlers[kind];
    if (handler) await writeUntilAborted(() => handler.call(handlers, event));
  };
  const projection = context.store.eventLog.transcript;
  let maxSeq = demand.afterSeq;
  let pendingBytes = 0;
  let pending: ({ event: RunEvent; bytes: number } | undefined)[] = [];
  let head = 0;
  let wake: (() => void) | undefined;
  const reset = (reason: string, status: 409 | 413 = 409) => { if (!controller.signal.aborted) { stop(); handlers.reset(reason, status); } };
  const onEvent = ({ runId, event }: { runId: string; event: RunEvent }) => {
    if (runId !== demand.runId || controller.signal.aborted) return;
    diskSnapshot.throughSeq = Math.min(diskSnapshot.throughSeq, event.seq - 1);
    if (event.seq <= maxSeq) return;
    const bytes = Buffer.byteLength(JSON.stringify(event));
    pendingBytes += bytes;
    if (pendingBytes > byteLimit) { reset('live buffer exceeded — reload history'); return; }
    pending.push({ event, bytes });
    wake?.();
  };
  const unsubscribe = context.store.lifecycle.subscribe({
    'store.closed': () => reset('project removed'),
    'run.event': onEvent,
    'run.deleted': ({ runId }) => { if (runId === demand.runId) reset('run removed'); },
  });
  const liveSnapshot = context.store.liveReadSnapshot(demand.runId);
  const diskSnapshot = { throughSeq: liveSnapshot.throughSeq, events: [] };
  const detached = () => {
    unsubscribe();
    pending = [];
    cancelWrite?.();
    wake?.();
  };
  controller.signal.addEventListener('abort', detached, { once: true });
  try {
    if (demand.cursor) maxSeq = Math.max(maxSeq, decodeLiveCursor(demand.cursor).boundarySeq);
    let cursor = demand.cursor;
    do {
      const { batch, sizeLimited } = await scanRunEventBatch(context.store.claims.sourceDataDir(demand.runId), { ...demand, ...(cursor ? { cursor } : {}), afterSeq: maxSeq }, controller.signal, byteLimit, diskSnapshot, context.store.eventLog.transcript);
      for (const event of batch.events) {
        controller.signal.throwIfAborted();
        if (event.seq <= maxSeq) continue;
        await write(event);
        maxSeq = event.seq;
      }
      maxSeq = Math.max(maxSeq, batch.afterSeq);
      cursor = batch.cursor;
      if (!sizeLimited) break;
    } while (!controller.signal.aborted);
    await replaySnapshots(await projection.events(demand.runId, liveSnapshot.events, false), event => write(event, 'snapshot'));
    const { replayComplete } = handlers;
    if (replayComplete) await writeUntilAborted(() => replayComplete.call(handlers));
    while (!controller.signal.aborted) {
      // RunStore assigns one monotonic clock per run; ignore duplicate/reordered replays.
      const next = pending[head];
      if (next) {
        pending[head] = undefined; // release consumed payloads before awaiting a slow writer
        head += 1;
        pendingBytes -= next.bytes;
        if (head === pending.length || head > 64) { pending = pending.slice(head); head = 0; }
        const { event } = next;
        if (event.seq > maxSeq) {
          await writeVisible(event, await projection.event(demand.runId, event), byteLimit, write);
          maxSeq = event.seq;
        }
      } else {
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) reset(error instanceof Error ? error.message : 'feed failed', error instanceof LiveFeedReset ? 413 : 409);
  } finally {
    stop();
    detached();
    signal.removeEventListener('abort', stop);
  }
}
