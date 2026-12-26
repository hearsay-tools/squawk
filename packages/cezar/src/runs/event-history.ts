import { TranscriptProjection, type RegisteredTranscriptEventEntry } from '../core/cockpit-places/transcript.ts';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { z } from 'zod';

import {
  RUN_HISTORY_PAGE_ITEMS,
  conversationMessageEventSchema,
  requestOutcomeEventSchema,
  agentInputEventSchema,
  type RunEvent,
  type RunHistoryContext,
  type RunHistoryEvent,
  type RunHistoryPage,
} from '@open-mercato/cezar-contract/events';

import { createContextTrackers } from './event-history-context.ts';
import { emptyHistorySource, openHistorySource, type HistorySource } from './history-file.ts';

const READ_CHUNK_BYTES = 64 * 1024;
const MAX_CURSOR_BYTES = 2_048;

const pageCursorSchema = z.object({
  v: z.literal(1),
  kind: z.literal('page'),
  direction: z.enum(['older', 'newer']),
  fileSize: z.number().int().nonnegative(),
  boundarySeq: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative().optional(),
});

const liveCursorSchema = z.object({
  v: z.literal(1),
  kind: z.literal('live'),
  offset: z.number().int().nonnegative(),
  boundarySeq: z.number().int().nonnegative(),
});

export class HistoryCursorError extends Error {
  readonly status: 400 | 409;

  constructor(status: 400 | 409, message: string) {
    super(message);
    this.name = 'HistoryCursorError';
    this.status = status;
  }
}

function encodeCursor(value: z.infer<typeof pageCursorSchema> | z.infer<typeof liveCursorSchema>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): unknown {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_BYTES) {
    throw new HistoryCursorError(400, 'invalid history cursor');
  }
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new HistoryCursorError(400, 'invalid history cursor');
  }
}

export function decodePageCursor(cursor: string): z.infer<typeof pageCursorSchema> {
  const parsed = pageCursorSchema.safeParse(decodeCursor(cursor));
  if (!parsed.success) throw new HistoryCursorError(400, 'invalid history cursor');
  return parsed.data;
}

export function decodeLiveCursor(cursor: string): z.infer<typeof liveCursorSchema> {
  const parsed = liveCursorSchema.safeParse(decodeCursor(cursor));
  if (!parsed.success) throw new HistoryCursorError(400, 'invalid live cursor');
  return parsed.data;
}

function parseLine(line: string): RunHistoryEvent | null {
  try {
    const value = JSON.parse(line) as Partial<RunHistoryEvent>;
    return typeof value.seq === 'number' && typeof value.type === 'string' && typeof value.ts === 'string'
      ? (value as RunHistoryEvent)
      : null;
  } catch {
    return null;
  }
}

/** Only a legacy hit asks for this prefix. Stop decoding as soon as the translator catches up. */
export function transcriptFor(sourceDir: (id: string) => string, entries?: readonly RegisteredTranscriptEventEntry[]) {
  return new TranscriptProjection(async function* (id) {
    const { streamHistoryAfter } = await import('./history-stream.ts');
    const chunks = streamHistoryAfter(sourceDir(id), id, 0, new AbortController().signal);
    const input = Readable.from(chunks);
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        const event = parseLine(line);
        if (event) yield event;
      }
    } finally { input.destroy(); }
  }, entries);
}

interface ReverseLine {
  text: string;
  offset: number;
}

/** The records of `bytes`, which starts at a record; `position` is its byte offset in the source. */
function splitRecords(bytes: Buffer, position: number): ReverseLine[] {
  const lines: ReverseLine[] = [];
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline === -1 ? bytes.length : newline;
    if (end > start) lines.push({ text: bytes.subarray(start, end).toString('utf8'), offset: position + start });
    start = end + 1;
  }
  return lines;
}

interface CanonicalItem {
  key: string;
  firstSeq: number;
  lastSeq: number;
}

