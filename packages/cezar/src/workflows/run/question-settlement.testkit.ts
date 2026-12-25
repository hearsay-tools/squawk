import '../../built-in-wait-kinds.testkit.ts';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { vi } from 'vitest';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeHumanWait, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { spawnCapacityRefusal } from '../../runs/task-capacity.ts';
import { PROSE_HUMAN_GATE } from '../../runs/transcript-facts.ts';
import type { RunStore } from '../../runs/store.ts';
import { createActiveRun, type ActiveRun } from '../active-run.ts';
import { unused } from '../unused.testkit.ts';
import { attachBlockingCardToBarrier } from './card-barrier.ts';
import { HumanWaits } from './human-waits.ts';
import { questionAnswerInputId, recordQuestionAnswerBinding, undeliveredQuestionAnswerId } from './pending-question-answer.ts';
import { QuestionCards, type QuestionCardsHost } from './question-card-actions.ts';
import { questionCardIdForAsk, questionCardKeyForAsk } from './question-card-bridge.ts';
import { buildQuestionCard, questionCardOfAsk } from './question-cards.ts';
import { QuestionSettlement } from './question-settlement.ts';
import { refreshOver } from './unsupervised-settlement.testkit.ts';
import type { RunModuleContext } from './types.ts';
import { WaitEngine } from './wait-engine.ts';
import { formatSupervisorQuestionNotice, questionNoticeId, questionNoticeProjectionId, WORKER_FALLBACK_HEADER, WORKER_FALLBACK_QUESTION, WorkerQuestions } from './worker-questions.ts';

/** Every shape a question has: `squawk_ask`'s card, a runner's native card, an ask saved before
 *  question cards, one an older version saved with its card, a prose gate, and Squawk's own
 *  question for an idle worker. */
export const QUESTION_KINDS = ['card', 'native', 'saved', 'saved-with-card', 'gate', 'fallback'] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

const CARD_KINDS: ReadonlySet<QuestionKind> = new Set(['card', 'native']);
/** The question lives on its card only, so no answer queues to it and it has no human wait. */
export const onCardOnly = (kind: QuestionKind) => CARD_KINDS.has(kind);
const { agent: AGENT, lifecycle: LIFECYCLE } = agentInputSchema.shape.source.enum;

export interface AskedQuestion { readonly runId: string; readonly parentId: string; readonly askSeq: number; readonly noticeId: string; readonly noticeText: string; readonly answerId: string; readonly otherAnswerId: string }

/** The settlement module over a real store, with the real human waits, cards and notices. `dir` is
 *  the store's directory, `<root>/.ai/squawk`. */
export interface SettlementFixture { readonly settlement: QuestionSettlement; readonly humanWaits: HumanWaits; readonly questionCards: QuestionCards; readonly workerQuestions: WorkerQuestions; readonly waitEngine: WaitEngine; readonly active: Map<string, ActiveRun>; readonly dir: string;
  /** What a wake does when the wait engine queues it. */
  readonly wake: { queued: (runId: string) => void } }

export function settlementOver(store: RunStore, dir: string): SettlementFixture {
  const active = new Map<string, ActiveRun>();
  const wake: SettlementFixture['wake'] = { queued: () => {} };
  const context = unused<RunModuleContext>('context', { store, dataDir: dir, disposed: () => false });
  const waitEngine = new WaitEngine(context, unused<ConstructorParameters<typeof WaitEngine>[1]>('engine', { active: id => active.get(id), queueWaitWake: id => wake.queued(id) }), 40);
  const humanWaits = new HumanWaits(context, { waitEngine, routeWorkerQuestion: () => {} }, 40);
  const settlement = new QuestionSettlement(store, {
    waitEngine,
    retireQuestionNotice: (id, askSeq, options) => workerQuestions.retireQuestionNotice(id, askSeq, options),
    retireInput: (id, input) => workerQuestions.retireUnreadParentQuestion(id, input),
    withdrawQuestionWaits: (id, askSeq) => humanWaits.withdrawQuestionWaits(id, askSeq),
    refreshPendingQuestion: refreshOver(active),
  });
  const workerQuestions = new WorkerQuestions(context, unused<ConstructorParameters<typeof WorkerQuestions>[1]>('questions', { active: id => active.get(id), deleteUnreadInput: () => {}, questionSettlement: settlement }), 40);
  const questionCards = new QuestionCards(context, unused<QuestionCardsHost>('cards', { waitEngine, questionSettlement: settlement, routeWorkerQuestion: () => {}, answerNativeQuestion: () => ({ status: 'no_live_session' }) }));
  return { settlement, humanWaits, questionCards, workerQuestions, waitEngine, active, dir, wake };
}

const QUESTIONS = [{ header: 'Pick', question: 'Which parser?' }];
const questionsOf = (kind: QuestionKind, runId: string) => kind === 'fallback' ? [{ header: WORKER_FALLBACK_HEADER, question: WORKER_FALLBACK_QUESTION(runId) }] : QUESTIONS;

