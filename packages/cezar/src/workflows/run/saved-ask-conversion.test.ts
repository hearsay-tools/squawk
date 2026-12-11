import { describe, expect, it } from 'vitest';
import { makeHumanWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { unused } from '../unused.testkit.ts';
import { boundaryOrderFixture } from './boundary-order.testkit.ts';
import { QuestionCards, type QuestionCardsHost } from './question-card-actions.ts';
import { questionCardIdForAsk, questionCardKeyForAsk } from './question-card-bridge.ts';
import { buildQuestionCard } from './question-cards.ts';
import { convertSavedAsks } from './saved-ask-conversion.ts';

// real-clock: the legacy card's `createdAt` is a stored stamp; no assertion compares it with today.

// hearsay-tools/squawk#5226 (spec §7): a card an older version saved for a native ask keeps the
// `question:ask:<seq>` key. Conversion gives it the key of its ask, so the agent's exact repeat of
// that ask returns the converted card instead of opening a second one.
describe('saved-ask conversion keys the converted card by its ask', () => {
  const questions = [{ header: 'Choice', question: 'Which implementation?', options: [{ label: 'First' }, { label: 'Second' }] }];
  const context = '## Findings\n\nTwo ways work.';

  it('an exact repeat of the ask after conversion returns the converted card', () => {
    const f = boundaryOrderFixture();
    const ask = f.store.eventLog.appendEvent(f.run.id, { type: 'ask.requested', requestId: 'legacy-key-question', context, questions });
    const legacy = buildQuestionCard({
      id: questionCardIdForAsk(f.run.id, ask.seq), key: questionCardKeyForAsk(ask.seq), runId: f.run.id, questions, context,
      askSeq: ask.seq, askRequestId: 'legacy-key-question', native: true, now: '2026-12-01T00:00:00.000Z',
    });
    f.store.updateRun(f.run.id, { cards: [legacy] });
    f.store.commitWait(f.run.id, makeHumanWait({ askSeq: ask.seq, questions, context }));
    expect(convertSavedAsks(f.store, f.waitEngine, f.run.id)).toBe(true);
    const cards = new QuestionCards(f.context, unused<QuestionCardsHost>('cards', { waitEngine: f.waitEngine, routeWorkerQuestion: () => undefined }));
    const converted = f.store.getRun(f.run.id)!.cards!;
    const repeated = cards.openAskCard(f.run.id, { context, questions }, f.state);
    expect(repeated.cardId).toBe(legacy.id);
    expect(f.store.getRun(f.run.id)!.cards).toEqual(converted);
    expect(cards.openAskCard(f.run.id, { context, questions }, f.state)).toEqual(repeated);
  });
});
