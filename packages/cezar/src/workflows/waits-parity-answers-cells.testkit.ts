import '../built-in-wait-kinds.testkit.ts';
import { waitPartDescribers, sessionOf, runnerBoundary, prompted, nativeWire, ASK_CONTEXT, questions, humanOpen, gated, settled, inputsFor, fireTimer, parkedOnQuestion, openQuestionCards, answerQuestion, askSeqOf, cardBarrier } from './waits-parity-fixture.testkit.ts';
import { MAX_AUTO_CONTINUES } from './run.ts';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it as registerTest, vi } from 'vitest';
import { WAIT_PHASE, WAIT_KIND, WAIT_VIA, WAIT_SOURCE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { RunRecord } from '@open-mercato/cezar-contract';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { AgentSession } from '../core/agent-runner.ts';
import { until, manager, store, root, terminal, toolGenerationOf } from './worker-wait-core.testkit.ts';
import { HARNESS_ADAPTERS } from '../core/harness-parity-core.testkit.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { blockRunWrites } from '../runs/run-store.testkit.ts';
import { recordCommits } from '../runs/outcome-crash.testkit.ts';
import { ciNativeSteers, toolCall } from './waits-parity.testkit.ts';

// The answers part of the wait parity cells (`WAIT_PARITY_PARTS` in `waits-parity-catalog.testkit.ts`).
// A wait parity file imports this module first, so it loads no other part's cells (hearsay-tools/cezarion#3242).
export const { describeWaitParity } = waitPartDescribers('answers', answersCells);

/** A session starts while a human message is deferred: buffer it at the runner boundary, then let
 *  normal session setup flush it synchronously. hearsay-tools/squawk#5226: no scheduler
 *  continuation starts beside an open question card or Squawk's human wait, so the session that
 *  starts is the wake of the question card `open` answers. */
async function deferredMessageAtStartup(id: string, text: string, spent: number, beforeFlush: () => void, open: () => void) {
  sessionOf(id).end();
  await until(() => !manager.isActive(id));
  let message!: NonNullable<RunRecord['queuedMessages']>[number];
  let opened!: () => void;
  const flushed = new Promise<void>(resolve => { opened = resolve; });
  runnerBoundary.beforeReturn = runId => {
    if (runId !== id) return;
    runnerBoundary.beforeReturn = undefined;
    expect(manager.deferMessage(id, [{ type: 'text', text }])).toBe(true);
    message = structuredClone(store.getRun(id)!.queuedMessages!.at(-1)!);
    store.updateRun(id, { automaticWakes: spent, waitDeliveryFailures: 2 });
    beforeFlush();
    // Session setup flushes before this promise's continuation gets the next microtask.
    opened();
  };
  open();
  await flushed;
  return message;
}

/** The answer to the parked question card by its askSeq: its barrier wake starts the next session. */
const answerOpens = (id: string, card: SupervisorCard) => () => {
  expect(answerQuestion(id, card, 'Choice: Parser')).toMatchObject({ ok: true, askSeq: askSeqOf(card) });
};

/** The deferred message `messageId` is still queued in `row`. */
const queuedIn = (row: RunRecord, messageId: string) => !!row.queuedMessages?.some(entry => entry.id === messageId);

/** hearsay-tools/squawk#5226: a squawk_ask question is a card, which no message answers. The human
 *  wait a human message answers is Squawk's own: the no-wait wait of a second turn end with no wait.
 *  The run parks on it, its one human wait. */
async function parkedOnSquawkWait(runner: string) {
  nativeWire(runner);
  const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner });
  await until(() => gated(run.id));
  const [human, ...more] = humanOpen(run.id);
  expect(more).toEqual([]);
  expect(human).toMatchObject({ via: WAIT_VIA['no-wait'], source: WAIT_SOURCE.cezar, phase: WAIT_PHASE.open });
  return { run, human: human! };
}

/** A squawk_ask question parked on its open card. */
async function parkedOnQuestionCard(runner: string) {
  nativeWire(runner);
  const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: toolCall('squawk_ask', { context: ASK_CONTEXT, questions }), runner });
  await until(() => parkedOnQuestion(run.id));
  const [card, ...more] = openQuestionCards(run.id);
  expect(more).toEqual([]);
  expect(humanOpen(run.id)).toEqual([]);
  return { run, card: card! };
}

