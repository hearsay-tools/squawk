import type { CockpitTranscriptEventDefinition, ServerProjectHandle } from '@hearsay-tools/squawk/plugin';
import type { CockpitNotePayload, RunEvent } from '@hearsay-tools/squawk/plugin/contract/events';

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
  const evidence = event.type === 'cockpit.note' ? event.evidence as Evidence | undefined : undefined;
  return evidence?.type === 'handoff' && typeof evidence.notify === 'boolean' ? evidence : undefined;
}

// Creation with notify already on is a subscription, not a handoff. Only a persisted
// handoff or stop changes the copy. A history reader never drives this writer cursor.
type Store = ServerProjectHandle['store'];
const writers = new WeakMap<Store, Map<string, boolean>>();
function writer(store: Store) {
  const cached = writers.get(store);
  if (cached) return cached;
  const states = new Map<string, boolean>();
  writers.set(store, states);
  const detach = store.lifecycle.subscribe({
    'run.event': ({ runId, event, synthetic }) => {
      if (synthetic) return;
      const prior = event.type === 'handoff' ? event : handoffEvidence(event);
      if (typeof prior?.notify !== 'boolean') return;
      states.delete(runId);
      states.set(runId, prior.notify);
      if (states.size > 128) states.delete(states.keys().next().value!);
    },
    'run.deleted': ({ runId }) => { states.delete(runId); },
    'store.closed': () => { states.clear(); writers.delete(store); detach(); },
  });
  return states;
}

function previousHandoff(store: Store, id: string) {
  for (const event of store.eventLog.readEvents(id).reverse()) {
    const prior = event.type === 'handoff' ? event : handoffEvidence(event);
    if (typeof prior?.notify === 'boolean') return prior.notify;
  }
  return false;
}

export function appendHandoff(store: Store, id: string, notify: boolean, message?: string) {
  const states = writer(store);
  const previous = notify && (states.get(id) ?? previousHandoff(store, id));
  const evidence = { type: 'handoff', notify, ...(message === undefined ? {} : { message }) };
  store.eventLog.appendEvent(id, { type: 'cockpit.note', ...handoff(notify, previous, message), evidence });
}