/** A waiting worker with one open question of `kind` and every record it can have: the
 *  supervisor's unread notice, the shown wait or card, and two answers queued to it. `baselineSha`:
 *  the commit of the worker's directory, for a test that runs the worker again. `told` false: the
 *  question has not reached its supervisor yet. */
export function askQuestion(store: RunStore, f: SettlementFixture, kind: QuestionKind, { baselineSha = '0'.repeat(40), told = true } = {}): AskedQuestion {
  const parentId = store.createRun({ title: 'Supervisor', workflow: 'quick-task', task: 'mock:hold', runner: 'claude', steps: [TASK_STEP] }).id;
  setRunStatus(store, parentId, RUN_STATUS.waiting, { delegation: { role: 'root', permissions: ['spawn', 'steer'], receipts: [] } });
  const runId = waitingWorker(store, parentId, dirname(dirname(f.dir)), baselineSha);
  f.active.set(runId, createActiveRun({ cwd: '/', pendingHumanAsk: true, autonomous: false }));
  const askSeq = openQuestion(store, f, runId, kind);
  const noticeId = questionNoticeId(runId, askSeq);
  const noticeText = formatSupervisorQuestionNotice(runId, askSeq, { questions: questionsOf(kind, runId) });
  if (told) {
    store.commitAgentInputs(parentId, [{ id: noticeId, source: LIFECYCLE, parentRunId: parentId, text: noticeText, createdAt: now() }]);
    store.eventLog.appendEvent(runId, { type: 'supervisor-question-notified', projectionId: questionNoticeProjectionId(askSeq), askSeq, supervisorRunId: parentId, noticeId });
  }
  const question = { runId, parentId, askSeq, noticeId, noticeText, answerId: questionAnswerInputId(runId, askSeq), otherAnswerId: undeliveredQuestionAnswerId(runId, askSeq) };
  if (!onCardOnly(kind)) queueAnswers(store, question);
  return question;
}

const now = () => new Date().toISOString();

const TASK_STEP = { id: 'task', name: 'Task', kind: STEP_KIND.agent };

/** A worker in its parent's directory whose turn ended and whose session closed. */
function waitingWorker(store: RunStore, parentId: string, path: string, baselineSha: string): string {
  const ownerRunId = randomUUID();
  const worker = store.createOwnedRun({ title: 'Asker', workflow: 'quick-task', task: 'mock:agent-echo done', runner: 'claude', steps: [TASK_STEP] }, parentId, randomUUID(), {
    role: 'worker', permissions: [], parentRunId: parentId, workspace: { kind: 'shared', ownerRunId, hostRunId: parentId, resourceId: randomUUID(), path, baselineSha },
  }, 'a'.repeat(64), spawnCapacityRefusal);
  setRunStatus(store, worker.id, RUN_STATUS.waiting, { currentStepId: 'task' });
  store.updateStep(worker.id, 'task', { status: STEP_STATUS.waiting, iterations: 1, sessionId: 'asker-session' });
  return worker.id;
}