type Standalone = (type: string) => boolean;
const STANDALONE_TYPES = new Set([
  'user-message',
  'note',
  'lifecycle',
  'error',
  'session.error',
  'image',
  'check-output',
  'ask.requested',
  'permission.requested',
  'permission.resolved',
  'provider-auth-required',
]);

function stringField(event: RunEvent, key: string): string | undefined {
  const value = event[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

interface CanonicalScan {
  items: Map<string, CanonicalItem>;
  turn: number;
  turnHasV2: boolean;
  v1Tools: Array<{ key: string; call: RunEvent; result?: RunEvent }>;
  v1Texts: RunEvent[];
  v2Texts: string[];
  requestOutcomes: Array<{ key: string; event: RunEvent }>;
}

function createCanonicalScan(): CanonicalScan {
  return {
    items: new Map(),
    turn: 0,
    turnHasV2: false,
    v1Tools: [],
    v1Texts: [],
    v2Texts: [],
    requestOutcomes: [],
  };
}

function upsertCanonicalItem(items: Map<string, CanonicalItem>, key: string, event: RunEvent): void {
  const existing = items.get(key);
  if (existing) {
    existing.firstSeq = Math.min(existing.firstSeq, event.seq);
    existing.lastSeq = Math.max(existing.lastSeq, event.seq);
  } else {
    items.set(key, { key, firstSeq: event.seq, lastSeq: event.seq });
  }
}

function projectCanonicalTurn(scan: CanonicalScan): void {
  if (!scan.turnHasV2) {
    for (const { key, call, result } of scan.v1Tools) {
      upsertCanonicalItem(scan.items, key, call);
      if (result) upsertCanonicalItem(scan.items, key, result);
    }
    for (const event of scan.v1Texts) upsertCanonicalItem(scan.items, `v1-text:${scan.turn}:${event.seq}`, event);
  } else if (scan.v2Texts.length > 0) {
    // Saved v2 messages can contain either generation of task markers; v1 twins omit them.
    const normalize = (text: string) =>
      text
        .replace(/\s*CEZ:DONE\s*$/, '')
        .replace(/\s*CEZ:MONITORING\s*$/, '')
        .replace(/\s*CEZ:ASK[ \t]+\{[\s\S]*\}\s*$/, '')
        .split('\n')
        .filter((line) => !/^(?:HSQ|CEZ):(?:PR=\d+|ISSUE=\d+|TITLE=.+)\s*$/.test(line))
        .join('\n')
        .replace(/\s+/g, '');
    const v2Normalized = new Set(scan.v2Texts.map(normalize));
    v2Normalized.add(normalize(scan.v2Texts.join('')));
    for (let index = 0; index < scan.v1Texts.length;) {
      const event = scan.v1Texts[index]!;
      const text = stringField(event, 'text') ?? '';
      if (v2Normalized.has(normalize(text))) {
        index += 1;
        continue;
      }
      let matchedEnd = -1;
      let combined = text;
      for (let end = index + 1; end < scan.v1Texts.length; end += 1) {
        combined += stringField(scan.v1Texts[end]!, 'text') ?? '';
        if (v2Normalized.has(normalize(combined))) {
          matchedEnd = end;
          break;
        }
      }
      if (matchedEnd >= index + 1) {
        index = matchedEnd + 1;
        continue;
      }
      upsertCanonicalItem(scan.items, `v1-text:${scan.turn}:${event.seq}`, event);
      index += 1;
    }
  } else {
    for (const event of scan.v1Texts) upsertCanonicalItem(scan.items, `v1-text:${scan.turn}:${event.seq}`, event);
  }
}

function flushCanonicalTurn(scan: CanonicalScan): void {
  projectCanonicalTurn(scan);
  scan.v1Tools.length = 0;
  scan.v1Texts.length = 0;
  scan.v2Texts.length = 0;
  scan.turnHasV2 = false;
}

function observeV2Item(scan: CanonicalScan, event: RunEvent): void {
  const raw = event.item;
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const id = (raw as { id?: unknown }).id;
    if (typeof id === 'string' && id !== '') {
      scan.turnHasV2 = true;
      upsertCanonicalItem(scan.items, `v2:${event.stepId ?? ''}:${id}`, event);
      const item = raw as { kind?: unknown; text?: unknown };
      if (item.kind === 'message' && typeof item.text === 'string') scan.v2Texts.push(item.text);
    }
  }
}

function observeStandaloneOrConversation(scan: CanonicalScan, event: RunEvent, standalone?: Standalone): void {
  if (event.type === 'conversation-message') {
    const parsed = conversationMessageEventSchema.safeParse(event);
    if (parsed.success) upsertCanonicalItem(scan.items, `conversation-message:${parsed.data.message.id}`, event);
    return;
  }
  if (event.type === 'request-outcome') {
    const parsed = requestOutcomeEventSchema.safeParse(event);
    // An outcome has no sender, recipient, title, or request text of its own. It is the
    // terminal projection of the request card, so pagination must keep both events under
    // one canonical identity rather than allowing a standalone outcome at a page boundary.
    if (parsed.success) scan.requestOutcomes.push({
      key: `conversation-message:${parsed.data.outcome.requestId}`,
      event,
    });
    return;
  }
  if (event.type === 'agent-input') {
    const parsed = agentInputEventSchema.safeParse(event);
    if (parsed.success) {
      upsertCanonicalItem(
        scan.items,
        `${parsed.data.input.conversation ? 'conversation-message' : 'agent-input'}:${parsed.data.input.id}`,
        event,
      );
    }
    return;
  }
  if (STANDALONE_TYPES.has(event.type) || standalone?.(event.type)) upsertCanonicalItem(scan.items, `standalone:${event.seq}`, event);
}

function observeCanonicalEvent(scan: CanonicalScan, event: RunEvent, standalone?: Standalone): void {
  if (event.type === 'user-message' || event.type === 'turn.started') {
    flushCanonicalTurn(scan);
    scan.turn += 1;
  }
  if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
    observeV2Item(scan, event);
    return;
  }
  if (event.type === 'tool-call') {
    const id = stringField(event, 'id') ?? `seq:${event.seq}`;
    scan.v1Tools.push({ key: `v1-tool:${scan.turn}:${id}`, call: event });
    return;
  }
  if (event.type === 'tool-result') {
    const id = stringField(event, 'toolCallId');
    const tool = id === undefined ? undefined : scan.v1Tools.find(({ call }) => call.id === id);
    if (tool) tool.result = event;
    return;
  }
  if (event.type === 'text') {
    scan.v1Texts.push(event);
    return;
  }
  if (event.type === 'step-end' && event.status === 'failed') {
    upsertCanonicalItem(scan.items, `standalone:${event.seq}`, event);
    return;
  }
  observeStandaloneOrConversation(scan, event, standalone);
}

