import '../built-in-wait-kinds.testkit.ts';
import { runnerDefinition } from '../core/runner-registry.ts';
import { assertPromptResponseCompletion } from '../core/owned-input-delivery.testkit.ts';
import { waitPartDescribers, prompted, workerWaits, parkedOn, viaOf, gated, retryAtOnce, parentWithWorker, sessionOf, nudgeNotes, retryClock, silenceRefusals, noReplyNotes, humanOpen, nativeWire, asks, delivered, ASK_CONTEXT, questions, settled, parkedOnQuestion, openQuestionCards, cardBarrier, askSeqOf, questionCards } from './waits-parity-fixture.testkit.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { MAX_WAKE_DELIVERY_ATTEMPTS, WAKE_SESSION_CLOSED_ERROR, WAKE_DELIVERY_CAP_NOTE, COMPLETION_NUDGE_NOTE, REFUSAL_DISCARDED_NOTE, WORKER_FALLBACK_QUESTION, NO_WAIT_NUDGE_NOTE, WORKER_FALLBACK_HEADER, WORKER_FALLBACK_REPLY_NOTE, MAX_AUTO_CONTINUES } from './run.ts';
import { questionAnswerInputId } from './run/worker-questions.ts';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it as registerTest, expect, onTestFinished } from 'vitest';
import { WAIT_VIA, WAIT_SOURCE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { RunRecord } from '@open-mercato/cezar-contract';

import { exemptionFor, HARNESS_ADAPTERS } from '../core/harness-parity-core.testkit.ts';
import { until, timeline, store, manager, semaphore, eventCheckpoint, root, restart, checkpoint, delegatingParent, worker, parent } from './worker-wait-core.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { recordCommits } from '../runs/outcome-crash.testkit.ts';
import { withHeldAck } from '../core/owned-input-delivery.testkit.ts';
import { gate, toolCall, thenSay } from './waits-parity.testkit.ts';
import { noWaitNudge } from './turn-end.ts';
import { onRunWrite } from '../runs/lifecycle-listeners.testkit.ts';

// The closed part of the wait parity cells (`WAIT_PARITY_PARTS` in `waits-parity-catalog.testkit.ts`).
// A wait parity file imports this module first, so it loads no other part's cells (hearsay-tools/cezarion#3242).
export const { describeWaitParity } = waitPartDescribers('closed', closedCells);

/** U22c/k/x cross several real process launches. Keep the shared 15 s guard per signal on every
 *  runner, rather than charging every delivery attempt to one window (hearsay-tools/cezarion#1450). */
const refusalStep = (runner: string, id: string, step: string, predicate: () => boolean) =>
  until(predicate, () => `${runner} ${step}\n${timeline(id)}`);

/** The failure these cells mean is the delivery cap, on every runner: any other failure fails the
 *  cell here, with its own error (hearsay-tools/squawk#3508). */
function expectDeliveryCap(id: string) {
  expect(store.getRun(id)?.error, timeline(id)).toBe(`continue failed: ${WAKE_SESSION_CLOSED_ERROR}`);
  expect(store.eventLog.readEvents(id).filter(event => event.type === 'note' && event.message === WAKE_DELIVERY_CAP_NOTE), timeline(id)).toHaveLength(1);
}

/** Hold Turn 1 of a sessionless refusal continuation open before `turn-end` so `session.end()`
 *  closes it cleanly without delivering the refusal, then restore `reply` for subsequent spawns
 *  (hearsay-tools/squawk#4689). Runners whose prompt response ends the turn (`promptResponseEndsTurn`,
 *  ACP) cannot hold open on `mock:ack-only` and instead gate the tool turn until `open()` or EOF. */
function holdRefusalTurns(runner: string, reply?: string) {
  const previous = process.env.HSQ_MOCK_COMPLETION_REPLY;
  const restore = () => {
    if (reply !== undefined) process.env.HSQ_MOCK_COMPLETION_REPLY = reply;
    else if (previous === undefined) delete process.env.HSQ_MOCK_COMPLETION_REPLY;
    else process.env.HSQ_MOCK_COMPLETION_REPLY = previous;
  };
  if (runnerDefinition(runner).mock.promptResponseEndsTurn) {
    const path = join(root, `hold-refusal-${randomUUID()}`);
    process.env.HSQ_MOCK_COMPLETION_REPLY = `${gate(path)} ${reply ?? refusedDoneReply()}`;
    return {
      releaseNext: restore,
      open: () => { restore(); writeFileSync(path, ''); },
    };
  }
  process.env.HSQ_MOCK_COMPLETION_REPLY = 'mock:ack-only';
  return { releaseNext: restore, open: restore };
}

async function closeHeldRefusalAttempts(
  runner: string,
  id: string,
  cell: string,
  refusal: string,
  count = MAX_WAKE_DELIVERY_ATTEMPTS,
  after = 0,
  beforeLastClose?: () => void,
) {
  await refusalStep(runner, id, `${cell}: refusal queued`, () =>
    store.getRun(id)?.agentInputs?.some(input => input.purpose === 'completion-refusal') === true);
  for (let attempt = 1; attempt <= count; attempt++) {
    await refusalStep(runner, id, `${cell}: retry ${attempt} native admission`, () =>
      prompted(runner, refusal).length >= after + attempt && manager.isActive(id));
    if (attempt === count) beforeLastClose?.();
    sessionOf(id).end();
    if (attempt < count) {
      await refusalStep(runner, id, `${cell}: retry ${attempt} delivery checkpoint`, () =>
        (store.getRun(id)?.waitDeliveryFailures ?? 0) >= attempt || prompted(runner, refusal).length > after + attempt);
    }
  }
}

async function refusalDeliveryBound(runner: string, id: string, cell: string, refusal: string) {
  const failed = () => store.getRun(id)?.status === 'failed' && !manager.isActive(id);
  // bound: each existing 15 s guard covers one durable queue write, native admission, close,
  // or retry checkpoint. Three fresh mock processes no longer share one launch budget.
  await closeHeldRefusalAttempts(runner, id, cell, refusal, MAX_WAKE_DELIVERY_ATTEMPTS);
  await refusalStep(runner, id, `${cell}: delivery cap and inactive`, failed);
  expectDeliveryCap(id);
}
/** Close the parent's session at its first park, the moment the merge-group cell of
 *  hearsay-tools/squawk#3508 saw `waiting`, and release the held acknowledgement after it.
 *  The opening session never answers its no-wait nudge, so only the expired reply bound parks
 *  it; later sessions answer nudges as before. Call it before the parent starts: a mock reads
 *  its environment when spawned. Returns the parked run's id. */
function closeAtOpeningPark(release: () => void): () => string {
  const reply = process.env.HSQ_MOCK_NUDGE_REPLY;
  process.env.HSQ_MOCK_NUDGE_REPLY = 'ack-only';
  let parked: string | undefined;
  const park = (run: RunRecord) => {
    if (parked || run.status !== 'waiting') return;
    parked = run.id;
    if (reply === undefined) delete process.env.HSQ_MOCK_NUDGE_REPLY;
    else process.env.HSQ_MOCK_NUDGE_REPLY = reply;
    queueMicrotask(() => { sessionOf(run.id).end(); release(); });
  };
  const stopPark = onRunWrite(store.lifecycle, park);
  onTestFinished(() => { stopPark(); });
  return () => parked!;
}

/** The opening close aborted only the no-wait nudge's acknowledgement: no error and no failed
 *  delivery. The cell's own wake count then proves no later charge either. */
function expectOpeningClosedClean(id: string, parked: string) {
  expect(parked).toBe(id);
  expect(store.eventLog.readEvents(id).filter(event => event.type === 'error'), timeline(id)).toEqual([]);
  expect(store.getRun(id)?.waitDeliveryFailures, timeline(id)).toBeUndefined();
}

/** A nudge reply whose squawk_done the tool refuses while the blocker stays: no done at its turn
 *  end, so a live worker's turn end opens the implicit re-check timer (`parkedOnWorkersTimer`). */
const refusedDoneReply = () => `${toolCall('squawk_done', {})} ${thenSay('Still done.')}`;
/** Where a refused reply's turn end leaves the run: parked on the timer a turn end opens while
 *  workers run (`monitoring-line`), or, once that turn spent the run's wake budget or its nudge, on
 *  Squawk's human wait. Never on the completion wait: the tool refused the done. */
const parkedOnWorkersTimer = (id: string) => workerWaits(id).length === 0 && (parkedOn(id, viaOf(id, WAIT_VIA['monitoring-line'])) || gated(id));

export function closedCells(runners: string[], it: typeof registerTest = registerTest): void {
  for (const runner of runners) {
    // The wire acknowledges an input with an HTTP reply apart from its turn frames, so a held
    // acknowledgement outlives the turn (F7 reads the same fact).
    const httpAck = runnerDefinition(runner).facts.transport === 'http';
    for (const legacy of [false, true]) {
      it(`${runner} U22c a refusal whose reopened sessions keep closing cleanly is queued once, stops at the delivery bound, and Continue delivers it once${legacy ? ' (legacy Finish)' : ''}`, async () => {
        retryAtOnce();
        const { p, w } = await parentWithWorker(runner, 'U22c');
        const refusal = `Workers are still live: ${w.id}.`;
        const refusals = () => store.getRun(p.id)?.agentInputs?.filter(input => input.text.includes(refusal)) ?? [];
        const wakes = store.getRun(p.id)?.automaticWakes ?? 0;
        if (legacy) {
          const delegation = store.getRun(p.id)!.delegation!;
          if (delegation.role !== 'root') throw Error('root fixture');
          store.commitDelegation([{ id: p.id, delegation: { ...delegation, finishRequestedAt: new Date().toISOString() } }]);
        }
        const hold = holdRefusalTurns(runner);
        sessionOf(p.id).end();
        await refusalDeliveryBound(runner, p.id, 'U22c', refusal);
        // Each attempt is a scheduler continuation carrying the refusal on Turn 1 that closed before Turn 1 ended.
        expect(prompted(runner, refusal)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS);
        expect(prompted(runner, 'Resume to receive')).toEqual([]);
        expect(refusals()).toEqual([expect.objectContaining({ source: 'lifecycle' })]);
        expect(refusals()[0]!.deliveredAt).toBeUndefined();
        expect(nudgeNotes(p.id)).toHaveLength(1);
        expect(store.getRun(p.id)?.automaticWakes).toBe(wakes + 1);
        expect(retryClock.pending).toBe(0);
        expect(store.getRun(p.id)?.delegation).not.toHaveProperty('finishRequestedAt');
        hold.open();
        expect(manager.continueRun(p.id, { text: 'go on' })).toEqual({ ok: true });
        await refusalStep(runner, p.id, 'U22c: Continue native refusal receipt', () => prompted(runner, refusal).length > MAX_WAKE_DELIVERY_ATTEMPTS);
        await refusalStep(runner, p.id, 'U22c: Continue delivery checkpoint', () => refusals()[0]?.deliveredAt !== undefined);
        expect(prompted(runner, refusal)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS + 1);
        expect(refusals()).toHaveLength(1);
        await refusalStep(runner, p.id, 'U22c: Continue final park', () => store.getRun(p.id)?.status === 'waiting');
      });
    }

    it(`${runner} U22f a refusal whose reopened session closes once counts the failure, and its delivery clears it`, async () => {
      retryAtOnce();
      const hold = holdRefusalTurns(runner, refusedDoneReply());
      const { p, w } = await parentWithWorker(runner);
      const refusal = `Workers are still live: ${w.id}.`;
      const refusals = () => store.getRun(p.id)?.agentInputs?.filter(input => input.text.includes(refusal)) ?? [];
      // With no backoff the retry delivers at once and clears the count, so a poll can miss it: the
      // store's own writes record that it was counted.
      let counted = false;
      const countOnce = (run: RunRecord) => { if (run.id === p.id && run.waitDeliveryFailures === 1) counted = true; };
      const stopCountOnce = onRunWrite(store.lifecycle, countOnce);
      try {
        sessionOf(p.id).end();
        await closeHeldRefusalAttempts(runner, p.id, 'U22f', refusal, 1, 0, () => hold.releaseNext());
        await until(() => counted);
        hold.open();
        await until(() => prompted(runner, refusal).length >= 2 && parkedOnWorkersTimer(p.id) && refusals()[0]?.deliveredAt !== undefined);
        expect(refusals()).toEqual([expect.objectContaining({ deliveredAt: expect.any(String) })]);
        expect(prompted(runner, refusal)).toHaveLength(2);
        expect(prompted(runner, 'Resume to receive')).toEqual([]);
        expect(store.getRun(p.id)?.waitDeliveryFailures).toBeUndefined();
      } finally {
        stopCountOnce();
      }
    });

    // hearsay-tools/cezarion#1301: a refusal is known by its persisted input, so both bounds that
    // hold it, the nudge's reply bound and the delivery retry of sessions that close before it, last
    // past a run that failed at the delivery bound (U22k: Continue delivers it) and a restart (U22r).
    // The silent variant skips a runner U22s exempts.
    for (const variant of ['silent', 'closing'] as const) {
      const how = variant === 'silent' ? 'as the nudge: a harness that never answers parks at the reply bound'
        : 'with the delivery retry: a session that closes before it counts a failure, and one copy is delivered';
      // On a wire that acknowledges an input apart from its turn frames (OpenCode's HTTP reply), the
      // silent variant opens as in the merge-group failure of hearsay-tools/squawk#3508: the opening
      // no-wait nudge's HTTP acknowledgement is held, its reply bound expires and parks the parent,
      // and the session closes at that park.
      const heldOpening = httpAck && variant === 'silent';
      const cell = async (release: () => void) => {
        if (variant === 'silent' && exemptionFor('U22s', runner)) {
          expect(exemptionFor('U22s', runner)?.kind).toBe('capability-absent');
          if (runnerDefinition(runner).mock.promptResponseEndsTurn) await assertPromptResponseCompletion(runner);
          return;
        }
        retryAtOnce();
        const silence = variant === 'silent' ? silenceRefusals() : undefined;
        const hold = variant === 'closing' ? holdRefusalTurns(runner, refusedDoneReply()) : undefined;
        const opening = heldOpening ? closeAtOpeningPark(release) : undefined;
        const [{ p, w }] = await Promise.all([parentWithWorker(runner, 'U22k'), opening && silence!.expireReply()]);
        // The aborted nudge carried no input: the close charged nothing and failed nothing.
        if (opening) expectOpeningClosedClean(p.id, opening());
        const refusal = `Workers are still live: ${w.id}.`;
        const refusals = () => store.getRun(p.id)?.agentInputs?.filter(input => input.text.includes(refusal)) ?? [];
        sessionOf(p.id).end();
        await refusalDeliveryBound(runner, p.id, 'U22k', refusal);
        expect(prompted(runner, refusal)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS);
        expect(prompted(runner, 'Resume to receive')).toEqual([]);
        expect(refusals()).toHaveLength(1);
        expect(refusals()[0]!.deliveredAt).toBeUndefined();
        const beforeContinue = prompted(runner, refusal).length;
        let closes = variant === 'closing' ? 1 : 0;
        const closeContinueAtTurnEnd = ({ runId, event }: { runId: string; event: { type: string } }) => {
          if (runId !== p.id || event.type !== 'turn-end' || !closes || !refusals().some(input => !input.deliveredAt)) return;
          closes--;
          sessionOf(p.id).end();
        };
        const stopCloseContinue = store.lifecycle.subscribe({ 'run.event': closeContinueAtTurnEnd });
        onTestFinished(() => { stopCloseContinue(); });
        hold?.open();
        expect(manager.continueRun(p.id, { text: 'go on' })).toEqual({ ok: true });
        if (variant === 'closing') {
          await refusalStep(runner, p.id, 'U22k: Continue session close', () => closes === 0);
        }
        await refusalStep(runner, p.id, 'U22k: Continue native refusal receipt', () => prompted(runner, refusal).length > beforeContinue);
        // The prompt record and the reply bound can both precede the native ACK that writes
        // `deliveredAt` (OpenCode's HTTP reply): wait for that checkpoint before the bound fires.
        await refusalStep(runner, p.id, 'U22k: Continue delivery checkpoint', () => refusals()[0]?.deliveredAt !== undefined);
        if (variant === 'silent') {
          await silence!(runner, refusal, { after: beforeContinue });
          await refusalStep(runner, p.id, 'U22k: Continue no-reply final park', () => noReplyNotes(p.id).length === 1 && gated(p.id));
          expect(humanOpen(p.id)).toEqual([expect.objectContaining({ source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'] })]);
          expect(semaphore.busy()).toBe(0);
        } else {
          // The reply's done is refused by the tool, and its turn end parks on the live workers' timer.
          await refusalStep(runner, p.id, 'U22k: Continue final park', () => prompted(runner, refusal).length > beforeContinue && parkedOnWorkersTimer(p.id));
          expect(closes).toBe(0);
          expect(store.getRun(p.id)?.waitDeliveryFailures).toBeUndefined();
        }
        expect(prompted(runner, refusal)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS + 1);
        expect(refusals()).toEqual([expect.objectContaining({ deliveredAt: expect.any(String) })]);
        expect(nudgeNotes(p.id)).toHaveLength(1);
      };
      it(`${runner} U22k after a refusal failed at the delivery bound, Continue delivers it ${how}`, () =>
        heldOpening ? withHeldAck(runner, cell, noWaitNudge().slice(0, 40)) : cell(() => {}));

      it(`${runner} U22r after a restart, a refusal queued for a closed session is delivered ${how}`, async () => {
        if (variant === 'silent' && exemptionFor('U22s', runner)) {
          expect(exemptionFor('U22s', runner)?.kind).toBe('capability-absent');
          if (runnerDefinition(runner).mock.promptResponseEndsTurn) await assertPromptResponseCompletion(runner);
          return;
        }
        let silence = variant === 'silent' ? silenceRefusals() : undefined;
        const hold = variant === 'closing' ? holdRefusalTurns(runner, refusedDoneReply()) : undefined;
        const { p, w } = await parentWithWorker(runner);
        const refusal = `Workers are still live: ${w.id}.`;
        const refusals = () => store.getRun(p.id)?.agentInputs?.filter(input => input.text.includes(refusal)) ?? [];
        // The disk as the refusal was queued and charged, before any session took it: a crash there.
        let disk: ReturnType<typeof readPersistedRuns> | undefined, events: Map<string, string> | undefined;
        const capture = ({ runId, event }: { runId: string; event: { type: string; message?: unknown } }) => {
          if (runId !== p.id || disk || event.type !== 'note' || !String(event.message).startsWith(COMPLETION_NUDGE_NOTE)) return;
          events = eventCheckpoint();
          disk = readPersistedRuns(join(root, '.ai/squawk'));
        };
        const stopCapture = store.lifecycle.subscribe({ 'run.event': capture });
        sessionOf(p.id).end();
        await until(() => disk !== undefined);
        stopCapture();
        // Install the post-restart silence clock before restart so it captures the Turn 1 reply timer.
        if (variant === 'silent') silence = silenceRefusals();
        else retryAtOnce();
        const before = prompted(runner, refusal).length;
        await restart(false, disk, events);
        expect(refusals()).toEqual([expect.objectContaining({ source: 'lifecycle' })]);
        if (variant === 'silent') {
          await silence!(runner, refusal, { after: before });
          await until(() => noReplyNotes(p.id).length === 1 && gated(p.id));
          checkpoint('u22r-refusal-delivered-and-reparked');
          await until(() => refusals().some(input => !!input.deliveredAt) && gated(p.id));
          expect(humanOpen(p.id)).toEqual([expect.objectContaining({ source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'] })]);
          expect(semaphore.busy()).toBe(0);
          expect(prompted(runner, refusal).length - before).toBe(1);
        } else {
          await closeHeldRefusalAttempts(runner, p.id, 'U22r', refusal, 1, before, () => hold!.releaseNext());
          await until(() => (store.getRun(p.id)?.waitDeliveryFailures ?? 0) >= 1 || prompted(runner, refusal).length >= before + 2);
          hold!.open();
          await until(() => prompted(runner, refusal).length >= before + 2 && parkedOnWorkersTimer(p.id) &&
            refusals().some(input => !!input.deliveredAt) && store.getRun(p.id)?.waitDeliveryFailures === undefined);
          expect(prompted(runner, refusal).length - before).toBe(2);
        }
        expect(prompted(runner, 'Resume to receive')).toEqual([]);
        expect(refusals()).toEqual([expect.objectContaining({ deliveredAt: expect.any(String) })]);
        expect(nudgeNotes(p.id)).toHaveLength(1);
      });
    }

    // hearsay-tools/cezarion#1301: Stop discards a refusal a closed session still owes, as it
    // discards the run's waits, so a Continue after it never delivers a stale refusal.
    it(`${runner} U22x Stop retires a refusal a closed session still owes, and Continue does not deliver it`, async () => {
      retryAtOnce();
      const hold = holdRefusalTurns(runner);
      const { p, w } = await parentWithWorker(runner, 'U22x');
      const refusal = `Workers are still live: ${w.id}.`;
      const refusals = () => store.getRun(p.id)?.agentInputs?.filter(input => input.text.includes(refusal)) ?? [];
      sessionOf(p.id).end();
      await refusalDeliveryBound(runner, p.id, 'U22x', refusal);
      expect(refusals()).toEqual([expect.objectContaining({ purpose: 'completion-refusal' })]);
      expect(refusals()[0]!.deliveredAt).toBeUndefined();
      expect(manager.cancel(p.id)).toBe(true);
      expect(refusals()).toEqual([]);
      expect(store.getRun(p.id)?.status).toBe('failed');
      expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'note' && event.message === REFUSAL_DISCARDED_NOTE)).toHaveLength(1);
      hold.open();
      expect(manager.continueRun(p.id, { text: 'go on' })).toEqual({ ok: true });
      await refusalStep(runner, p.id, 'U22x: Continue native receipt', () => prompted(runner, 'go on').length > 0);
      await refusalStep(runner, p.id, 'U22x: Continue final park', () => prompted(runner, 'go on').length > 0 && store.getRun(p.id)?.status === 'waiting');
      expect(prompted(runner, refusal)).toHaveLength(MAX_WAKE_DELIVERY_ATTEMPTS);
      expect(nudgeNotes(p.id)).toHaveLength(1);
    });

    // hearsay-tools/cezarion#1301: a worker keeps its one no-wait nudge; the next turn end with no
    // wait or done asks its parent, and the parent's reply resumes it, charged to its budget.
    it(`${runner} U24 a worker's second no-wait turn end asks its parent, and the reply resumes it`, async () => {
      nativeWire(runner);
      const { p, service, callerFor } = await delegatingParent({ task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner, permissions: ['spawn', 'wait', 'steer'] });
      await until(() => store.getRun(p.id)?.status === 'waiting');
      const w = await worker(p.id, HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner);
      manager.enqueueOwnedRun(w.id);
      const routed = () => store.eventLog.readEvents(w.id).find(event => event.type === 'supervisor-question-notified');
      await until(() => routed() !== undefined && store.getRun(w.id)?.status === 'waiting');
      const question = WORKER_FALLBACK_QUESTION(w.id);
      const askSeq = asks(w.id)[0]!.seq;
      expect(store.eventLog.readEvents(w.id).filter(event => event.type === 'note' && String(event.message).startsWith(NO_WAIT_NUDGE_NOTE))).toHaveLength(1);
      expect(asks(w.id)).toEqual([expect.objectContaining({ questions: [{ header: WORKER_FALLBACK_HEADER, question }] })]);
      expect(humanOpen(w.id)).toEqual([expect.objectContaining({ source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'], askSeq })]);
      expect(routed()).toMatchObject({ askSeq, supervisorRunId: p.id });
      // The lifecycle notice lands in the supervisor's inbox and wakes it (hearsay-tools/squawk#4779).
      const noticeId = String(routed()!.noticeId);
      expect(store.getRun(p.id)?.agentInputs?.find(input => input.id === noticeId)).toMatchObject({ source: 'lifecycle' });
      await until(() => delivered(p.id, noticeId) && prompted(runner, question).length > 0);
      const wakes = store.getRun(w.id)?.automaticWakes ?? 0;
      const parentCaller = callerFor(p.id);
      const fallback = humanOpen(w.id)[0]!.id;
      const commits = recordCommits(join(root, '.ai/squawk'));
      const replyId = questionAnswerInputId(w.id, askSeq);
      await service.answer(parentCaller, { workerId: w.id }, { askSeq, text: `${WORKER_FALLBACK_HEADER}: cez-dev` });
      await until(() => store.eventLog.readEvents(w.id).some(event => event.type === 'human-input-delivered' && event.source === 'parent' && event.askSeq === askSeq));
      expect(store.eventLog.readEvents(w.id).filter(event => event.type === 'note' && String(event.message).startsWith(WORKER_FALLBACK_REPLY_NOTE)))
        .toEqual([expect.objectContaining({ message: `${WORKER_FALLBACK_REPLY_NOTE} (${wakes + 1}/${MAX_AUTO_CONTINUES})` })]);
      await until(() => prompted(runner, `${WORKER_FALLBACK_HEADER}: cez-dev`).length > 0);
      // hearsay-tools/cezarion#1805: whichever way the reply reaches the worker (its live session, or a
      // continuation that opens with it), a reopened store never reads the charge or the answered
      // question without the reply delivered or owed, nor the reply read with the question still open.
      const reply = (row: RunRecord) => row.agentInputs?.find(input => input.id === replyId);
      const owed = (row: RunRecord) => !!reply(row)?.deliveredAt || row.continuationMessage?.agentInputId === replyId;
      commits.expectEveryCommit(w.id, row => row.automaticWakes !== wakes + 1 || owed(row), 'the reply\'s charge and its delivery');
      commits.expectEveryCommit(w.id, row => !row.lastWaits?.some(wait => wait.id === fallback && wait.phase === 'delivered') || owed(row), 'the answered question and its reply');
      commits.expectEveryCommit(w.id, row => !reply(row)?.consumedAt || !row.waits?.some(wait => wait.id === fallback), 'the read reply and its question');
    });

    // hearsay-tools/cezarion#1805: the reply opens a continuation, and the opening turn's
    // acknowledgement reads the reply and answers the worker's question in one commit, so a reopened
    // store never reads the reply consumed with the question still open. hearsay-tools/squawk#5226:
    // the question is a card; the parent's reply submits it, and the card barrier's wake carries it.
    it(`${runner} U24r a parent's reply to a worker question card whose session closed opens a continuation that delivers it in one commit`, async () => {
      nativeWire(runner);
      const { p, service, callerFor } = await delegatingParent({ task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner, permissions: ['spawn', 'wait', 'steer'] });
      await until(() => store.getRun(p.id)?.status === 'waiting');
      const w = await worker(p.id, toolCall('squawk_ask', { context: ASK_CONTEXT, questions }), runner);
      manager.enqueueOwnedRun(w.id);
      const routed = () => store.eventLog.readEvents(w.id).find(event => event.type === 'supervisor-question-notified');
      await until(() => routed() !== undefined && parkedOnQuestion(w.id));
      const [question] = openQuestionCards(w.id);
      const barrier = cardBarrier(w.id)!;
      const askSeq = Number(routed()!.askSeq);
      expect(askSeqOf(question!)).toBe(askSeq);
      sessionOf(w.id).end();
      await until(() => !manager.isActive(w.id) && store.getRun(w.id)?.status === 'waiting');
      expect(openQuestionCards(w.id).map(card => card.id)).toEqual([question!.id]);
      expect(humanOpen(w.id)).toEqual([]);
      const commits = recordCommits(join(root, '.ai/squawk'));
      await service.answer(callerFor(p.id), { workerId: w.id }, { askSeq, text: 'Choice: Parser' });
      await until(() => store.eventLog.readEvents(w.id).some(event => event.type === 'human-input-delivered' && event.source === 'parent' && event.askSeq === askSeq));
      expect(questionCards(w.id).find(card => card.id === question!.id)).toMatchObject({ phase: 'submitted', resolvedBy: 'parent' });
      // The answer closed the question when it was submitted; what the continuation owes is the
      // barrier's wake that carries it.
      const wake = (row: RunRecord) => row.agentInputs?.find(input => input.id === barrier.id);
      await until(() => settled(w.id, barrier.id)?.phase === 'delivered' && prompted(runner, 'Choice: Parser').length > 0);
      expect(prompted(runner, 'Choice: Parser')).toHaveLength(1);
      commits.expectEveryCommit(w.id, row => !wake(row)?.consumedAt || !row.waits?.some(wait => wait.id === barrier.id), 'the read wake and its barrier');
      commits.expectEveryCommit(w.id, row => !row.lastWaits?.some(wait => wait.id === barrier.id && wait.phase === 'delivered') || !!wake(row)?.deliveredAt ||
        row.continuationMessage?.agentInputId === barrier.id, 'the answered question card and its wake');
    });

    // hearsay-tools/cezarion#1301: an automatic message to a worker supersedes Squawk's pending fallback
    // question, as the plain park it replaced let it through: it reaches the wire, the routed request
    // gets an outcome, and the parent's done is no longer blocked by the question.
    it(`${runner} U25 an automatic message supersedes a worker's fallback question`, async () => {
      nativeWire(runner);
      const p = await parent(HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner);
      await until(() => store.getRun(p.id)?.status === 'waiting');
      const delegation = store.getRun(p.id)!.delegation!;
      if (delegation.role !== 'root') throw Error('root fixture');
      store.commitDelegation([{ id: p.id, delegation: { ...delegation, permissions: [...delegation.permissions, 'steer'] } }]);
      const w = await worker(p.id, HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner);
      manager.enqueueOwnedRun(w.id);
      const routed = () => store.eventLog.readEvents(w.id).find(event => event.type === 'supervisor-question-notified');
      await until(() => routed() !== undefined && store.getRun(w.id)?.status === 'waiting');
      const askSeq = asks(w.id)[0]!.seq;
      const noticeId = String(routed()!.noticeId);
      expect(store.getRun(p.id)?.agentInputs?.find(entry => entry.id === noticeId)).toMatchObject({ source: 'lifecycle' });
      const text = 'automatic steer U25';
      const input = { id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId: p.id, text, createdAt: new Date().toISOString() };
      expect(manager.steerWorker(w.id, input)).toBe('queued');
      await until(() => prompted(runner, text).length > 0);
      expect(store.eventLog.readEvents(w.id).filter(event => event.type === 'human-ask-closed'))
        .toEqual([expect.objectContaining({ askSeq, reason: 'superseded' })]);
      expect(store.getRun(w.id)?.agentInputs?.find(entry => entry.id === input.id)).toMatchObject(input);
      // The steer's own turn may end without a wait and route a fresh fallback question before
      // these reads: only the superseded question is checked (hearsay-tools/cezarion#1301).
      expect(humanOpen(w.id).filter(wait => wait.askSeq === askSeq)).toEqual([]);
    });
  }
}
