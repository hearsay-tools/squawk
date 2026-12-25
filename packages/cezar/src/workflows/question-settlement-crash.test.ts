import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { copyGitTemplate } from '../git-fixture.testkit.ts';
import { crashStore, setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { createFixtureManager, drainFixtureManagers } from './fixture-claude.testkit.ts';
import { recordQuestionAnswerBinding } from './run/pending-question-answer.ts';
import { askQuestion, dieAfterWrites, onCardOnly, QUESTION_KINDS, questionRecords, settlementOver, type AskedQuestion, type QuestionKind, type QuestionRecords, type SettlementFixture } from './run/question-settlement.testkit.ts';

sealTestRunners();

/**
 * The process dies after each durable write of a settlement, and the project opens again
 * (hearsay-tools/squawk#5876): the real recovery completes the records from every such point. A
 * write is a transcript event, an outcome commit, an input queue commit or a row update.
 */
const roots: string[] = [];
beforeEach(() => { process.env.HSQ_DRY_RUN = '1'; });
afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.HSQ_MOCK_STDIN_FILE;
  for (const dir of roots.splice(0)) { await drainFixtureManagers(dir); rmSync(dir, { recursive: true, force: true }); }
});

interface Scenario {
  readonly name: string;
  readonly kind: QuestionKind;
  /** What the store holds before the verb, beside the question. */
  readonly before?: (store: RunStore, q: AskedQuestion) => void;
  readonly settle: (store: RunStore, f: SettlementFixture, q: AskedQuestion) => void;
}

/** Settle, die after `writes` writes, open the project again and recover. */
async function recovered(scenario: Scenario, writes: number): Promise<{ landed: number; store: RunStore; dir: string; q: AskedQuestion; prompts: () => string[] }> {
  const root = mkdtempSync(join(tmpdir(), 'cez-settlement-crash-'));
  roots.push(root);
  const headSha = copyGitTemplate(root);
  const stdin = join(root, '.ai/agent-stdin.jsonl');
  process.env.HSQ_MOCK_STDIN_FILE = stdin;
  const dir = join(root, '.ai/squawk');
  const dying = RunStore.open(dir, { keepLive: true });
  const f = settlementOver(dying, dir);
  const q = askQuestion(dying, f, scenario.kind, headSha);
  scenario.before?.(dying, q);
  dying.persistence.flush();
  const { landed } = dieAfterWrites(dying, writes);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  try { scenario.settle(dying, f, q); } catch (error) { expect(String(error)).toContain('the process died'); }
  vi.restoreAllMocks();
  crashStore(dying);
  const store = RunStore.open(dir, { keepLive: true });
  const manager = createFixtureManager(store, root);
  await manager.recover();
  await vi.waitFor(() => {
    expect(questionRecords(store, q).answers).toEqual([]);
    expect(store.getRun(q.runId)!.continuationMessage).toBeUndefined();
    expect(store.getRun(q.runId)!.status).not.toBe(RUN_STATUS.queued);
    expect(store.getRun(q.runId)!.status).not.toBe(RUN_STATUS.running);
  }, { timeout: 15_000 });
  const prompts = () => existsSync(stdin) ? readFileSync(stdin, 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { userText: string }).userText) : [];
  return { landed: landed(), store, dir, q, prompts };
}

/** The records after recovery from a death at every write, the last one included. */
async function expectAfterEveryWrite(scenario: Scenario, records: QuestionRecords): Promise<void> {
  const whole = await recovered(scenario, Number.POSITIVE_INFINITY);
  expect({ afterWrite: whole.landed, ...questionRecords(whole.store, whole.q) }).toEqual({ afterWrite: whole.landed, ...records });
  expect(whole.landed).toBeGreaterThan(1);
  for (let write = 1; write < whole.landed; write += 1) {
    const { store, q } = await recovered(scenario, write);
    expect({ afterWrite: write, ...questionRecords(store, q) }).toEqual({ afterWrite: write, ...records });
  }
}

const deliver = (store: RunStore, q: AskedQuestion, inputIds: string[]) =>
  store.commitOutcome(q.runId, [{ kind: 'delivered', inputIds, at: new Date().toISOString() }, { kind: 'answered', askSeq: q.askSeq }]);

/** How often `text` reached the agent as a message. A card that a crash left on the card barrier also
 *  reports its outcome when the barrier resolves (`reconcileCardBarrier`), which is not counted. */
