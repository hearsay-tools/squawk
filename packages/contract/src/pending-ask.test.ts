import { describe, expect, it } from 'vitest';
import type { AskRequest } from './ask-schema.ts';
import type { RunEvent } from './events.ts';
import {
  advancePendingAsk, askCardOf, askOf, askPayloadOf, askRequestOf, askStatusFields, openQuestionCardAskSeqs, pendingAskOf, pinnedAskOf,
  type AskCardFields, type PendingAsk,
} from './pending-ask.ts';

const choice = [{ header: 'Choice', question: 'Which module?', options: [{ label: 'Parser' }, { label: 'Runner', description: 'The executor' }] }];

it('carries the option-only flag to the status, parent and cockpit projections', () => {
  const questions = [{ ...choice[0]!, allowFreeText: false }];
  const pending = { requestId: 'native', seq: 1, questions };
  expect(askStatusFields(pending).question).toEqual(questions);
  expect(askRequestOf(pending)?.questions).toEqual(questions);
  expect(askCardOf(pending)?.questions).toEqual(questions);
});
const open = [{ header: 'Name', question: 'What should it be called?' }, { header: 'Tags', question: 'Which tags?', options: [{ label: 'a' }, { label: 'b' }], multiSelect: true }];
const rejected = [{ header: 'A header over twelve characters', question: 'Which?' }];

let seq = 0;
const ev = (type: string, fields: Record<string, unknown> = {}): RunEvent => ({ seq: ++seq, ts: '2026-10-26T00:00:00.000Z', type, ...fields });
const ask = (fields: Record<string, unknown>) => ev('ask.requested', { requestId: 'ask', questions: choice, ...fields });

// A transcript starts at seq 1. Each step names the pending ask *after* that event.
// A rejected or retired ask can still have a historical card but no worker request.
const initialAsk = { seq: 1, requestId: 'ask', questions: choice };
const firstCard = { askSeq: 1, id: 'ask', questions: choice };
const valid = { ...initialAsk, context: 'kept' };
const late = { ...initialAsk, seq: 2, context: 'late' };
const transcripts: Array<{
  name: string;
  events: RunEvent[];
  steps: (PendingAsk | undefined)[];
  request: AskRequest | undefined;
  cards: AskCardFields[];
}> = [
  {
    name: 'an ask with context', events: [ask({ context: '## Findings' })],
    steps: [{ ...initialAsk, context: '## Findings' }], request: { questions: choice, context: '## Findings' },
    cards: [{ ...firstCard, context: '## Findings' }],
  },
  {
    name: 'an ask without context', events: [ask({})],
    steps: [initialAsk], request: { questions: choice }, cards: [firstCard],
  },
  {
    name: 'open and multiSelect questions', events: [ask({ context: 'Two.', questions: open })],
    steps: [{ ...initialAsk, questions: open, context: 'Two.' }], request: { questions: open, context: 'Two.' },
    cards: [{ ...firstCard, questions: open, context: 'Two.' }],
  },
  {
    name: 'an empty context', events: [ask({ context: '' })],
    steps: [{ ...initialAsk, context: '' }], request: undefined, cards: [firstCard],
  },
  {
    name: 'a context that is not a string', events: [ask({ context: 42 })],
    steps: [{ ...initialAsk, context: 42 }], request: undefined, cards: [firstCard],
  },
  {
    name: 'a newer ask replacing the first', events: [ask({ requestId: 'a', context: 'old', questions: open }), ask({ requestId: 'b' })],
    steps: [{ seq: 1, requestId: 'a', questions: open, context: 'old' }, { seq: 2, requestId: 'b', questions: choice }],
    request: { questions: choice }, cards: [{ askSeq: 1, id: 'a', questions: open, context: 'old' }, { askSeq: 2, id: 'b', questions: choice }],
  },
  {
    name: 'an ask a human answered', events: [ask({ context: 'ctx' }), ev('human-input-delivered', { askSeq: 1, source: 'human' })],
    steps: [{ ...initialAsk, context: 'ctx' }, undefined], request: undefined, cards: [{ ...firstCard, context: 'ctx' }],
  },
  {
    name: 'an ask its parent answered', events: [ask({}), ev('human-input-delivered', { askSeq: 1, source: 'parent' })],
    steps: [initialAsk, undefined], request: undefined, cards: [firstCard],
  },
  {
    name: 'an ask Finish closed', events: [ask({}), ev('human-ask-closed', { askSeq: 1, reason: 'finish' })],
    steps: [initialAsk, undefined], request: undefined, cards: [firstCard],
  },
  {
    name: 'a delivery that names another ask', events: [ask({ context: 'ctx' }), ev('human-input-delivered', { askSeq: 100 })],
    steps: [{ ...initialAsk, context: 'ctx' }, { ...initialAsk, context: 'ctx' }], request: { questions: choice, context: 'ctx' },
    cards: [{ ...firstCard, context: 'ctx' }],
  },
  {
    name: 'an ask the questions schema rejects', events: [ask({ questions: rejected })],
    steps: [undefined], request: undefined, cards: [{ ...firstCard, questions: rejected }],
  },
  {
    name: 'a valid ask then a rejected one', events: [ask({ context: 'kept' }), ask({ requestId: 'bad', questions: rejected })],
    steps: [valid, valid], request: { questions: choice, context: 'kept' },
    cards: [{ ...firstCard, context: 'kept' }, { askSeq: 2, id: 'bad', questions: rejected }],
  },
  {
    name: 'an ask with no requestId', events: [ev('ask.requested', { questions: choice })],
    steps: [undefined], request: undefined, cards: [],
  },
  {
    name: 'an ask with a requestId that is not a string', events: [ev('ask.requested', { requestId: 7, questions: choice })],
    steps: [undefined], request: undefined, cards: [],
  },
  {
    name: 'no ask', events: [ev('text', { text: 'hello' }), ev('turn.completed')],
    steps: [undefined, undefined], request: undefined, cards: [],
  },
  {
    name: 'an ask after unrelated events',
    events: [ev('text'), ask({ context: 'late' }), ev('text'), ev('worker-question-routed', { askSeq: 1, messageId: 'm' })],
    steps: [undefined, late, late, late], request: { questions: choice, context: 'late' },
    cards: [{ ...firstCard, askSeq: 2, context: 'late' }],
  },
];

