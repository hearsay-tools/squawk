import '../built-in-wait-kinds.testkit.ts';
import { runnerDefinition } from '../core/runner-registry.ts';
import { waitPartDescribers, inputsFor, retryClock, nativeWire, askPrompt, ASK_CONTEXT, asks, answered, expectAdmissionRetryCleared, settled, prompted, fireTimer, flushMicrotasks, retryAtOnce, parkedOnQuestion, openQuestionCards, askSeqOf, answerQuestion, observeAdmissionRetries, timerWaits, sessionOf, agentWaits, turnEnds, parkedOn, waitOfKind, blockedDone, liveRefusal, expectPoolCapacity, github, pr } from './waits-parity-fixture.testkit.ts';
import { MAX_WAKE_DELIVERY_ATTEMPTS, WAKE_DELIVERY_CAP_NOTE, MAX_AUTO_CONTINUES, WAKE_SESSION_CLOSED_ERROR, WAITS_DISCARDED_NOTE, COMPLETION_NUDGE_NOTE } from './run.ts';
import { join } from 'node:path';
import { expect, onTestFinished, it as registerTest } from 'vitest';
import { STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { Wait, RunRecord } from '@open-mercato/cezar-contract';

import { HARNESS_ADAPTERS, exemptionFor } from '../core/harness-parity-core.testkit.ts';
import { store, manager, until, toolGenerationOf, semaphore, terminal, root, parent, worker, waitOf } from './worker-wait-core.testkit.ts';
import { timed } from './waits.testkit.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { muteLockedDatabaseLogs, blockRunWrites } from '../runs/run-store.testkit.ts';
import { recordCommits } from '../runs/outcome-crash.testkit.ts';
import { withDelayedAck, withHeldAck, withRejectedInput, withTurnOpenAfterAck } from '../core/owned-input-delivery.testkit.ts';
import { persistentWakeFailure, toolCall, gatedProviderFailure } from './waits-parity.testkit.ts';
import { onRunWrite } from '../runs/lifecycle-listeners.testkit.ts';

// The delivery part of the wait parity cells (`WAIT_PARITY_PARTS` in `waits-parity-catalog.testkit.ts`).
// A wait parity file imports this module first, so it loads no other part's cells (hearsay-tools/cezarion#3242).
export const { describeWaitParity } = waitPartDescribers('delivery', deliveryCells);

const failedSteps = (id: string) => store.getRun(id)?.steps.filter(step => step.status === 'failed').length;

/** The run settled `failed` at the delivery bound and still holds the result: resolved, its input
 *  undelivered, with the cap note, the last error, and no automatic wake left. */
function expectHeldAtTheBound(id: string, waitId: string, { error = /^continue failed: /, failed = MAX_WAKE_DELIVERY_ATTEMPTS }: { error?: RegExp | string; failed?: number } = {}) {
  const run = store.getRun(id)!;
  expect(run.status).toBe('failed');
  expect(run.error).toMatch(error);
  expect(run.waits?.find(wait => wait.id === waitId)?.phase).toBe('resolved');
  expect(run.lastWaits?.find(wait => wait.id === waitId)).toBeUndefined();
  expect(inputsFor(id, waitId).map(input => input.deliveredAt)).toEqual([undefined]);
  expect(store.eventLog.readEvents(id).filter(event => event.type === 'note' && event.message === WAKE_DELIVERY_CAP_NOTE)).toHaveLength(1);
  expect(failedSteps(id)).toBe(failed);
  expect(manager.isActive(id)).toBe(false);
  expect(retryClock.pending).toBe(0);
}

/** The question card of `askSeq` is still open (hearsay-tools/squawk#5226: a squawk_ask is a card). */
const questionOpen = (id: string, askSeq: number) => openQuestionCards(id).some(card => askSeqOf(card) === askSeq);

/** A squawk_ask question parked on its card, then a timer whose note carries a native mock's ACK marker. */
async function timerBesideQuestion(runner: string, note: string) {
  nativeWire(runner);
  const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner });
  await until(() => store.getRun(run.id)?.status === 'waiting');
  expect(manager.sendMessage(run.id, [{ type: 'text', text: askPrompt() }])).toBe(true);
  await until(() => parkedOnQuestion(run.id) && asks(run.id).length === 1);
  const tools = manager.squawkToolHandlers(run.id, toolGenerationOf(run.id));
  const registered = await tools.registerWait({ kind: WAIT_KIND.timer, seconds: 60, note }, 'squawk_wait', new AbortController().signal);
  if (!('wait' in registered)) throw Error('registration refused');
  return { run, timer: registered.wait, askSeq: asks(run.id)[0]!.seq };
}

