// real-clock: pure formatting and timestamp comparison tests; code under test never reads the system clock
import '../../features/conversations/request-wait-kind.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ConversationMessage, Wait } from '@open-mercato/cezar-contract';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { supervisorContactEventSchema } from '@open-mercato/cezar-contract/events';
import type { RunLookup } from '../../runs/ports.ts';
import type { RunEvent, RunRecord } from '../../runs/store.ts';
import {
  PARK_NOTICE_EXCERPT_MAX,
  contactedSupervisorSince,
  formatHoldNoticeText,
  formatParkNoticeText,
  holdNoticeId,
  holdNoticeInput,
  isOwnSupervisorNotice,
  parkNoticeExcerpt,
  parkNoticeId,
  parkNoticeInput,
  parkNoticeWait,
  parkingTurn,
} from './supervisor-notices.ts';

const worker = randomUUID();
const parent = randomUUID();
const wait = randomUUID();
const timer: Extract<Wait, { kind: 'timer' }> = {
  id: randomUUID(), kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA['monitoring-line'],
  registeredAt: '2026-10-20T12:13:00.000Z', seconds: 600, deadline: '2026-10-20T12:23:00.000Z',
  phase: WAIT_PHASE.open, turnId: 'monitoring', note: 'Opened by CEZ:MONITORING.',
};
let seq = 0;
const event = (type: string, fields: Record<string, unknown> = {}): RunEvent => ({
  seq: ++seq, ts: `2026-10-20T12:${String(10 + seq).padStart(2, '0')}:00.000Z`, type, ...fields,
});