/** Opens one question of `kind` on `runId`, with its wait or card. Returns its `askSeq`. */
export function openQuestion(store: RunStore, f: SettlementFixture, runId: string, kind: QuestionKind): number {
  const state = f.active.get(runId)!;
  if (kind === 'card') {
    const { cardId } = f.questionCards.openAskCard(runId, { context: 'Two parsers fit.', questions: QUESTIONS }, state);
    return askSeqOfCard(store, runId, cardId);
  }
  if (kind === 'native') return askSeqOfCard(store, runId, f.questionCards.openNativeAskCard(runId, state, { requestId: randomUUID(), questions: QUESTIONS })!.id);
  if (kind === 'gate') {
    const askSeq = store.eventLog.appendEvent(runId, { type: 'note', code: PROSE_HUMAN_GATE, message: 'waiting for a human response' }).seq;
    store.commitWait(runId, makeHumanWait({ id: randomUUID(), askSeq }));
    return askSeq;
  }
  const questions = questionsOf(kind, runId);
  const requestId = randomUUID();
  const askSeq = store.eventLog.appendEvent(runId, { type: 'ask.requested', requestId, questions }).seq;
  store.commitWait(runId, makeHumanWait({ id: randomUUID(), askSeq, questions, ...(kind === 'fallback' ? { source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'] } : {}) }));
  if (kind === 'saved-with-card') {
    const id = questionCardIdForAsk(runId, askSeq);
    const attached = attachBlockingCardToBarrier(store, f.waitEngine, runId, state, id);
    if (!attached.ok) throw new Error(attached.message);
    store.updateRun(runId, { cards: [buildQuestionCard({ id, key: questionCardKeyForAsk(askSeq), runId, questions, askSeq, askRequestId: requestId, waitId: attached.waitId, now: now() })] });
  }
  return askSeq;
}

function askSeqOfCard(store: RunStore, runId: string, cardId: string): number {
  return store.getRun(runId)!.cards!.find(card => card.id === cardId)!.payload.askSeq as number;
}

/** The supervisor's answer and Squawk's own: only one of them can be the one that answers. */
function queueAnswers(store: RunStore, q: AskedQuestion): void {
  recordQuestionAnswerBinding(store, q.runId, q.answerId, q.askSeq);
  recordQuestionAnswerBinding(store, q.runId, q.otherAnswerId, q.askSeq);
  const inputs: AgentInput[] = [
    { id: q.answerId, source: AGENT, parentRunId: q.parentId, text: 'mock:agent-echo use zod', createdAt: now() },
    { id: q.otherAnswerId, source: LIFECYCLE, purpose: 'undelivered-question', parentRunId: q.runId, text: 'not delivered', createdAt: now() },
  ];
  store.commitAgentInputs(q.runId, inputs);
}

export interface QuestionRecords {
  /** The ask in the transcript, `card` when the card is its only record. */
  ask: 'open' | 'closed' | 'card';
  card: string | undefined;
  wait: string | undefined;
  notice: 'unread' | 'gone';
  answers: string[];
}

/** The five records of `q` as the store holds them now. */
export function questionRecords(store: RunStore, q: AskedQuestion): QuestionRecords {
  const run = store.getRun(q.runId)!;
  const facts = store.transcriptFacts.transcriptFacts(q.runId);
  const events = store.eventLog.readEvents(q.runId);
  const cardOnly = typeof events.find(event => event.seq === q.askSeq)?.cardId === 'string';
  const wait = [...(run.waits ?? []), ...(run.lastWaits ?? [])].find(entry => 'askSeq' in entry && entry.askSeq === q.askSeq);
  const owed = run.agentInputs?.filter(input => !input.deliveredAt).map(input => input.id) ?? [];
  return {
    ask: cardOnly ? 'card' : facts.pendingGateSeq === q.askSeq ? 'open' : 'closed',
    card: questionCardOfAsk(run, q.askSeq)?.phase,
    wait: wait?.phase,
    notice: store.getRun(q.parentId)?.agentInputs?.some(input => input.id === q.noticeId && !input.deliveredAt) ? 'unread' : 'gone',
    answers: [...(owed.includes(q.answerId) ? ['answer'] : []), ...(owed.includes(q.otherAnswerId) ? ['other'] : [])],
  };
}

/**
 * The process dies right after durable write number `writes`: each write is saved at once, and every
 * later one throws. `landed` says how many writes landed, so a caller can walk each of them.
 *
 * `missed` names the saves that have no stop of their own: one outside every counted write, and a
 * second one inside a counted write. A record reaches disk only through `persistence.commitIndex`
 * and `persistence.scheduleSave` (the next save takes the change with it), and an event only
 * through `appendEvent`. A caller asserts that no save is missed.
 */
export function dieAfterWrites(store: RunStore, writes: number): { landed: () => number; names: string[]; missed: string[] } {
  const names: string[] = [];
  const missed: string[] = [];
  let depth = 0;
  let commits = 0;
  const wrap = <A extends unknown[], R>(name: string, write: (...args: A) => R) => (...args: A): R => {
    if (depth === 0 && names.length >= writes) throw new Error('the process died after its previous write');
    if (depth > 0) missed.push(`${name} inside ${names.length + 1}`);
    else commits = 0;
    depth += 1;
    try { return write(...args); }
    finally {
      if (depth === 1) { names.push(name); store.persistence.flush(); }
      depth -= 1;
    }
  };
  const watch = <A extends unknown[], R>(name: string, save: (...args: A) => R) => (...args: A): R => {
    if (depth === 0) missed.push(name);
    else if (name === 'commitIndex' && (commits += 1) > 1) missed.push(`${name} again inside ${names.length + 1}`);
    return save(...args);
  };
  const append = store.eventLog.appendEvent.bind(store.eventLog);
  const commitOutcome = store.commitOutcome.bind(store);
  const commitAgentInputs = store.commitAgentInputs.bind(store);
  const commitWait = store.commitWait.bind(store);
  const updateRun = store.updateRun.bind(store);
  const commitIndex = store.persistence.commitIndex.bind(store.persistence);
  const scheduleSave = store.persistence.scheduleSave.bind(store.persistence);
  vi.spyOn(store.eventLog, 'appendEvent').mockImplementation(wrap('event', append));
  vi.spyOn(store, 'commitOutcome').mockImplementation(wrap('outcome', commitOutcome));
  vi.spyOn(store, 'commitAgentInputs').mockImplementation(wrap('inputs', commitAgentInputs));
  vi.spyOn(store, 'commitWait').mockImplementation(wrap('wait', commitWait));
  vi.spyOn(store, 'updateRun').mockImplementation(wrap('row', updateRun));
  vi.spyOn(store.persistence, 'commitIndex').mockImplementation(watch('commitIndex', commitIndex));
  vi.spyOn(store.persistence, 'scheduleSave').mockImplementation(watch('scheduleSave', scheduleSave));
  return { landed: () => names.length, names, missed };
}