/** A second question, asked in an answer's wake turn. */
const NEXT_QUESTIONS = [{ header: 'Runner', question: 'Which runner next?', options: [{ label: 'Codex' }, { label: 'Pi' }] }];

/** hearsay-tools/squawk#5226: the open question card is a blocking card, which holds a background
 *  wait's result until it closes. The timer fired beside it is resolved, never offered to the
 *  session, and the run stays parked on the card. */
async function heldBehindQuestion(runner: string, id: string, timer: Wait) {
  fireTimer(timer.id);
  await until(() => store.getRun(id)?.waits?.find(wait => wait.id === timer.id)?.phase === WAIT_PHASE.resolved);
  await flushMicrotasks();
  expect(prompted(runner, `Timer ${timer.id} fired`)).toEqual([]);
  expect(inputsFor(id, timer.id).map(input => input.deliveredAt)).toEqual([undefined]);
  expect(parkedOnQuestion(id)).toBe(true);
}

/** The answer by its askSeq submits the one open question card, which releases the held result. */
function answerReleases(id: string, askSeq: number, text = 'Parser') {
  const [card, ...more] = openQuestionCards(id);
  expect(more).toEqual([]);
  expect(askSeqOf(card!)).toBe(askSeq);
  expect(answerQuestion(id, card!, text)).toMatchObject({ ok: true, askSeq });
}

/** Every status the store publishes for run `id` from now on. */
function publishedStatuses(id: string): RunRecord['status'][] {
  const statuses: RunRecord['status'][] = [];
  const onRun = (run: RunRecord) => { if (run.id === id) statuses.push(run.status); };
  const stopOnRun = onRunWrite(store.lifecycle, onRun);
  onTestFinished(() => { stopOnRun(); });
  return statuses;
}

// A failed run cannot wake itself. Its absence shows at once, and no admission retry or backoff is left to start one later.
const expectNoWakeFor = async (runner: string, id: string) => {
  await semaphore.release();
  expect(store.getRun(id)?.status).toBe('failed');
  expect(manager.isActive(id)).toBe(false);
  expect(retryClock.pending).toBe(0);
  await expectAdmissionRetryCleared(runner, id);
};
/** Continue delivers every held result once, and the run parks and finishes as usual. */
async function continueDelivers(runner: string, id: string, timer: Wait, later: Wait) {
  const before = prompted(runner, `Timer ${timer.id} fired`).length;
  expect(manager.continueRun(id, { text: 'go on' })).toEqual({ ok: true });
  // The store marks a wake delivered before the mock records the prompt it read; wait for both.
  await until(() => settled(id, timer.id)?.phase === 'delivered' && settled(id, later.id)?.phase === 'delivered'
    && prompted(runner, `Timer ${timer.id} fired`).length > before && prompted(runner, `Timer ${later.id} fired`).length > 0);
  expect(prompted(runner, `Timer ${timer.id} fired`).length - before).toBe(1);
  expect(prompted(runner, `Timer ${later.id} fired`)).toHaveLength(1);
  expect(inputsFor(id, timer.id)).toHaveLength(1);
  await until(() => store.getRun(id)?.status === 'waiting');
  expect(manager.finish(id)).toBe(true);
  await until(() => terminal.includes(store.getRun(id)?.status ?? ''));
}