const deliveries = (prompts: string[], text: string) => prompts.filter(prompt => prompt.replace(/ submitted by \w+: .*/g, '').includes(text)).length;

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
    const { landed } = await recovered(scenario, Number.POSITIVE_INFINITY);
    for (let write = 1; write <= landed; write += 1) {
      const { store, q } = await recovered(scenario, write);
      const converted = store.eventLog.readEvents(q.runId).some(event => event.type === 'human-ask-closed' && event.askSeq === q.askSeq && event.reason === 'converted');
      expect(converted).toBe(kind === 'saved-with-card' && write <= CARD_EXIT_WRITES);
      expect({ afterWrite: write, ...questionRecords(store, q) })
        .toEqual({ afterWrite: write, ...answeredRecords(kind), wait: converted ? WAIT_PHASE.cancelled : WAIT_PHASE.delivered });
    }
  });

  /** A session that opens delivers the messages saved for it, and the first one answers the question
   *  still open. Its run is running: every session opens after the `start` move. A message that is
   *  not replayed joins the opening prompt instead. */
  it.each((['saved', 'saved-with-card', 'gate'] as const).flatMap(kind => [true, false].map(replayAfterOpen => ({ kind, replayAfterOpen }))))(
    'a saved message (replayed after open: $replayAfterOpen) answers a $kind question and reaches the agent once', async ({ kind, replayAfterOpen }) => {
      const messageId = randomUUID();
      const text = `mock:agent-echo saved message ${messageId}`;
      const scenario: Scenario = {
        name: '', kind,
        before: (store, q) => {
          setRunStatus(store, q.runId, RUN_STATUS.running, { queuedMessages: [{ id: messageId, text, createdAt: new Date().toISOString(), ...(replayAfterOpen ? { replayAfterOpen } : {}) }] });
          store.updateStep(q.runId, 'task', { status: STEP_STATUS.running });
        },
        settle: (store, f, q) => f.settlement.answered(q.runId, q.askSeq, { closingInputId: messageId, answer: text }, () => {
          store.commitOutcome(q.runId, [{ kind: 'answered', askSeq: q.askSeq }, { kind: 'message-delivered', messageId }]);
        }),
      };
      const whole = await recovered(scenario, Number.POSITIVE_INFINITY);
      expect(whole.landed).toBeGreaterThan(1);
      for (let write = 1; write <= whole.landed; write += 1) {
        const { store, q, prompts } = await recovered(scenario, write);
        expect({ afterWrite: write, ...questionRecords(store, q), reached: deliveries(prompts(), messageId) })
          .toEqual({ afterWrite: write, ...answeredRecords(kind), reached: write < whole.landed ? 1 : 0 });
      }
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
    const scenario: Scenario = {
      name: '', kind,
      before: (dying, asked) => {
        const id = `continue-${randomUUID()}`;
        setRunStatus(dying, asked.runId, RUN_STATUS.queued, { continuationMessage: { id, text: 'mock:agent-echo the Continue answer', origin: 'human', createdAt: new Date().toISOString() } });
        recordQuestionAnswerBinding(dying, asked.runId, id, asked.askSeq);
      },
      settle: (_store, f, asked) => f.settlement.accepted(asked.runId, asked.askSeq, { answer: 'the Continue answer' }),
    };
    const { landed } = await recovered(scenario, Number.POSITIVE_INFINITY);
    // Recovery withdraws Squawk's own wait; it does not answer it.
    const wait = kind === 'fallback' ? WAIT_PHASE.cancelled : WAIT_PHASE.delivered;
    for (let write = 1; write <= landed; write += 1) {
      const { store, q, prompts } = await recovered(scenario, write);
      expect({ afterWrite: write, ...questionRecords(store, q), reached: deliveries(prompts(), 'the Continue answer') })
        .toEqual({ afterWrite: write, ...answeredRecords(kind), wait, reached: 1 });
    }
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
    const { landed } = await recovered(scenario, Number.POSITIVE_INFINITY);
    for (let write = 1; write <= landed; write += 1) {
      const { store, dir, q } = await recovered(scenario, write);
      settlementOver(store, dir).settlement.closed(q.runId, q.askSeq, 'finish');
      const records = questionRecords(store, q);
      // Recovery makes a saved ask that is still open into a card, and Finish then clears it.
      const card = kind === 'saved' && records.card ? 'cleared' : closedRecords(kind).card;
      expect({ afterWrite: write, ...records }).toEqual({ afterWrite: write, ...closedRecords(kind), card });
    }
  });
});

describe('a crash while an answer is given on the card', { timeout: 60_000 }, () => {
  it.each((['card', 'native'] as const).map((kind): Scenario => ({
    name: `a ${kind} question`, kind,
    settle: (store, f, q) => { f.questionCards.answerQuestionCard(q.runId, store.getRun(q.runId)!.cards![0]!.id, 'mock:agent-echo use zod', 'parent'); },
  })))('$name', scenario => expectAfterEveryWrite(scenario, { ...CARD_CLOSED, card: 'submitted' }));
});
