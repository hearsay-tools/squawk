import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ConversationMessage } from '@open-mercato/cezar-contract';
import { type RunRecord } from '../../runs/store.ts';
import { RunWriteRefusedError } from '../../runs/run-claims-topic.ts';
import { reconcileConversationState } from './conversations.ts';
const now = '2026-09-08T20:00:00.000Z';
const queries = { withReadCache: <T>(read: () => T): T => read() };

/** The store's `getRun` over a fixed set of runs. */
const lookupOf = (runs: readonly RunRecord[]) => (id: string) => runs.find(run => run.id === id);
function records() {
  const root = { id: randomUUID(), status: RUN_STATUS.running, delegation: { role: 'root', permissions: [], receipts: [], conversation: { messages: [], outcomes: [] } } } as unknown as RunRecord;
  const worker = { id: randomUUID(), status: RUN_STATUS.running, delegation: { role: 'worker' } } as unknown as RunRecord;
  // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
  const request: ConversationMessage = { id: randomUUID(), senderRunId: root.id, recipientRunId: worker.id, kind: 'request', text: 'question', createdAt: now, deadline: '2026-09-08T20:10:00.000Z', requestHash: 'a'.repeat(64), state: 'accepted' };
  if (root.delegation?.role !== 'root') throw Error('fixture'); root.delegation.conversation!.messages.push(request);
  return { root, worker, request };
}
describe('conversation settlement', () => {
  it.each([['done', 'completed-without-reply'], ['failed', 'failed'], ['cancelled', 'cancelled']] as const)('settles %s only after lifecycle proof', (status, expected) => {
    const { root, worker, request } = records(); worker.status = status;
    expect(reconcileConversationState(root, lookupOf([root, worker]), now, () => false)?.outcomes).toEqual([]);
    expect(reconcileConversationState(root, lookupOf([root, worker]), now, () => true)?.outcomes).toEqual([{ requestId: request.id, status: expected, observedAt: now }]);
  });
  it.each(['done', 'review'] as const)('human Finish closes sent requests at %s after accepted intent', status => {
    const { root, worker, request } = records();
    root.status = status;
    if (root.delegation?.role !== 'root') throw Error('fixture');
    root.delegation.finishRequestedAt = now;
    const lookup = lookupOf([root, worker]);
    expect(reconcileConversationState(root, lookup, now, () => false)?.outcomes).toEqual([{ requestId: request.id, status: 'sender-closed', observedAt: now }]);
    expect(reconcileConversationState(root, lookup, now, () => true)?.outcomes).toEqual([{ requestId: request.id, status: 'sender-closed', observedAt: now }]);
  });

  it('review does not settle; deadline does, and the first recorded result survives later lifecycle changes', () => {
    const { root, worker } = records(); worker.status = 'review';
    expect(reconcileConversationState(root, lookupOf([root, worker]), now, () => true)?.outcomes).toEqual([]);
    const timedOut = reconcileConversationState(root, lookupOf([root, worker]), '2026-09-08T20:11:00.000Z', () => true)!;
    expect(timedOut.outcomes[0]?.status).toBe('timed-out');
    if (root.delegation?.role !== 'root') throw Error('fixture'); root.delegation.conversation = timedOut; worker.status = 'done';
    expect(reconcileConversationState(root, lookupOf([root, worker]), '2026-09-08T20:12:00.000Z', () => true)).toBe(timedOut);
  });
  it('recipient root completion settles without reply only after finalization', () => {
    const { root, worker, request } = records(); root.status = 'done'; request.senderRunId = worker.id; request.recipientRunId = root.id;
    expect(reconcileConversationState(root, lookupOf([root, worker]), now, () => false)?.outcomes).toEqual([]);
    expect(reconcileConversationState(root, lookupOf([root, worker]), now, () => true)?.outcomes[0]?.status).toBe('completed-without-reply');
  });
  it('settles a missing recipient only from completed owned deletion proof', () => {
    const { root, worker, request } = records();
    if (root.delegation?.role !== 'root') throw Error('fixture');
    const deletion = { phase: 'pending' as 'pending' | 'complete', revision: 0, resourceId: randomUUID(), generation: randomUUID() };
    root.delegation.receipts.push({ workerId: worker.id, requestId: randomUUID(), requestHash: 'b'.repeat(64), deletion });
    expect(reconcileConversationState(root, lookupOf([root]), now, () => true)?.outcomes).toEqual([]);
    deletion.phase = 'complete';
    expect(reconcileConversationState(root, lookupOf([root]), now, () => false)?.outcomes).toEqual([{ requestId: request.id, status: 'destroyed', observedAt: now }]);
  });


  it('skips a participant the store refuses as fallback and projects the others', async () => {
    const { projectConversationEvents } = await import('./conversations.ts');
    const { root, worker } = records();
    const projected: string[] = [];
    const store = { queries, getRun: lookupOf([root, worker]), eventLog: { hasProjection: () => false,
      appendEvent: (id: string) => {
        if (id === worker.id) throw new RunWriteRefusedError(id, 'fallback', 'read only under .ai/squawk/');
        projected.push(id);
      } } } as unknown as import('../../runs/store.ts').RunStore;
    projectConversationEvents(store, root);
    expect(projected).toEqual([root.id]);
  });

  it('projects a consumed message once, above its delivered projection (#505)', async () => {
    const { projectConversationEvents } = await import('./conversations.ts');
    const { root, worker, request } = records();
    const byRun = new Map<string, Array<Record<string, unknown>>>();
    const eventsOf = (id: string) => { if (!byRun.has(id)) byRun.set(id, []); return byRun.get(id)!; };
    worker.agentInputs = [{ id: request.id, source: agentInputSchema.shape.source.enum.agent, parentRunId: root.id, text: request.text, createdAt: now,
      deliveredAt: '2026-09-08T20:00:01.000Z', consumedAt: '2026-09-08T20:00:05.000Z' }];
    const store = { queries, getRun: (id: string) => [root, worker].find(run => run.id === id), eventLog: { readEvents: (id: string) => eventsOf(id),
      hasProjection: (id: string, projectionId: string) => eventsOf(id).some(event => event.projectionId === projectionId),
      appendEvent: (id: string, event: Record<string, unknown>) => { eventsOf(id).push(event); } } } as unknown as import('../../runs/store.ts').RunStore;
    projectConversationEvents(store, root); projectConversationEvents(store, root);
    const consumed = [...byRun.values()].flat().filter(event => event.type === 'conversation-message' && event.delivery === 'consumed');
    expect(consumed).toHaveLength(2); // one per participant
    const delivered = [...byRun.values()].flat().filter(event => event.type === 'conversation-message' && event.delivery === 'delivered');
    expect(delivered).toHaveLength(2); // the delivered step is never skipped
    expect(consumed[0]).toMatchObject({ consumedAt: '2026-09-08T20:00:05.000Z', deliveredAt: '2026-09-08T20:00:01.000Z' });
    // The payload's keys, in order, as the NDJSON line on disk carries them.
    expect(Object.keys(delivered[0]!)).toEqual(['type', 'projectionId', 'message', 'delivery', 'deliveredAt']);
    expect(Object.keys(consumed[0]!)).toEqual(['type', 'projectionId', 'message', 'delivery', 'deliveredAt', 'consumedAt']);
  });
});