/**
 * Classify the source events into the same protocol-level item units the cockpit renders.
 *
 * Projection always operates on complete collected turns. A v2-covered turn suppresses its v1
 * tool twins; lifecycle snapshots sharing a step/item identity collapse to one item.
 */
export function canonicalSessionItems(events: readonly RunEvent[], standalone?: Standalone): CanonicalItem[] {
  const scan = createCanonicalScan();
  for (const event of events) observeCanonicalEvent(scan, event, standalone);
  flushCanonicalTurn(scan);
  // Keep the projection in the returned event slice for attachment after an older page loads,
  // but do not let an outcome whose request is outside this scan consume a visible item slot.
  for (const { key, event } of scan.requestOutcomes) {
    if (scan.items.has(key)) upsertCanonicalItem(scan.items, key, event);
  }
  return [...scan.items.values()].sort((a, b) => a.firstSeq - b.firstSeq);
}

async function withHistorySource<T>(dataDir: string, id: string, fn: (source: HistorySource) => Promise<T>): Promise<T> {
  const opened = await openHistorySource(dataDir, id);
  const source = opened ?? emptyHistorySource();
  try {
    return await fn(source);
  } finally {
    await source.close();
  }
}

function streamBytesRead(input: Readable): number {
  const value = (input as { bytesRead?: unknown }).bytesRead;
  return typeof value === 'number' ? value : 0;
}

