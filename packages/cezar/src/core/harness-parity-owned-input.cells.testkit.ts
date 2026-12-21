import '../built-in-run-slots.testkit.ts';
import { describeHarnessPart, type HarnessPartScope, type HarnessRegistration } from './harness-parity-registrar.testkit.ts';
import { ownedInputGroups, type OwnedInputCells } from './harness-parity-owned-input.rows.testkit.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import type { AgentInput } from '@open-mercato/cezar-contract';
import { agentInputEventSchema } from '@open-mercato/cezar-contract/events';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { historyPaths } from '../runs/history-file.ts';
import { blockRunWrites, muteLockedDatabaseLogs } from '../runs/run-store.testkit.ts';
import { TranscriptFactsQueue } from '../runs/transcript-facts-queue.ts';
import { fixtureWork, waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import { isNativeQuestionCard, openQuestionCards, questionCardOfAsk } from '../workflows/run/question-cards.ts';
import type { RunStore } from '../runs/store.ts';
import { inputDeliveryOf } from './agent-runner-values.ts';
import { promptFor } from './harness-parity-core.testkit.ts';
import { answerWorkerQuestion } from './harness-parity-run-tier.testkit.ts';
import { runnersUnderTest } from './runners-under-test.testkit.ts';
import { withOwnedInputRun } from './worker-parity-core.testkit.ts';

export const agentInput = (parentRunId: string, text = '/owned-skill mock:agent-echo parent steering'): AgentInput => ({
  id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId, text, createdAt: new Date().toISOString(),
});

// oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
const CARD_OPEN = 'open';
// oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
const CARD_SUBMITTED = 'submitted';

/** The card barrier wait `waitId` of `runId`, open, resolved or settled. */
const cardBarrierOf = (store: RunStore, runId: string, waitId: string) => {
  const run = store.getRun(runId);
  return [...(run?.waits ?? []), ...(run?.lastWaits ?? [])].find(wait => wait.id === waitId && wait.kind === WAIT_KIND.card);
};

const OWNED_INPUT_CELLS: OwnedInputCells = {
  R6: backend => async () => {
    await withOwnedInputRun(backend, 'ask', async ({ store, manager, repoRoot, runId, parentRunId }) => {
      // A real registry entry must NOT expand agent-originated slash text.
      const skills = join(repoRoot, '.ai/squawk/skills');
      mkdirSync(skills, { recursive: true });
      writeFileSync(join(skills, 'owned-skill.md'), '---\nname: owned-skill\n---\nEXPANDED HUMAN SKILL');
      const first = agentInput(parentRunId);
      const second = agentInput(parentRunId, 'mock:agent-echo second steering');
      expect(manager.steerWorker(runId, first)).toBe('queued');
      expect(store.getRun(runId)?.agentInputs).toEqual([first]);
      manager.enqueueOwnedRun(runId);
      // A squawk_ask question card opens mid-turn (hearsay-tools/squawk#5226); the run parks on it
      // at the turn end, where a native ask parks too.
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'ask.requested') && store.getRun(runId)?.status === 'waiting');
      const askSeq = store.eventLog.readEvents(runId).find(e => e.type === 'ask.requested')!.seq;
      // A live native ask takes nothing but its answer; a squawk_ask question is a non-native
      // question card, which holds no delivery (hearsay-tools/squawk#5226, hearsay-tools/squawk#5233).
      const native = openQuestionCards(store.getRun(runId)).some(isNativeQuestionCard);
      const session = [...fixtureWork(manager).liveSessions].find(live => live.open)!;
      const offered = vi.spyOn(session, 'sendAgentMessage');
      const delivered = (id: string) => !!store.getRun(runId)?.agentInputs?.find(input => input.id === id)?.deliveredAt;
      const echoed = (text: string) => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes(text));
      if (native) {
        expect(manager.steerWorker(runId, second)).toBe('queued');
        expect(store.getRun(runId)?.status).toBe('waiting');
        // #505: input queued before the session opened steers into the opening turn on a
        // `steer` runner. A `boundary` runner holds it to the turn end, where the native ask is
        // already pending: the parent's instruction waits for the answer (hearsay-tools/squawk#2444).
        const steer = inputDeliveryOf(await runnersUnderTest()(backend)).mode === 'steer';
        // The opening turn's acknowledgement records the delivery.
        if (steer) await waitForProduct(manager, store, () => delivered(first.id));
        else expect(delivered(first.id)).toBe(false);
        // Input accepted while the native ask is pending never reaches the session before the answer.
        // Each flush offers input synchronously: in steerWorker, or in the handler that recorded
        // the first input's delivery. Neither offered the second input to the session at the ask.
        const offers = offered.mock.calls.filter(call => JSON.stringify(call[0]).includes('second steering'));
        offered.mockRestore();
        expect(offers).toEqual([]);
        expect(delivered(second.id)).toBe(false);
      } else {
        offered.mockRestore();
        expect(['queued', 'delivered']).toContain(manager.steerWorker(runId, second));
        // Beside the open question card both inputs reach the agent before any answer; the card
        // stays open, and the run parks on the card barrier again.
        await waitForProduct(manager, store, () => delivered(first.id) && delivered(second.id) && echoed('second steering') && store.getRun(runId)?.status === 'waiting');
        expect(questionCardOfAsk(store.getRun(runId), askSeq)?.phase).toBe(CARD_OPEN);
      }
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'user-message')).toEqual([]);
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'human-input-delivered')).toEqual([]);
      const attributed = store.eventLog.readEvents(runId).filter(e => e.type === 'agent-input').map(e => agentInputEventSchema.parse(e).input);
      expect(attributed).toEqual([first, second]);
      const reply = await answerWorkerQuestion(store, manager, runId, 'Vitest');
      expect(reply.askSeq).toBe(askSeq);
      await waitForProduct(manager, store, () => store.getRun(runId)?.agentInputs?.every(input => !!input.deliveredAt) === true);
      await waitForProduct(manager, store, () => echoed('second steering'));
      const texts = store.eventLog.readEvents(runId).filter(e => e.type === 'text').map(e => e.text).join('\n');
      expect(texts).toContain(first.text);
      expect(texts).not.toContain('EXPANDED HUMAN SKILL');
      // The parent's reply answers it through the answer seam; no human message is shown.
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'user-message')).toEqual([]);
      // A squawk_ask answer reaches the agent via the card barrier wake input; a live native ask
      // delivers directly to `respondQuestion` without adding a barrier wake input (hearsay-tools/squawk#5233).
      expect(store.getRun(runId)?.agentInputs?.map(input => input.id)).toEqual(reply.native ? [first.id, second.id] : [first.id, second.id, reply.inputId]);
      if (reply.card) expect(questionCardOfAsk(store.getRun(runId), askSeq)?.phase).toBe(CARD_SUBMITTED);
      // The answer retired this ask; the answered turn's end may raise Squawk's fallback question
      // on the idle worker (hearsay-tools/cezarion#1301), which is a new one.
      else expect(store.transcriptFacts.transcriptFacts(runId).pendingAsk?.seq).not.toBe(askSeq);
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq, source: 'parent' })]);
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
      const afterAsk = agentInput(parentRunId, 'mock:agent-echo after ask');
      expect(manager.steerWorker(runId, afterAsk)).toBe('queued');
      await waitForProduct(manager, store, () => !!store.getRun(runId)?.agentInputs?.find(input => input.id === afterAsk.id)?.deliveredAt);
    });
  },
  R131: backend => async () => {
    await withOwnedInputRun(backend, 'cezar-ask', async ({ store, manager, runId, parentRunId }) => {
      const beside = agentInput(parentRunId, 'mock:agent-echo beside the question');
      const commitWait = store.commitWait.bind(store);
      let steered: ReturnType<typeof manager.steerWorker> | undefined;
      // Mid-turn: squawk_ask opens its question card on the card barrier wait
      // (hearsay-tools/squawk#5226), and the turn has not ended.
      vi.spyOn(store, 'commitWait').mockImplementation((...args: Parameters<typeof store.commitWait>) => {
        const result = commitWait(...args);
        const [id, wait] = args;
        if (steered === undefined && id === runId && wait.kind === WAIT_KIND.card && wait.phase === WAIT_PHASE.open) steered = manager.steerWorker(runId, beside);
        return result;
      });
      manager.enqueueOwnedRun(runId);
      const delivered = () => !!store.getRun(runId)?.agentInputs?.find(input => input.id === beside.id)?.deliveredAt;
      const echoed = () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes('beside the question'));
      // The open card holds no delivery: the input reaches the agent before any answer, the card
      // stays open, and the run parks on the card barrier again.
      await waitForProduct(manager, store, () => delivered() && echoed() && store.getRun(runId)?.status === 'waiting');
      expect(['queued', 'delivered']).toContain(steered);
      const askSeq = store.eventLog.readEvents(runId).find(e => e.type === 'ask.requested')!.seq;
      expect(questionCardOfAsk(store.getRun(runId), askSeq)?.phase).toBe(CARD_OPEN);
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'human-input-delivered')).toEqual([]);
      // The parent's answer still submits the card, and its wake carries it.
      const reply = await answerWorkerQuestion(store, manager, runId, 'Vitest');
      expect(reply).toMatchObject({ askSeq, card: true });
      await waitForProduct(manager, store, () => !!store.getRun(runId)?.agentInputs?.find(input => input.id === reply.inputId)?.deliveredAt);
      expect(questionCardOfAsk(store.getRun(runId), askSeq)?.phase).toBe(CARD_SUBMITTED);
    });
  },
  R7: backend => async () => {
    await withOwnedInputRun(backend, 'ask', async fixture => {
      const { runId, parentRunId } = fixture;
      fixture.manager.enqueueOwnedRun(runId);
      await waitForProduct(fixture.manager, fixture.store, () => fixture.store.eventLog.readEvents(runId).some(e => e.type === 'ask.requested'));
      const input = agentInput(parentRunId);
      expect(fixture.manager.steerWorker(runId, input)).toBe('queued');
      const joins = vi.spyOn(TranscriptFactsQueue.prototype, 'join');
      let recovered: Awaited<ReturnType<typeof fixture.restart>>;
      try {
        recovered = await fixture.restart(dataDir => {
          for (const id of [parentRunId, runId]) rmSync(historyPaths(dataDir, id).facts, { force: true });
          joins.mockClear();
        });
        expect(joins).not.toHaveBeenCalled();
      } finally { joins.mockRestore(); }
      const { store, manager } = recovered!;
      expect(store.getRun(runId)?.status).toBe('waiting');
      expect(store.getRun(runId)?.agentInputs).toEqual([input]);
      // The question survives the restart as an open question card on the card barrier: a squawk_ask
      // card stays open, and a saved native ask converts into one (hearsay-tools/squawk#5226, §7).
      const askSeq = store.eventLog.readEvents(runId).find(e => e.type === 'ask.requested')!.seq;
      expect(questionCardOfAsk(store.getRun(runId), askSeq)?.phase).toBe(CARD_OPEN);
      // A bare Continue without text does not drain the pending ask; the parent's answer drains it.
      expect(manager.continueRun(runId).ok).toBe(false);
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'user-message')).toEqual([]);
      const reply = await answerWorkerQuestion(store, manager, runId, 'Vitest');
      await waitForProduct(manager, store, () => store.getRun(runId)?.agentInputs?.[0]?.deliveredAt !== undefined);
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes('parent steering')));
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'user-message')).toEqual([]);
      // The answer submits that card at once, and its barrier wake reopens the session
      // (hearsay-tools/squawk#5226).
      expect(reply).toMatchObject({ askSeq, card: true });
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'human-input-delivered'));
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq: reply.askSeq, source: 'parent' })]);
    });
  },
  refusedAnswer: backend => async () => {
    await withOwnedInputRun(backend, 'ask', async fixture => {
      const { manager, store, runId, parentRunId } = fixture;
      manager.enqueueOwnedRun(runId);
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'ask.requested'));
      const asked = store.eventLog.readEvents(runId).find(e => e.type === 'ask.requested')!;
      const askSeq = asked.seq;
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'supervisor-question-notified' && e.askSeq === askSeq) && store.getRun(runId)?.status === 'waiting');
      const session = [...fixtureWork(manager).liveSessions][0]!;
      const openedCard = questionCardOfAsk(store.getRun(runId), askSeq);
      if (openedCard && !isNativeQuestionCard(openedCard)) {
        // hearsay-tools/squawk#5226: a squawk_ask answer submits its question card at once and
        // reaches the agent in the card barrier's wake. The session refuses that wake: the answer
        // stays recorded and owed, live and after a restart, and no human answers it.
        // A refused offer writes nothing, so the spy itself signals it.
        let refused!: () => void;
        const offered = new Promise<void>(resolve => { refused = resolve; });
        const refuse = vi.spyOn(session, 'sendAgentMessage').mockImplementation(() => { refused(); return false; });
        const barrierId = openedCard.waitId!;
        const reply = await answerWorkerQuestion(store, manager, runId, 'refused answer');
        expect(reply).toEqual({ askSeq, card: true, native: false, inputId: barrierId });
        const wake = (from: RunStore) => from.getRun(runId)?.agentInputs?.find(entry => entry.id === barrierId);
        // The live session is the only one: the wake reaches the agent only through this offer.
        await offered;
        expect(wake(store)).toBeDefined();
        expect(wake(store)?.deliveredAt).toBeUndefined();
        expect(questionCardOfAsk(store.getRun(runId), askSeq)?.phase).toBe(CARD_SUBMITTED);
        expect(cardBarrierOf(store, runId, barrierId)?.phase).toBe(WAIT_PHASE.resolved);
        expect(store.eventLog.readEvents(runId).filter(e => e.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq, source: 'parent' })]);
        const input = agentInput(parentRunId);
        expect(manager.steerWorker(runId, input)).toBe('queued');
        const recovered = await fixture.restart();
        refuse.mockRestore();
        // Recovery delivers the owed wake that carries the parent's answer; no human answers it.
        expect(recovered.manager.continueRun(runId).ok).toBe(false);
        expect(recovered.store.eventLog.readEvents(runId).filter(e => e.type === 'user-message')).toEqual([]);
        await waitForProduct(recovered.manager, recovered.store, () => !!recovered.store.getRun(runId)?.agentInputs?.find(entry => entry.id === input.id)?.deliveredAt);
        await waitForProduct(recovered.manager, recovered.store, () => cardBarrierOf(recovered.store, runId, barrierId)?.phase === WAIT_PHASE.delivered);
        expect(wake(recovered.store)?.deliveredAt).toBeDefined();
        expect(recovered.store.eventLog.readEvents(runId).filter(e => e.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq, source: 'parent' })]);
        expect(questionCardOfAsk(recovered.store.getRun(runId), askSeq)?.phase).toBe(CARD_SUBMITTED);
        return;
      }
      // hearsay-tools/squawk#5233: a live native ask refuses when the session rejects its answer;
      // the card stays open without mutating, and after restart recovery demotes it to an ordinary
      // barrier question card that the parent can answer to reopen and deliver.
      const refuse = vi.spyOn(session, 'respondQuestion').mockReturnValue(false);
      const refused = manager.answerPendingQuestion(runId, { text: 'refused answer', source: 'parent', askSeq });
      expect(refused).toMatchObject({ ok: false, code: 'stale_question' });
      refuse.mockRestore();
      expect(questionCardOfAsk(store.getRun(runId), askSeq)?.phase).toBe(CARD_OPEN);
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'human-input-delivered')).toEqual([]);
      const input = agentInput(parentRunId);
      expect(manager.steerWorker(runId, input)).toBe('queued');
      const recovered = await fixture.restart();
      expect(questionCardOfAsk(recovered.store.getRun(runId), askSeq)).toMatchObject({ phase: CARD_OPEN });
      expect(isNativeQuestionCard(questionCardOfAsk(recovered.store.getRun(runId), askSeq)!)).toBe(false);
      expect(recovered.manager.continueRun(runId).ok).toBe(false);
      const reply = await answerWorkerQuestion(recovered.store, recovered.manager, runId, 'refused answer');
      expect(reply).toMatchObject({ askSeq, card: true, native: false });
      expect(recovered.store.eventLog.readEvents(runId).filter(e => e.type === 'user-message')).toEqual([]);
      await waitForProduct(recovered.manager, recovered.store, () => !!recovered.store.getRun(runId)?.agentInputs?.find(entry => entry.id === input.id)?.deliveredAt);
      await waitForProduct(recovered.manager, recovered.store, () => recovered.store.eventLog.readEvents(runId).some(e => e.type === 'human-input-delivered'));
      expect(recovered.store.eventLog.readEvents(runId).filter(e => e.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq, source: 'parent' })]);
      expect(questionCardOfAsk(recovered.store.getRun(runId), askSeq)?.phase).toBe(CARD_SUBMITTED);
    });
  },
  R10: backend => async () => {
    for (const stop of ['finish', 'cancel', 'destroy'] as const) {
      await withOwnedInputRun(backend, 'cezar-done', async ({ store, manager, runId, parentRunId }) => {
        const accepted = agentInput(parentRunId, 'mock:hold');
        expect(manager.steerWorker(runId, accepted)).toBe('queued');
        manager.enqueueOwnedRun(runId);
        await waitForProduct(manager, store, () => !!store.getRun(runId)?.agentInputs?.[0]?.deliveredAt);
        const pending = agentInput(parentRunId);
        expect(manager.steerWorker(runId, pending)).toBe('queued');
        if (stop === 'destroy') {
          const delegation = store.getRun(runId)!.delegation!;
          if (delegation.role !== 'worker') throw new Error('expected worker');
          store.commitDelegation([{ id: runId, delegation: { ...delegation,
            destroy: { requestedAt: new Date().toISOString(), phase: 'requested', remaining: ['process', 'worktree', 'branch'] },
          } }]);
          expect(() => manager.steerWorker(runId, agentInput(parentRunId))).toThrow(/state/i);
        }
        if (stop === 'cancel') manager.cancel(runId);
        else manager.finish(runId);
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(store.getRun(runId)?.agentInputs?.[1]).toEqual(pending);
        expect(['review', 'done', 'cancelled']).toContain(store.getRun(runId)?.status);
        expect(store.eventLog.readEvents(runId).filter(e => e.type === 'user-message')).toEqual([]);
      });
    }
  },
  R11: backend => async () => {
    await withOwnedInputRun(backend, 'baseline', async ({ store, manager, repoRoot, runId, parentRunId }) => {
      manager.enqueueOwnedRun(runId);
      // The idle worker parks on Squawk's fallback question, routed to its parent
      // (hearsay-tools/cezarion#1301, hearsay-tools/cezarion#2410).
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting' && store.eventLog.readEvents(runId).some(e => e.type === 'supervisor-question-notified'));
      store.persistence.flush();
      let unblock: (() => void) | undefined;
      // The input supersedes that question with a write to the parent's conversation first; the
      // failure this cell injects is the input's own delivery checkpoint, after it.
      const failAfterEnqueue = ({ event }: { event: { type: string; reason?: unknown } }) => {
        if (event.type === 'human-ask-closed' && event.reason === 'superseded') unblock ??= blockRunWrites(join(repoRoot, '.ai/squawk'));
      };
      const stopFailAfterEnqueue = store.lifecycle.subscribe({ 'run.event': failAfterEnqueue });
      const input = agentInput(parentRunId, 'mock:hold');
      const unmute = muteLockedDatabaseLogs();
      try {
        expect(manager.steerWorker(runId, input)).toBe('queued');
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(event => event.type === 'error' && String(event.message).includes('agent input delivery checkpoint failed')));
        expect(store.getRun(runId)?.agentInputs).toEqual([input]);
      } finally {
        stopFailAfterEnqueue();
        unblock?.();
        unmute();
      }
      await waitForProduct(manager, store, () => !manager.isActive(runId));
      expect(store.getRun(runId)?.status).toBe('failed');
      expect(store.getRun(runId)?.error).toContain('agent input delivery checkpoint failed');
      expect(store.getRun(runId)?.agentInputs).toEqual([input]);
    });
  },
  R9: backend => async () => {
    await withOwnedInputRun(backend, 'baseline', async ({ store, manager, runId, parentRunId }) => {
      manager.enqueueOwnedRun(runId);
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
      manager.finish(runId);
      await waitForProduct(manager, store, () => !manager.isActive(runId));
      // The idle worker's park may already be Squawk's fallback question (hearsay-tools/cezarion#1301):
      // wait for the continuation's own ask.
      const asked = store.eventLog.readEvents(runId).filter(e => e.type === 'ask.requested').length;
      expect(manager.continueRun(runId, { text: promptFor(backend, 'ask-reply-late') }).ok).toBe(true);
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).filter(e => e.type === 'ask.requested').length > asked);
      const input = agentInput(parentRunId);
      expect(manager.steerWorker(runId, input)).toBe('queued');
      // The continuation's ask is the worker's own: its parent answers it (hearsay-tools/cezarion#2410).
      await answerWorkerQuestion(store, manager, runId, 'Vitest');
      await waitForProduct(manager, store, () => store.getRun(runId)?.agentInputs?.[0]?.deliveredAt !== undefined);
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes(input.text)));
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'user-message').map(e => e.text))
        .toEqual([promptFor(backend, 'ask-reply-late')]);
    });
  },
  R8: backend => async () => {
    await withOwnedInputRun(backend, 'hold', async fixture => {
      const { runId, parentRunId, repoRoot } = fixture;
      fixture.store.persistence.flush();
      const unblock = blockRunWrites(join(repoRoot, '.ai/squawk'));
      try {
        expect(() => fixture.manager.steerWorker(runId, agentInput(parentRunId))).toThrow();
        expect(fixture.store.getRun(runId)?.agentInputs).toBeUndefined();
        expect(fixture.store.eventLog.readEvents(runId).filter(e => e.type === 'agent-input')).toEqual([]);
      } finally { unblock(); }
      const input = agentInput(parentRunId);
      expect(fixture.manager.steerWorker(runId, input)).toBe('queued');
      const { store, manager } = await fixture.restart();
      const second = agentInput(parentRunId, 'mock:agent-echo during startup');
      expect(manager.steerWorker(runId, second)).toBe('queued');
      await waitForProduct(manager, store, () => store.getRun(runId)?.agentInputs?.every(input => !!input.deliveredAt) === true);
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes('during startup')));
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'user-message')).toEqual([]);
      manager.finish(runId);
      await waitForProduct(manager, store, () => !manager.isActive(runId));
      expect(() => manager.steerWorker(runId, agentInput(parentRunId))).toThrow(/state/i);
    });
  },
  durableOpeningAnswer: (backend, outcome) => async () => {
    await withOwnedInputRun(backend, 'ask', async fixture => {
      const { runId, parentRunId } = fixture;
      fixture.manager.enqueueOwnedRun(runId);
      await waitForProduct(fixture.manager, fixture.store, () => fixture.store.eventLog.readEvents(runId).some(e => e.type === 'supervisor-question-notified'));
      const input = agentInput(parentRunId);
      expect(fixture.manager.steerWorker(runId, input)).toBe('queued');
      const { store, manager } = await fixture.restart();
      const before = store.eventLog.readEvents(runId).at(-1)!.seq;
      const askSeq = store.eventLog.readEvents(runId).find(e => e.type === 'ask.requested')!.seq;
      // The parent's answer reopens the closed session as its opening input (hearsay-tools/cezarion#2410).
      // A native ask saved across the restart is a question card now (hearsay-tools/squawk#5226): the
      // answer submits it, and the card barrier's wake is that opening input.
      const reply = await answerWorkerQuestion(store, manager, runId, outcome === 'rejected' ? 'mock:reject-agent-post' : 'mock:hold');
      expect(reply).toMatchObject({ askSeq, card: true });
      // The reopened session waits for capacity, so it may not have started yet.
      await waitForProduct(manager, store, () => manager.isActive(runId) || store.getRun(runId)?.status === 'failed');
      if (outcome !== 'rejected') {
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.seq > before && e.type === 'turn.started'));
        if (outcome === 'finished') expect(manager.finish(runId)).toBe(true);
        else manager.cancel(runId);
      }
      await waitForProduct(manager, store, () => !manager.isActive(runId));
      const events = store.eventLog.readEvents(runId).filter(e => e.seq > before);
      if (outcome === 'rejected') {
        // A parent's rejected answer stays queued for another try, so the worker waits.
        expect(store.getRun(runId)?.status).toBe('waiting');
        expect(events.filter(e => e.type === 'error')).toHaveLength(1);
        expect(events.findIndex(e => e.type === 'error')).toBeLessThan(events.findIndex(e => e.type === 'turn-end'));
      }
      // The answer is recorded when it submits the card, before its wake is delivered.
      expect(events.filter(e => e.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq, source: 'parent' })]);
      // #505: the queued message steers into the answering turn right behind the answer,
      // so it may carry a delivery receipt; the input itself is unchanged and never lost.
      const withoutReceipts = (inputs: AgentInput[] | undefined) => inputs?.filter(entry => entry.id !== reply.inputId).map(({ deliveredAt: _d, consumedAt: _c, awaitingRead: _a, ...rest }) => rest);
      expect(withoutReceipts(store.getRun(runId)?.agentInputs)).toEqual([input]);
      // The submitted question card leaves nothing for Finish or Stop to close unanswered
      // (hearsay-tools/cezarion#1260, hearsay-tools/cezarion#2410 closed the ask a queued answer had not reached).
      expect(events.filter(e => e.type === 'human-ask-closed')).toEqual([]);
      const answerOf = (from: RunStore) => from.getRun(runId)?.agentInputs?.find(entry => entry.id === reply.inputId);
      if (outcome === 'rejected') expect(answerOf(store)?.deliveredAt).toBeUndefined();
      const recovered = await fixture.restart();
      // The card stays answered, and a rejected answer's wake is still owed after a restart.
      expect(questionCardOfAsk(recovered.store.getRun(runId), askSeq)?.phase).toBe(CARD_SUBMITTED);
      if (outcome === 'rejected') expect(answerOf(recovered.store)).toMatchObject({ id: reply.inputId });
      if (outcome === 'rejected') expect(recovered.manager.continueRun(runId).ok).toBe(false);
      expect(withoutReceipts(recovered.store.getRun(runId)?.agentInputs)).toEqual([input]);
    });
  },
  durableLateReplyDone: (backend, mode) => async () => {
    await withOwnedInputRun(backend, 'baseline', async ({ store, manager, runId, parentRunId }) => {
      const prompt = 'mock:ask-reply-late-cezar-done';
      if (mode === 'fresh') store.updateRun(runId, { task: prompt });
      manager.enqueueOwnedRun(runId);
      let asked = 0;
      if (mode === 'continuation') {
        await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
        manager.finish(runId);
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        // The idle worker's park may already be Squawk's fallback question (hearsay-tools/cezarion#1301).
        asked = store.eventLog.readEvents(runId).filter(e => e.type === 'ask.requested').length;
        expect(manager.continueRun(runId, { text: prompt }).ok).toBe(true);
      }
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).filter(e => e.type === 'ask.requested').length > asked);
      const input = agentInput(parentRunId);
      expect(manager.steerWorker(runId, input)).toBe('queued');
      await answerWorkerQuestion(store, manager, runId, 'Vitest');
      await waitForProduct(manager, store, () => !!store.getRun(runId)?.agentInputs?.[0]?.deliveredAt);
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes(input.text)));
      expect(manager.isActive(runId)).toBe(true);
    });
  },
  durableRejectedHumanPost: backend => async () => {
    await withOwnedInputRun(backend, 'baseline', async ({ store, manager, runId }) => {
      manager.enqueueOwnedRun(runId);
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
      expect(manager.sendMessage(runId, [{ type: 'text', text: 'mock:reject-agent-post' }])).toBe(true);
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'note' && String(e.message).includes('prompt failed')));
      expect(store.eventLog.readEvents(runId).filter(e => e.type === 'error')).toEqual([]);
      expect(manager.isActive(runId)).toBe(true);
      manager.finish(runId);
      await waitForProduct(manager, store, () => !manager.isActive(runId));
      expect(['done', 'review']).toContain(store.getRun(runId)?.status);
    });
  },
  durableRejectedAgentPost: (backend, mode) => async () => {
    await withOwnedInputRun(backend, 'baseline', async ({ store, manager, runId, parentRunId }) => {
      manager.enqueueOwnedRun(runId);
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
      if (mode === 'continuation') {
        manager.finish(runId);
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(manager.continueRun(runId, { text: 'mock:baseline' }).ok).toBe(true);
        await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting');
      }
      const rejected = agentInput(parentRunId, 'mock:reject-agent-post');
      expect(manager.steerWorker(runId, rejected)).toBe('queued');
      const pending = agentInput(parentRunId);
      expect(manager.steerWorker(runId, pending)).toBe('queued');
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'error'));
      await waitForProduct(manager, store, () => !manager.isActive(runId));
      expect(store.getRun(runId)?.status).toBe('failed');
      expect(store.getRun(runId)?.error).toContain('agent input failed');
      expect(store.getRun(runId)?.agentInputs?.[1]).toEqual(pending);
    });
  },
};

export const OWNED_INPUT_GROUPS = ownedInputGroups(OWNED_INPUT_CELLS);

/** Register the owned-input part's cells for one runner: `harness-<runner>-owned-input-parity.test.ts`. */
export function describeHarnessParity(scope: HarnessPartScope, registration?: HarnessRegistration): void {
  describeHarnessPart('owned-input', OWNED_INPUT_GROUPS, scope, registration);
}
