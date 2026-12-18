import { z } from 'zod';
import { cockpitItemIdSchema } from '@open-mercato/cezar-contract/cockpit-items';
import { cockpitNoteEventSchema, cockpitNotePayloadSchema, type CockpitNotePayload, type RunEvent } from '@open-mercato/cezar-contract/events';
import { isAsyncResult, isSyncFunction } from './cockpit-task-tabs.ts';
import { createKeyedRegistry, runPluginSeam } from './registry.ts';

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
  if (entry.eventTypes.includes(event.type)) {
    const result = cursor.translate(event);
    if (isAsyncResult(result)) throw Error('Expected synchronous translation');
    return result;
  }
  // Only the owning bundled translator sees its own historical transition. Never pass
  // a note's private payload to a translator or translate the public note a second time.
  if (event.type === 'cockpit.note' && entry.eventTypes.includes('handoff')) {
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
  constructor(private readonly history: (id: string) => Iterable<RunEvent>) {}

  delete(id: string) { this.runs.delete(id); }
  clear() { this.runs.clear(); }
  readonly standalone = (type: string) => type === 'cockpit.note' || reserved(type) || this.owners.has(type);

  private seed(id: string, entry: CockpitTranscriptEventDefinition, seq: number): Cursor {
    const translate = entry.createTranslator();
    if (isAsyncResult(translate) || !isSyncFunction(translate)) throw Error('Expected synchronous translator');
    const cursor = { through: 0, translate };
    if (seq > 1) for (const prior of this.history(id)) {
      if (!Number.isSafeInteger(prior.seq) || typeof prior.ts !== 'string' || prior.seq <= cursor.through) continue;
      if (prior.seq >= seq) break;
      if (entry.eventTypes.includes(prior.type) || prior.type === 'cockpit.note') advance(cursor, entry, prior);
    }
    return cursor;
  }

  private translate(id: string, event: RunEvent, entry: CockpitTranscriptEventDefinition): RunEvent | null {
    const states = this.runs.get(id) ?? new Map<CockpitTranscriptEventDefinition, Cursor>();
    this.runs.delete(id);
    this.runs.set(id, states);
    if (this.runs.size > 128) this.runs.delete(this.runs.keys().next().value!);
    const previous = states.get(entry);
    states.delete(entry);
    const cursor = previous?.through === event.seq - 1 ? previous : this.seed(id, entry, event.seq);
    const raw = advance(cursor, entry, event);
    states.set(entry, cursor);
    const parsed = cockpitNotePayloadSchema.safeParse(raw);
    return parsed.success ? { type: 'cockpit.note', seq: event.seq, ts: event.ts, ...parsed.data } : null;
  }

  events(id: string, events: readonly RunEvent[]): RunEvent[] {
    return events.flatMap(event => this.event(id, event) ?? []);
  }

  event(id: string, event: RunEvent): RunEvent | null {
    const owner = this.owners.get(event.type);
    for (const [entry, cursor] of this.runs.get(id) ?? []) {
      if (entry === owner || cursor.through !== event.seq - 1) continue;
      runPluginSeam(seam, entry.id, () => advance(cursor, entry, event), null);
    }
    if (event.type === 'cockpit.note') return cockpitNoteEventSchema.safeParse(event).data ?? null;
    if (!owner) return reserved(event.type) ? null : event;
    if (!Number.isSafeInteger(event.seq) || event.seq <= 0 || typeof event.ts !== 'string') return null;
    return runPluginSeam(seam, owner.id, () => this.translate(id, event, owner), null);
  }
}