describe('supervisor park and hold notices (hearsay-tools/squawk#4780)', () => {
  it('derives one ID per worker and supervisor wait', () => {
    expect(parkNoticeId(worker, wait)).toBe(parkNoticeId(worker, wait));
    expect(parkNoticeId(worker, randomUUID())).not.toBe(parkNoticeId(worker, wait));
    expect(parkNoticeId(randomUUID(), wait)).not.toBe(parkNoticeId(worker, wait));
  });

  const message = (fields: Partial<ConversationMessage>): ConversationMessage => ({
    id: randomUUID(), senderRunId: parent, recipientRunId: worker,
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    kind: 'request', text: 'check', createdAt: '2026-10-20T12:13:00.000Z', requestHash: 'hash', state: 'accepted', ...fields,
  } as ConversationMessage);
  const waitBase = { source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: '2026-10-20T12:13:00.000Z', deadline: '2026-10-20T12:23:00.000Z', phase: WAIT_PHASE.open };
  const workerWait = (fields: Record<string, unknown>): Wait => ({ id: randomUUID(), kind: WAIT_KIND.task, ...waitBase, relation: 'supervised', for: ['settled'], mode: 'any', revisions: [], outcomes: [], ...fields } as unknown as Wait);
  const requestWait = (fields: Record<string, unknown>): Wait => ({ id: randomUUID(), kind: WAIT_KIND.request, ...waitBase, requestOutcomes: [], ...fields } as unknown as Wait);

  const familyStore = (messages: ConversationMessage[]): RunLookup => ({
    getRun: (id: string) => {
      if (id === parent) {
        return { id: parent, delegation: { role: 'root', receipts: [], conversation: { messages, outcomes: [] } } } as unknown as RunRecord;
      }
      if (id === worker) {
        return { id: worker, supervisorRunId: parent, delegation: { role: 'worker', parentRunId: parent } } as unknown as RunRecord;
      }
      return undefined;
    },
  });

  it('picks the first open wait that awaits the task (via awaitsTask) and is not already noticed', () => {
    const request = randomUUID();
    const byId = workerWait({ ids: [worker] });
    const byRequest = requestWait({ requestIds: [request] });
    const waits = [timer, workerWait({ ids: [worker], phase: WAIT_PHASE.delivered }), workerWait({ ids: [randomUUID()] }), byId, byRequest];
    const store = familyStore([message({ id: request })]);
    expect(parkNoticeWait(worker, waits, store, () => false)).toBe(byId);
    expect(parkNoticeWait(worker, waits, store, candidate => candidate.id === byId.id)).toBe(byRequest);
    // A request to another worker does not select this one.
    const otherStore = familyStore([message({ id: request, recipientRunId: randomUUID() })]);
    expect(parkNoticeWait(worker, [byRequest], otherStore, () => false)).toBeUndefined();
    // A peer task wait does not select this supervised task.
    expect(parkNoticeWait(worker, [workerWait({ ids: [worker], relation: 'peer' })], store, () => false)).toBeUndefined();
  });

  it('detects whether the parking turn emitted a supervisor-contact event at or after since', () => {
    const since = '2026-10-20T12:13:00.000Z';
    const contact = (ts: string, supervisorRunId = parent, sentAt?: string): RunEvent => supervisorContactEventSchema.parse({
      seq: 2, ts, type: 'supervisor-contact', supervisorRunId, messageId: randomUUID(), ...(sentAt === undefined ? {} : { sentAt }),
    });
    const turnStart: RunEvent = { seq: 1, ts: since, type: 'turn.started' };
    expect(contactedSupervisorSince([turnStart, contact(since)], parent, since)).toBe(true);
    expect(contactedSupervisorSince([contact('2026-10-20T12:12:59.000Z'), turnStart], parent, since)).toBe(false);
    expect(contactedSupervisorSince([turnStart, contact('2026-10-20T12:12:59.000Z')], parent, since)).toBe(false);
    // Retry repair of a pre-upgrade message written after turn.started keeps the original send time in sentAt.
    expect(contactedSupervisorSince([turnStart, contact('2026-10-20T12:14:00.000Z', parent, '2026-10-20T12:12:59.000Z')], parent, since)).toBe(false);
    expect(contactedSupervisorSince([turnStart, contact('2026-10-20T12:14:00.000Z', parent, since)], parent, since)).toBe(true);
    expect(contactedSupervisorSince([turnStart, contact(since, randomUUID())], parent, since)).toBe(false);
    expect(contactedSupervisorSince([turnStart, contact(since)], parent, undefined)).toBe(false);
  });

  it('distinguishes own park/hold notices from colliding peer messages', () => {
    const now = '2026-10-20T12:13:00.000Z';
    const ownLifecycle = parkNoticeInput({ workerRunId: worker, supervisorRunId: parent, waitId: wait, waits: [timer], now, redact: text => text });
    expect(isOwnSupervisorNotice(ownLifecycle, worker, parent)).toBe(true);
    const legacyOwn = agentInputSchema.parse({
      id: parkNoticeId(worker, wait), source: agentInputSchema.shape.source.enum.agent, parentRunId: parent, text: 'Squawk notice: legacy', createdAt: now,
      conversation: { senderRunId: worker, recipientRunId: parent, kind: 'progress' },
    });
    expect(isOwnSupervisorNotice(legacyOwn, worker, parent)).toBe(true);
    const peerCollision = agentInputSchema.parse({
      id: parkNoticeId(worker, wait), source: agentInputSchema.shape.source.enum.agent, parentRunId: randomUUID(), text: 'Peer progress first', createdAt: now,
      conversation: { senderRunId: randomUUID(), recipientRunId: parent, kind: 'progress', relationship: 'peer' },
    });
    expect(isOwnSupervisorNotice(peerCollision, worker, parent)).toBe(false);
  });

  it('reads the parking turn: its start and its last top-level assistant text, not a subagent\'s or an earlier turn\'s', () => {
    const events = [
      event('text', { text: 'earlier turn' }),
      event('turn.started', { turnId: 't2' }),
      event('item.completed', { item: { kind: 'message', role: 'assistant', text: 'Squeal is still pending.' } }),
      event('item.completed', { item: { kind: 'message', role: 'assistant', text: 'nested', parentItemId: 'p' } }),
      event('text', { text: 'subagent', parentItemId: 'p' }),
      event('tool-call', { tool: 'Bash' }),
    ];
    expect(parkingTurn(events)).toEqual({ startedAt: events[1]!.ts, text: 'Squeal is still pending.' });
    expect(parkingTurn(events.slice(0, 1))).toEqual({ text: 'earlier turn' });
    expect(parkingTurn([event('turn.started')])).toEqual({ startedAt: expect.any(String) });
    expect(parkingTurn([])).toEqual({});
  });

  it('quotes the worker without Cezar control lines, and cuts a long message', () => {
    expect(parkNoticeExcerpt('Waiting on Squeal.\nCEZ:MONITORING')).toBe('Waiting on Squeal.');
    expect(parkNoticeExcerpt('  CEZ:DONE\nCEZ:TITLE=x')).toBeUndefined();
    const long = parkNoticeExcerpt('x'.repeat(PARK_NOTICE_EXCERPT_MAX + 5))!;
    expect(long).toHaveLength(PARK_NOTICE_EXCERPT_MAX + 1);
    expect(long.endsWith('…')).toBe(true);
  });

  it('names what the worker waits on, what it last said, and how to reach it', () => {
    const text = formatParkNoticeText({ workerRunId: worker, waitId: wait, waits: [timer], lastText: 'Squeal times out harness-parity.test.ts.\nCEZ:MONITORING' });
    expect(text).toContain(`Squawk notice: your worker ${worker} parked before finishing. Your wait ${wait} stays open`);
    expect(text).toContain(`It waits on: timer ${timer.id} at ${timer.deadline} (Opened by CEZ:MONITORING.).`);
    expect(text).toContain('Its last message:\nSqueal times out harness-parity.test.ts.');
    expect(text).not.toContain('\nCEZ:MONITORING');
    expect(text).toContain(`hsq worker inspect ${worker}`);
    expect(text).toContain(`hsq message request ${worker} '<instruction>'`);
  });

  it('says a worker with no open wait waits for its parent, and leaves out settled waits and a missing message', () => {
    const settled: Wait = { ...timer, id: randomUUID(), phase: WAIT_PHASE.delivered } as Wait;
    const text = formatParkNoticeText({ workerRunId: worker, waitId: wait, waits: [settled] });
    expect(text).toContain('It has no open wait: it waits for a message from you.');
    expect(text).not.toContain(settled.id);
    expect(text).not.toContain('Its last message');
  });

  it('builds a valid lifecycle AgentInput for a park notice, redacted, with no conversation or purpose', () => {
    const input = parkNoticeInput({
      workerRunId: worker, supervisorRunId: parent, waitId: wait, waits: [timer], lastText: 'token SECRET here',
      now: '2026-10-20T12:13:00.000Z', redact: text => text.replaceAll('SECRET', '[redacted]'),
    });
    expect(agentInputSchema.parse(input)).toEqual(input);
    expect(input).toMatchObject({ id: parkNoticeId(worker, wait), source: 'lifecycle', parentRunId: parent });
    expect(input.text).toContain('token [redacted] here');
    expect(input).not.toHaveProperty('conversation');
    expect(input).not.toHaveProperty('purpose');
  });

  it('formats a distinct hold notice naming hold reason, resume time, settings and worker resume with model/effort', () => {
    expect(holdNoticeId(worker, wait)).not.toBe(parkNoticeId(worker, wait));
    const text = formatHoldNoticeText({
      workerRunId: worker, waitId: wait, reason: 'usage-limit', resumeAt: '2026-10-20T15:00:00.000Z',
      error: 'Claude AI usage limit reached|1792508400', runner: 'claude', model: 'opus', effort: 'high',
    });
    expect(text).toContain(`Squawk notice: your worker ${worker} hit a usage limit and is on hold until 2026-10-20T15:00:00.000Z`);
    expect(text).toContain('Current settings: runner: claude, model: opus, effort: high.');
    expect(text).toContain(`hsq worker inspect ${worker}`);
    expect(text).toContain(`hsq worker resume ${worker} '<instruction>' --id <new-message-UUID> [--model <model>] [--effort <level>]`);
    const input = holdNoticeInput({
      workerRunId: worker, supervisorRunId: parent, waitId: wait, reason: 'provider-error', resumeAt: '2026-10-20T13:00:00.000Z',
      error: 'rate limit SECRET', now: '2026-10-20T12:13:00.000Z', redact: value => value.replaceAll('SECRET', '[redacted]'),
    });
    expect(agentInputSchema.parse(input)).toEqual(input);
    expect(input).toMatchObject({ id: holdNoticeId(worker, wait), source: 'lifecycle', parentRunId: parent });
    expect(input.text).toContain('hit a provider error');
    expect(input.text).toContain('rate limit [redacted]');
    expect(input).not.toHaveProperty('conversation');
    expect(input).not.toHaveProperty('purpose');
  });
});
