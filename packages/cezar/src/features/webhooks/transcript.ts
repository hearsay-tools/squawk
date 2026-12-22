import type { CockpitTranscriptEventDefinition, ServerProjectHandle } from '@hearsay-tools/squawk/plugin';
import { cockpitNoteEventSchema, type CockpitNotePayload, type RunEvent } from '@hearsay-tools/squawk/plugin/contract/events';
import { singleLine, WEBHOOKS_OPTION } from './new-task-option.ts';

type Evidence = { type: string; [key: string]: unknown };
const NOTE_LIMIT = 2000;
const SHORTENED_MARK = '… (shortened)';
const SHORTENED_MARK_LEN = [...SHORTENED_MARK].length;
const send = { icon: 'send', iconSlot: 'handoff' };
const str = (value: unknown) => typeof value === 'string' ? value : '';
const clean = (text: string) => singleLine(text, NOTE_LIMIT);
function cleanDetail(text: string): string {
  const normalized = text
    .replace(/\r\n?|[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/(?!\n)\p{Cc}/gu, ' ')
    .trim();
  const chars = [...normalized];
  if (chars.length <= NOTE_LIMIT) return normalized;
  return `${chars.slice(0, NOTE_LIMIT - SHORTENED_MARK_LEN).join('').trimEnd()}${SHORTENED_MARK}`;
}
function timed(text: string, value?: unknown, sent = true, multiline = false): CockpitNotePayload {
  const raw = str(value);
  const detail = multiline ? cleanDetail(raw) : clean(raw);
  return { text: clean(text), tone: 'dim', showClock: true, ...(sent ? send : {}), ...(detail ? { detail } : {}) };
}

function delivery(event: Evidence): CockpitNotePayload | null {
  const name = str(event.webhookName);
  const error = str(event.error) || 'unknown error';
  switch (event.type) {
    case 'webhook.failed': {
      const attempts = typeof event.attempts === 'number' ? event.attempts : 0;
      const target = name ? `Delivery to ${name} failed` : 'Webhook delivery failed';
      const kind = str(event.event);
      const count = attempts ? ` after ${attempts} attempt${attempts === 1 ? '' : 's'}` : '';
      return { tone: 'danger', text: clean(`${target}${kind ? ` (${kind})` : ''}${count}: ${error}`) };
    }
    case 'webhook.dry-run': {
      const status = str((event.payload as { status?: unknown } | undefined)?.status);
      return { tone: 'dim', text: clean(`Webhook (dry run, nothing sent): ${str(event.event) || 'delivery'}${status ? ` · ${status}` : ''}`) };
    }
    case 'webhook.report': {
      const target = name || 'webhook';
      if (event.ok === false) return { tone: 'danger', text: clean(`Report to ${target} failed: ${error}`) };
      return event.dryRun === true ? timed(`Report to ${target} (dry run, nothing sent)`, event.title, false)
        : timed(`Sent report to ${target}`, event.title);
    }
    default: return null;
  }
}

function handoff(notify: boolean, previous: boolean, message: unknown) {
  if (!notify) return timed('Stopped notifying the webhook');
  return timed(previous ? 'Note sent to webhook' : 'Handed off to webhook', message, true, true);
}

export const webhookTranscript: CockpitTranscriptEventDefinition = {
  id: 'webhooks', eventTypes: ['handoff', 'webhook.failed', 'webhook.report', 'webhook.dry-run'],
  createTranslator() {
    let previous = false;
    return event => {
      if (event.type !== 'handoff') return delivery(event);
      if (typeof event.notify !== 'boolean') return null;
      const note = handoff(event.notify, previous, event.message);
      previous = event.notify;
      return note;
    };
  },
};

export function deliveryNote(evidence: Evidence) {
  return { type: 'cockpit.note', ...delivery(evidence), evidence };
}

export function handoffEvidence(event: RunEvent) {
  if (event.synthetic === true || event.type !== 'cockpit.note' || !cockpitNoteEventSchema.safeParse(event).success) return undefined;
  const evidence = event.evidence as Evidence | undefined;
  return evidence?.type === 'handoff' && typeof evidence.notify === 'boolean' ? evidence : undefined;
}

// Creation with notify already on is a subscription, not a handoff. Only a persisted
// handoff or stop changes the copy. A history reader never drives this writer cursor.
type Store = ServerProjectHandle['store'];
type Pending = { seed: Promise<boolean>; readers: number; latest?: boolean };
interface Writer {
  // Active operations have a lifetime, not a position in the completed history LRU.
  pending: Map<string, Pending>;
  completed: Map<string, boolean>;
}
const writers = new WeakMap<Store, Writer>();
function transition(event: RunEvent) {
  if (event.synthetic === true || !Number.isSafeInteger(event.seq) || event.seq <= 0) return undefined;
  const record = event.type === 'handoff' ? event : handoffEvidence(event);
  return typeof record?.notify === 'boolean' ? record.notify : undefined;
}

function writer(store: Store) {
  const cached = writers.get(store);
  if (cached) return cached;
  const pending = new Map<string, Pending>();
  const completed = new Map<string, boolean>();
  const state = { pending, completed };
  writers.set(store, state);
  const detach = store.lifecycle.subscribe({
    'run.event': ({ runId, event, synthetic }) => {
      const previous = synthetic ? undefined : transition(event);
      if (previous === undefined) return;
      const operation = pending.get(runId);
      if (operation) operation.latest = previous;
      completed.delete(runId);
      completed.set(runId, previous);
      if (completed.size > 128) completed.delete(completed.keys().next().value!);
    },
    'run.deleted': ({ runId }) => { pending.delete(runId); completed.delete(runId); },
    'store.closed': () => { pending.clear(); completed.clear(); writers.delete(store); detach(); },
  });
  return state;
}

async function previousHandoff(store: Store, id: string) {
  let previous = false;
  for await (const event of store.eventLog.transcript.history(id)) previous = transition(event) ?? previous;
  return previous;
}

/** Stops apply immediately. Every notify arriving during a seed awaits the same
 * promise in arrival order, even after a stop has filled the completed cache. */
export async function appendHandoff(store: Store, id: string, notify: boolean, message?: string) {
  if (store.isClosed || !store.getRun(id)) return undefined;
  const { pending, completed } = writer(store);
  if (!notify) return writeHandoff(store, id, false, false, message);
  const previous = completed.get(id);
  let operation = pending.get(id);
  if (!operation) {
    if (previous !== undefined) return writeHandoff(store, id, true, previous, message);
    operation = { seed: previousHandoff(store, id), readers: 0 };
    pending.set(id, operation);
  }
  operation.readers++;
  try {
    const seed = await operation.seed;
    if (pending.get(id) !== operation) return undefined;
    return writeHandoff(store, id, true, operation.latest ?? seed, message);
  } finally {
    if (--operation.readers === 0 && pending.get(id) === operation) pending.delete(id);
  }
}

function writeHandoff(store: Store, id: string, notify: boolean, previous: boolean, message?: string) {
  const options = store.getRun(id)?.pluginOptions;
  // A task without the option has nothing to turn off, so its record stays as it is.
  const run = notify || options?.[WEBHOOKS_OPTION] !== undefined
    ? store.updateRun(id, { pluginOptions: { ...options, [WEBHOOKS_OPTION]: notify } })
    : store.getRun(id);
  if (!run) return undefined;
  const evidence = { type: 'handoff', notify, ...(message === undefined ? {} : { message }) };
  store.eventLog.appendEvent(id, { type: 'cockpit.note', ...handoff(notify, previous, message), evidence });
  return run;
}
