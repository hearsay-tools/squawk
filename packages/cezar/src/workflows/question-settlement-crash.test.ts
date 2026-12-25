import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { copyGitTemplate } from '../git-fixture.testkit.ts';
import { crashStore, setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { echoAgent } from './echo-agent.testkit.ts';
import { createFixtureManager, drainFixtureManagers } from './fixture-claude.testkit.ts';
import { recordQuestionAnswerBinding } from './run/pending-question-answer.ts';
import { askQuestion, dieAfterWrites, onCardOnly, QUESTION_KINDS, questionRecords, settlementOver, type AskedQuestion, type QuestionKind, type QuestionRecords, type SettlementFixture } from './run/question-settlement.testkit.ts';

sealTestRunners();

/**
 * The process dies after each durable write of a settlement, and the project opens again
 * (hearsay-tools/squawk#5876): the real recovery completes the records from every such point. A
 * write is a transcript event, an outcome commit, an input queue commit, a wait commit or a row update.
 */
const roots: string[] = [];
beforeEach(() => { process.env.HSQ_DRY_RUN = '1'; });
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(async dir => { await drainFixtureManagers(dir); rmSync(dir, { recursive: true, force: true }); }));
});

interface Scenario {
  readonly name: string;
  readonly kind: QuestionKind;
  /** What the store holds before the verb, beside the question. */
  readonly before?: (store: RunStore, q: AskedQuestion) => void;
  readonly settle: (store: RunStore, f: SettlementFixture, q: AskedQuestion) => void;
}

interface Recovered { readonly landed: number; readonly store: RunStore; readonly dir: string; readonly q: AskedQuestion;
  /** Every text the agent was sent after the crash. */
  readonly heard: readonly string[] }

/** Settle, die after `writes` writes, open the project again and recover. */
async function recovered(scenario: Scenario, writes: number): Promise<Recovered> {
  const root = mkdtempSync(join(tmpdir(), 'cez-settlement-crash-'));
  roots.push(root);
  const headSha = copyGitTemplate(root);
  const dir = join(root, '.ai/squawk');
  const dying = RunStore.open(dir, { keepLive: true });
  const f = settlementOver(dying, dir);
  const q = askQuestion(dying, f, scenario.kind, headSha);
  scenario.before?.(dying, q);
  dying.persistence.flush();
  const { landed, missed } = dieAfterWrites(dying, writes);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  try { scenario.settle(dying, f, q); } catch (error) { expect(String(error)).toContain('the process died'); }
  vi.restoreAllMocks();
  expect(missed).toEqual([]);
  crashStore(dying);
  const store = RunStore.open(dir, { keepLive: true });
  const agent = echoAgent();
  const manager = createFixtureManager(store, root, { createRunner: agent.createRunner });
  await manager.recover();
  await vi.waitFor(() => {
    expect(questionRecords(store, q).answers).toEqual([]);
    expect(store.getRun(q.runId)!.continuationMessage).toBeUndefined();
    expect(store.getRun(q.runId)!.status).not.toBe(RUN_STATUS.queued);
    expect(store.getRun(q.runId)!.status).not.toBe(RUN_STATUS.running);
  }, { timeout: 15_000, interval: 5 });
  return { landed: landed(), store, dir, q, heard: agent.heard };
}

/** Check the project recovered from a death after each of the `writes`. The run that counts them is the last one. */
async function afterEveryWrite(scenario: Scenario, check: (stop: Recovered, write: number, writes: number) => void): Promise<void> {
  const whole = await recovered(scenario, Number.POSITIVE_INFINITY);
  for (let write = 1; write < whole.landed; write += 1) check(await recovered(scenario, write), write, whole.landed);
  check(whole, whole.landed, whole.landed);
}

const expectAfterEveryWrite = (scenario: Scenario, records: QuestionRecords) => afterEveryWrite(scenario, ({ landed, store, q }, write, writes) => {
  expect(writes).toBeGreaterThan(1);
  expect(landed).toBe(write);
  expect({ afterWrite: write, ...questionRecords(store, q) }).toEqual({ afterWrite: write, ...records });
});

const deliver = (store: RunStore, q: AskedQuestion, inputIds: string[]) =>
  store.commitOutcome(q.runId, [{ kind: 'delivered', inputIds, at: new Date().toISOString() }, { kind: 'answered', askSeq: q.askSeq }]);

/** How often `text` reached the agent as a message. A card that a crash left on the card barrier also
 *  reports its outcome when the barrier resolves (`reconcileCardBarrier`), which is not counted. */
const deliveries = (heard: readonly string[], text: string) =>
  heard.filter(message => message.replace(/ submitted by \w+: .*/g, '').includes(text)).length;

/** The kinds that a delivered message or an accepted Continue answers. A question on its card is answered there. */
const IN_TRANSCRIPT = QUESTION_KINDS.filter(kind => !onCardOnly(kind));

