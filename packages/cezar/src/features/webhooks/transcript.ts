import type { CockpitTranscriptEventDefinition, ServerProjectHandle } from '@hearsay-tools/squawk/plugin';
import { cockpitNoteEventSchema, type CockpitNotePayload, type RunEvent } from '@hearsay-tools/squawk/plugin/contract/events';

type Evidence = { type: string; [key: string]: unknown };
const send = { icon: 'send', iconSlot: 'handoff' };
const str = (value: unknown) => typeof value === 'string' ? value : '';
const clean = (text: string) => [...text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')].slice(0, 2000).join('').trim();
function timed(text: string, value?: unknown, sent = true): CockpitNotePayload {
  const detail = clean(str(value));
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
  return timed(previous ? 'Note sent to webhook' : 'Handed off to webhook', message);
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
type State = { previous?: boolean; loading?: Promise<boolean> };
const writers = new WeakMap<Store, Map<string, State>>();
function transition(event: RunEvent) {
  if (event.synthetic === true || !Number.isSafeInteger(event.seq) || event.seq <= 0) return undefined;
  const record = event.type === 'handoff' ? event : handoffEvidence(event);
  return typeof record?.notify === 'boolean' ? record.notify : undefined;
}

function remember(states: Map<string, State>, id: string, state: State) {
  states.delete(id);
  states.set(id, state);
  if (states.size > 128) states.delete(states.keys().next().value!);
}

function writer(store: Store) {
  const cached = writers.get(store);
  if (cached) return cached;
  const states = new Map<string, State>();
  writers.set(store, states);
  const detach = store.lifecycle.subscribe({
    'run.event': ({ runId, event, synthetic }) => {
      const previous = synthetic ? undefined : transition(event);
      if (previous === undefined) return;
      const state = states.get(runId) ?? {};
      state.previous = previous;
      remember(states, runId, state);
    },
    'run.deleted': ({ runId }) => { states.delete(runId); },
    'store.closed': () => { states.clear(); writers.delete(store); detach(); },
  });
  return states;
}

async function previousHandoff(store: Store, id: string) {
  let previous = false;
  for await (const event of store.eventLog.transcript.history(id)) previous = transition(event) ?? previous;
  return previous;
}

export async function appendHandoff(store: Store, id: string, notify: boolean, message?: string) {
  const states = writer(store);
  const state = states.get(id) ?? {};
  remember(states, id, state);
  if (notify && state.previous === undefined) {
    state.loading ??= previousHandoff(store, id);
    try {
      const seed = await state.loading;
      if (states.get(id) !== state) return undefined; // deleted, evicted or closed during the read
      state.previous ??= seed; // an intervening live transition wins, including a stop
    } finally { delete state.loading; }
  }
  const run = store.updateRun(id, { notify: notify ? true : undefined });
  if (!run) return undefined;
  const evidence = { type: 'handoff', notify, ...(message === undefined ? {} : { message }) };
  store.eventLog.appendEvent(id, { type: 'cockpit.note', ...handoff(notify, state.previous === true, message), evidence });
  return run;
}
