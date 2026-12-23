/**
 * Narrow leaf subpath for `runs/event-history.ts`. Imports only shared primitives, legacy compat,
 * `core/registry.ts`, and `@open-mercato/cezar-contract/events` so UI-place changes never widen
 * `runs/event-history.ts`'s test blast radius.
 */
import {
  cockpitNoteEventSchema,
  cockpitNotePayloadSchema,
  type CockpitNotePayload,
  type RunEvent,
} from '@open-mercato/cezar-contract/events';
import { createKeyedRegistry, runPluginSeam, runPluginSeamAsync, warnPluginOnce } from '../registry.ts';
import { isLegacyWebhookEventType } from './legacy-webhooks-compat.ts';
import { COCKPIT_PLACES_BOOT_HINT, isAsyncResult, isSyncFunction, safeSchemaFailureReason } from './primitives.ts';

export type TranscriptEventTranslator = (event: RunEvent) => CockpitNotePayload | null;

export interface RegisteredTranscriptEventEntry {
  readonly id: string;
  readonly eventTypes: readonly string[];
  readonly createTranslator: () => TranscriptEventTranslator;
  readonly pluginName?: string | undefined;
}

export const TRANSCRIPT_EVENTS_SEAM = 'Cockpit transcript events';
const NOTE_PAYLOAD_FIELDS = new Set(Object.keys(cockpitNotePayloadSchema.shape));

const registryOptions = { name: TRANSCRIPT_EVENTS_SEAM, bootHint: COCKPIT_PLACES_BOOT_HINT };
export const transcriptEventsById = createKeyedRegistry<string, RegisteredTranscriptEventEntry>(registryOptions);
export const transcriptEventsByType = createKeyedRegistry<string, RegisteredTranscriptEventEntry>(registryOptions);

const registeredTranscriptEvents = (): readonly RegisteredTranscriptEventEntry[] => transcriptEventsByType.isSealed() ? transcriptEventsByType.values() : [];

interface Cursor {
  through: number;
  translate: TranscriptEventTranslator;
}

/** The private facts of a saved note, as a line of the type that `entry` claims. */
function claimedEvidence(entry: RegisteredTranscriptEventEntry, event: RunEvent): RunEvent | undefined {
  if (event.type !== 'cockpit.note' || typeof event.evidence !== 'object' || event.evidence === null) return undefined;
  const { type } = event.evidence as { type?: unknown };
  if (typeof type !== 'string' || !entry.eventTypes.includes(type)) return undefined;
  if (!cockpitNoteEventSchema.safeParse(event).success) return undefined;
  return { ...event.evidence, type, seq: event.seq, ts: event.ts };
}

function translateSync(cursor: Cursor, event: RunEvent): CockpitNotePayload | null {
  const result = cursor.translate(event);
  if (isAsyncResult(result)) throw Error('Expected synchronous translation');
  return result;
}

/** A note is already public text, so its evidence only moves the translator's state. */
function advance(cursor: Cursor, entry: RegisteredTranscriptEventEntry, event: RunEvent): CockpitNotePayload | null {
  cursor.through = event.seq;
  if (event.synthetic === true) return null;
  if (entry.eventTypes.includes(event.type)) return translateSync(cursor, event);
  const evidence = claimedEvidence(entry, event);
  if (evidence) translateSync(cursor, evidence);
  return null;
}

function follows(cursor: Cursor, event: RunEvent, observed?: number): boolean {
  return cursor.through === event.seq - 1 || (cursor.through === observed && event.seq > observed);
}

/** A store owns its translators. A rewind or skipped prefix never borrows a later reader's state. */
export class TranscriptProjection {
  private readonly owners: ReadonlyMap<string, RegisteredTranscriptEventEntry>;
  private readonly runs = new Map<string, Map<RegisteredTranscriptEventEntry, Cursor>>();
  constructor(readonly history: (id: string) => AsyncIterable<RunEvent> | Iterable<RunEvent>, entries = registeredTranscriptEvents()) {
    this.owners = new Map(entries.flatMap(entry => entry.eventTypes.map(type => [type, entry] as const)));
  }