/** A card exit is the card, then its event. */
const CARD_EXIT_WRITES = 2;

const ANSWERED: QuestionRecords = { ask: 'closed', card: undefined, wait: WAIT_PHASE.delivered, notice: 'gone', answers: [] };
const CLOSED: QuestionRecords = { ...ANSWERED, wait: WAIT_PHASE.cancelled };
/** A saved ask with a card also has that card to settle. */
const answeredRecords = (kind: QuestionKind): QuestionRecords => ({ ...ANSWERED, card: kind === 'saved-with-card' ? 'submitted' : undefined });
const closedRecords = (kind: QuestionKind): QuestionRecords => onCardOnly(kind) ? CARD_CLOSED : { ...CLOSED, card: kind === 'saved-with-card' ? 'cleared' : undefined };
const CARD_CLOSED: QuestionRecords = { ask: 'card', card: 'cleared', wait: undefined, notice: 'gone', answers: [] };

describe('a crash inside `answered`', { timeout: 60_000 }, () => {
  it.each(IN_TRANSCRIPT.flatMap((kind): Scenario[] => [
    { name: `a message answers a ${kind} question`, kind, settle: (store, f, q) => f.settlement.answered(q.runId, q.askSeq, { answer: 'Use zod' }, () => { deliver(store, q, []); }) },
    { name: `the supervisor's queued answer reaches a ${kind} question`, kind, settle: (store, f, q) =>
      f.settlement.answered(q.runId, q.askSeq, { source: 'parent', closingInputId: q.answerId }, () => { deliver(store, q, [q.answerId]); }) },
  ]))('$name', scenario => expectAfterEveryWrite(scenario, answeredRecords(scenario.kind)));

  /** No queued answer names the question to recovery. Until the close record is saved, a settled card
   *  is all that says it was answered: recovery then converts the ask, which cancels its wait. */
  it.each(IN_TRANSCRIPT.map(kind => ({ kind })))('a message answers a $kind question that has no queued answer', async ({ kind }) => {
    const scenario: Scenario = {
      name: '', kind,
      before: (store, q) => { store.commitAgentInputs(q.runId, []); },
      settle: (store, f, q) => f.settlement.answered(q.runId, q.askSeq, { answer: 'Use zod' }, () => { deliver(store, q, []); }),
    };
    await afterEveryWrite(scenario, ({ store, q }, write) => {
      const converted = store.eventLog.readEvents(q.runId).some(event => event.type === 'human-ask-closed' && event.askSeq === q.askSeq && event.reason === 'converted');
      expect(converted).toBe(kind === 'saved-with-card' && write <= CARD_EXIT_WRITES);
      expect({ afterWrite: write, ...questionRecords(store, q) })
        .toEqual({ afterWrite: write, ...answeredRecords(kind), wait: converted ? WAIT_PHASE.cancelled : WAIT_PHASE.delivered });
    });
  });

  /** A session that opens delivers the messages saved for it, and the first one answers the question
   *  still open. Its run is running: every session opens after the `start` move. A message that is
   *  not replayed joins the opening prompt instead. */
  it.each((['saved', 'saved-with-card', 'gate'] as const).flatMap(kind => [true, false].map(replayAfterOpen => ({ kind, replayAfterOpen }))))(
    'a saved message (replayed after open: $replayAfterOpen) answers a $kind question and reaches the agent once', async ({ kind, replayAfterOpen }) => {
      const messageId = randomUUID();
      const saved = 'the saved message';
      const scenario: Scenario = {
        name: '', kind,
        before: (store, q) => {
          setRunStatus(store, q.runId, RUN_STATUS.running, { queuedMessages: [{ id: messageId, text: saved, createdAt: new Date().toISOString(), ...(replayAfterOpen ? { replayAfterOpen } : {}) }] });
          store.updateStep(q.runId, 'task', { status: STEP_STATUS.running });
        },
        settle: (store, f, q) => f.settlement.answered(q.runId, q.askSeq, { closingInputId: messageId, answer: saved }, () => {
          store.commitOutcome(q.runId, [{ kind: 'answered', askSeq: q.askSeq }, { kind: 'message-delivered', messageId }]);
        }),
      };
      await afterEveryWrite(scenario, ({ store, q, heard }, write, writes) => {
        expect(writes).toBeGreaterThan(1);
        // The last write is the delivery commit: the message is the agent's, and no recovery sends it again.
        expect({ afterWrite: write, ...questionRecords(store, q), reached: deliveries(heard, saved) })
          .toEqual({ afterWrite: write, ...answeredRecords(kind), reached: write < writes ? 1 : 0 });
      });
    });
});