function v2CanonicalKey(event: RunEvent): string | undefined {
  const raw = event.item;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const id = (raw as { id?: unknown }).id;
  return typeof id === 'string' && id !== '' ? `v2:${event.stepId ?? ''}:${id}` : undefined;
}

/**
 * Guaranteed canonical item identity for an event that `flushCanonicalTurn` can never suppress.
 * Returns undefined for v1 twins (`tool-call`, `text`) and non-item events so `reverseEventsUntil`
 * can decide in O(1) when enough unsuppressed items exist without re-running `canonicalSessionItems`
 * on every chunk.
 */
function guaranteedCanonicalKey(event: RunEvent, standalone?: Standalone): string | undefined {
  if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
    return v2CanonicalKey(event);
  }
  if (event.type === 'conversation-message') {
    const parsed = conversationMessageEventSchema.safeParse(event);
    return parsed.success ? `conversation-message:${parsed.data.message.id}` : undefined;
  }
  if (event.type === 'agent-input') {
    const parsed = agentInputEventSchema.safeParse(event);
    if (!parsed.success) return undefined;
    return `${parsed.data.input.conversation ? 'conversation-message' : 'agent-input'}:${parsed.data.input.id}`;
  }
  if ((event.type === 'step-end' && event.status === 'failed') || STANDALONE_TYPES.has(event.type) || standalone?.(event.type)) {
    return `standalone:${event.seq}`;
  }
  return undefined;
}

/**
 * Reads the source from right to left. NDJSON separators are single-byte ASCII, so a record is decoded
 * only when the newline before it is read, and its parts are joined once, however many chunks it spans.
 * `suffix` is the source's first record, which has no newline before it: empty until `position` is 0.
 */
async function* reverseLineChunks(source: HistorySource, startPosition = source.size) {
  let position = Math.min(startPosition, source.size);
  let parts: Buffer[] = [];
  let totalBytesRead = 0;
  while (position > 0) {
    const length = Math.min(READ_CHUNK_BYTES, position);
    position -= length;
    const buffer = await source.read(position, length);
    totalBytesRead += buffer.length;
    const newline = buffer.indexOf(0x0a);
    let lines: ReverseLine[] = [];
    if (newline !== -1) {
      lines = splitRecords(Buffer.concat([buffer.subarray(newline + 1), ...parts]), position + newline + 1);
      parts = [];
    }
    parts.unshift(newline === -1 ? buffer : buffer.subarray(0, newline));
    yield { lines, position, suffix: position === 0 ? Buffer.concat(parts) : Buffer.alloc(0), totalBytesRead };
  }
}

/** The lines of a transcript from the last to the first, read in chunks as the caller asks for more.
 *  Other work runs between chunks, also when a decoded archive gives each one without a wait. */
export async function* linesFromEnd(source: HistorySource): AsyncGenerator<string> {
  let first: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  for await (const { lines, suffix } of reverseLineChunks(source)) {
    first = suffix;
    for (const line of lines.reverse()) yield line.text;
    await nextTurn();
  }
  if (first.length > 0) yield first.toString('utf8');
}

function recordLineOffset(offsets: Map<number, number>, seq: number, offset: number): void {
  const existing = offsets.get(seq);
  if (existing === undefined || offset < existing) offsets.set(seq, offset);
}

interface ReverseScanProgress {
  guaranteedKeys: Set<string>;
  v1Candidates: number;
  nextV1Check: number;
  hasTurnBoundary: boolean;
}

function observeReverseEvent(progress: ReverseScanProgress, event: RunHistoryEvent, standalone?: Standalone): void {
  if (event.type === 'user-message' || event.type === 'turn.started') progress.hasTurnBoundary = true;
  const key = guaranteedCanonicalKey(event, standalone);
  if (key !== undefined) progress.guaranteedKeys.add(key);
  else if (event.type === 'tool-call' || event.type === 'text') progress.v1Candidates += 1;
}

