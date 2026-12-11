import '../built-in-wait-kinds.testkit.ts';
import { runnerDefinition } from '../core/runner-registry.ts';
import { waitPartDescribers, humanOpen, asks, answerOf, settled, answered, nativeWire, questions, ASK_CONTEXT, sessionOf, turnEnds, prompted, gated, parkedOn, waitOfKind, stepStatus, viaOf, questionCards, openQuestionCards, cardBarrier, askSeqOf, parkedOnQuestion, answerQuestion } from './waits-parity-fixture.testkit.ts';
import { isNativeQuestionCard } from './run/question-cards.ts';
import { NO_WAIT_NUDGE_NOTE, NO_WAIT_NOTE, MAX_AUTO_CONTINUES } from './run.ts';
import { randomUUID } from 'node:crypto';
import { expect, it as registerTest } from 'vitest';
import { deriveAttention } from '@open-mercato/cezar-contract/attention';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';

import { HARNESS_ADAPTERS, exemptionFor } from '../core/harness-parity-core.testkit.ts';
import { until, store, manager, root, toolGenerationOf, terminal, semaphore } from './worker-wait-core.testkit.ts';
import { QUICK_TASK_WORKFLOW, workflowDefSchema } from './types.ts';
import { pendingAskOf } from '@open-mercato/cezar-contract/pending-ask';
import { noWaitNudge, AUTONOMOUS_NUDGE } from './turn-end.ts';
import { messagesPrompt } from './monitoring-turn.testkit.ts';
import { hasPendingAsk } from '../runs/run-store.testkit.ts';
import { PROSE_HUMAN_GATE } from '../runs/transcript-facts.ts';
import { toolCall, thenSay, gatedProviderFailure } from './waits-parity.testkit.ts';

// The asks part of the wait parity cells (`WAIT_PARITY_PARTS` in `waits-parity-catalog.testkit.ts`).
// A wait parity file imports this module first, so it loads no other part's cells (hearsay-tools/cezarion#3242).
export const { describeWaitParity } = waitPartDescribers('asks', asksCells);

/** hearsay-tools/squawk#5226: squawk_ask opens one blocking `question` card on the card barrier,
 *  shown at once, and no human wait; the run reads Needs you. The answer by the card's askSeq
 *  submits it, records the answer under its ask and wakes the agent once with it. */
async function expectQuestionCardAnswered(runner: string, id: string) {
  await until(() => parkedOnQuestion(id));
  const [card, ...more] = openQuestionCards(id);
  expect(more).toEqual([]);
  expect(humanOpen(id)).toEqual([]);
  expect(asks(id)).toHaveLength(1);
  expect(asks(id)[0]).toMatchObject({ cardId: card!.id });
  expect(askSeqOf(card!)).toBe(asks(id)[0]!.seq);
  const barrier = cardBarrier(id)!;
  expect(barrier.cardIds).toEqual([card!.id]);
  expect(toRunSummary(store.getRun(id)!).waitingOn).toEqual({ kind: WAIT_KIND.card, count: 1 });
  expect(deriveAttention(store.getRun(id)!).label).toBe('needs you');
  const answer = answerOf(id);
  expect(answerQuestion(id, card!, answer)).toEqual({ ok: true, askSeq: askSeqOf(card!), state: 'delivered' });
  const wakes = () => prompted(runner, `(barrier ${barrier.id})`);
  await until(() => settled(id, barrier.id)?.phase === WAIT_PHASE.delivered && answered(id, askSeqOf(card!)) && wakes().length > 0);
  // The wake turn may ask again (a nudge's reply does): only this card is checked.
  expect(questionCards(id).find(entry => entry.id === card!.id)).toMatchObject({ phase: 'submitted', resolvedBy: 'operator' });
  expect(wakes()).toHaveLength(1);
  expect(wakes()[0]).toContain(answer.split('\n')[0]);
  return { card: card!, barrier };
}

/** A runner-native ask (hearsay-tools/squawk#5233): the run waits on one blocking native `question`
 *  card on the card barrier, with no human wait, and reads Needs you; its answer delivers directly
 *  to the live runner and submits the card while detaching it from the barrier. */