describe('the opening turn of an accepted Continue ends', { timeout: 60_000 }, () => {
  /** The known exception to one settlement: the handled opening input and its answer are one commit,
   *  and no saved fact tells a later recovery that this commit closed the question. */
  it('a crash right after its commit leaves the question open, and it is asked again', async () => {
    const opening: Scenario = {
      name: '', kind: 'gate',
      before: (store, q) => { store.commitAgentInputs(q.runId, []); },
      settle: (store, f, q) => {
        store.commitOutcome(q.runId, { kind: 'answered', askSeq: q.askSeq }, { patch: { continuationMessage: undefined } });
        f.settlement.answered(q.runId, q.askSeq, { closingInputId: 'continue-1' });
      },
    };
    const { store, q } = await recovered(opening, 1);
    expect(questionRecords(store, q)).toMatchObject({ ask: 'open', notice: 'unread' });
    expect(store.getRun(q.runId)!.status).toBe(RUN_STATUS.waiting);
    const next = await recovered(opening, 2);
    expect(questionRecords(next.store, next.q)).toEqual(ANSWERED);
  });
});

describe('a crash inside `accepted`', { timeout: 60_000 }, () => {
  it.each(IN_TRANSCRIPT.map(kind => ({ kind })))('a Continue answers a $kind question', async ({ kind }) => {
    const answer = 'the Continue answer';
    const scenario: Scenario = {
      name: '', kind,
      before: (dying, asked) => {
        const id = `continue-${randomUUID()}`;
        setRunStatus(dying, asked.runId, RUN_STATUS.queued, { continuationMessage: { id, text: answer, origin: 'human', createdAt: new Date().toISOString() } });
        recordQuestionAnswerBinding(dying, asked.runId, id, asked.askSeq);
      },
      settle: (_store, f, asked) => f.settlement.accepted(asked.runId, asked.askSeq, { answer }),
    };
    // Recovery withdraws Squawk's own wait; it does not answer it.
    const wait = kind === 'fallback' ? WAIT_PHASE.cancelled : WAIT_PHASE.delivered;
    await afterEveryWrite(scenario, ({ store, q, heard }, write) => {
      expect({ afterWrite: write, ...questionRecords(store, q), reached: deliveries(heard, answer) })
        .toEqual({ afterWrite: write, ...answeredRecords(kind), wait, reached: 1 });
    });
  });
});

describe('a crash inside `closed`', { timeout: 60_000 }, () => {
  /** A failed parent keeps its workers, and recovery closes their questions. A gate is not one of
   *  them: it is never routed to the parent, and only Finish closes it. */
  const parentFailed = (store: RunStore, q: AskedQuestion) => { setRunStatus(store, q.parentId, RUN_STATUS.failed); };

  it.each(QUESTION_KINDS.filter(kind => kind !== 'gate').map((kind): Scenario => ({
    name: `the parent of a ${kind} question failed`, kind, before: parentFailed,
    settle: (_store, f, q) => { f.settlement.closed(q.runId, q.askSeq, 'parent-stopped'); },
  })))('$name', scenario => expectAfterEveryWrite(scenario, closedRecords(scenario.kind)));

  it('a fallback question is superseded', () => expectAfterEveryWrite({
    name: '', kind: 'fallback', settle: (_store, f, q) => { f.settlement.closed(q.runId, q.askSeq, 'superseded'); },
  }, CLOSED));
});

describe('a crash inside an operator Finish', { timeout: 60_000 }, () => {
  /** The crash loses the Finish itself, so the question may still stand: a second Finish closes it. */
  it.each(QUESTION_KINDS.map(kind => ({ kind })))('the next Finish settles a $kind question', async ({ kind }) => {
    const scenario: Scenario = { name: '', kind, settle: (_store, f, q) => { f.settlement.closed(q.runId, q.askSeq, 'finish'); },
      before: (store, q) => { store.commitAgentInputs(q.runId, []); } };
    await afterEveryWrite(scenario, ({ store, dir, q }, write) => {
      settlementOver(store, dir).settlement.closed(q.runId, q.askSeq, 'finish');
      const records = questionRecords(store, q);
      // Recovery makes a saved ask that is still open into a card, and Finish then clears it.
      const card = kind === 'saved' && records.card ? 'cleared' : closedRecords(kind).card;
      expect({ afterWrite: write, ...records }).toEqual({ afterWrite: write, ...closedRecords(kind), card });
    });
  });
});

describe('a crash while an answer is given on the card', { timeout: 60_000 }, () => {
  it.each((['card', 'native'] as const).map((kind): Scenario => ({
    name: `a ${kind} question`, kind,
    settle: (store, f, q) => { f.questionCards.answerQuestionCard(q.runId, store.getRun(q.runId)!.cards![0]!.id, 'mock:agent-echo use zod', 'parent'); },
  })))('$name', scenario => expectAfterEveryWrite(scenario, { ...CARD_CLOSED, card: 'submitted' }));
});