describe('conversations project settings section', () => {
  it('registers the Messaging section and reads/writes allowMessaging through project config', async () => {
    const {
      ALLOW_MESSAGING_FIELD_ID,
      CONVERSATIONS_SETTINGS_READ_ROUTE,
      CONVERSATIONS_SETTINGS_WRITE_ROUTE,
      registerConversationsSettings,
    } = await import('./settings.ts');
    const routes = new Map<string, (req: Request, ctx: { fetchApp(r: Request): Promise<Response> }) => Response | Promise<Response>>();
    const sections: Array<Record<string, unknown>> = [];
    registerConversationsSettings({
      registerHttpRoute: (route: { method: string; path: string; handle: (req: Request, ctx: { fetchApp(r: Request): Promise<Response> }) => Response | Promise<Response> }) => {
        routes.set(`${route.method} ${route.path}`, route.handle);
      },
      registerCockpitSettingsSection: (section: Record<string, unknown>) => {
        sections.push(section);
      },
    } as never);

    expect(sections).toEqual([
      expect.objectContaining({
        id: 'messaging',
        scope: 'project',
        kind: 'fields',
        readRoute: CONVERSATIONS_SETTINGS_READ_ROUTE,
        writeRoute: CONVERSATIONS_SETTINGS_WRITE_ROUTE,
      }),
    ]);

    let allowMessaging = true;
    const fetchApp = async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/api/v1/p/demo/config');
      if (request.method === 'GET') return Response.json({ effectiveAllowMessaging: allowMessaging });
      const body = (await request.json()) as { allowMessaging: boolean };
      allowMessaging = body.allowMessaging;
      return Response.json({ effectiveAllowMessaging: allowMessaging });
    };

    const read = routes.get(`GET ${CONVERSATIONS_SETTINGS_READ_ROUTE}`)!;
    const write = routes.get(`PATCH ${CONVERSATIONS_SETTINGS_WRITE_ROUTE}`)!;
    const initial = await read(new Request('http://127.0.0.1/api/v1/p/demo/conversations/settings'), { fetchApp });
    expect(await initial.json()).toEqual({ values: { [ALLOW_MESSAGING_FIELD_ID]: true } });

    const saved = await write(
      new Request('http://127.0.0.1/api/v1/p/demo/conversations/settings/save', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ values: { [ALLOW_MESSAGING_FIELD_ID]: false } }),
      }),
      { fetchApp },
    );
    expect(saved.status).toBe(200);
    expect(allowMessaging).toBe(false);

    const bad = await write(
      new Request('http://127.0.0.1/api/v1/p/demo/conversations/settings/save', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ values: { unknown: true } }),
      }),
      { fetchApp },
    );
    expect(bad.status).toBe(400);
  });
});