async function expectNativeQuestionCardAnswered(id: string) {
  await until(() => parkedOnQuestion(id));
  const [card, ...more] = openQuestionCards(id);
  expect(more).toEqual([]);
  expect(isNativeQuestionCard(card!)).toBe(true);
  expect(humanOpen(id)).toEqual([]);
  expect(asks(id)).toHaveLength(1);
  expect(asks(id)[0]).toMatchObject({ cardId: card!.id });
  expect(askSeqOf(card!)).toBe(asks(id)[0]!.seq);
  const barrier = cardBarrier(id)!;
  expect(barrier.cardIds).toEqual([card!.id]);
  expect(toRunSummary(store.getRun(id)!).waitingOn).toEqual({ kind: WAIT_KIND.card, count: 1 });
  expect(deriveAttention(store.getRun(id)!).label).toBe('needs you');
  expect(manager.sendMessage(id, [{ type: 'text', text: answerOf(id) }])).toBe(false);
  expect(answerQuestion(id, card!, answerOf(id))).toEqual({ ok: true, askSeq: askSeqOf(card!), state: 'delivered' });
  await until(() => openQuestionCards(id).length === 0 && answered(id, askSeqOf(card!)));
  expect(questionCards(id).find(entry => entry.id === card!.id)).toMatchObject({ phase: 'submitted', resolvedBy: 'operator' });
  expect(humanOpen(id)).toEqual([]);
  return card!;
}

