import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isOpenCardPhase } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { crashStore, setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { echoAgent } from './echo-agent.testkit.ts';
import { createFixtureManager, waitForProduct } from './fixture-claude.testkit.ts';
import { afterEveryWrite, closedRecords, crashProject, type Recovered, type Scenario } from './question-settlement-crash.testkit.ts';
import type { WorkflowDef } from './types.ts';
import { onCardOnly, openQuestion, QUESTION_KINDS, questionRecords, settlementOver, type QuestionKind } from './run/question-settlement.testkit.ts';
import type { QuestionEndReason } from './run/question-settlement.ts';

sealTestRunners();

/** A crash while a question closes unanswered: each reason, on each kind of question that a production caller closes for it. */
beforeEach(() => { process.env.HSQ_DRY_RUN = '1'; });
afterEach(() => { vi.restoreAllMocks(); });

type Before = NonNullable<Scenario['before']>;
const noAnswers: Before = (store, q) => { store.commitAgentInputs(q.runId, []); };

/** What the store holds when the question closes. The supervisor and the worker wait unless the state says otherwise. */
const STATES = {
  'live supervisor': noAnswers,
  'live supervisor, answers queued': () => {},
  'question not told': noAnswers,
  'running worker': (store, q) => { noAnswers(store, q); setRunStatus(store, q.runId, RUN_STATUS.running); store.updateStep(q.runId, 'task', { status: STEP_STATUS.running }); },
  'answer being submitted': (store, q) => { store.updateRun(q.runId, { cards: store.getRun(q.runId)!.cards!.map(card => ({ ...card, phase: 'submitting' as const })) }); },
  'ended worker': (store, q) => { noAnswers(store, q); setRunStatus(store, q.runId, RUN_STATUS.failed); },
  'failed supervisor': (store, q) => { noAnswers(store, q); setRunStatus(store, q.parentId, RUN_STATUS.failed); },
  'failed supervisor, answers queued': (store, q) => { setRunStatus(store, q.parentId, RUN_STATUS.failed); },
  'done supervisor': (store, q) => { noAnswers(store, q); setRunStatus(store, q.parentId, RUN_STATUS.done); },
} satisfies Record<string, Before>;
type State = keyof typeof STATES;

/** What recovery made of one stop. A question that is open again must reach its supervisor: recovery tells it only once. */
type Outcome = 'closed' | 'closed, notice unread' | 'open, supervisor told' | 'open, supervisor not told';

function outcome({ store, q, heard }: Recovered, kind: QuestionKind): Outcome {
  const records = questionRecords(store, q);
  if (records.ask === 'open' || records.card === 'open' || records.card === 'submitting') {
    return records.notice === 'unread' || heard.some(text => text.includes(q.noticeText)) ? 'open, supervisor told' : 'open, supervisor not told';
  }
  expect({ ...records, notice: 'gone' }).toEqual(closedRecords(kind));
  return records.notice === 'unread' ? 'closed, notice unread' : 'closed';
}

const ON_CARD = ['card', 'native', 'saved-with-card'] as const;
/** A gate is never routed to the supervisor, and only Finish closes it. */
const ROUTED = QUESTION_KINDS.filter(kind => kind !== 'gate');

const CALLS: readonly { reason: QuestionEndReason; kinds: readonly QuestionKind[]; states: readonly State[] }[] = [
  { reason: 'finish', kinds: QUESTION_KINDS, states: ['live supervisor', 'failed supervisor'] },
  { reason: 'step-timeout', kinds: ON_CARD, states: ['live supervisor', 'failed supervisor'] },
  { reason: 'withdrawn', kinds: ON_CARD, states: ['live supervisor', 'failed supervisor'] },
  { reason: 'replaced', kinds: ['native'], states: ['live supervisor', 'failed supervisor', 'answer being submitted'] },
  { reason: 'worker-stopped', kinds: ROUTED, states: ['ended worker'] },
  { reason: 'parent-stopped', kinds: ROUTED, states: ['failed supervisor', 'failed supervisor, answers queued', 'done supervisor'] },
  { reason: 'undeliverable', kinds: ROUTED, states: ['question not told'] },
  { reason: 'superseded', kinds: ['fallback'], states: ['live supervisor, answers queued', 'running worker'] },
];

type Call = `${QuestionEndReason}, ${QuestionKind}, ${State}`;
const TOLD = 'open, supervisor told', NOT_TOLD = 'open, supervisor not told', UNREAD = 'closed, notice unread';

/** Every other stop ends closed. `after`: the writes that the stop comes after. */
const EXCEPTIONS: Partial<Record<Call, { is: Outcome; after: number[] }>> = {
  // The question stands, and its supervisor still has the notice or gets it now.
  'finish, saved-with-card, live supervisor': { is: TOLD, after: [1] },
  'step-timeout, saved-with-card, live supervisor': { is: TOLD, after: [1] },
  'undeliverable, card, question not told': { is: TOLD, after: [1] },
  'undeliverable, native, question not told': { is: TOLD, after: [1] },
  'undeliverable, saved, question not told': { is: TOLD, after: [1, 2] },
  'undeliverable, saved-with-card, question not told': { is: TOLD, after: [1, 2] },
  // A gate has no supervisor to tell.
  'finish, gate, live supervisor': { is: NOT_TOLD, after: [1, 2] },
  'finish, gate, failed supervisor': { is: NOT_TOLD, after: [1, 2] },
  // Known gap: the question stands without its notice.
  'finish, saved, live supervisor': { is: NOT_TOLD, after: [1, 2] },
  'superseded, fallback, running worker': { is: NOT_TOLD, after: [1, 2] },
  // Known gap: the notice of a closed card stays on a supervisor that has ended.
  'finish, card, failed supervisor': { is: UNREAD, after: [4] },
  'finish, native, failed supervisor': { is: UNREAD, after: [4] },
  'finish, saved-with-card, failed supervisor': { is: UNREAD, after: [5] },
  'step-timeout, card, failed supervisor': { is: UNREAD, after: [4] },
  'step-timeout, native, failed supervisor': { is: UNREAD, after: [4] },
  'step-timeout, saved-with-card, failed supervisor': { is: UNREAD, after: [5] },
  'withdrawn, card, failed supervisor': { is: UNREAD, after: [3] },
  'withdrawn, native, failed supervisor': { is: UNREAD, after: [3] },
  'replaced, native, failed supervisor': { is: UNREAD, after: [4] },
  'parent-stopped, card, failed supervisor': { is: UNREAD, after: [4] },
  'parent-stopped, native, failed supervisor': { is: UNREAD, after: [4] },
  'parent-stopped, saved-with-card, failed supervisor': { is: UNREAD, after: [5] },
  'parent-stopped, card, failed supervisor, answers queued': { is: UNREAD, after: [4] },
  'parent-stopped, native, failed supervisor, answers queued': { is: UNREAD, after: [4] },
  'parent-stopped, saved-with-card, failed supervisor, answers queued': { is: UNREAD, after: [9] },
  'parent-stopped, card, done supervisor': { is: UNREAD, after: [1, 2, 3, 4] },
  'parent-stopped, native, done supervisor': { is: UNREAD, after: [1, 2, 3, 4] },
  'parent-stopped, saved-with-card, done supervisor': { is: UNREAD, after: [4, 5] },
};

describe('a crash inside `closed`', { timeout: 60_000 }, () => {
  it.each(CALLS.flatMap(({ reason, kinds, states }) => kinds.flatMap(kind => states.map(state => ({ reason, kind, state })))))('$reason, $kind, $state', async ({ reason, kind, state }) => {
    const outcomes: Outcome[] = [];
    await afterEveryWrite({
      name: '', kind, told: state !== 'question not told', before: STATES[state],
      settle: (_store, f, q) => { f.settlement.closed(q.runId, q.askSeq, reason, reason === 'undeliverable' ? 'the supervisor inbox is full' : undefined); },
    }, stop => { outcomes.push(outcome(stop, kind)); });
    const { is = 'closed', after = [] } = EXCEPTIONS[`${reason}, ${kind}, ${state}`] ?? {};
    expect(outcomes).toEqual(outcomes.map((_, stop) => after.includes(stop + 1) ? is : 'closed'));
  });
});

describe('a crash inside an operator Finish', { timeout: 60_000 }, () => {
  /** The crash loses the Finish itself, so the question may still stand: a second Finish closes it. */
  it.each(QUESTION_KINDS.map(kind => ({ kind })))('the next Finish settles a $kind question', async ({ kind }) => {
    await afterEveryWrite({ name: '', kind, before: noAnswers, settle: (_store, f, q) => { f.settlement.closed(q.runId, q.askSeq, 'finish'); } }, ({ store, dir, q }, write) => {
      settlementOver(store, dir).settlement.closed(q.runId, q.askSeq, 'finish');
      const records = questionRecords(store, q);
      // Recovery makes a saved ask that is still open into a card, and Finish then clears it.
      const card = kind === 'saved' && records.card ? 'cleared' : closedRecords(kind).card;
      expect({ afterWrite: write, ...records }).toEqual({ afterWrite: write, ...closedRecords(kind), card });
    });
  });
});

const ONE_STEP: WorkflowDef = { name: 'one-step', source: 'built-in', steps: [{ id: 'task', name: 'Task', prompt: '{{task}}' }] };

describe('an operator Finish while the store refuses to cancel the wait', { timeout: 60_000 }, () => {
  /** Finish on a task whose question of `kind` is open, while the store refuses `refusals` cancellations. */
  async function finished(live: boolean, refusals: number, kind: QuestionKind = 'gate') {
    const { root, dir } = crashProject();
    const open = () => { const store = RunStore.open(dir, { keepLive: true }); return { store, manager: createFixtureManager(store, root, { createRunner: echoAgent().createRunner }) }; };
    let { store, manager } = open();
    const { id } = manager.startRun(ONE_STEP, { task: 'ask', worktree: false });
    await waitForProduct(manager, store, () => store.getRun(id)!.status === RUN_STATUS.waiting);
    const askSeq = openQuestion(store, settlementOver(store, dir), id, kind);
    const reopen = async () => { store.persistence.flush(); crashStore(store); ({ store, manager } = open()); await manager.recover(); };
    if (!live) await reopen();
    expect(manager.isActive(id)).toBe(live);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const commit = store.commitOutcome.bind(store);
    let refused = 0;
    vi.spyOn(store, 'commitOutcome').mockImplementation((run, outcomes, ...rest) => {
      if ([outcomes].flat().some(entry => entry.kind === 'cancelled') && refused < refusals) { refused += 1; throw new Error('disk full'); }
      return commit(run, outcomes, ...rest);
    });
    expect(manager.finish(id)).toBe(true);
    expect(refused).toBe(refusals);
    await waitForProduct(manager, store, () => !manager.isActive(id));
    const seen = () => { const run = store.getRun(id)!; return { status: run.status,
      closed: store.eventLog.readEvents(id).filter(event => event.type === 'human-ask-closed' && event.askSeq === askSeq).map(event => event.reason),
      waits: [...(run.waits ?? []), ...(run.lastWaits ?? [])].filter(wait => 'askSeq' in wait && wait.askSeq === askSeq).map(wait => wait.phase) }; };
    const openQuestions = () => ({ ask: store.transcriptFacts.transcriptFacts(id).pendingGateSeq, cards: (store.getRun(id)!.cards ?? []).filter(card => isOpenCardPhase(card.phase)).length });
    vi.restoreAllMocks();
    const finishAgain = async () => {
      expect(manager.finish(id)).toBe(true);
      await waitForProduct(manager, store, () => store.getRun(id)!.status === RUN_STATUS.done);
    };
    return { seen, openQuestions, reopen, finishAgain };
  }

  it('a live session: the ask closes, and the task rests on the wait until the next Finish', async () => {
    const { seen, finishAgain } = await finished(true, 2);
    expect(seen()).toEqual({ status: RUN_STATUS.waiting, closed: ['finish'], waits: [WAIT_PHASE.open] });
    await finishAgain();
    expect(seen()).toEqual({ status: RUN_STATUS.done, closed: ['finish'], waits: [WAIT_PHASE.cancelled] });
  });

  /** Squawk's own wait ends with its session, so a fallback question leaves the task done before the restart. */
  it.each(QUESTION_KINDS.filter(kind => !onCardOnly(kind)).map(kind => ({ kind })))('a live session, then a restart: the wait of a $kind question ends as cancelled, and the question stays closed', async ({ kind }) => {
    const { seen, openQuestions, reopen } = await finished(true, 2, kind);
    const status = kind === 'fallback' ? RUN_STATUS.done : RUN_STATUS.waiting;
    expect(seen()).toEqual({ status, closed: ['finish'], waits: [kind === 'fallback' ? WAIT_PHASE.cancelled : WAIT_PHASE.open] });
    await reopen();
    expect(seen()).toEqual({ status, closed: ['finish'], waits: [WAIT_PHASE.cancelled] });
    expect(openQuestions()).toEqual({ ask: undefined, cards: 0 });
  });

  it('no session: the task is done, and recovery cancels the wait that stays', async () => {
    const { seen, reopen } = await finished(false, 2);
    expect(seen()).toEqual({ status: RUN_STATUS.done, closed: ['finish'], waits: [WAIT_PHASE.open] });
    await reopen();
    expect(seen()).toEqual({ status: RUN_STATUS.done, closed: ['finish'], waits: [WAIT_PHASE.cancelled] });
  });
});
