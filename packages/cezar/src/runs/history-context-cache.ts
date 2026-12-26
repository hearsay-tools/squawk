import { deserialize, serialize } from 'node:v8';
import type { RunHistoryContext } from '@open-mercato/cezar-contract';
import type { TranscriptProjection } from '../core/cockpit-places/transcript.ts';
import { deriveRunContextEvents } from './event-history.ts';
import { fileStamp, historyPaths } from './history-file.ts';

// Keep at most 1 MiB of snapshots per store. A serialized copy neither retains
// the scanner's input strings nor shares mutable events with callers or plugins.
const snapshots = new WeakMap<TranscriptProjection, Map<string, { key: string; bytes: Buffer }>>();
const MAX_ENTRIES = 16;
const MAX_BYTES = 64 * 1024;

function contextKey(dataDir: string, id: string, asks: readonly number[]): string | undefined {
  // Only plain files: an archive's stamp cannot tell us whether a temporary
  // plain file took precedence while the scan was in progress.
  try {
    const { plain } = historyPaths(dataDir, id);
    const stamp = fileStamp(plain);
    return stamp && JSON.stringify([plain, stamp, asks]);
  } catch {
    // Let the history reader handle missing access and non-regular files.
    return undefined;
  }
}

function snapshot(context: RunHistoryContext): Buffer | undefined {
  try {
    const bytes = serialize(context);
    if (bytes.length <= MAX_BYTES) return Buffer.copyBytesFrom(bytes);
  } catch {
    // Deeply nested input can exceed the serializer's recursion limit.
  }
  return undefined;
}

function restore(bytes: Buffer): RunHistoryContext | undefined {
  try {
    return deserialize(bytes) as RunHistoryContext;
  } catch {
    return undefined;
  }
}

async function rawContext(
  dataDir: string, id: string, asks: readonly number[], projection: TranscriptProjection,
): Promise<RunHistoryContext> {
  const key = contextKey(dataDir, id, asks);
  if (!key) return deriveRunContextEvents(dataDir, id, asks);
  let cache = snapshots.get(projection);
  if (!cache) {
    cache = new Map();
    snapshots.set(projection, cache);
  }
  const hit = cache.get(id);
  const cached = hit?.key === key ? restore(hit.bytes) : undefined;
  if (cached) return cached;

  const context = await deriveRunContextEvents(dataDir, id, asks);
  // Failed streams return a zero high-water mark. Never remember a scan
  // that raced an append, a replacement or a switch to an archive.
  if (context.asOfSeq > 0 && contextKey(dataDir, id, asks) === key) {
    const bytes = snapshot(context);
    if (bytes) {
      cache.set(id, { key, bytes });
      if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    }
  }
  return context;
}

export async function readHistoryContext(
  dataDir: string, id: string, asks: readonly number[], projection: TranscriptProjection,
): Promise<RunHistoryContext> {
  const context = await rawContext(dataDir, id, asks, projection);
  return { ...context, contextEvents: await projection.events(id, context.contextEvents, false) };
}