function hasEnoughReverseItems(
  progress: ReverseScanProgress,
  reversed: readonly RunHistoryEvent[],
  wantedItems: number,
  standalone?: Standalone,
): boolean {
  if (!progress.hasTurnBoundary) return false;
  const target = wantedItems + 1;
  if (progress.guaranteedKeys.size >= target) return true;
  const upperBound = progress.guaranteedKeys.size + progress.v1Candidates;
  if (upperBound < progress.nextV1Check) return false;
  const chronological = [...reversed].reverse();
  const actual = canonicalSessionItems(chronological, standalone).length;
  if (actual >= target) return true;
  progress.nextV1Check = upperBound + Math.max(16, target - actual);
  return false;
}

async function reverseEventsUntil(
  source: HistorySource,
  beforeSeq: number,
  wantedItems: number,
  standalone?: Standalone,
  startOffset?: number,
): Promise<{
  events: RunHistoryEvent[];
  byteOffsets: Map<number, number>;
  fileSize: number;
  fileHighWater: number;
  reachedStart: boolean;
  bytesRead: number;
}> {
  const fileSize = source.size;
  const byteOffsets = new Map<number, number>();
  const startPos = startOffset === undefined ? fileSize : Math.min(startOffset, fileSize);
  if (fileSize === 0 || startPos === 0) {
    return { events: [], byteOffsets, fileSize, fileHighWater: 0, reachedStart: true, bytesRead: 0 };
  }

  let position = startPos;
  let suffix: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  const reversed: RunHistoryEvent[] = [];
  let reachedStart = false;
  let totalBytesRead = 0;
  let fileHighWater = 0;
  const progress: ReverseScanProgress = {
    guaranteedKeys: new Set(),
    v1Candidates: 0,
    nextV1Check: wantedItems + 1,
    hasTurnBoundary: false,
  };
  for await (const chunk of reverseLineChunks(source, startPos)) {
    ({ position, suffix, totalBytesRead } = chunk);
    const { lines } = chunk;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!;
      const event = parseLine(line.text);
      if (!event) continue;
      fileHighWater = Math.max(fileHighWater, event.seq);
      if (event.seq < beforeSeq) {
        reversed.push(event);
        recordLineOffset(byteOffsets, event.seq, line.offset);
        observeReverseEvent(progress, event, standalone);
      }
    }
    if (hasEnoughReverseItems(progress, reversed, wantedItems, standalone)) break;
  }
  if (position === 0) {
    reachedStart = true;
    const event = parseLine(suffix.toString('utf8'));
    if (event) {
      fileHighWater = Math.max(fileHighWater, event.seq);
      if (event.seq < beforeSeq) {
        reversed.push(event);
        recordLineOffset(byteOffsets, event.seq, 0);
      }
    }
  }
  return { events: reversed.reverse(), byteOffsets, fileSize, fileHighWater, reachedStart, bytesRead: totalBytesRead };
}

async function readFileTail(source: HistorySource): Promise<{ fileSize: number; fileHighWater: number; bytesRead: number }> {
  const fileSize = source.size;
  if (fileSize === 0) return { fileSize, fileHighWater: 0, bytesRead: 0 };
  let suffix: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let totalBytesRead = 0;
  for await (const chunk of reverseLineChunks(source)) {
    ({ suffix, totalBytesRead } = chunk);
    const { lines } = chunk;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const event = parseLine(lines[index]!.text);
      if (event) return { fileSize, fileHighWater: event.seq, bytesRead: totalBytesRead };
    }
  }
  return {
    fileSize,
    fileHighWater: parseLine(suffix.toString('utf8'))?.seq ?? 0,
    bytesRead: totalBytesRead,
  };
}

// Outcomes only extend existing items. Pending v1 keys belong to this turn alone,
// so a temporary flush needs neither the committed map nor a copy of the events.
function hasEnoughForwardItems(scan: CanonicalScan, target: number): boolean {
  const missing = target - scan.items.size;
  if (missing <= 0) return true;
  const possibleTools = scan.turnHasV2 ? 0 : scan.v1Tools.length;
  if (possibleTools + scan.v1Texts.length < missing) return false;
  const pending = { ...scan, items: new Map<string, CanonicalItem>() };
  projectCanonicalTurn(pending);
  return pending.items.size >= missing;
}