const U7Q_ANSWER = 'carry on u7q';

export function answersCells(runners: string[], it: typeof registerTest = registerTest): void {
  for (const runner of runners) {
    const receivedAnswer = (text: string) => [...prompted(runner, text),
      ...ciNativeSteers(runner, root).filter(prompt => prompt.includes(text))];
    it(`${runner} U7q a human message deferred while an answered question card's wake starts its session removes its queue entry in its delivery commit`, async () => {
      const { run, card } = await parkedOnQuestionCard(runner);
      const barrier = cardBarrier(run.id)!;
      let commits!: ReturnType<typeof recordCommits>;
      const message = await deferredMessageAtStartup(run.id, U7Q_ANSWER, MAX_AUTO_CONTINUES, () => {
        commits = recordCommits(join(root, '.ai/cezar'));
      }, answerOpens(run.id, card));
      commits.stop();
      commits.expectEveryCommit(run.id, row => queuedIn(row, message.id) || (row.automaticWakes === 0 && row.waitDeliveryFailures === undefined),
        'a deferred human message and its reset wake budget');
      expect(commits.rows(run.id).some(row => !!row && !queuedIn(row, message.id))).toBe(true);
      await until(() => settled(run.id, barrier.id)?.phase === WAIT_PHASE.delivered);
      expect(store.getRun(run.id)?.queuedMessages ?? []).toEqual([]);
      await until(() => receivedAnswer(message.text).length > 0);
      expect(receivedAnswer(message.text)).toHaveLength(1);
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? '') && !manager.isActive(run.id));
      // A later session must receive no second submission from the old deferred buffer.
      const replayed: Array<Parameters<AgentSession['sendMessage']>[0]> = [];
      let opened!: () => void;
      const nextSession = new Promise<void>(resolve => { opened = resolve; });
      runnerBoundary.beforeReturn = id => {
        if (id !== run.id) return;
        runnerBoundary.beforeReturn = undefined;
        const session = sessionOf(id);
        const send = session.sendMessage.bind(session);
        vi.spyOn(session, 'sendMessage').mockImplementation(content => { replayed.push(content); return send(content); });
        opened();
      };
      expect(manager.continueRun(run.id, { text: 'mock:hold' }).ok).toBe(true);
      await nextSession;
      expect(replayed).toEqual([]);
      await until(() => store.getRun(run.id)?.status === 'waiting');
      expect(receivedAnswer(message.text)).toHaveLength(1);
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    /** Refuse the first commit that records a human answer or message (`answered`). */
    const refuseFirstAnswer = (runId: string) => {
      const commit = store.commitOutcome.bind(store);
      const state = { refused: false };
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(store, 'commitOutcome').mockImplementation((id, outcomes, deps, options) => {
        const batch = Array.isArray(outcomes) ? outcomes : [outcomes];
        if (id === runId && !state.refused && batch.some(outcome => outcome.kind === 'answered')) {
          state.refused = true;
          throw Error('injected answer checkpoint failure');
        }
        return commit(id, outcomes, deps, options);
      });
      return state;
    };

    for (const spent of [0, MAX_AUTO_CONTINUES]) it(`${runner} U7q a refused live answer checkpoint of Squawk's human wait clears failures at budget ${spent} and keeps its replay policy`, async () => {
      const { run, human } = await parkedOnSquawkWait(runner);
      store.updateRun(run.id, { automaticWakes: spent, waitDeliveryFailures: 2 });
      const message = { id: randomUUID(), text: U7Q_ANSWER, createdAt: new Date().toISOString() };
      const refusal = refuseFirstAnswer(run.id);
      const commits = recordCommits(join(root, '.ai/cezar'));
      expect(manager.sendMessage(run.id, [{ type: 'text', text: message.text }])).toBe(true);
      commits.stop();
      expect(refusal.refused).toBe(true);
      expect(settled(run.id, human.id)?.phase).toBe(WAIT_PHASE.delivered);
      expect(store.getRun(run.id)?.queuedMessages?.some(entry => entry.id === message.id) ?? false).toBe(false);
      expect(store.getRun(run.id)?.waitDeliveryFailures).toBeUndefined();
      commits.expectEveryCommit(run.id, row => !row.lastWaits?.some(wait => wait.id === human.id && wait.phase === 'delivered') ||
        (row.automaticWakes === 0 && row.waitDeliveryFailures === undefined), 'a retried answer and its failure clear');
      expect(sessionOf(run.id).open).toBe(true);
      expect(store.getRun(run.id)?.error).toBeUndefined();
      await until(() => receivedAnswer(message.text).length > 0);
      expect(receivedAnswer(message.text)).toHaveLength(1);
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    for (const spent of [0, MAX_AUTO_CONTINUES]) it(`${runner} U7q a refused deferred human message checkpoint in an answered question card's wake clears failures at budget ${spent} and keeps its replay policy`, async () => {
      const { run, card } = await parkedOnQuestionCard(runner);
      const refusal = refuseFirstAnswer(run.id);
      let commits!: ReturnType<typeof recordCommits>;
      const message = await deferredMessageAtStartup(run.id, U7Q_ANSWER, spent, () => {
        commits = recordCommits(join(root, '.ai/cezar'));
      }, answerOpens(run.id, card));
      commits.stop();
      expect(refusal.refused).toBe(true);
      const retained = spent === 0;
      expect(queuedIn(store.getRun(run.id)!, message.id)).toBe(retained);
      expect(store.getRun(run.id)?.waitDeliveryFailures).toBeUndefined();
      commits.expectEveryCommit(run.id, row => queuedIn(row, message.id) || (row.automaticWakes === 0 && row.waitDeliveryFailures === undefined),
        'a retried message and its failure clear');
      if (retained) manager.cancel(run.id);
      else {
        expect(sessionOf(run.id).open).toBe(true);
        expect(store.getRun(run.id)?.error).toBeUndefined();
        await until(() => receivedAnswer(message.text).length > 0);
        expect(receivedAnswer(message.text)).toHaveLength(1);
        expect(manager.finish(run.id)).toBe(true);
      }
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    for (const spent of [0, MAX_AUTO_CONTINUES]) it(`${runner} U7q a persistently refused deferred human message in an answered question card's wake at budget ${spent} keeps its replay ID`, async () => {
      const { run, card } = await parkedOnQuestionCard(runner);
      const commit = store.commitOutcome.bind(store);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(store, 'commitOutcome').mockImplementation((id, outcomes, deps, options) => {
        if (!(Array.isArray(outcomes) ? outcomes : [outcomes]).some(outcome => outcome.kind === 'answered')) return commit(id, outcomes, deps, options);
        const unblock = blockRunWrites(join(root, '.ai/cezar'));
        try { return commit(id, outcomes, deps, options); } finally { unblock(); }
      });
      let commits!: ReturnType<typeof recordCommits>;
      const message = await deferredMessageAtStartup(run.id, U7Q_ANSWER, spent, () => {
        commits = recordCommits(join(root, '.ai/cezar'));
      }, answerOpens(run.id, card));
      commits.stop();
      expect(queuedIn(store.getRun(run.id)!, message.id)).toBe(true);
      expect(store.getRun(run.id)?.automaticWakes).toBe(0);
      expect(store.getRun(run.id)?.waitDeliveryFailures).toBeUndefined();
      commits.expectEveryCommit(run.id, row => queuedIn(row, message.id), 'a persistently refused message keeps its replay dependency');
      manager.cancel(run.id);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    // hearsay-tools/cezarion#1906: a human message resets its accounting atomically, but its immediate
    // flush must still cancel an owed timer at the old cap. This guard passes on the old order too.
    // hearsay-tools/squawk#5226: beside an open question card the message answers no card; it is
    // still the human action that restarts the budget.
    it(`${runner} U7q a live human message beside an open question card at the cap resets counters atomically while an unadmitted timer stays owed`, async () => {
      const { run, card } = await parkedOnQuestionCard(runner);
      const tools = manager.squawkToolHandlers(run.id, toolGenerationOf(run.id));
      const registered = await tools.registerWait({ kind: WAIT_KIND.timer, seconds: 60, note: 'answer cap guard' }, 'squawk_wait', new AbortController().signal);
      if (!('wait' in registered) || registered.wait.kind !== 'timer') throw Error('registration refused');
      // A result already resolved below the cap may still be owed when the budget reaches it.
      // Hold it at the parked boundary, without asking the scheduler to send it before the answer.
      const timer = { ...registered.wait, phase: WAIT_PHASE.resolved, resolvedAt: new Date().toISOString() };
      store.commitWait(run.id, timer, { id: timer.id, parentRunId: run.id, source: 'lifecycle', createdAt: timer.resolvedAt, text: 'answer cap guard' });
      store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES, waitDeliveryFailures: 2 });
      const notesBefore = store.eventLog.readEvents(run.id).filter(event => event.type === 'note').length;
      const commits = recordCommits(join(root, '.ai/cezar'));
      expect(manager.sendMessage(run.id, [{ type: 'text', text: U7Q_ANSWER }])).toBe(true);
      commits.stop();
      // The admitted/mid-turn combinations are construction rows of cappedTimersBeforeFlush.
      // This public answer pins the atomic reset without injecting scheduler admission.
      expect(settled(run.id, timer.id)?.phase).toBeUndefined();
      expect(inputsFor(run.id, timer.id).map(input => input.deliveredAt)).toEqual([undefined]);
      expect(store.getRun(run.id)).toMatchObject({ automaticWakes: 0 });
      expect(store.getRun(run.id)?.waitDeliveryFailures).toBeUndefined();
      expect(store.eventLog.readEvents(run.id).filter(event => event.type === 'note').slice(notesBefore)).toEqual([]);
      commits.expectEveryCommit(run.id, row => (row.automaticWakes === 0) === (row.waitDeliveryFailures === undefined), 'a live human message and its reset wake budget');
      await until(() => receivedAnswer(U7Q_ANSWER).length > 0);
      expect(openQuestionCards(run.id).map(entry => entry.id)).toEqual([card.id]);
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    // hearsay-tools/squawk#2702: the public route to an owed timer at the cap. Its wake is admitted
    // and the session refuses it; the budget is then spent and the human answers. Claude, Pi and
    // OMP report the answer's turn inside the write (`turnStart`), the other wires later: the
    // answer's flush decides the same on both.
    // hearsay-tools/squawk#5226: the question is a blocking card, which holds the timer's wake
    // until it closes, so the session never refuses it: the owed timer is the held one, and the
    // answer by its askSeq is what releases it at the spent budget.
    it(`${runner} U7b an answer to a question card at the spent budget cancels the timer it held with the same notes`, async () => {
      const { run, card } = await parkedOnQuestionCard(runner);
      const tools = manager.squawkToolHandlers(run.id, toolGenerationOf(run.id));
      const registered = await tools.registerWait({ kind: WAIT_KIND.timer, seconds: 60, note: 'answer cap guard' }, 'squawk_wait', new AbortController().signal);
      if (!('wait' in registered) || registered.wait.kind !== 'timer') throw Error('registration refused');
      const timer = registered.wait;
      fireTimer(timer.id);
      await until(() => store.getRun(run.id)?.waits?.find(wait => wait.id === timer.id)?.phase === WAIT_PHASE.resolved);
      expect(settled(run.id, timer.id)).toBeUndefined();
      expect(prompted(runner, `Timer ${timer.id} fired`)).toEqual([]);
      store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES });
      const notesBefore = store.eventLog.readEvents(run.id).filter(event => event.type === 'note').length;
      expect(answerQuestion(run.id, card, U7Q_ANSWER)).toMatchObject({ ok: true, askSeq: askSeqOf(card) });
      await until(() => settled(run.id, timer.id) !== undefined);
      // The answer's wake turn may add its own turn-end notes; the cap note is the timer's one.
      expect(store.eventLog.readEvents(run.id).filter(event => event.type === 'note').slice(notesBefore).map(event => String(event.message)).filter(message => message.includes('wake-up cap reached')))
        .toEqual([`automatic timer wake-up cap reached (${MAX_AUTO_CONTINUES}); timer ${timer.id} cancelled`]);
      expect(settled(run.id, timer.id)?.phase).toBe(WAIT_PHASE.cancelled);
      expect(inputsFor(run.id, timer.id)).toEqual([]);
      // The human answer restarts the budget once its released wakes were capped.
      expect(store.getRun(run.id)).toMatchObject({ automaticWakes: 0 });
      // The answer still reaches the agent, in the card barrier's wake.
      await until(() => receivedAnswer(U7Q_ANSWER).length > 0);
      expect(prompted(runner, `Timer ${timer.id} fired`)).toEqual([]);
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

  }
}