  delete(id: string) { this.runs.delete(id); }
  clear() { this.runs.clear(); }
  readonly standalone = (type: string) => type === 'cockpit.note' || isLegacyWebhookEventType(type) || this.owners.has(type);

  private async seed(id: string, entry: RegisteredTranscriptEventEntry, seq: number): Promise<Cursor> {
    const translate = entry.createTranslator();
    if (isAsyncResult(translate) || !isSyncFunction(translate)) throw Error('Expected synchronous translator');
    const cursor: Cursor = { through: 0, translate };
    if (seq > 1) for await (const prior of this.history(id)) {
      if (!Number.isSafeInteger(prior.seq) || typeof prior.ts !== 'string' || prior.seq <= cursor.through) continue;
      if (prior.seq >= seq) break;
      if (entry.eventTypes.includes(prior.type) || prior.type === 'cockpit.note') advance(cursor, entry, prior);
    }
    return cursor;
  }

  private async translate(
    id: string,
    event: RunEvent,
    entry: RegisteredTranscriptEventEntry,
    observed?: number,
  ): Promise<RunEvent | null> {
    const states = this.runs.get(id) ?? new Map<RegisteredTranscriptEventEntry, Cursor>();
    this.runs.delete(id);
    this.runs.set(id, states);
    if (this.runs.size > 128) this.runs.delete(this.runs.keys().next().value!);
    const previous = states.get(entry);
    states.delete(entry);
    const cursor = previous && follows(previous, event, observed) ? previous : await this.seed(id, entry, event.seq);
    const raw = advance(cursor, entry, event);
    states.set(entry, cursor);
    if (raw === null) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      warnPluginOnce(TRANSCRIPT_EVENTS_SEAM, entry.id, entry.pluginName, 'must return an object or null');
      return null;
    }
    const parsed = cockpitNotePayloadSchema.safeParse(raw);
    if (!parsed.success) {
      warnPluginOnce(TRANSCRIPT_EVENTS_SEAM, entry.id, entry.pluginName, safeSchemaFailureReason(parsed.error.issues, NOTE_PAYLOAD_FIELDS));
      return null;
    }
    return { type: 'cockpit.note', seq: event.seq, ts: event.ts, ...parsed.data };
  }

  /**
   * Use only for a complete ordered slice of persisted lines. Turn openings may
   * precede the slice, so never bridge a gap until this reader saw its own legacy hit.
   */
  reader(id: string) {
    const active = new Set<RegisteredTranscriptEventEntry>();
    let last: number | undefined;
    return (event: RunEvent) => {
      const previous = last;
      last = event.seq;
      const result = this.event(id, event, previous, active);
      const owner = this.owners.get(event.type);
      if (owner) active.add(owner);
      return result;
    };
  }

  async events(id: string, events: readonly RunEvent[], continuous = true): Promise<RunEvent[]> {
    const project = continuous ? this.reader(id) : (event: RunEvent) => this.event(id, event);
    const publicEvents: RunEvent[] = [];
    for (const event of events) {
      const visible = await project(event);
      if (visible) publicEvents.push(visible);
    }
    return publicEvents;
  }

  async event(
    id: string,
    event: RunEvent,
    previous?: number,
    active?: Set<RegisteredTranscriptEventEntry>,
  ): Promise<RunEvent | null> {
    const owner = this.owners.get(event.type);
    for (const [entry, cursor] of this.runs.get(id) ?? []) {
      if (entry === owner || !follows(cursor, event, active?.has(entry) ? previous : undefined)) continue;
      runPluginSeam(TRANSCRIPT_EVENTS_SEAM, entry.id, () => advance(cursor, entry, event), null, entry.pluginName ?? entry.id);
    }
    if (event.type === 'cockpit.note') return cockpitNoteEventSchema.safeParse(event).data ?? null;
    if (!owner) return isLegacyWebhookEventType(event.type) ? null : event;
    if (!Number.isSafeInteger(event.seq) || event.seq <= 0 || typeof event.ts !== 'string') return null;
    const observed = active?.has(owner) ? previous : undefined;
    return runPluginSeamAsync(TRANSCRIPT_EVENTS_SEAM, owner.id, () => this.translate(id, event, owner, observed), null, owner.pluginName ?? owner.id);
  }
}