async function forwardEventsUntil(
  source: HistorySource,
  afterSeq: number,
  wantedItems: number,
  standalone?: Standalone,
): Promise<{ events: RunHistoryEvent[]; reachedEnd: boolean; bytesRead: number }> {
  const events: RunHistoryEvent[] = [];
  const scan = createCanonicalScan();
  let previousOpening: RunHistoryEvent[] = [];
  let previous: RunHistoryEvent | undefined;
  let reachedEnd = true;
  let input: Readable | undefined;
  try {
    input = source.stream();
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      const event = parseLine(line);
      if (!event) continue;
      if (event.seq <= afterSeq) {
        if (event.type === 'user-message' || event.type === 'turn.started') previousOpening = turnOpening(previous, event);
        previous = event;
        continue;
      }
      if (events.length === 0) {
        events.push(...previousOpening);
        for (const opening of previousOpening) observeCanonicalEvent(scan, opening, standalone);
      }
      events.push(event);
      observeCanonicalEvent(scan, event, standalone);
      if (hasEnoughForwardItems(scan, wantedItems + 1)) {
        reachedEnd = false;
        break;
      }
    }
  } catch {
    return { events: [], reachedEnd: true, bytesRead: 0 };
  } finally {
    input?.destroy();
  }
  return { events, reachedEnd, bytesRead: input ? streamBytesRead(input) : 0 };
}

/**
 * The events that open the turn a page starts inside: its boundary, plus the v1 `user-message`
 * right before a v2 `turn.started`. The cockpit opens the turn at that message and attaches the
 * `turn.started` to it, so a page without the message keys the turn by another seq, and its rows
 * change keys when the older page arrives.
 */
function turnOpening(previous: RunHistoryEvent | undefined, boundary: RunHistoryEvent): RunHistoryEvent[] {
  return boundary.type === 'turn.started' && previous?.type === 'user-message' ? [previous, boundary] : [boundary];
}

function pageEventSlice(events: RunHistoryEvent[], selected: CanonicalItem[]): RunHistoryEvent[] {
  const firstSeq = selected[0]?.firstSeq;
  if (firstSeq === undefined) return [];
  const start = events.findIndex((event) => event.seq >= firstSeq);
  if (start < 0) return [];
  let opening: RunHistoryEvent[] = [];
  for (let index = start - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === 'user-message' || event.type === 'turn.started') {
      opening = turnOpening(events[index - 1], event);
      break;
    }
  }
  return [...opening, ...events.slice(start)];
}

function forwardPageEventSlice(events: RunHistoryEvent[], selected: CanonicalItem[]): RunHistoryEvent[] {
  const lastSeq = selected.at(-1)?.lastSeq;
  if (lastSeq === undefined) return [];
  let end = events.length - 1;
  while (end >= 0 && events[end]!.seq > lastSeq) end -= 1;
  return events.slice(0, end + 1);
}

export interface HistoryReadInstrumentation {
  fileSize: number;
  bytesRead: number;
  retainedEvents: number;
}

export async function readRunHistoryPage(
  dataDir: string,
  id: string,
  cursor?: string,
  onRead?: (instrumentation: HistoryReadInstrumentation) => void,
  projection = transcriptFor(() => dataDir),
): Promise<RunHistoryPage> {
  const decoded = cursor === undefined ? undefined : decodePageCursor(cursor);
  const page = await withHistorySource(dataDir, id, (source) => pageFromSource(source, decoded, onRead, projection.standalone));
  return { ...page, events: await projection.events(id, page.events) };
}

type HistoryForwardScan = Awaited<ReturnType<typeof forwardEventsUntil>>;
type HistoryReverseScan = Awaited<ReturnType<typeof reverseEventsUntil>>;

