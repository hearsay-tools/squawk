import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AgentInput, ConversationMessage } from '@open-mercato/cezar-contract';
import type { ConversationLedger } from '../../runs/ports.ts';
import { formatAgentInput } from './input-batch.ts';

// real-clock: the times are opaque stored values; no code under test reads the clock.

const ROOT = randomUUID();
const SENDER = randomUUID();
const RECIPIENT = randomUUID();
const DEADLINE = '2026-12-10T14:00:00.000Z';
const AT = '2026-12-10T12:00:00.000Z';
// oxlint-disable-next-line cez/test-enum-literal -- conversation message kinds and input source, not WaitKind
const REQUEST = 'request' as const, PROGRESS = 'progress' as const, AGENT = 'agent' as const;

function input(kind: typeof REQUEST | typeof PROGRESS, extra: Partial<AgentInput> = {}): AgentInput {
  return { id: randomUUID(), source: AGENT, parentRunId: ROOT, text: 'Release head abc', createdAt: AT,
    conversation: { senderRunId: SENDER, recipientRunId: RECIPIENT, kind }, ...extra };
}

function ledger(messages: ConversationMessage[] = []): ConversationLedger {
  return {
    findMessage: (rootId, id) => rootId === ROOT ? messages.find(message => message.id === id) : undefined,
    findOutcome: () => undefined,
  } as Partial<ConversationLedger> as ConversationLedger;
}

function message(of: AgentInput): ConversationMessage {
  return { id: of.id, senderRunId: SENDER, recipientRunId: RECIPIENT, kind: of.conversation!.kind, text: of.text,
    createdAt: AT, requestHash: '0'.repeat(64), deadline: DEADLINE, state: 'accepted' };
}

function header(text: string): Record<string, unknown> {
  const first = text.split('\n')[0]!;
  expect(first.startsWith('Agent conversation ')).toBe(true);
  return JSON.parse(first.slice('Agent conversation '.length)) as Record<string, unknown>;
}

// hearsay-tools/squawk#5228: the recipient reads the deadline Squawk enforces, not one restated in the text.
describe('conversation input header', () => {
  it('names the deadline of a family request from its ledger message', () => {
    const request = input(REQUEST);
    const text = formatAgentInput(request, ledger([message(request)]));
    expect(header(text)).toEqual({ id: request.id, senderRunId: SENDER, recipientRunId: RECIPIENT, kind: REQUEST, deadline: DEADLINE });
    expect(text.split('\n').slice(1).join('\n')).toBe('Release head abc');
  });

  it('names the deadline a peer request input keeps for itself', () => {
    const request = input(REQUEST, { deadline: DEADLINE, requestHash: '1'.repeat(64) });
    expect(header(formatAgentInput(request, ledger()))).toMatchObject({ kind: REQUEST, deadline: DEADLINE });
  });

  it('names no deadline for other kinds or a request whose message is gone', () => {
    const progress = input(PROGRESS);
    expect(header(formatAgentInput(progress, ledger([message(progress)])))).not.toHaveProperty('deadline');
    expect(header(formatAgentInput(input(REQUEST), ledger()))).not.toHaveProperty('deadline');
  });

  it('leaves input without a conversation as its text', () => {
    const lifecycle: AgentInput = { id: randomUUID(), source: 'lifecycle', parentRunId: ROOT, text: 'Plain', createdAt: AT };
    expect(formatAgentInput(lifecycle, ledger())).toBe('Plain');
  });
});
