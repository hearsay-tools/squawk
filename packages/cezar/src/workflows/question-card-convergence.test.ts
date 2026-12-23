import '../server/start-task-card.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../core/created-runners.testkit.ts';
import { observationClock } from '../core/observation-clock.testkit.ts';
import * as runners from '../core/runner-registry.ts';
import type { SessionOptions } from '../core/agent-runner.ts';
import type { UiEvent } from '../core/ui-events.ts';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { CARD_BARRIER_OUTCOMES_MAX, type CardWaitEntry } from '@open-mercato/cezar-contract/waits';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { openQuestionCardAsk } from '@open-mercato/cezar-contract/pending-ask';
import { OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import { blockingCardsCompletionObligation } from './run/card-barrier.ts';
import { questionCardAskSeq } from './run/question-cards.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { withUsage } from '../server/task-projections.ts';
import { IDLE_TIMEOUT_MS } from './run.ts';
import { stateOf } from './run-states.ts';
import {
  controlledWire,
  manager,
  parent,
  restart,
  root,
  store,
  toolGenerationOf,
  until,
  useWorkerWaitFixture,
} from './worker-wait-core.testkit.ts';
import { submitAsShown } from './run/submit-card.testkit.ts';

sealTestRunners(claudeRunner);

/**
 * Supervisor Cards Slice S4 convergence integration tests:
 * - `squawk_ask` syncs a `question` card on `RunRecord.cards` and projects `cardUis`
 * - Submitting the `question` card settles both the card and `ask.requested` / `HumanWaitEntry`
 * - Legacy `sendMessage` / `answerPendingQuestion (askSeq)` also settles the matching `question` card
 * - Combined `question` (`squawk_ask`) + blocking action card share one `kind: 'card'` barrier wait
 * - `squawk_action set (kind: 'question')` enforces `notify: 'never'` refusal and barrier rules
 */

async function heldParent() {
  const gate = join(root, `release-${randomUUID()}`);
  const wire = controlledWire({ firstResultGate: gate, replay: true });
  const run = await parent();
  await until(wire.initialReceived);
  return { run, release: () => writeFileSync(gate, 'release') };
}

function captureSessionCallbacks() {
  const callbacks = new Map<string, SessionOptions>();
  const create = runners.createRunner;
  vi.spyOn(runners, 'createRunner').mockImplementation(async (...args) => {
    const runner = await create(...args);
    const start = runner.startSession.bind(runner);
    vi.spyOn(runner, 'startSession').mockImplementation((spec, event, options) => {
      callbacks.set(spec.env!.HSQ_TASK_ID!, options ?? {});
      const session = start(spec, event, options);
      session.respondQuestion = vi.fn(() => true);
      return session;
    });
    return runner;
  });
  return callbacks;
}

async function setupBarrierNativeAsk(
  humanAnswerGate?: string,
  options?: { clearManualBeforeIdleClose?: boolean; closeOnIdle?: boolean },
) {
  const callbacks = captureSessionCallbacks();
  const idleClock = observationClock((delay) => delay === IDLE_TIMEOUT_MS && /armIdleTimer/.test(new Error().stack ?? ''));
  try {
    const firstGate = join(root, `release-${randomUUID()}`);
    const wire = controlledWire({ firstResultGate: firstGate, ...(humanAnswerGate ? { humanAnswerGate } : {}), replay: true });
    const run = await parent();
    await until(wire.initialReceived);
    const manualRes = await manager.handleCardAction(
      run.id,
      { action: 'set', kind: 'manual', title: 'Approve deploy', blocking: true, notify: 'while-open' },
      toolGenerationOf(run.id),
    );
    if (!manualRes.ok) throw new Error(manualRes.message);
    const onUiEvent = callbacks.get(run.id)?.onUiEvent;
    if (!onUiEvent) throw new Error(`No runner callback for ${run.id}`);
    onUiEvent({
      type: 'ask.requested',
      requestId: `native-ask-${randomUUID()}`,
      questions: [{ header: 'Choice', question: 'Which environment?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
    } satisfies UiEvent);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting
      && store.getRun(run.id)?.cards?.some((c) => c.kind === 'question' && c.phase === 'open') === true
      && (options?.closeOnIdle === false || idleClock.pending > 0));
    const qCard = store.getRun(run.id)!.cards!.find((c) => c.kind === 'question')!;
    const askSeq = questionCardAskSeq(qCard);
    expect(askSeq).toBeDefined();
    const barrier = store.getRun(run.id)!.waits!.find(
      (w): w is CardWaitEntry => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open,
    );
    expect(barrier?.cardIds).toEqual([manualRes.card.id, qCard.id]);
    expect(qCard.waitId).toBe(barrier!.id);
    if (options?.clearManualBeforeIdleClose) {
      const cleared = await manager.handleCardAction(run.id, { action: 'clear', cardId: manualRes.card.id }, toolGenerationOf(run.id));
      expect(cleared).toMatchObject({ ok: true });
      expect(store.getRun(run.id)?.waits?.find((w): w is CardWaitEntry => w.kind === WAIT_KIND.card && w.id === barrier!.id)?.cardIds).toEqual([qCard.id]);
    }
    if (options?.closeOnIdle !== false) {
      // Close the live session on idle without restarting the service: the native ask, its card, and
      // the card barrier stay open for the Continue that answers the ask.
      idleClock.fire(0);
      await until(() => !manager.isActive(run.id));
      // Release firstResultGate after idle close so the Continue's new wire process gates only on humanAnswerGate.
      writeFileSync(firstGate, 'release');
    }
    return {
      run,
      wire,
      manualCard: manualRes.card,
      qCard,
      askSeq: askSeq!,
      barrierId: barrier!.id,
      releaseFirst: () => writeFileSync(firstGate, 'release'),
    };
  } finally {
    idleClock.restore();
  }
}

describe('Supervisor Cards S4 question convergence', () => {
  useWorkerWaitFixture({});
  afterEach(() => { vi.restoreAllMocks(); });

  it('tracks squawk_ask as a question card, projects cardUis, and settles both card and ask on submitCard', async () => {
    const { run, release } = await heldParent();
    const askRes = await manager.squawkToolHandlers(run.id, toolGenerationOf(run.id)).ask({
      context: 'Choose rollout target and checks.',
      questions: [
        { id: 'env', header: 'Env', question: 'Which environment?', options: [{ label: 'Staging' }, { label: 'Prod' }] },
        { header: 'Notes', question: 'Any rollout notes?' },
      ],
    }, new AbortController().signal);
    expect(askRes).toMatchObject({ ok: true, wait_id: expect.any(String) });
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);

    const parked = store.getRun(run.id)!;
    const qCard = parked.cards?.find((c) => c.kind === 'question' && c.phase === 'open');
    expect(qCard).toBeDefined();
    expect(qCard).toMatchObject({ blocking: true, notify: 'while-open', authority: 'supervisor', context: 'Choose rollout target and checks.' });
    const projected = withUsage(parked);
    expect(projected.cardUis?.[qCard!.id]).toMatchObject({
      submitLabel: 'Answer',
      fields: [
        { id: 'q_0', type: 'single_select', header: 'Env', required: true },
        { id: 'q_1', type: 'text', header: 'Notes', required: true },
      ],
    });

    const submitted = await submitAsShown(manager, store, run.id, qCard!.id, { q_0: 'Staging', q_1: 'Ship after smoke tests' }, OPERATOR_ACTOR);
    expect(submitted).toMatchObject({ submitted: true, resumed: true });
    expect(submitted.card.phase).toBe('submitted');
    expect(submitted.card.outcomeSummary).toBe('Env: Staging\nNotes: Ship after smoke tests');
    expect(store.transcriptFacts.transcriptFacts(run.id).pendingAsk).toBeUndefined();
    expect(store.getRun(run.id)?.waits?.filter((w) => w.kind === WAIT_KIND.human && w.phase === WAIT_PHASE.open) ?? []).toHaveLength(0);
  });

  // The barrier wait commits before the card: the first commit already enters Needs you with no
  // question, so the card's own write is the one that opens the question.
  it('reports the first squawk_ask of a running task as one question, with its content', async () => {
    const { run, release } = await heldParent();
    const opened: Array<{ taskState: string | undefined; ask: ReturnType<typeof openQuestionCardAsk> }> = [];
    const unsubscribe = store.lifecycle.subscribe({ 'run.attention-changed': ({ run: changed, previous, current }) => {
      if (!previous.asksQuestion && current.asksQuestion) opened.push({ taskState: current.taskState, ask: openQuestionCardAsk(changed) });
    } });
    try {
      const questions = [{ header: 'Target', question: 'Which target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }];
      await manager.squawkToolHandlers(run.id, toolGenerationOf(run.id)).ask({ context: 'Pick a target.', questions }, new AbortController().signal);
      release();
      await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
      expect(opened).toHaveLength(1);
      expect(opened[0]!.taskState).toBe('needs-you');
      expect(opened[0]!.ask).toMatchObject({ questions, context: 'Pick a target.' });
    } finally {
      unsubscribe();
    }
  });

  it('settles the linked question card when answered via answerPendingQuestion (askSeq)', async () => {
    const { run, release } = await heldParent();
    await manager.squawkToolHandlers(run.id, toolGenerationOf(run.id)).ask({
      context: 'Pick a branch.',
      questions: [{ header: 'Branch', question: 'Which branch?', options: [{ label: 'main' }, { label: 'release' }] }],
    }, new AbortController().signal);
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const qCard = store.getRun(run.id)?.cards?.find((c) => c.kind === 'question' && c.phase === 'open');
    expect(qCard).toBeDefined();

    // hearsay-tools/squawk#5226: the card keeps its ask's seq; the transcript fold no longer holds it.
    const askSeq = questionCardAskSeq(qCard!);
    expect(askSeq).toBe(store.eventLog.readEvents(run.id).find((event) => event.type === 'ask.requested')?.seq);
    const res = manager.answerPendingQuestion(run.id, { text: 'Branch: release', source: 'user', askSeq });
    expect(res).toMatchObject({ ok: true, askSeq });
    const settledCard = store.getRun(run.id)?.cards?.find((c) => c.id === qCard!.id);
    expect(settledCard).toMatchObject({ phase: 'submitted', resolvedBy: 'operator', outcomeSummary: 'Branch: release' });
    // The answer is the person's message, and it names the question it answers.
    expect(store.eventLog.readEvents(run.id).filter((event) => event.type === 'user-message').at(-1)).toMatchObject({ text: 'Branch: release', askSeq });
  });

  // hearsay-tools/squawk#5218, hearsay-tools/squawk#5226: the question card and its barrier survive a
  // restart that closed the session. Its answer submits the card and resumes the run once with it.
  it('settles the question card when its answer resumes a run whose session closed, and wakes the agent once', async () => {
    const release = join(root, `answer-${randomUUID()}`);
    const wire = controlledWire({ humanAnswerGate: release });
    const run = await parent('mock:cezar-ask');
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting
      && store.getRun(run.id)?.cards?.some((c) => c.kind === 'question' && c.phase === 'open') === true);
    const qCard = store.getRun(run.id)!.cards!.find((c) => c.kind === 'question')!;
    const askSeq = questionCardAskSeq(qCard);
    expect(askSeq).toBeDefined();
    await restart();

    expect(manager.answerPendingQuestion(run.id, { askSeq, text: 'human answer mock:hold', source: 'user' })).toMatchObject({ ok: true, askSeq });
    await until(() => wire.received() === 1);
    try {
      expect(store.getRun(run.id)?.cards?.find((c) => c.id === qCard.id))
        .toMatchObject({ phase: 'submitted', resolvedBy: 'operator', outcomeSummary: 'human answer mock:hold' });
      expect(store.transcriptFacts.transcriptFacts(run.id).pendingAsk).toBeUndefined();
    } finally {
      writeFileSync(release, 'release');
    }
    await until(() => store.getRun(run.id)?.status !== RUN_STATUS.running);
    expect(store.eventLog.readEvents(run.id).filter((event) => event.type === 'card.submitted')).toHaveLength(1);
    expect(wire.received()).toBe(1);
  });

  const cardBarrier = (runId: string, barrierId: string) =>
    store.getRun(runId)?.waits?.find((w): w is CardWaitEntry => w.kind === WAIT_KIND.card && w.id === barrierId);
  const deliveredBarrier = (runId: string, barrierId: string) =>
    store.getRun(runId)?.lastWaits?.find((w): w is CardWaitEntry => w.kind === WAIT_KIND.card && w.id === barrierId && w.phase === WAIT_PHASE.delivered);
  const expectSettledDetached = (runId: string, cardId: string, outcomeSummary: string) => {
    const card = store.getRun(runId)?.cards?.find((c) => c.id === cardId);
    expect(card).toMatchObject({ phase: 'submitted', resolvedBy: 'operator', outcomeSummary });
    expect(card?.waitId).toBeUndefined();
  };

  // hearsay-tools/squawk#5222: a barrier-joined ask-linked question card settles at Continue
  // acceptance (before the opening turn ends), leaves the barrier open on the other blocking card
  // with no duplicate outcome, and delivers the answer once.
  it('settles a barrier-joined question card when a Continue accepts its answer and keeps the barrier on the other blocking card', async () => {
    const release = join(root, `answer-${randomUUID()}`);
    const { run, wire, manualCard, qCard, askSeq, barrierId } = await setupBarrierNativeAsk(release);

    expect(manager.answerPendingQuestion(run.id, {
      text: 'human answer mock:hold',
      source: 'user',
      askSeq,
      continueWith: { runner: 'claude' },
    })).toEqual({ ok: true, askSeq, state: 'queued' });
    await until(() => wire.received() === 1);
    try {
      expectSettledDetached(run.id, qCard.id, 'human answer mock:hold');
      expect(cardBarrier(run.id, barrierId)).toMatchObject({ phase: WAIT_PHASE.open, cardIds: [manualCard.id] });
      expect(cardBarrier(run.id, barrierId)?.outcomes ?? []).toHaveLength(0);
    } finally {
      writeFileSync(release, 'release');
    }

    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    expect(store.eventLog.readEvents(run.id).filter((event) => event.type === 'card.submitted' && event.cardId === qCard.id)).toHaveLength(1);
    expect(cardBarrier(run.id, barrierId)).toMatchObject({ phase: WAIT_PHASE.open, cardIds: [manualCard.id] });
    expect(cardBarrier(run.id, barrierId)?.outcomes ?? []).toHaveLength(0);

    // A restart before the other card closes must not re-attach the detached question card to the barrier.
    await restart();
    expect(cardBarrier(run.id, barrierId)).toMatchObject({ phase: WAIT_PHASE.open, cardIds: [manualCard.id] });
    expect(cardBarrier(run.id, barrierId)?.outcomes ?? []).toHaveLength(0);

    // Closing the other blocking card resolves the barrier once, with only its own outcome.
    expect(await submitAsShown(manager, store, run.id, manualCard.id, { note: 'Deploy approved' }, OPERATOR_ACTOR)).toMatchObject({ submitted: true, resumed: true });
    await until(() => Boolean(deliveredBarrier(run.id, barrierId)));
    expect(deliveredBarrier(run.id, barrierId)?.outcomes?.map((o) => o.cardId)).toEqual([manualCard.id]);
    const barrierInput = store.getRun(run.id)?.agentInputs?.find((i) => i.id === barrierId);
    expect(barrierInput?.text).toContain('Approve deploy');
    expect(barrierInput?.text).not.toContain('human answer mock:hold');
    expect(wire.received()).toBe(1);
  });

  // hearsay-tools/squawk#5222: when the other blocking card was already submitted before Continue,
  // detaching the question card resolves the barrier durably without waking while Continue starts,
  // and the prior card outcome is delivered after the opening turn without duplicating the answer.
  it('resolves a barrier with prior outcomes without waking while Continue starts when the question card was last open', async () => {
    const release = join(root, `answer-${randomUUID()}`);
    const { run, wire, manualCard, qCard, askSeq, barrierId } = await setupBarrierNativeAsk(release);

    expect(await submitAsShown(manager, store, run.id, manualCard.id, { note: 'Approved earlier' }, OPERATOR_ACTOR)).toMatchObject({ submitted: true, resumed: false });
    expect(cardBarrier(run.id, barrierId)).toMatchObject({ phase: WAIT_PHASE.open, cardIds: [qCard.id] });

    expect(manager.answerPendingQuestion(run.id, {
      text: 'human answer mock:hold',
      source: 'user',
      askSeq,
      continueWith: { runner: 'claude' },
    })).toEqual({ ok: true, askSeq, state: 'queued' });
    await until(() => wire.received() === 1);
    try {
      expectSettledDetached(run.id, qCard.id, 'human answer mock:hold');
      expect(cardBarrier(run.id, barrierId)).toMatchObject({ phase: WAIT_PHASE.resolved, cardIds: [] });
      expect(cardBarrier(run.id, barrierId)?.outcomes?.map((o) => o.cardId)).toEqual([manualCard.id]);
      expect(wire.received()).toBe(1);
    } finally {
      writeFileSync(release, 'release');
    }

    await until(() => Boolean(deliveredBarrier(run.id, barrierId)));
    expect(deliveredBarrier(run.id, barrierId)?.outcomes?.map((o) => o.cardId)).toEqual([manualCard.id]);
    expect(store.getRun(run.id)?.agentInputs?.find((i) => i.id === barrierId)?.text).not.toContain('human answer mock:hold');
    expect(wire.received()).toBe(1);
  });

  // hearsay-tools/squawk#5222: when another blocking card was cleared earlier so the question card
  // is the barrier's sole open card with no outcomes, Continue acceptance cancels the empty barrier
  // cleanly without queuing a wake.
  it('cancels an empty barrier without waking when the question card was its only remaining open card', async () => {
    const release = join(root, `answer-${randomUUID()}`);
    const { run, wire, qCard, askSeq, barrierId } = await setupBarrierNativeAsk(release, { clearManualBeforeIdleClose: true });

    expect(manager.answerPendingQuestion(run.id, {
      text: 'human answer mock:hold',
      source: 'user',
      askSeq,
      continueWith: { runner: 'claude' },
    })).toEqual({ ok: true, askSeq, state: 'queued' });
    await until(() => wire.received() === 1);
    try {
      expectSettledDetached(run.id, qCard.id, 'human answer mock:hold');
      expect(cardBarrier(run.id, barrierId)).toBeUndefined();
    } finally {
      writeFileSync(release, 'release');
    }

    await until(() => stateOf(store.getRun(run.id)!) !== 'running');
    expect(store.eventLog.readEvents(run.id).filter((event) => event.type === 'card.submitted' && event.cardId === qCard.id)).toHaveLength(1);
    expect(store.getRun(run.id)?.agentInputs?.some((i) => i.id === barrierId) ?? false).toBe(false);
    expect(wire.received()).toBe(1);
  });

  // hearsay-tools/squawk#5222: submitting a live native ask card beside another blocking card
  // delivers the answer directly via answerPendingQuestion and detaches the card from the barrier
  // (stripping waitId) so the barrier never repeats the answer when the other card closes.
  it('submitting a live native ask question card beside another blocking card detaches it without duplicating the barrier outcome', async () => {
    const { run, manualCard, qCard, barrierId, releaseFirst } = await setupBarrierNativeAsk(undefined, { closeOnIdle: false });

    const submitted = await submitAsShown(manager, store, run.id, qCard.id, { q_0: 'Staging' }, OPERATOR_ACTOR);
    expect(submitted).toMatchObject({ submitted: true, resumed: true, card: { phase: 'submitted' } });
    expect(submitted.card.waitId).toBeUndefined();
    expect(cardBarrier(run.id, barrierId)).toMatchObject({ phase: WAIT_PHASE.open, cardIds: [manualCard.id] });
    expect(cardBarrier(run.id, barrierId)?.outcomes ?? []).toHaveLength(0);

    releaseFirst();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    expect(await submitAsShown(manager, store, run.id, manualCard.id, { note: 'Deploy approved' }, OPERATOR_ACTOR)).toMatchObject({ submitted: true, resumed: true });
    await until(() => Boolean(deliveredBarrier(run.id, barrierId)));
    expect(deliveredBarrier(run.id, barrierId)?.outcomes?.map((o) => o.cardId)).toEqual([manualCard.id]);
    expect(store.getRun(run.id)?.agentInputs?.find((i) => i.id === barrierId)?.text).not.toContain('Choice: Staging');
  });

  it('joins squawk_ask and another blocking card in one shared barrier wait and resumes once on final submit', async () => {
    const { run, release } = await heldParent();
    const manualRes = await manager.handleCardAction(
      run.id,
      { action: 'set', kind: 'manual', title: 'Approve schema migration', blocking: true, notify: 'while-open' },
      toolGenerationOf(run.id),
    );
    if (!manualRes.ok) throw new Error(manualRes.message);
    await manager.squawkToolHandlers(run.id, toolGenerationOf(run.id)).ask({
      context: 'Need deploy window choice.',
      questions: [{ id: 'window', header: 'Window', question: 'Which window?', options: [{ label: 'Now' }, { label: 'Tonight' }] }],
    }, new AbortController().signal);
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);

    const parked = store.getRun(run.id)!;
    const qCard = parked.cards?.find((c) => c.kind === 'question' && c.phase === 'open');
    expect(qCard).toBeDefined();
    const barrier = parked.waits?.find((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open);
    expect(barrier?.kind === WAIT_KIND.card ? barrier.cardIds : []).toEqual([manualRes.card.id, qCard!.id]);

    // Submit question first -> settles linked ask but keeps barrier open on manual card (no premature wake)
    const first = await submitAsShown(manager, store, run.id, qCard!.id, { window: 'Tonight' }, OPERATOR_ACTOR);
    expect(first).toMatchObject({ submitted: true, resumed: false });
    expect(store.transcriptFacts.transcriptFacts(run.id).pendingAsk).toBeUndefined();
    expect(stateOf(store.getRun(run.id)!)).toBe('waiting:card');

    // Submit manual second -> resolves shared barrier ONCE with bundled outcomes in submission order
    const second = await submitAsShown(manager, store, run.id, manualRes.card.id, { note: 'Schema approved' }, OPERATOR_ACTOR);
    expect(second).toMatchObject({ submitted: true, resumed: true });
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.delivered)));
    const deliveredInput = store.getRun(run.id)?.agentInputs?.find((i) => i.text.includes('Window: Tonight') && i.text.includes('Approve schema migration'));
    expect(deliveredInput).toBeDefined();
    expect(deliveredInput!.text.indexOf('Window: Tonight')).toBeLessThan(deliveredInput!.text.indexOf('Approve schema migration'));
  });

  it('rejects notify: never on squawk_action(kind: question) and supports direct blocking question cards', async () => {
    const { run, release } = await heldParent();
    const refused = await manager.handleCardAction(
      run.id,
      {
        action: 'set',
        kind: 'question',
        title: 'Invalid notify',
        blocking: false,
        notify: 'never',
        payload: { questions: [{ header: 'Pick', question: 'Yes or no?' }] },
      },
      toolGenerationOf(run.id),
    );
    expect(refused).toMatchObject({ ok: false, code: 'invalid_card_policy' });

    const created = await manager.handleCardAction(
      run.id,
      {
        action: 'set',
        kind: 'question',
        title: 'Release signoff',
        payload: { questions: [{ id: 'go', header: 'Go', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'Hold' }] }] },
      },
      toolGenerationOf(run.id),
    );
    expect(created).toMatchObject({ ok: true, card: { kind: 'question', blocking: true, notify: 'while-open' } });
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    if (!created.ok) return;
    const submitted = await submitAsShown(manager, store, run.id, created.card.id, { go: 'Yes' }, OPERATOR_ACTOR);
    expect(submitted).toMatchObject({ submitted: true, resumed: true });
    expect(submitted.card.outcomeSummary).toBe('Go: Yes');
  });

  it('counts an open squawk_ask question card for blocking_card_pending and reverts a crashed submitting one to open', async () => {
    const { run, release } = await heldParent();
    await manager.squawkToolHandlers(run.id, toolGenerationOf(run.id)).ask({
      context: 'Pick rollout mode.',
      questions: [{ header: 'Mode', question: 'Auto or manual?', options: [{ label: 'Auto' }, { label: 'Manual' }] }],
    }, new AbortController().signal);
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);

    const parked = store.getRun(run.id)!;
    const qCard = parked.cards?.find((c) => c.kind === 'question' && c.phase === 'open');
    expect(qCard).toBeDefined();

    // hearsay-tools/squawk#5226 (spec R6, R8): a squawk_ask question is an ordinary blocking card, so it
    // holds squawk_done with blocking_card_pending; only operator Finish closes it (closeOnFinish).
    const baseCtx = { runId: run.id, run: parked, store, humanFinish: false, incomingRefused: false, sentRefused: false };
    expect(blockingCardsCompletionObligation.evaluate(baseCtx)).toMatchObject({ code: 'blocking_card_pending' });
    expect(blockingCardsCompletionObligation.evaluate({ ...baseCtx, humanFinish: true })).toBeUndefined();

    // Startup reconcileRunCards reverts a crashed submitting question card to open, as for any card
    // kind without reconcileSubmitting: no human continuation finalizes it (that was the ask fold's).
    const submitting = {
      ...qCard!,
      phase: 'submitting' as const,
      submitToken: '00000000-0000-4000-8000-000000000999',
      submittedValues: { q_0: 'Auto' },
    };
    store.updateRun(run.id, {
      cards: [submitting],
      continuationMessage: { id: 'cont-1', text: 'Mode: Auto', origin: 'human', createdAt: parked.createdAt },
    });
    await manager.recover(run.id);
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === qCard!.id)?.phase).toBe('open');

    // The reverted card takes its answer again.
    const retried = await submitAsShown(manager, store, run.id, qCard!.id, { q_0: 'Auto' }, OPERATOR_ACTOR);
    expect(retried).toMatchObject({ submitted: true, card: { phase: 'submitted', outcomeSummary: 'Mode: Auto' } });
  });

  it('keeps a question card open for retry after a refused submit and refuses squawk_ask when the barrier is at outcome cap', async () => {
    const { run, release } = await heldParent();
    await manager.squawkToolHandlers(run.id, toolGenerationOf(run.id)).ask({
      context: 'Retry test.',
      questions: [{ header: 'Env', question: 'Which env?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
    }, new AbortController().signal);
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const qCard = store.getRun(run.id)!.cards!.find((c) => c.kind === 'question' && c.phase === 'open')!;

    // hearsay-tools/squawk#5226: a squawk_ask answer is a card submit with no immediate delivery to
    // refuse; a refused submit (no answer given) reverts the card to open instead of committing it.
    await expect(submitAsShown(manager, store, run.id, qCard.id, {}, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === qCard.id)?.phase).toBe('open');

    // A retry with an answer submits it.
    const retried = await submitAsShown(manager, store, run.id, qCard.id, { q_0: 'Staging' }, OPERATOR_ACTOR);
    expect(retried).toMatchObject({ submitted: true, resumed: true, card: { phase: 'submitted' } });

    // Barrier already at CARD_BARRIER_OUTCOMES_MAX (32): squawk_ask is refused and opens no card.
    const { run: capped, release: releaseCapped } = await heldParent();
    const manualRes = await manager.handleCardAction(
      capped.id,
      { action: 'set', kind: 'manual', title: 'Last slot', blocking: true, notify: 'while-open' },
      toolGenerationOf(capped.id),
    );
    if (!manualRes.ok) throw new Error(manualRes.message);
    const openBarrier = store.getRun(capped.id)!.waits!.find(
      (w): w is Extract<typeof w, { kind: 'card' }> => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open,
    )!;
    const filledOutcomes = Array.from({ length: CARD_BARRIER_OUTCOMES_MAX - 1 }, (_, i) => ({
      cardId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      kind: 'manual',
      title: `Done ${i}`,
      resolvedBy: 'operator' as const,
      outcomeSummary: 'Done',
      resolvedAt: capped.createdAt,
    }));
    store.commitWait(capped.id, { ...openBarrier, outcomes: filledOutcomes });
    const refused = await manager.squawkToolHandlers(capped.id, toolGenerationOf(capped.id)).ask({
      context: 'Capped barrier fallback.',
      questions: [{ header: 'Pick', question: 'A or B?', options: [{ label: 'A' }, { label: 'B' }] }],
    }, new AbortController().signal);
    expect(refused).toMatchObject({ ok: false, code: 'unavailable' });
    releaseCapped();
    await until(() => store.getRun(capped.id)?.status === RUN_STATUS.waiting);
    expect(store.getRun(capped.id)?.cards?.some((c) => c.kind === 'question')).toBe(false);
    expect(store.getRun(capped.id)?.waits?.some((w) => w.kind === WAIT_KIND.human && w.phase === WAIT_PHASE.open)).toBe(false);
  });
});