async function scanHistoryPage(
  source: HistorySource,
  decoded: z.infer<typeof pageCursorSchema> | undefined,
  standalone: Standalone,
): Promise<{
  scannedEvents: RunHistoryEvent[];
  byteOffsets: Map<number, number> | undefined;
  forward: HistoryForwardScan | undefined;
  reverse: HistoryReverseScan | undefined;
}> {
  const forward = decoded?.direction === 'newer'
    ? await forwardEventsUntil(source, decoded.boundarySeq, RUN_HISTORY_PAGE_ITEMS, standalone)
    : undefined;
  const reverse = forward === undefined
    ? await reverseEventsUntil(
        source,
        decoded?.boundarySeq ?? Number.MAX_SAFE_INTEGER,
        RUN_HISTORY_PAGE_ITEMS,
        standalone,
        decoded?.offset,
      )
    : undefined;
  return {
    scannedEvents: forward?.events ?? reverse?.events ?? [],
    byteOffsets: reverse?.byteOffsets,
    forward,
    reverse,
  };
}

function historyPageHasOlder(
  forward: HistoryForwardScan | undefined,
  decoded: z.infer<typeof pageCursorSchema> | undefined,
  canonical: CanonicalItem[],
  selected: CanonicalItem[],
  reverse: HistoryReverseScan | undefined,
): boolean {
  return forward
    ? decoded!.boundarySeq > 0
    : canonical.length > selected.length || !(reverse?.reachedStart ?? true);
}

function historyPageHasNewer(
  forward: HistoryForwardScan | undefined,
  decoded: z.infer<typeof pageCursorSchema> | undefined,
  canonical: CanonicalItem[],
  selected: CanonicalItem[],
): boolean {
  return forward
    ? canonical.length > selected.length || !forward.reachedEnd
    : decoded !== undefined && selected.length > 0;
}

function historyPageCursors(
  hasOlder: boolean,
  hasNewer: boolean,
  oldest: CanonicalItem | undefined,
  newest: CanonicalItem | undefined,
  fileSize: number,
  asOfSeq: number,
  olderOffset: number | undefined,
): Pick<RunHistoryPage, 'olderCursor' | 'newerCursor' | 'liveCursor'> {
  return {
    ...(hasOlder && oldest
      ? {
          olderCursor: encodeCursor({
            v: 1,
            kind: 'page',
            direction: 'older',
            fileSize,
            boundarySeq: oldest.firstSeq,
            ...(olderOffset !== undefined ? { offset: olderOffset } : {}),
          }),
        }
      : {}),
    ...(hasNewer && newest
      ? {
          newerCursor: encodeCursor({
            v: 1,
            kind: 'page',
            direction: 'newer',
            fileSize,
            boundarySeq: newest.lastSeq,
          }),
        }
      : {}),
    liveCursor: encodeCursor({ v: 1, kind: 'live', offset: fileSize, boundarySeq: asOfSeq }),
  };
}

function assertCursorWithinSource(
  decoded: z.infer<typeof pageCursorSchema> | undefined,
  currentSize: number,
): void {
  if (!decoded) return;
  if (decoded.fileSize > currentSize || (decoded.offset !== undefined && decoded.offset > currentSize)) {
    throw new HistoryCursorError(409, 'history cursor is no longer valid — reload the newest page');
  }
}

