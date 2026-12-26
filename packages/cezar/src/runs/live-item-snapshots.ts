import { LIVE_BYTE_LIMIT } from '@open-mercato/cezar-contract/live-limits';
import type { RunEvent } from '@open-mercato/cezar-contract';

// A store-wide bound, including items whose runner never emitted completion.
const MAX_ITEMS = 256;
const MAX_BYTES = 4 * LIVE_BYTE_LIMIT;
type Entry = { runId: string; event: RunEvent; bytes: number; ephemeral: boolean; stream?: Stream };
type Stream = { field: 'output' | 'text'; text: string; endsHigh: boolean };

function liveItemId(event: RunEvent, item: RunEvent['item']): unknown {
  return event.type === 'item.delta' ? event.itemId :
    item && typeof item === 'object' && 'id' in item ? item.id : undefined;
}

function clockBytes({ seq, ts }: RunEvent): number {
  return Buffer.byteLength(JSON.stringify({ seq, ts }));
}

function contentBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2; // The envelope already counts both quotes.
}

function appendDelta(entry: Entry, event: RunEvent, delta: string): void {
  const item = entry.event.item as Record<string, unknown>;
  const field = item.kind === 'tool' ? 'output' : 'text';
  const seed = item[field];
  const text = typeof seed === 'string' ? seed : '';
  const stream: Stream = entry.stream ?? { field, text, endsHigh: /[\uD800-\uDBFF]$/.test(text) };
  // Two separately escaped lone surrogates (12 bytes) become one UTF-8 scalar (4).
  const joined = stream.endsHigh && /^[\uDC00-\uDFFF]/.test(delta);
  const clockChange = clockBytes(event) - clockBytes(entry.event);
  entry.event.type = 'item.updated';
  entry.event.seq = event.seq;
  entry.event.ts = event.ts;
  if (!entry.stream) {
    // Normalize missing or non-string fields once. Keep the quotes and NDJSON newline.
    item[field] = '';
    entry.bytes = Buffer.byteLength(JSON.stringify(entry.event)) + 1 + contentBytes(text);
    entry.stream = stream;
  } else entry.bytes += clockChange;
  entry.bytes += contentBytes(delta) - (joined ? 8 : 0);
  stream.text += delta;
  if (delta.length) stream.endsHigh = /[\uD800-\uDBFF]$/.test(delta);
}

function readSnapshot(entry: Entry): RunEvent {
  // Clone only the envelope. The accumulated string is immutable and safe to share.
  const event = structuredClone(entry.event);
  if (entry.stream) (event.item as Record<string, unknown>)[entry.stream.field] = entry.stream.text;
  return event;
}

function snapshotFromLifecycle(event: RunEvent): RunEvent | undefined {
  const item = event.item;
  if (!item || typeof item !== 'object' || !('kind' in item) ||
    !['message', 'reasoning', 'tool'].includes(String(item.kind))) return;
  return event;
}

/** Latest active item state for finite HTTP readers. No raw delta log or disk writes.
 * Eviction drops an entire item: never append a suffix to a missing text prefix. A
 * later full snapshot can seed it again; persisted completion always remains replayable. */
export class LiveItemSnapshots {
  private readonly items = new Map<string, Entry>();
  private bytes = 0;

  observe(runId: string, event: RunEvent, ephemeral: boolean): void {
    if (event.type === 'session.started' || event.type === 'session.ended') {
      this.forgetSessionStep(runId, event.stepId);
      return;
    }
    const item = event.item;
    const id = liveItemId(event, item);
    if (typeof id !== 'string') return;
    const key = JSON.stringify([runId, event.stepId, id]);
    if (event.type === 'item.completed') { this.remove(key); return; }
    if (event.type === 'item.delta') return this.observeDelta(key, event, ephemeral);
    if (event.type !== 'item.started' && event.type !== 'item.updated') return;
    const snapshot = snapshotFromLifecycle(event);
    if (!snapshot) return;
    this.remove(key);
    const bytes = Buffer.byteLength(JSON.stringify(snapshot)) + 1;
    if (bytes <= LIVE_BYTE_LIMIT) this.storeSnapshot(key, { runId, event: structuredClone(snapshot), bytes, ephemeral });
  }

  read(runId: string): RunEvent[] {
    return [...this.items.values()].filter(entry => entry.runId === runId && entry.ephemeral)
      .map(readSnapshot).sort((a, b) => a.seq - b.seq);
  }

  forget(runId: string): void {
    for (const [key, entry] of this.items) if (entry.runId === runId) this.remove(key);
  }

  clear(): void { this.items.clear(); this.bytes = 0; }

  private forgetSessionStep(runId: string, stepId: unknown): void {
    for (const [key, entry] of this.items) {
      if (entry.runId === runId && entry.event.stepId === stepId) this.remove(key);
    }
  }

  private observeDelta(key: string, event: RunEvent, ephemeral: boolean): void {
    const entry = this.items.get(key);
    if (!entry || typeof event.delta !== 'string') return;
    const item = entry.event.item as Record<string, unknown>;
    if (item.kind === 'tool' ? event.field !== 'output' : event.field !== 'text' && event.field !== 'reasoning') return;
    this.remove(key);
    appendDelta(entry, event, event.delta);
    entry.ephemeral = ephemeral;
    this.storeSnapshot(key, entry);
  }

  private storeSnapshot(key: string, entry: Entry): void {
    const { bytes } = entry;
    // An individually oversized active item waits for the existing history recovery path.
    if (bytes > LIVE_BYTE_LIMIT) return;
    while (this.items.size >= MAX_ITEMS || this.bytes + bytes > MAX_BYTES) this.remove(this.items.keys().next().value!);
    this.items.set(key, entry);
    this.bytes += bytes;
  }

  private remove(key: string): void {
    const entry = this.items.get(key);
    if (entry) { this.bytes -= entry.bytes; this.items.delete(key); }
  }
}