export function asksCells(runners: string[], it: typeof registerTest = registerTest): void {
  for (const runner of runners) {
    it(`${runner} U7h squawk_ask, an open question included, opens one blocking question card and no human wait`, async () => {
      nativeWire(runner);
      // The open question has no options: the card crosses this runner's wire without them.
      const card = [...questions, { header: 'Name', question: 'What should the command be called?' }];
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: toolCall('squawk_ask', { context: ASK_CONTEXT, questions: card }), runner });
      const { card: opened } = await expectQuestionCardAnswered(runner, run.id);
      expect(opened).toMatchObject({ kind: 'question', blocking: true, payload: { questions: card } });
      expect((opened.payload.questions as unknown[])[1]).not.toHaveProperty('options');
    });

    // hearsay-tools/cezarion#1458: on Claude, prose between tool calls can reach Squawk only as a
    // summary, so the content rides in the call. Every runner's wire must deliver it whole.
    it(`${runner} U7k squawk_ask delivers its context to the question card`, async () => {
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: toolCall('squawk_ask', { context: ASK_CONTEXT, questions }), runner });
      const { card } = await expectQuestionCardAnswered(runner, run.id);
      expect(card).toMatchObject({ context: ASK_CONTEXT, payload: { questions } });
      expect(asks(run.id).at(-1)).toMatchObject({ context: ASK_CONTEXT, questions });
    });

    // hearsay-tools/cezarion#2442: a question asked earlier in the same turn is pending, so the
    // done is refused and the task waits for the answer. hearsay-tools/squawk#5226: the question is
    // a blocking card, so the refusal is `blocking_card_pending`.
    it(`${runner} U7a squawk_done after squawk_ask in the same turn is refused and the question card stays open`, async () => {
      nativeWire(runner);
      const task = `${toolCall('squawk_ask', { context: ASK_CONTEXT, questions })} ${toolCall('squawk_done', {})} ${thenSay('u7a asked, then tried to finish')}`;
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task, runner });
      await until(() => parkedOnQuestion(run.id));
      expect(openQuestionCards(run.id)).toMatchObject([{ payload: { questions } }]);
      expect(humanOpen(run.id)).toEqual([]);
      expect(asks(run.id)).toHaveLength(1);
      expect(store.eventLog.readEvents(run.id).some(event => event.type === 'lifecycle' && event.message === 'goal achieved — session closed')).toBe(false);
      expect(JSON.stringify(store.eventLog.readEvents(run.id))).toContain('blocking_card_pending');
      expect(deriveAttention(store.getRun(run.id)!).label).toBe('needs you');
    });

    it(`${runner} U7h a native ask opens a blocking native question card on the card barrier`, async () => {
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios[runnerDefinition(runner).mock.nativeAskScenario ?? 'ask']!, runner });
      if (exemptionFor('U7h', runner)) {
        // capability-absent: this wire has no native ask; its ask scenario calls squawk_ask, which
        // opens a question card (hearsay-tools/squawk#5226).
        expect(exemptionFor('U7h', runner)?.kind).toBe('capability-absent');
        await expectQuestionCardAnswered(runner, run.id);
        return;
      }
      await expectNativeQuestionCardAnswered(run.id);
    });

    // The answer settles the question it answers, never one its own wake turn asks. hearsay-tools/squawk#5226:
    // the answer submits the first card by its askSeq; the barrier wake carries its text, which asks the next.
    it(`${runner} U7h an answer that asks the next question submits the first card and keeps the next one open`, async () => {
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: toolCall('squawk_ask', { context: ASK_CONTEXT, questions }), runner });
      await until(() => parkedOnQuestion(run.id));
      const [first] = openQuestionCards(run.id);
      const firstBarrier = cardBarrier(run.id)!;
      sessionOf(run.id).end();
      await until(() => !manager.isActive(run.id));
      const next = [{ header: 'Runner', question: 'Which runner next?', options: [{ label: 'Codex' }, { label: 'Pi' }] }];
      expect(answerQuestion(run.id, first!, toolCall('squawk_ask', { context: ASK_CONTEXT, questions: next }))).toMatchObject({ ok: true, askSeq: askSeqOf(first!) });
      await until(() => settled(run.id, firstBarrier.id)?.phase === WAIT_PHASE.delivered && asks(run.id).length === 2 && parkedOnQuestion(run.id));
      expect(questionCards(run.id).find(card => card.id === first!.id)).toMatchObject({ phase: 'submitted' });
      expect(answered(run.id, askSeqOf(first!))).toBe(true);
      const [second, ...more] = openQuestionCards(run.id);
      expect(more).toEqual([]);
      expect(second).toMatchObject({ payload: { questions: next } });
      expect(second!.id).not.toBe(first!.id);
      expect(askSeqOf(second!)).toBe(asks(run.id)[1]!.seq);
      expect(cardBarrier(run.id)?.cardIds).toEqual([second!.id]);
      expect(answered(run.id, askSeqOf(second!))).toBe(false);
      expect(humanOpen(run.id)).toEqual([]);
      expect(deriveAttention(store.getRun(run.id)!).label).toBe('needs you');
    });

    it(`${runner} U9h provider failure with a question card open leaves the run recoverable`, async () => {
      const wire = gatedProviderFailure(root, runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios['provider-error-controlled']! });
      await until(wire.held);
      const tools = manager.squawkToolHandlers(run.id, toolGenerationOf(run.id));
      const registered = await tools.ask({ context: ASK_CONTEXT, questions }, new AbortController().signal);
      if (!registered.ok) throw Error('registration refused');
      // hearsay-tools/squawk#5226: registered mid-turn, the card is shown at once, like every card.
      expect(asks(run.id)).toEqual([expect.objectContaining({ cardId: registered.card_id })]);
      expect(openQuestionCards(run.id)).toEqual([expect.objectContaining({ id: registered.card_id })]);
      expect(cardBarrier(run.id)).toMatchObject({ id: registered.wait_id, cardIds: [registered.card_id] });
      wire.release();
      await until(() => store.eventLog.readEvents(run.id).some(event => event.type === 'error'));
      await until(() => !manager.isActive(run.id) && parkedOnQuestion(run.id));
      expect(asks(run.id)).toHaveLength(1);
      expect(humanOpen(run.id)).toEqual([]);
      expect(cardBarrier(run.id)?.id).toBe(registered.wait_id);
      expect(deriveAttention(store.getRun(run.id)!).label).toBe('needs you');
      const [card] = openQuestionCards(run.id);
      expect(answerQuestion(run.id, card!)).toMatchObject({ ok: true, askSeq: asks(run.id)[0]!.seq });
      await until(() => settled(run.id, registered.wait_id)?.phase === WAIT_PHASE.delivered && answered(run.id, asks(run.id)[0]!.seq));
    });

    it(`${runner} U9h clean close with a question card open leaves the run recoverable`, async () => {
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
      await until(() => store.getRun(run.id)?.status === 'waiting');
      const tools = manager.squawkToolHandlers(run.id, toolGenerationOf(run.id));
      const registered = await tools.ask({ context: ASK_CONTEXT, questions }, new AbortController().signal);
      if (!registered.ok) throw Error('registration refused');
      // Registered at a boundary: the card is shown at once.
      await until(() => parkedOnQuestion(run.id) && asks(run.id).length === 1);
      sessionOf(run.id).end();
      await until(() => !manager.isActive(run.id));
      expect(store.getRun(run.id)).toMatchObject({ status: RUN_STATUS.waiting });
      expect(store.getRun(run.id)?.error).toBeUndefined();
      expect(humanOpen(run.id).filter(wait => wait.source === WAIT_SOURCE.agent)).toEqual([]);
      expect(openQuestionCards(run.id)).toEqual([expect.objectContaining({ id: registered.card_id })]);
      expect(cardBarrier(run.id)).toMatchObject({ id: registered.wait_id, cardIds: [registered.card_id] });
      expect(deriveAttention(store.getRun(run.id)!).label).toBe('needs you');
      const [card] = openQuestionCards(run.id);
      expect(answerQuestion(run.id, card!)).toMatchObject({ ok: true, askSeq: asks(run.id)[0]!.seq });
      await until(() => settled(run.id, registered.wait_id)?.phase === WAIT_PHASE.delivered && answered(run.id, asks(run.id)[0]!.seq));
    });

    it(`${runner} U5a a nudge the agent answers with squawk_ask parks on that question after one extra turn`, async () => {
      nativeWire(runner);
      delete process.env.CEZ_MOCK_NUDGE_REPLY;
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
      await until(() => parkedOnQuestion(run.id));
      expect(prompted(runner, noWaitNudge())).toHaveLength(1);
      expect(turnEnds(run.id)).toBe(2);
      expect(store.eventLog.readEvents(run.id).filter(event => event.type === 'note' && String(event.message).startsWith(NO_WAIT_NUDGE_NOTE))).toHaveLength(1);
      // hearsay-tools/squawk#5226: the nudge's squawk_ask parks the run on its question card.
      const { card } = await expectQuestionCardAnswered(runner, run.id);
      expect(card).toMatchObject({ payload: { questions: [expect.objectContaining({ header: 'Next step' })] } });
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    // Finish answers Squawk's own human wait; it keeps the agent's question (the #151 guard).
    it(`${runner} U5c a root parked on its no-wait human wait is finished by the user, and an agent question still blocks a root with workers`, async () => {
      nativeWire(runner);
      // Only a root with workers keeps its question through Finish (hearsay-tools/cezarion#2784).
      const asRoot = (task: string, withWorker = false) => {
        const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task });
        const receipts = withWorker ? [{ requestId: randomUUID(), workerId: randomUUID(), requestHash: 'b'.repeat(64) }] : [];
        store.commitDelegation([{ id: run.id, delegation: { role: 'root', permissions: ['spawn', 'wait'], receipts } }]);
        return run;
      };
      const plain = asRoot(HARNESS_ADAPTERS[runner]!.scenarios.baseline!);
      await until(() => gated(plain.id));
      expect(humanOpen(plain.id)).toMatchObject([{ via: WAIT_VIA['no-wait'], source: WAIT_SOURCE.cezar }]);
      expect(manager.finishBlockedReason(plain.id)).toBeUndefined();
      expect(manager.finish(plain.id)).toBe(true);
      await until(() => store.getRun(plain.id)?.status === 'done' && !manager.isActive(plain.id));
      delete process.env.CEZ_MOCK_NUDGE_REPLY;
      const asked = asRoot(HARNESS_ADAPTERS[runner]!.scenarios.baseline!, true);
      // hearsay-tools/squawk#5226: the agent's question is an open blocking question card.
      await until(() => parkedOnQuestion(asked.id));
      expect(openQuestionCards(asked.id)).toHaveLength(1);
      expect(humanOpen(asked.id)).toEqual([]);
      expect(manager.finishBlockedReason(asked.id)).toBe('Answer the pending human question before finishing.');
      expect(manager.finish(asked.id)).toBe(false);
      expect(manager.cancel(asked.id)).toBe(true);
      await until(() => !manager.isActive(asked.id));
    });

    // Squawk's own wait is no question (hearsay-tools/cezarion#1234): it raises no human gate, so the
    // run takes what a plain park took before it, and a wait the agent registers replaces it.
    it(`${runner} U5d the no-wait human wait raises no question, and the agent's own wait replaces it`, async () => {
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
      await until(() => gated(run.id));
      const noWait = humanOpen(run.id)[0]!;
      expect(noWait).toMatchObject({ via: WAIT_VIA['no-wait'], source: WAIT_SOURCE.cezar });
      expect(store.eventLog.readEvents(run.id).find(event => event.seq === noWait.askSeq)).toMatchObject({ type: 'note', message: NO_WAIT_NOTE });
      expect(store.transcriptFacts.transcriptFacts(run.id).pendingGateSeq).toBeUndefined();
      expect(hasPendingAsk(store, run.id)).toBeFalsy();
      expect(deriveAttention(store.getRun(run.id)!).label).toBe('needs you');
      const tools = manager.squawkToolHandlers(run.id, toolGenerationOf(run.id));
      const registered = await tools.registerWait({ kind: WAIT_KIND.timer, seconds: 60, note: 'u5d' }, 'squawk_wait', new AbortController().signal);
      if (!('wait' in registered)) throw Error('registration refused');
      expect(store.getRun(run.id)?.lastWaits?.find(wait => wait.id === noWait.id)?.phase).toBe('cancelled');
      expect(humanOpen(run.id)).toEqual([]);
      await until(() => parkedOn(run.id, waitOfKind(run.id, 'timer')));
      expect(deriveAttention(store.getRun(run.id)!).label).toBe('monitoring');
    });

    // hearsay-tools/cezarion#1260: Finish ends the task, so it closes the agent's unanswered question
    // instead of leaving an answerable card that hides the one-click Continue, with or without a session.
    it(`${runner} U18 Finish on a run parked on an agent question closes the question without answering it`, async () => {
      nativeWire(runner);
      delete process.env.CEZ_MOCK_NUDGE_REPLY;
      // With a live session, fresh or continued, Finish ends the task at the parked step and a later
      // step stays pending. Without one, Finish before the last step is refused, so that pass runs
      // the one-step task.
      const chain = workflowDefSchema.parse({ name: 'finish-chain', source: 'file', steps: [
        { id: 'implement', prompt: '{{task}}' }, { id: 'verify', command: 'true' },
      ] });
      const finishParked = async (mode: 'live' | 'continued' | 'closed') => {
        const run = manager.startRun(mode === 'closed' ? QUICK_TASK_WORKFLOW : chain, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
        await until(() => parkedOnQuestion(run.id));
        if (mode !== 'live') {
          sessionOf(run.id).end();
          await until(() => !manager.isActive(run.id));
          expect(parkedOnQuestion(run.id)).toBe(true);
        }
        // The answer to the first question asks the next one in a live session: the answer
        // submits the first card by its askSeq and its wake turn opens the next (hearsay-tools/squawk#5226).
        if (mode === 'continued') {
          const [first] = openQuestionCards(run.id);
          expect(answerQuestion(run.id, first!, toolCall('squawk_ask', { context: ASK_CONTEXT, questions })).ok).toBe(true);
          await until(() => asks(run.id).length === 2 && parkedOnQuestion(run.id) && askSeqOf(openQuestionCards(run.id)[0]!) === asks(run.id)[1]!.seq);
          expect(manager.isActive(run.id)).toBe(true);
        }
        const answeredBefore = asks(run.id).slice(0, -1).map(ask => ask.seq);
        const [open, ...more] = openQuestionCards(run.id);
        expect(more).toEqual([]);
        const askSeq = askSeqOf(open!);
        expect(manager.finish(run.id)).toBe(true);
        await until(() => terminal.includes(store.getRun(run.id)?.status ?? '') && !manager.isActive(run.id));
        // Finish is a successful end that frees the run's slot.
        expect(store.getRun(run.id)?.status).toBe('done');
        expect(semaphore.busy()).toBe(0);
        const events = store.eventLog.readEvents(run.id);
        expect(events.filter(event => event.type === 'human-ask-closed')).toEqual([expect.objectContaining({ askSeq, reason: 'finish' })]);
        expect(events.filter(event => event.type === 'human-input-delivered').map(event => event.askSeq)).toEqual(answeredBefore);
        expect(pendingAskOf(events)).toBeUndefined();
        expect(store.transcriptFacts.transcriptFacts(run.id).pendingGateSeq).toBeUndefined();
        expect(hasPendingAsk(store, run.id)).toBeFalsy();
        // R7: Finish closes the question card unanswered and leaves no card barrier.
        expect(questionCards(run.id).find(card => card.id === open!.id)).toMatchObject({ phase: 'cleared', resolvedBy: 'operator' });
        expect(openQuestionCards(run.id)).toEqual([]);
        expect(cardBarrier(run.id)).toBeUndefined();
        if (mode !== 'closed') {
          expect(stepStatus(run.id, 'verify')).toBe('pending');
          expect(events.filter(event => event.type === 'check-output')).toEqual([]);
        }
      };
      await finishParked('live');
      await finishParked('continued');
      await finishParked('closed');
    });

    // No prose classification (hearsay-tools/cezarion#1234): a question the agent only wrote gets
    // the nudge, like any turn end with no wait.
    it(`${runner} U17 a question in prose without a wait no longer parks the run by itself`, async () => {
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: messagesPrompt(runner, ['Should I use Vitest?']) });
      const proseGates = () => store.eventLog.readEvents(run.id).filter(event => event.type === 'note' && event.code === PROSE_HUMAN_GATE);
      await until(() => gated(run.id) || proseGates().length > 0);
      expect(proseGates()).toEqual([]);
      expect(prompted(runner, noWaitNudge())).toHaveLength(1);
      expect(humanOpen(run.id)).toMatchObject([{ via: WAIT_VIA['no-wait'], source: WAIT_SOURCE.cezar }]);
      // Beside a timer it raises no gate either: the run parks on the agent's timer.
      expect(manager.sendMessage(run.id, [{ type: 'text', text: `${toolCall('squawk_wait', { kind: WAIT_KIND.timer, seconds: 60, note: 'u17' })} ${thenSay('Should I use Vitest?')}` }])).toBe(true);
      await until(() => parkedOn(run.id, viaOf(run.id, WAIT_VIA.squawk_wait)) || proseGates().length > 0);
      expect(proseGates()).toEqual([]);
      expect(humanOpen(run.id)).toEqual([]);
      expect(deriveAttention(store.getRun(run.id)!).label).toBe('monitoring');
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    it(`${runner} U15 an autonomous run is nudged with the autonomous wording until the budget, then opens a budget human wait`, async () => {
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios['autonomous-cap']!, autonomous: true });
      store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES - 2 });
      await until(() => gated(run.id));
      expect(prompted(runner, AUTONOMOUS_NUDGE)).toHaveLength(2);
      expect(prompted(runner, noWaitNudge())).toEqual([]);
      expect(humanOpen(run.id)).toMatchObject([{ kind: WAIT_KIND.human, via: WAIT_VIA.budget, source: WAIT_SOURCE.cezar, phase: WAIT_PHASE.open }]);
      expect(store.getRun(run.id)?.automaticWakes).toBe(MAX_AUTO_CONTINUES);
      expect(deriveAttention(store.getRun(run.id)!).label).toBe('needs you');
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });
  }
}