export function deliveryCells(runners: string[], it: typeof registerTest = registerTest): void {
  for (const runner of runners) {
    // hearsay-tools/squawk#5226: an open question card is a blocking card, which holds a background
    // wait's result until it closes (supervisor cards, `blocking`). The answer releases the result
    // with the barrier's wake, and the acknowledgement rules below hold for that delivery.
    it(`${runner} U12 a wait result held behind an open question card is released by its answer and checkpointed only on its delayed provider acknowledgement`, async () => {
      if (exemptionFor('U12', runner)) {
        expect(exemptionFor('U12', runner)?.kind).toBe('capability-absent');
        return;
      }
      const exercise = async (release: () => void) => {
        const { run, timer, askSeq } = await timerBesideQuestion(runner, 'mock:agent-echo delay-owned-ack');
        await heldBehindQuestion(runner, run.id, timer);
        answerReleases(run.id, askSeq);
        await until(() => prompted(runner, `Timer ${timer.id} fired`).length > 0);
        await flushMicrotasks();
        // On the wire, acknowledgement withheld: the result is not delivered yet.
        expect(store.getRun(run.id)?.waits?.find(wait => wait.id === timer.id)?.phase).toBe('resolved');
        expect(inputsFor(run.id, timer.id).map(input => input.deliveredAt)).toEqual([undefined]);
        expect(answered(run.id, askSeq)).toBe(true);
        release();
        await until(() => settled(run.id, timer.id)?.phase === 'delivered');
        expect(prompted(runner, `Timer ${timer.id} fired`)).toHaveLength(1);
      };
      await withDelayedAck(runner, exercise);
    });

    // hearsay-tools/squawk#1239: the acknowledgement of a wake whose turn already ended
    // checkpoints the delivery in the question's park, with no `running` write between. The
    // answer's wake turn asks the next question, so the run parks on its card.
    it(`${runner} U12 a wake acknowledged after its turn ended keeps the run waiting, with no running write`, async () => {
      if (exemptionFor('U12', runner)) {
        expect(exemptionFor('U12', runner)?.kind).toBe('capability-absent');
        return;
      }
      await withHeldAck(runner, async release => {
        const { run, timer, askSeq } = await timerBesideQuestion(runner, 'mock:agent-echo delay-owned-ack');
        await heldBehindQuestion(runner, run.id, timer);
        const ends = turnEnds(run.id);
        answerReleases(run.id, askSeq, toolCall('squawk_ask', { context: ASK_CONTEXT, questions: NEXT_QUESTIONS }));
        const parkedOnNext = () => asks(run.id).length === 2 && parkedOnQuestion(run.id) && askSeqOf(openQuestionCards(run.id)[0]!) === asks(run.id)[1]!.seq;
        if (runnerDefinition(runner).mock.promptResponseEndsTurn) {
          // The wake's first agent work acknowledges it, before the response that ends its turn:
          // no acknowledgement follows that turn end.
          await until(() => settled(run.id, timer.id)?.phase === 'delivered');
          expect(turnEnds(run.id)).toBe(ends);
          release();
          await until(() => turnEnds(run.id) > ends && parkedOnNext());
          return;
        }
        await until(() => prompted(runner, `Timer ${timer.id} fired`).length > 0 && turnEnds(run.id) > ends && parkedOnNext());
        expect(settled(run.id, timer.id)).toBeUndefined();
        expect(store.getRun(run.id)?.status).toBe('waiting');
        const statuses = publishedStatuses(run.id);
        release();
        await until(() => settled(run.id, timer.id)?.phase === 'delivered' && parkedOnNext());
        await flushMicrotasks();
        expect(statuses).not.toContain('running');
        expect(statuses.at(-1)).toBe('waiting');
      });
    });

    it(`${runner} U12 a wake acknowledged during its turn shows the run running`, async () => {
      if (exemptionFor('U12', runner)) {
        expect(exemptionFor('U12', runner)?.kind).toBe('capability-absent');
        return;
      }
      // The turn is held open after the acknowledgement: the turn is still running when it lands.
      await withTurnOpenAfterAck(runner, async (release, held) => {
        const { run, timer, askSeq } = await timerBesideQuestion(runner, 'mock:agent-echo hold-wake-response');
        await heldBehindQuestion(runner, run.id, timer);
        const ends = turnEnds(run.id);
        const statuses = publishedStatuses(run.id);
        answerReleases(run.id, askSeq);
        await until(held);
        await until(() => settled(run.id, timer.id)?.phase === 'delivered');
        expect(turnEnds(run.id)).toBe(ends);
        expect(store.getRun(run.id)?.status).toBe('running');
        release();
        await until(() => turnEnds(run.id) > ends);
        expect(statuses).toContain('running');
        expect(answered(run.id, askSeq)).toBe(true);
      }, 'hold-wake-response');
    });

    // The question is a card, which a human message beside it does not answer; the human message is
    // still the human action that restarts the budget, and the timer held behind the card is charged
    // once when the answer releases it.
    it(`${runner} U12 a human message beside an open question card resets the budget, and the timer it holds is charged once on release`, async () => {
      if (exemptionFor('U12', runner)) {
        expect(exemptionFor('U12', runner)?.kind).toBe('capability-absent');
        return;
      }
      await withDelayedAck(runner, async release => {
        const { run, timer, askSeq } = await timerBesideQuestion(runner, 'mock:agent-echo delay-owned-ack');
        store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES - 1 });
        await heldBehindQuestion(runner, run.id, timer);
        store.updateRun(run.id, { waitDeliveryFailures: 2 });
        const commits = recordCommits(join(root, '.ai/cezar'));
        expect(manager.sendMessage(run.id, [{ type: 'text', text: 'carry on u12' }])).toBe(true);
        commits.stop();
        expect(store.getRun(run.id)?.automaticWakes).toBe(0);
        expect(store.getRun(run.id)?.waitDeliveryFailures).toBeUndefined();
        commits.expectEveryCommit(run.id, row => (row.automaticWakes === 0) === (row.waitDeliveryFailures === undefined),
          'a human message beside a held timer and its reset wake budget');
        // The message reaches the agent; the card stays open and still holds the timer.
        await until(() => prompted(runner, 'carry on u12').length > 0 && parkedOnQuestion(run.id));
        expect(questionOpen(run.id, askSeq)).toBe(true);
        expect(prompted(runner, `Timer ${timer.id} fired`)).toEqual([]);
        answerReleases(run.id, askSeq);
        await until(() => prompted(runner, `Timer ${timer.id} fired`).length > 0);
        release();
        await until(() => settled(run.id, timer.id)?.phase === 'delivered' && answered(run.id, askSeq));
        expect(store.eventLog.readEvents(run.id).filter(event => event.type === 'note' && String(event.message).startsWith('automatic timer wake-up (')).map(event => event.message))
          .toEqual(['automatic timer wake-up (1/40)']);
        expect(manager.finish(run.id)).toBe(true);
        await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
      });
    });

    it(`${runner} U13 a wait result released by a question card's answer whose acknowledgement is rejected stays resolved, is retried, and is delivered once`, async () => {
      if (exemptionFor('U13', runner)) {
        expect(exemptionFor('U13', runner)?.kind).toBe('capability-absent');
        return;
      }
      await withRejectedInput(runner, async () => {
        retryAtOnce();
        const { run, timer, askSeq } = await timerBesideQuestion(runner, 'reject-owned-turn');
        await heldBehindQuestion(runner, run.id, timer);
        answerReleases(run.id, askSeq);
        await until(() => settled(run.id, timer.id)?.phase === 'delivered');
        // The acknowledged delivery ends the run of failed attempts.
        expect(store.getRun(run.id)?.waitDeliveryFailures).toBeUndefined();
        // The rejection failed the session, not the run: a continuation sent the result again, and
        // only that accepted submission delivered it.
        expect(prompted(runner, `Timer ${timer.id} fired`).length).toBeGreaterThanOrEqual(2);
        expect(inputsFor(run.id, timer.id)).toHaveLength(1);
        expect(store.getRun(run.id)?.status).not.toBe('failed');
        expect(answered(run.id, askSeq)).toBe(true);
      });
    });

    it(`${runner} U13 a persistently rejected wait result released by a question card's answer stops after the delivery bound, the run fails keeping the result, and Continue delivers it once`, async () => {
      if (exemptionFor('U13', runner)) {
        expect(exemptionFor('U13', runner)?.kind).toBe('capability-absent');
        return;
      }
      await withRejectedInput(runner, async lift => {
        retryAtOnce();
        const { run, timer, askSeq } = await timerBesideQuestion(runner, 'reject-owned-turn');
        await heldBehindQuestion(runner, run.id, timer);
        answerReleases(run.id, askSeq);
        // The failure is recorded before the failing session is dropped.
        await until(() => store.getRun(run.id)?.status === 'failed' && !manager.isActive(run.id));
        // One rejected submission per attempt, each in its own session, then nothing.
        expect(prompted(runner, `Timer ${timer.id} fired`)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS);
        expectHeldAtTheBound(run.id, timer.id);
        expect(answered(run.id, askSeq)).toBe(true);
        expect(openQuestionCards(run.id)).toEqual([]);
        lift();
        // The Continue opens the turn that delivers the result once.
        expect(manager.continueRun(run.id, { text: 'go on' })).toEqual({ ok: true });
        await until(() => settled(run.id, timer.id)?.phase === 'delivered');
        expect(inputsFor(run.id, timer.id)).toHaveLength(1);
        expect(prompted(runner, `Timer ${timer.id} fired`)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS + 1);
      }, { persistent: true });
    });
    // A held result wakes nothing: the wake is queued synchronously inside the resolution, so its
    it(`${runner} U9c with a delivery-failure count on the record and the store refusing writes, Finish still stops the run`, async () => {
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
      await until(() => store.getRun(run.id)?.status === 'waiting');
      store.updateRun(run.id, { waitDeliveryFailures: 2 });
      store.persistence.flush();
      const unmute = muteLockedDatabaseLogs();
      const unblock = blockRunWrites(join(root, '.ai/cezar'));
      try {
        expect(manager.finish(run.id)).toBe(true);
        await until(() => !manager.isActive(run.id));
      } finally { unblock(); unmute(); }
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    it(`${runner} U14 a wait-wake continuation that fails persistently stops at the delivery bound, the run fails keeping its result, and Continue delivers it once`, async () => {
      observeAdmissionRetries();
      nativeWire(runner);
      const failure = persistentWakeFailure(root, runner);
      retryAtOnce();
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
      await until(() => store.getRun(run.id)?.status === 'waiting');
      const { timer, later } = await timerWaits(run.id);
      sessionOf(run.id).end();
      await until(() => !manager.isActive(run.id));
      fireTimer(timer.id);
      await until(() => store.getRun(run.id)?.status === 'failed' && !manager.isActive(run.id));
      // Each attempt is a scheduler continuation whose opening prompt carries the timer result directly and fails.
      expect(prompted(runner, `Timer ${timer.id} fired`)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS);
      expect(prompted(runner, 'Resume to receive')).toEqual([]);
      expectHeldAtTheBound(run.id, timer.id);
      // A wait that resolves on the failed run stays resolved and wakes nothing.
      fireTimer(later.id);
      expect(store.getRun(run.id)?.waits?.find(wait => wait.id === later.id)?.phase).toBe('resolved');
      await expectNoWakeFor(runner, run.id);
      failure.lift();
      await continueDelivers(runner, run.id, timer, later);
    });

    it(`${runner} U14 a session that keeps closing cleanly before its wait result is delivered stops at the delivery bound, the run fails keeping its result, and Continue delivers it once`, async () => {
      observeAdmissionRetries();
      nativeWire(runner);
      retryAtOnce();
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
      await until(() => store.getRun(run.id)?.status === 'waiting');
      const { timer, later } = await timerWaits(run.id);
      // The first close is the original session: the timer resolves as its human turn ends, and
      // that session attempted no delivery, so its close charges none (hearsay-tools/squawk#1289).
      // The retries carry the timer result on Turn 1 and close cleanly on `turn.started` before
      // Turn 1 completes (hearsay-tools/squawk#4689).
      let closing = true, resolving = true;
      const closeBeforeDelivery = ({ runId, event }: { runId: string; event: { type: string } }) => {
        if (runId !== run.id || !closing) return;
        if (resolving && event.type === 'turn-end') {
          resolving = false;
          fireTimer(timer.id);
          sessionOf(run.id).end();
          return;
        }
        if (!resolving && event.type === 'turn.started' && store.getRun(run.id)?.waits?.find(wait => wait.id === timer.id)?.phase === 'resolved') {
          sessionOf(run.id).end();
        }
      };
      const stopCloseBeforeDelivery = store.lifecycle.subscribe({ 'run.event': closeBeforeDelivery });
      try {
        expect(manager.sendMessage(run.id, [{ type: 'text', text: 'Check the deploy.' }])).toBe(true);
        await until(() => store.getRun(run.id)?.status === 'failed' && !manager.isActive(run.id));
        // Three continuations, each closing cleanly before Turn 1 completed.
        expect(prompted(runner, `Timer ${timer.id} fired`)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS);
        expect(prompted(runner, 'Resume to receive')).toEqual([]);
        expectHeldAtTheBound(run.id, timer.id, { error: `continue failed: ${WAKE_SESSION_CLOSED_ERROR}`, failed: 1 });
        expect(store.getRun(run.id)?.steps.at(-1)).toMatchObject({ status: STEP_STATUS.failed, error: WAKE_SESSION_CLOSED_ERROR });
        fireTimer(later.id);
        expect(store.getRun(run.id)?.waits?.find(wait => wait.id === later.id)?.phase).toBe('resolved');
        await expectNoWakeFor(runner, run.id);
        closing = false;
        await continueDelivers(runner, run.id, timer, later);
      } finally {
        stopCloseBeforeDelivery();
      }
    });

    it(`${runner} U14 Stop on a failed run holding wait results at the delivery bound discards every wait, starts nothing, leaves the run failed, and a later Continue delivers none of them`, async () => {
      observeAdmissionRetries();
      nativeWire(runner);
      const failure = persistentWakeFailure(root, runner);
      retryAtOnce();
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
      await until(() => store.getRun(run.id)?.status === 'waiting');
      const { timer, later } = await timerWaits(run.id);
      sessionOf(run.id).end();
      await until(() => !manager.isActive(run.id));
      fireTimer(timer.id);
      await until(() => store.getRun(run.id)?.status === 'failed' && !manager.isActive(run.id));
      expectHeldAtTheBound(run.id, timer.id);
      expect(store.getRun(run.id)?.waits?.find(wait => wait.id === later.id)?.phase).toBe('open');
      // Stop before any Continue: the resolved result and the open wait both go, the run stays failed.
      expect(manager.cancel(run.id)).toBe(true);
      expect(store.getRun(run.id)?.waits ?? []).toEqual([]);
      expect(settled(run.id, timer.id)?.phase).toBe('cancelled');
      expect(settled(run.id, later.id)?.phase).toBe('cancelled');
      expect(inputsFor(run.id, timer.id)).toEqual([]);
      fireTimer(later.id);
      await flushMicrotasks();
      expect(inputsFor(run.id, later.id)).toEqual([]);
      expect(store.getRun(run.id)?.waitDeliveryFailures).toBeUndefined();
      await expectNoWakeFor(runner, run.id);
      expect(store.eventLog.readEvents(run.id).filter(event => event.type === 'note' && event.message === WAITS_DISCARDED_NOTE)).toHaveLength(1);
      expect(prompted(runner, `Timer ${timer.id} fired`)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS);
      expect(prompted(runner, 'Resume to receive')).toEqual([]);
      // Continue is a plain continuation: nothing from the discarded waits reaches the agent.
      failure.lift();
      expect(manager.continueRun(run.id, { text: 'carry on without them' })).toEqual({ ok: true });
      await until(() => store.getRun(run.id)?.status === 'waiting' && prompted(runner, 'carry on without them').length > 0);
      expect(prompted(runner, `Timer ${timer.id} fired`)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS);
      expect(prompted(runner, `Timer ${later.id} fired`)).toEqual([]);
      expect(prompted(runner, 'carry on without them').at(-1)).not.toContain('Still open');
      expect(agentWaits(run.id)).toEqual([]);
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    it(`${runner} U11 a timer open at a blocked done keeps its deadline, the run parks on it with the refusal as a note and no nudge, and its result is delivered`, async () => {
      nativeWire(runner);
      // Workers run on the fixture wire whatever the parent's runner is.
      process.env[HARNESS_ADAPTERS.fixture!.binEnv] = HARNESS_ADAPTERS.fixture!.mockBin;
      const p = await parent(HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner);
      await until(() => store.getRun(p.id)?.status === 'waiting');
      let turns = turnEnds(p.id);
      expect(manager.sendMessage(p.id, [{ type: 'text', text: toolCall('squawk_wait', { kind: WAIT_KIND.timer, seconds: 600, note: 'u11' }) }])).toBe(true);
      await until(() => turnEnds(p.id) > turns && parkedOn(p.id, waitOfKind(p.id, WAIT_KIND.timer)));
      const timer = timed(waitOfKind(p.id, WAIT_KIND.timer)!);
      turns = turnEnds(p.id);
      // hearsay-tools/cezarion#1301: a refused done is not a done and cancels no wait. With the timer
      // open there is no nudge: the run parks on the timer, and the refusal is a note.
      const w = await blockedDone(p.id, () => worker(p.id, undefined, 'fixture'));
      const refusal = liveRefusal(w);
      await until(() => turnEnds(p.id) > turns && parkedOn(p.id, waitOfKind(p.id, WAIT_KIND.timer)) &&
        store.eventLog.readEvents(p.id).some(event => event.type === 'note' && String(event.message).includes(refusal)));
      expect(store.getRun(p.id)?.waits).toEqual([expect.objectContaining({ id: timer.id, phase: WAIT_PHASE.open, deadline: timer.deadline })]);
      expect(waitOf(store.getRun(p.id))).toBeUndefined();
      expect(store.getRun(p.id)?.delegation).not.toHaveProperty('completion');
      expect(store.eventLog.readEvents(p.id).some(event => event.type === 'note' && String(event.message).startsWith(COMPLETION_NUDGE_NOTE))).toBe(false);
      expect(prompted(runner, refusal)).toEqual([]);
      // A timer park keeps its slot, and the timer's result wakes the agent.
      await expectPoolCapacity(runner, p.id, true);
      fireTimer(timer.id);
      await until(() => settled(p.id, timer.id)?.phase === 'delivered' && inputsFor(p.id, timer.id).length > 0
        && prompted(runner, inputsFor(p.id, timer.id)[0]!.text).length > 0);
      expect(inputsFor(p.id, timer.id)).toHaveLength(1);
      expect(prompted(runner, inputsFor(p.id, timer.id)[0]!.text)).toHaveLength(1);
      await until(() => store.getRun(p.id)?.status === 'waiting');
    });

    for (const kind of ['pr', 'timer'] as const) {
      it(`${runner} U9 provider failure with a ${kind} wait open leaves the run recoverable and the next wake delivers`, async () => {
        const external = github();
        const wire = gatedProviderFailure(root, runner);
        const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios['provider-error-controlled']! });
        await until(wire.held);
        const tools = manager.squawkToolHandlers(run.id, toolGenerationOf(run.id));
        const request = kind === 'pr' ? { kind, pr, timeout_seconds: 30 } as const : { kind, seconds: 60, note: 'u9' } as const;
        const registered = await tools.registerWait(request, 'squawk_wait', new AbortController().signal);
        expect(registered.answer).toMatchObject({ ok: true, kind });
        if (!('wait' in registered)) throw Error('registration refused');
        const wait = registered.wait;
        wire.release();
        await until(() => store.eventLog.readEvents(run.id).some(event => event.type === 'error'));
        await until(() => !manager.isActive(run.id));
        expect(store.getRun(run.id)?.waits?.find(entry => entry.id === wait.id)?.phase).toBe('open');
        expect(store.getRun(run.id)?.status).not.toBe('failed');
        if (kind === 'pr') external.settle(); else fireTimer(wait.id);
        await until(() => settled(run.id, wait.id)?.phase === 'delivered');
        expect(inputsFor(run.id, wait.id)).toHaveLength(1);
        await until(() => store.getRun(run.id)?.status === 'waiting');
        expect(manager.finish(run.id)).toBe(true);
        await until(() => store.getRun(run.id)?.status === 'done');
      });

      it(`${runner} U9 clean close with a ${kind} wait open leaves the run recoverable and the next wake delivers`, async () => {
        const external = github();
        nativeWire(runner);
        const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
        await until(() => store.getRun(run.id)?.status === 'waiting');
        const tools = manager.squawkToolHandlers(run.id, toolGenerationOf(run.id));
        const request = kind === 'pr' ? { kind, pr, timeout_seconds: 30 } as const : { kind, seconds: 60, note: 'u9' } as const;
        const registered = await tools.registerWait(request, 'squawk_wait', new AbortController().signal);
        if (!('wait' in registered)) throw Error('registration refused');
        const wait = registered.wait;
        sessionOf(run.id).end();
        await until(() => !manager.isActive(run.id));
        // A clean close is not a failure: the park and its wait survive it.
        expect(store.getRun(run.id)?.status).toBe('waiting');
        expect(store.getRun(run.id)?.error).toBeUndefined();
        expect(store.getRun(run.id)?.waits?.find(entry => entry.id === wait.id)?.phase).toBe('open');
        if (kind === 'pr') external.settle(); else fireTimer(wait.id);
        await until(() => settled(run.id, wait.id)?.phase === 'delivered');
        expect(inputsFor(run.id, wait.id)).toHaveLength(1);
        await until(() => store.getRun(run.id)?.status === 'waiting');
      });
    }

  }
}