async function pageFromSource(
  source: HistorySource,
  decoded: z.infer<typeof pageCursorSchema> | undefined,
  onRead: ((instrumentation: HistoryReadInstrumentation) => void) | undefined,
  standalone: Standalone,
): Promise<RunHistoryPage> {
  const currentSize = source.size;
  assertCursorWithinSource(decoded, currentSize);
  const highWaterRead = decoded === undefined ? undefined : await readFileTail(source);
  const { scannedEvents, byteOffsets, forward, reverse } = await scanHistoryPage(source, decoded, standalone);
  const canonical = canonicalSessionItems(scannedEvents, standalone);
  const selected = forward
    ? canonical.slice(0, RUN_HISTORY_PAGE_ITEMS)
    : canonical.slice(-RUN_HISTORY_PAGE_ITEMS);
  const hasOlder = historyPageHasOlder(forward, decoded, canonical, selected, reverse);
  const hasNewer = historyPageHasNewer(forward, decoded, canonical, selected);
  const events = forward
    ? forwardPageEventSlice(scannedEvents, selected)
    : pageEventSlice(scannedEvents, selected);
  const tail = highWaterRead ?? reverse;
  const fileSize = tail ? tail.fileSize : currentSize;
  const asOfSeq = tail ? tail.fileHighWater : 0;
  const oldest = selected[0];
  const newest = selected.at(-1);
  const olderOffset = oldest && byteOffsets ? byteOffsets.get(oldest.firstSeq) : undefined;
  const scanBytes = forward ? forward.bytesRead : (reverse ? reverse.bytesRead : 0);
  onRead?.({
    fileSize,
    bytesRead: scanBytes + (highWaterRead ? highWaterRead.bytesRead : 0),
    retainedEvents: scannedEvents.length,
  });
  return {
    events,
    itemCount: selected.length,
    ...historyPageCursors(hasOlder, hasNewer, oldest, newest, fileSize, asOfSeq, olderOffset),
    asOfSeq,
    hasOlder,
  };
}

/**
 * One forward pass retaining the latest Plan snapshot, the latest agent-browser state
 * (hearsay-tools/cezarion#784), the asks of the open `question` cards (`questionAskSeqs`) and only
 * the selector-equivalent agent episode.
 */
export async function deriveRunContextEvents(dataDir: string, id: string, questionAskSeqs: readonly number[] = [], projection?: TranscriptProjection): Promise<RunHistoryContext> {
  const context = await withHistorySource(dataDir, id, (source) => contextFromSource(source, questionAskSeqs));
  return projection ? { ...context, contextEvents: await projection.events(id, context.contextEvents, false) } : context;
}

async function contextFromSource(source: HistorySource, questionAskSeqs: readonly number[]): Promise<RunHistoryContext> {
  const trackers = createContextTrackers(questionAskSeqs);
  let asOfSeq = 0;
  try {
    const input = source.stream();
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      const event = parseLine(line);
      if (!event) continue;
      asOfSeq = Math.max(asOfSeq, event.seq);
      trackers.observe(event);
    }
  } catch {
    return { contextEvents: [], asOfSeq: 0 };
  }
  const contextEvents = new Map<number, RunHistoryEvent>();
  for (const event of trackers.events()) contextEvents.set(event.seq, event);
  return { contextEvents: [...contextEvents.values()].sort((a, b) => a.seq - b.seq), asOfSeq };
}

export async function readEventsAfterLiveCursor(dataDir: string, id: string, cursor: string): Promise<{
  events: RunHistoryEvent[];
  boundarySeq: number;
}> {
  const decoded = decodeLiveCursor(cursor);
  return withHistorySource(dataDir, id, async (source) => {
    const fileSize = source.size;
    if (decoded.offset > fileSize) {
      throw new HistoryCursorError(409, 'history cursor is no longer valid — reload the newest page');
    }
    if (decoded.offset === fileSize) return { events: [], boundarySeq: decoded.boundarySeq };
    const text = await new Promise<string>((resolve, reject) => {
      let value = '';
      const stream = source.stream(decoded.offset);
      stream.on('data', (chunk: string | Buffer) => {
        value += chunk.toString();
      });
      stream.on('end', () => resolve(value));
      stream.on('error', reject);
    });
    return {
      events: text.split('\n').map(parseLine).filter((event): event is RunHistoryEvent => event !== null),
      boundarySeq: decoded.boundarySeq,
    };
  });
}

export async function validateLiveCursor(dataDir: string, id: string, cursor: string): Promise<void> {
  const decoded = decodeLiveCursor(cursor);
  await withHistorySource(dataDir, id, async (source) => {
    if (decoded.offset > source.size) {
      throw new HistoryCursorError(409, 'history cursor is no longer valid — reload the newest page');
    }
  });
}
