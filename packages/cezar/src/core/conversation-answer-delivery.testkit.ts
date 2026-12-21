import '../built-in-wait-kinds.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, describe, vi } from 'vitest';
import type { ConversationMessage } from '@open-mercato/cezar-contract';
import { CredentialRegistry } from './session-credentials.ts';
import { TaskSessionClient } from '../server/task-session-client.testkit.ts';
import type { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { inputDeliveryOf } from './agent-runner-values.ts';
import { createRunner } from './runner-registry.ts';
import { HARNESS_ADAPTERS, promptFor } from './harness-parity-core.testkit.ts';
import { ANSWER_DELIVERY_GROUPS, answerDeliveryFamilies } from './conversation-answer-delivery-rows.testkit.ts';
import { withOwnedInputRun } from './worker-parity-core.testkit.ts';
import { waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import { questionNoticeProjectionId } from '../workflows/run/worker-questions.ts';
import { openQuestionCards, questionCardAskSeq, questionCardOfAsk } from '../workflows/run/question-cards.ts';
import { openCardBarrierWait } from '../workflows/run/card-barrier.ts';

// hearsay-tools/squawk#5226 (spec 2026-12-10-questions-as-cards, R3): the parent's answer submits the
// worker's question card at once and records its `human-input-delivered` receipt there; the card
// barrier's wake carries it into a reopened session. A worker or peer conversation message arriving
// through the ordinary send path is delivered beside an open question card, which stays open; during
// the wake's turn it is delivered as the runner's input delivery declares. The answer is the parent's reply: a worker's question
// has one addressee (hearsay-tools/cezarion#2410).
afterEach(() => vi.unstubAllEnvs());

interface AnswerFixture {
  store: RunStore; manager: RunManager; runId: string; askSeq: number;
  /** The parent's ordinary `worker send`, with no inbox read or manual flush. */
  send: (text: string) => Promise<string>;
  /** The supervisor's answer to the supervised task's question card `targetAskSeq`; returns the
   *  agent input of the card barrier's wake that carries it. */
  answer: (text: string, targetAskSeq?: number) => Promise<string>;
  /** Resolves once `condition` holds, checked on each run write, run event and owned-work settle. */
  until: (condition: () => boolean) => Promise<void>;
}

/** A worker whose own question, notifying its supervisor, survives a closed session as an open
 *  question card (a saved native ask converts into one, spec §7), ready for the supervisor's answer. */
async function withAnsweredWorker(backend: string, env: Record<string, string>, body: (fixture: AnswerFixture) => Promise<void>): Promise<void> {
  await withOwnedInputRun(backend, 'ask', async fixture => {
    const { repoRoot, runId, parentRunId } = fixture;
    fixture.manager.enqueueOwnedRun(runId);
    await waitForProduct(fixture.manager, fixture.store, () => fixture.store.eventLog.readEvents(runId).some(event => event.type === 'supervisor-question-notified'));
    await waitForProduct(fixture.manager, fixture.store, () => fixture.store.getRun(runId)?.status === RUN_STATUS.waiting);
    const askSeq = fixture.store.eventLog.readEvents(runId).find(event => event.type === 'ask.requested')!.seq;
    // Native question turns stay open, so a restart is the session close every wire shares.
    const { store, manager } = await fixture.restart();
    expect(manager.isActive(runId)).toBe(false);
    expect(openQuestionCards(store.getRun(runId)).map(questionCardAskSeq)).toEqual([askSeq]);
    const credentials = new CredentialRegistry();
    const caller = credentials.authenticate(credentials.issue('project', parentRunId, randomUUID()))!;
    const service = new TaskSessionClient();
    service.registerProject({ home: testHome(), id: 'project', root: repoRoot, store, manager });
    const send = async (text: string) => {
      const id = randomUUID();
      await service.send(caller, { id, recipientRunId: runId, text, timeoutSeconds: 600, kind: 'progress' });
      return id;
    };
    const answer = async (text: string, targetAskSeq = askSeq) => {
      const wake = questionCardOfAsk(store.getRun(runId), targetAskSeq)!.waitId!;
      await service.answer(caller, { workerId: runId }, { askSeq: targetAskSeq, text });
      return wake;
    };
    const until = (condition: () => boolean) => waitForProduct(manager, store, condition);
    try { await body({ store, manager, runId, askSeq, send, answer, until }); } finally { credentials.close(); }
  }, { env });
}

const input = (store: RunStore, runId: string, id: string) => store.getRun(runId)?.agentInputs?.find(entry => entry.id === id);
const projectionSeq = (store: RunStore, runId: string, id: string, delivery: string) => store.eventLog.readEvents(runId)
  .find(event => event.type === 'conversation-message' && (event.message as ConversationMessage).id === id && event.delivery === delivery)?.seq;
const receipts = (store: RunStore, runId: string, askSeq: number) => store.eventLog.readEvents(runId)
  .filter(event => event.type === 'human-input-delivered' && event.askSeq === askSeq);
const firstAfter = (store: RunStore, runId: string, type: string, seq: number) => store.eventLog.readEvents(runId)
  .find(event => event.type === type && event.seq > seq)?.seq;
const lastSeq = (store: RunStore, runId: string) => store.eventLog.readEvents(runId).at(-1)?.seq ?? 0;
const cardPhase = (store: RunStore, runId: string, askSeq: number) => questionCardOfAsk(store.getRun(runId), askSeq)?.phase;

/** Spec R3: the answer submitted the question card at once, with exactly one parent receipt that
 *  carries the answer's own text. */
function expectSubmittedByParent(store: RunStore, runId: string, askSeq: number, answer: string): void {
  expect(cardPhase(store, runId, askSeq)).toBe('submitted');
  expect(receipts(store, runId, askSeq)).toEqual([expect.objectContaining({ source: 'parent', answer })]);
}

export const answerDeliveryCells = answerDeliveryFamilies({
  steerExemption: (backend, steer, steerExemption) => async () => {
    expect(steerExemption.kind).toBe('scenario-unconstructible');
    expect(HARNESS_ADAPTERS[backend]!.scenarios[steer.scenario]).toBeUndefined();
    expect(inputDeliveryOf(await createRunner(backend)).mode).toBe('boundary');
  },
  steering: (backend, steer) => async () => {
    // Long enough that a held message cannot reach the tool before it returns.
    await withAnsweredWorker(backend, { HSQ_MOCK_STEER_MS: '1500' }, async ({ store, runId, askSeq, send, answer, until }) => {
      const start = lastSeq(store, runId);
      const answerText = `Vitest ${promptFor(backend, steer.scenario)}`;
      const wake = await answer(answerText);
      expectSubmittedByParent(store, runId, askSeq, answerText);
      await until(() => firstAfter(store, runId, 'tool-call', start) !== undefined);
      const id = await send('mock:agent-echo review progress during the answer');
      const observable = inputDeliveryOf(await createRunner(backend)).consumption === 'observable';
      if (observable) await until(() => !!input(store, runId, id)?.consumedAt);
      else await until(() => !!input(store, runId, id)?.deliveredAt);
      await until(() => firstAfter(store, runId, 'turn-end', start) !== undefined);
      const turnStart = firstAfter(store, runId, 'turn.started', start)!;
      const turnEnd = firstAfter(store, runId, 'turn-end', start)!;
      // The wake opened the answer's turn; the receipt was recorded at submit, before it.
      expect(input(store, runId, wake)?.deliveredAt).toBeDefined();
      expect(receipts(store, runId, askSeq)[0]!.seq).toBeLessThan(turnStart);
      // The message was steered into that turn and read before it ended.
      expect(projectionSeq(store, runId, id, 'delivered')).toBeGreaterThan(turnStart);
      expect(projectionSeq(store, runId, id, 'delivered')).toBeLessThan(turnEnd);
      if (observable) expect(projectionSeq(store, runId, id, 'consumed')).toBeLessThan(turnEnd);
      else {
        expect(input(store, runId, id)?.consumedAt).toBeUndefined();
        expect(projectionSeq(store, runId, id, 'consumed')).toBeUndefined();
      }
      await until(() => store.getRun(runId)?.status === RUN_STATUS.waiting);
      expectSubmittedByParent(store, runId, askSeq, answerText);
    });
  },
  declaredDelivery: (backend, declared) => async () => {
    const releaseFile = join(tmpdir(), `cez-5226-release-${randomUUID()}`);
    try {
      await withAnsweredWorker(backend, { HSQ_MOCK_RELEASE_FILE: releaseFile }, async ({ store, runId, askSeq, send, answer, until }) => {
        const mode = inputDeliveryOf(await createRunner(backend)).mode;
        const start = lastSeq(store, runId);
        const answerText = `Vitest ${promptFor(backend, declared.scenario)}`;
        await answer(answerText);
        await until(() => firstAfter(store, runId, 'turn.started', start) !== undefined);
        const turnStart = firstAfter(store, runId, 'turn.started', start)!;
        const id = await send('mock:agent-echo review progress during the held answer');
        if (mode === 'steer') {
          // The harness accepts it while the answer's turn is still held before any content.
          await until(() => !!input(store, runId, id)?.deliveredAt);
          expect(firstAfter(store, runId, 'turn-end', start)).toBeUndefined();
        } else {
          // A boundary wire refuses busy input: `send` offered it to the session, which refused it.
          // The order check after the release proves nothing reached the wire before the turn ended.
          expect(input(store, runId, id)?.deliveredAt).toBeUndefined();
        }
        // The receipt was recorded at submit, before the answer's turn started and before its release.
        expectSubmittedByParent(store, runId, askSeq, answerText);
        expect(receipts(store, runId, askSeq)[0]!.seq).toBeLessThan(turnStart);
        writeFileSync(releaseFile, '');
        await until(() => !!input(store, runId, id)?.deliveredAt);
        await until(() => firstAfter(store, runId, 'turn-end', start) !== undefined);
        const turnEnd = firstAfter(store, runId, 'turn-end', start)!;
        const delivered = projectionSeq(store, runId, id, 'delivered')!;
        if (mode === 'steer') expect(delivered).toBeLessThan(turnEnd);
        else expect(delivered).toBeGreaterThan(turnEnd);
        expectSubmittedByParent(store, runId, askSeq, answerText);
      });
    } finally { rmSync(releaseFile, { force: true }); }
  },
  pendingQuestion: (backend, held) => async () => {
    await withAnsweredWorker(backend, {}, async ({ store, runId, askSeq, send, answer, until }) => {
      // hearsay-tools/cezarion#1235 phase 3a, hearsay-tools/squawk#5226: an open question card holds
      // no message. The message is delivered beside the card: the session reopens, the turn ends and
      // the run parks on the card again, which stays open and unanswered. The restart converted the
      // native ask into a card (spec §7), and the newer question is squawk_ask's.
      const userMessages = (text: string) => store.eventLog.readEvents(runId).filter(event => event.type === 'user-message' && String(event.text).includes(text));
      const expectBeside = async (id: string, seq: number) => {
        await until(() => !!input(store, runId, id)?.deliveredAt);
        const text = input(store, runId, id)!.text;
        await until(() => store.eventLog.readEvents(runId).some(event => event.type === 'text' && String(event.text).includes(text)));
        await until(() => store.getRun(runId)?.status === RUN_STATUS.waiting);
        expect(cardPhase(store, runId, seq)).toBe('open');
        expect(openCardBarrierWait(store.getRun(runId))?.cardIds).toContain(questionCardOfAsk(store.getRun(runId), seq)!.id);
        expect(receipts(store, runId, seq)).toEqual([]);
        expect(userMessages(text)).toEqual([]);
      };
      const early = await send('mock:agent-echo progress before the answer');
      await expectBeside(early, askSeq);

      // The answer submits the card; its wake carries it and the turn raises a newer question.
      expect(store.eventLog.hasProjection(runId, questionNoticeProjectionId(askSeq))).toBe(true);
      const start = lastSeq(store, runId);
      const answerText = `Vitest ${promptFor(backend, held.scenario)}`;
      const firstWake = await answer(answerText);
      expectSubmittedByParent(store, runId, askSeq, answerText);
      await until(() => !!input(store, runId, firstWake)?.deliveredAt);
      await until(() => firstAfter(store, runId, 'ask.requested', start) !== undefined);
      const newer = firstAfter(store, runId, 'ask.requested', start)!;
      await until(() => cardPhase(store, runId, newer) === 'open' && store.getRun(runId)?.status === RUN_STATUS.waiting);
      await until(() => store.eventLog.hasProjection(runId, questionNoticeProjectionId(newer)));
      const later = await send('mock:agent-echo progress after the newer question');
      await expectBeside(later, newer);

      // The supervisor's `worker answer` submits the newer card the same way; no message was taken
      // as an answer.
      const newerWake = await answer('Vitest', newer);
      expectSubmittedByParent(store, runId, newer, 'Vitest');
      await until(() => !!input(store, runId, newerWake)?.deliveredAt);
      await until(() => store.getRun(runId)?.status === RUN_STATUS.waiting);
      expectSubmittedByParent(store, runId, askSeq, answerText);
      expectSubmittedByParent(store, runId, newer, 'Vitest');
    });
  },
});
export function registerAnswerDeliveryGroup(group: keyof typeof answerDeliveryCells): void {
  describe('conversation answer delivery', () => {
    for (const row of ANSWER_DELIVERY_GROUPS[group]!) answerDeliveryCells[row.family](row.runner);
  });
}