describe('the pending ask', () => {
  describe.each(transcripts)('for $name', ({ events: entries, steps, request, cards }) => {
    // Read fresh transcript data so a projection cannot mutate its own expected questions.
    const transcript = JSON.stringify(entries.map((event, index) => ({ ...event, seq: index + 1 })));
    const build = (): RunEvent[] => JSON.parse(transcript);
    const expected = steps.at(-1);

    it('folds to the facts the transcript index kept, and to the same object on the fold step by step', () => {
      const events = build();
      expect(pendingAskOf(events)).toStrictEqual(expected);
      let pending: PendingAsk | undefined;
      expect(events.map(event => {
        pending = advancePendingAsk<PendingAsk>(pending, event);
        return pending;
      })).toStrictEqual(steps);
    });

    it('gives the task projection the questions and context the server derived', () => {
      const pending = pendingAskOf(build());
      expect(pending).toStrictEqual(expected);
      expect(askStatusFields(pending)).toStrictEqual(expected ? { question: expected.questions, questionContext: expected.context } : {});
    });

    it('gives every ask event the card the reducer built', () => {
      const actual = build().flatMap(event => {
        const found = askOf(event);
        return found ? askCardOf(found) ?? [] : [];
      });
      expect(actual).toStrictEqual(cards);
    });

    it('gives the worker the request it was sent', () => {
      const pending = pendingAskOf(build());
      expect(pending && askRequestOf(pending)).toStrictEqual(request);
    });
  });

  // hearsay-tools/squawk#5226: a squawk_ask question is a card (`cardId`); the fold keeps only a
  // native or saved ask, and a newer native ask replaces it (one native slot).
  it('never folds a card ask: it neither becomes pending nor replaces the pending native ask', () => {
    expect(advancePendingAsk(undefined, ask({ requestId: 'card', cardId: '00000000-0000-4000-8000-000000000001' }))).toBeUndefined();
    const native = advancePendingAsk(undefined, ask({ requestId: 'native' })) as PendingAsk;
    expect(advancePendingAsk(native, ask({ requestId: 'card', cardId: '00000000-0000-4000-8000-000000000002' }))).toBe(native);
  });

  // Spec R9: the cockpit pins a native ask from the transcript, else the oldest open question card's ask.
  it('pins a native ask, else the ask of the oldest open question card', () => {
    const card = (askSeq: number, phase = 'open', extra: Record<string, unknown> = {}) => ({
      kind: 'question', blocking: true, phase, context: `Context ${askSeq}`, payload: { questions: choice, askSeq, askRequestId: `card-${askSeq}`, ...extra },
    });
    const cards = [card(3, 'submitted'), card(5), card(9)];
    expect(pinnedAskOf({ cards }, [])).toStrictEqual({ seq: 5, requestId: 'card-5', questions: choice, context: 'Context 5' });
    const native = ask({ requestId: 'native' });
    expect(pinnedAskOf({ cards }, [native])).toMatchObject({ seq: native.seq, requestId: 'native' });
    expect(pinnedAskOf({ cards: [card(5, 'open', { askRequestId: undefined })] }, [])).toBeUndefined();
    expect(pinnedAskOf(undefined, [])).toBeUndefined();
    expect(openQuestionCardAskSeqs({ cards })).toEqual([5, 9]);
  });

  it('keeps the same pending object while unrelated events pass, and starts a new one for a newer native ask', () => {
    const first = ask({ requestId: 'a' });
    const kept = advancePendingAsk(undefined, first) as PendingAsk;
    expect(advancePendingAsk(kept, ev('text', {}))).toBe(kept);
    expect(advancePendingAsk(kept, ev('human-input-delivered', { askSeq: first.seq + 99 }))).toBe(kept);
    const second = ask({ requestId: 'b' });
    expect(advancePendingAsk(kept, second)).toStrictEqual({ seq: second.seq, requestId: 'b', questions: choice });
    expect(advancePendingAsk(kept, ev('human-input-delivered', { askSeq: first.seq }))).toBeUndefined();
  });

  it('keeps routing flags a caller added to the pending object', () => {
    const first = ask({});
    const withRouting = { ...(advancePendingAsk(undefined, first) as PendingAsk), routedMessageId: 'm' };
    expect(advancePendingAsk(withRouting, ev('text', {}))).toBe(withRouting);
  });

  it('reads the payload of a live runner event, which has no seq', () => {
    expect(askPayloadOf({ type: 'ask.requested', requestId: 'live', questions: choice })).toStrictEqual({ requestId: 'live', questions: choice });
    expect(askPayloadOf({ type: 'ask.requested', requestId: 'live', questions: choice, context: 'ctx' })).toStrictEqual({ requestId: 'live', questions: choice, context: 'ctx' });
    expect(askPayloadOf({ type: 'ask.requested', questions: choice })).toBeUndefined();
    expect(askPayloadOf({ type: 'turn.started', requestId: 'live', questions: choice })).toBeUndefined();
  });

  it('builds the worker request from the questions alone when asked to', () => {
    // run.ts leaves the context out of the wait a native ask opens (hearsay-tools/cezarion#1234).
    expect(askRequestOf({ questions: choice })).toStrictEqual({ questions: choice });
    expect(askRequestOf({ questions: rejected })).toBeUndefined();
    expect(askRequestOf({ questions: choice, context: 42 })).toBeUndefined();
  });
});

