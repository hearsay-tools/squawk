import { z } from 'zod';
import { cockpitItemIdSchema } from '@open-mercato/cezar-contract/cockpit-items';
import { cockpitNoteEventSchema, cockpitNotePayloadSchema, type CockpitNotePayload, type RunEvent } from '@open-mercato/cezar-contract/events';
import { isAsyncResult, isSyncFunction } from './cockpit-task-tabs.ts';
import { createKeyedRegistry, runPluginSeam, runPluginSeamAsync } from './registry.ts';

type Translator = (event: RunEvent) => CockpitNotePayload | null;
const definition = z.strictObject({
  id: cockpitItemIdSchema,
  eventTypes: z.array(cockpitItemIdSchema).min(1).max(32),
  createTranslator: z.custom<() => Translator>(isSyncFunction),
});
export type CockpitTranscriptEventDefinition = z.infer<typeof definition>;
const seam = 'Cockpit transcript events';
const options = { name: seam, bootHint: 'Seal the cockpit registries at boot.' };
const byId = createKeyedRegistry<string, CockpitTranscriptEventDefinition>(options);
const byType = createKeyedRegistry<string, CockpitTranscriptEventDefinition>(options);
const reserved = (type: string) => type === 'handoff' || type.startsWith('webhook.');
const core = /^(?:ask|card|permission|session|turn|item|usage|plan|preview|cockpit|run|step|tool|agent|task|worker|supervisor|thread|message|model|provider|context|response|input)\./;

export function prepareTranscriptEvents(definitions: CockpitTranscriptEventDefinition[], bundledFeature?: string) {
  const ids = new Set<string>();
  const types = new Set<string>();
  const pending = definitions.map(raw => definition.parse(raw));
  for (const entry of pending) {
    byId.check(entry.id, entry);
    if (ids.has(entry.id)) throw Error(`${seam}: duplicate '${entry.id}'`);
    ids.add(entry.id);
    for (const type of entry.eventTypes) {
      if (reserved(type) ? bundledFeature !== 'webhooks' : core.test(type) || !/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/.test(type)) {
        throw Error(`${seam}: reserved or invalid event '${type}'`);
      }
      byType.check(type, entry);
      if (types.has(type)) throw Error(`${seam}: duplicate event '${type}'`);
      types.add(type);
    }
  }
  return () => {
    for (const entry of pending) {
      byId.register(entry.id, entry);
      for (const type of entry.eventTypes) byType.register(type, entry);
    }
  };
}

export const transcriptRegistry = { seal() { byId.seal(); byType.seal(); } };

interface Cursor { through: number; translate: Translator }

function advance(cursor: Cursor, entry: CockpitTranscriptEventDefinition, event: RunEvent) {
  cursor.through = event.seq;
  if (event.synthetic === true) return null;
  if (entry.eventTypes.includes(event.type)) {
    const result = cursor.translate(event);
    if (isAsyncResult(result)) throw Error('Expected synchronous translation');
    return result;
  }
  // Only the owning bundled translator sees its own historical transition. Never pass
  // a note's private payload to a translator or translate the public note a second time.
  if (event.type === 'cockpit.note' && entry.eventTypes.includes('handoff') && cockpitNoteEventSchema.safeParse(event).success) {
    const evidence = event.evidence as { type?: unknown; notify?: unknown } | undefined;
    if (evidence?.type === 'handoff' && typeof evidence.notify === 'boolean') {
      cursor.translate({ type: 'handoff', seq: event.seq, ts: event.ts, notify: evidence.notify });
    }
  }
  return null;
}

/** A store owns its translators. A rewind or skipped prefix never borrows a later reader's state. */
export class TranscriptProjection {
  private readonly owners = new Map(byType.isSealed() ? byType.entries() : []);
  private readonly runs = new Map<string, Map<CockpitTranscriptEventDefinition, Cursor>>();
  constructor(readonly history: (id: string) => AsyncIterable<RunEvent> | Iterable<RunEvent>) {}

  delete(id: string) { this.runs.delete(id); }
  clear() { this.runs.clear(); }
  readonly standalone = (type: string) => type === 'cockpit.note' || reserved(type) || this.owners.has(type);

  private async seed(id: string, entry: CockpitTranscriptEventDefinition, seq: number): Promise<Cursor> {
    const translate = entry.createTranslator();
    if (isAsyncResult(translate) || !isSyncFunction(translate)) throw Error('Expected synchronous translator');
    const cursor = { through: 0, translate };
    if (seq > 1) for await (const prior of this.history(id)) {
      if (!Number.isSafeInteger(prior.seq) || typeof prior.ts !== 'string' || prior.seq <= cursor.through) continue;
      if (prior.seq >= seq) break;
      if (entry.eventTypes.includes(prior.type) || prior.type === 'cockpit.note') advance(cursor, entry, prior);
    }
    return cursor;
  }

  private async translate(id: string, event: RunEvent, entry: CockpitTranscriptEventDefinition, observed?: number): Promise<RunEvent | null> {
    const states = this.runs.get(id) ?? new Map<CockpitTranscriptEventDefinition, Cursor>();
    this.runs.delete(id);
    this.runs.set(id, states);
    if (this.runs.size > 128) this.runs.delete(this.runs.keys().next().value!);
    const previous = states.get(entry);
    states.delete(entry);
    const cursor = previous && follows(previous, event, observed) ? previous : await this.seed(id, entry, event.seq);
    const raw = advance(cursor, entry, event);
    states.set(entry, cursor);
    const parsed = cockpitNotePayloadSchema.safeParse(raw);
    return parsed.success ? { type: 'cockpit.note', seq: event.seq, ts: event.ts, ...parsed.data } : null;
  }

  /** Use only for a complete ordered slice of persisted lines. Turn openings may
   * precede the slice, so never bridge a gap until this reader saw its own legacy hit. */
  reader(id: string) {
    const active = new Set<CockpitTranscriptEventDefinition>();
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

  async event(id: string, event: RunEvent, previous?: number, active?: Set<CockpitTranscriptEventDefinition>): Promise<RunEvent | null> {
    const owner = this.owners.get(event.type);
    for (const [entry, cursor] of this.runs.get(id) ?? []) {
      if (entry === owner || !follows(cursor, event, active?.has(entry) ? previous : undefined)) continue;
      runPluginSeam(seam, entry.id, () => advance(cursor, entry, event), null);
    }
    if (event.type === 'cockpit.note') return cockpitNoteEventSchema.safeParse(event).data ?? null;
    if (!owner) return reserved(event.type) ? null : event;
    if (!Number.isSafeInteger(event.seq) || event.seq <= 0 || typeof event.ts !== 'string') return null;
    const observed = active?.has(owner) ? previous : undefined;
    return runPluginSeamAsync(seam, owner.id, () => this.translate(id, event, owner, observed), null);
  }
}

function follows(cursor: Cursor, event: RunEvent, observed?: number) {
  return cursor.through === event.seq - 1 || (cursor.through === observed && event.seq > observed);
}