/**
 * The guard behind "a new ask field reaches every reader through one edit". `OUTPUTS` must name
 * every key of `PendingAsk`, so a field added to the interface fails the typecheck here until it is
 * placed on the card and in the status fields, or left off one with a reason, and the test below
 * then fails if a placed field does not arrive.
 */
const OUTPUTS: Record<keyof PendingAsk, { card?: keyof AskCardFields; status?: string }> = {
  seq: { card: 'askSeq' },
  requestId: { card: 'id' },
  questions: { card: 'questions', status: 'question' },
  context: { card: 'context', status: 'questionContext' },
  // The Supervisor Card draws them; the ask card and the status print the question only.
  attachments: {},
};

describe('a field of the ask', () => {
  const full: Required<PendingAsk> = { seq: 9, requestId: 'r-9', questions: choice, context: '## Draft', attachments: [{ type: 'markdown', text: 'Note' }] };

  it.each(Object.entries(OUTPUTS) as Array<[keyof PendingAsk, { card?: keyof AskCardFields; status?: string }]>)('%s reaches the outputs it is placed on', (key, placed) => {
    const card = askCardOf(full)!;
    const status = askStatusFields(full) as Record<string, unknown>;
    if (placed.card) expect(card[placed.card]).toStrictEqual(full[key]);
    if (placed.status) expect(status[placed.status]).toStrictEqual(full[key]);
    expect(Object.keys(card).sort()).toStrictEqual(Object.values(OUTPUTS).flatMap((output) => output.card ?? []).sort());
    expect(Object.keys(status).sort()).toStrictEqual(Object.values(OUTPUTS).flatMap((output) => output.status ?? []).sort());
  });
});
