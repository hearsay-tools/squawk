import '../server/start-task-card.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../core/created-runners.testkit.ts';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { CARD_BARRIER_OUTCOMES_MAX } from '@open-mercato/cezar-contract/waits';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import { blockingCardsCompletionObligation } from './run/card-barrier.ts';
import { recordQuestionAnswerBinding } from './run/pending-question-answer.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { withUsage } from '../server/runs-routes-helpers.ts';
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

    const submitted = await manager.submitCard(run.id, qCard!.id, { q_0: 'Staging', q_1: 'Ship after smoke tests' }, OPERATOR_ACTOR);
    expect(submitted).toMatchObject({ submitted: true, resumed: true });
    expect(submitted.card.phase).toBe('submitted');
    expect(submitted.card.outcomeSummary).toBe('Env: Staging\nNotes: Ship after smoke tests');
    expect(store.transcriptFacts.transcriptFacts(run.id).pendingAsk).toBeUndefined();
    expect(store.getRun(run.id)?.waits?.filter((w) => w.kind === WAIT_KIND.human && w.phase === WAIT_PHASE.open) ?? []).toHaveLength(0);
  });

  it('settles the linked question card when answered via legacy sendMessage or answerPendingQuestion (askSeq)', async () => {
    const { run, release } = await heldParent();
    await manager.squawkToolHandlers(run.id, toolGenerationOf(run.id)).ask({
      context: 'Pick a branch.',
      questions: [{ header: 'Branch', question: 'Which branch?', options: [{ label: 'main' }, { label: 'release' }] }],
    }, new AbortController().signal);
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const qCard = store.getRun(run.id)?.cards?.find((c) => c.kind === 'question' && c.phase === 'open');
    expect(qCard).toBeDefined();

    const askSeq = store.transcriptFacts.transcriptFacts(run.id).pendingAsk?.seq;
    expect(askSeq).toBeDefined();
    const res = manager.answerPendingQuestion(run.id, { text: 'Branch: release', source: 'user', askSeq });
    expect(res).toMatchObject({ ok: true, askSeq });
    const settledCard = store.getRun(run.id)?.cards?.find((c) => c.id === qCard!.id);
    expect(settledCard).toMatchObject({ phase: 'submitted', resolvedBy: 'operator', outcomeSummary: 'Branch: release' });
  });

  // hearsay-tools/squawk#5218: a Continue answers the ask of a task whose session closed. The ask
  // closes when the opening turn ends; the card must not stay open while that turn runs.
  it('settles the linked question card when a Continue accepts its answer, before the opening turn ends', async () => {
    const release = join(root, `answer-${randomUUID()}`);
    const wire = controlledWire({ humanAnswerGate: release });
    const run = await parent('mock:cezar-ask');
    await until(() => store.getRun(run.id)?.cards?.some((c) => c.kind === 'question' && c.phase === 'open') === true);
    const qCard = store.getRun(run.id)!.cards!.find((c) => c.kind === 'question')!;
    const askSeq = store.transcriptFacts.transcriptFacts(run.id).pendingAsk?.seq;
    expect(askSeq).toBeDefined();
    await restart();

    expect(manager.continueRun(run.id, { text: 'human answer mock:hold' }).ok).toBe(true);
    await until(() => wire.received() === 1);
    try {
      expect(store.getRun(run.id)?.cards?.find((c) => c.id === qCard.id))
        .toMatchObject({ phase: 'submitted', resolvedBy: 'operator', outcomeSummary: 'human answer mock:hold' });
      expect(store.transcriptFacts.transcriptFacts(run.id).pendingAsk?.seq).toBe(askSeq);
    } finally {
      writeFileSync(release, 'release');
    }
    await until(() => store.transcriptFacts.transcriptFacts(run.id).pendingAsk === undefined);
    expect(store.eventLog.readEvents(run.id).filter((event) => event.type === 'card.submitted')).toHaveLength(1);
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
    const first = await manager.submitCard(run.id, qCard!.id, { window: 'Tonight' }, OPERATOR_ACTOR);
    expect(first).toMatchObject({ submitted: true, resumed: false });
    expect(store.transcriptFacts.transcriptFacts(run.id).pendingAsk).toBeUndefined();
    expect(stateOf(store.getRun(run.id)!)).toBe('waiting:card');

    // Submit manual second -> resolves shared barrier ONCE with bundled outcomes in submission order
    const second = await manager.submitCard(run.id, manualRes.card.id, { note: 'Schema approved' }, OPERATOR_ACTOR);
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
    const submitted = await manager.submitCard(run.id, created.card.id, { go: 'Yes' }, OPERATOR_ACTOR);
    expect(submitted).toMatchObject({ submitted: true, resumed: true });
    expect(submitted.card.outcomeSummary).toBe('Go: Yes');
  });

  it('exempts the opening-answer question card from blocking_card_pending and reconciles crashed submitting question cards', async () => {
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

    // Ask-linked question cards defer to squawk_ask's human_question_pending gate (never double-block
    // workflows or answering continuations), while non-ask blocking cards still trigger blocking_card_pending.
    const baseCtx = { runId: run.id, run: parked, store, humanFinish: false, incomingRefused: false, sentRefused: false };
    expect(blockingCardsCompletionObligation.evaluate(baseCtx)).toBeUndefined();
    const directCard = { ...qCard!, id: '00000000-0000-4000-8000-000000000998', payload: { questions: [{ header: 'Mode', question: 'Auto or manual?' }] } };
    expect(blockingCardsCompletionObligation.evaluate({ ...baseCtx, run: { ...parked, cards: [directCard] } }))
      .toMatchObject({ code: 'blocking_card_pending' });

    // D2 + D3: startup reconcileRunCards reverts crashed submitting card with no persisted answer,
    // and finalizes it with reconstructed formatted outcome once answer delivery intent is persisted.
    const submitting = {
      ...qCard!,
      phase: 'submitting' as const,
      submitToken: '00000000-0000-4000-8000-000000000999',
      submittedValues: { q_0: 'Auto' },
    };
    const askSeq = store.transcriptFacts.transcriptFacts(run.id).pendingAsk!.seq;
    // Unrelated human continuation (not bound to this askSeq) must revert card to open so retry works.
    store.updateRun(run.id, {
      cards: [submitting],
      continuationMessage: { id: 'older-turn-cont', text: 'Earlier prompt', origin: 'human', createdAt: parked.createdAt },
    });
    await manager.recover(run.id);
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === qCard!.id)?.phase).toBe('open');

    // Bound human continuation for this askSeq finalizes card with reconstructed outcome.
    store.updateRun(run.id, {
      cards: [submitting],
      continuationMessage: { id: 'cont-1', text: 'Mode: Auto', origin: 'human', createdAt: parked.createdAt },
    });
    recordQuestionAnswerBinding(store, run.id, 'cont-1', askSeq);
    await manager.recover(run.id);
    const recovered = store.getRun(run.id)?.cards?.find((c) => c.id === qCard!.id);
    expect(recovered).toMatchObject({ phase: 'submitted', outcomeSummary: 'Mode: Auto' });
  });

  it('keeps question card open on refused delivery for retry and skips card creation when barrier is at outcome cap', async () => {
    const { run, release } = await heldParent();
    await manager.squawkToolHandlers(run.id, toolGenerationOf(run.id)).ask({
      context: 'Retry test.',
      questions: [{ header: 'Env', question: 'Which env?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
    }, new AbortController().signal);
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const qCard = store.getRun(run.id)!.cards!.find((c) => c.kind === 'question' && c.phase === 'open')!;

    // Transient delivery refusal (stopping run) reverts card to open instead of committing submitted.
    store.updateRun(run.id, { stopping: true });
    await expect(manager.submitCard(run.id, qCard.id, { q_0: 'Staging' }, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'incompatible_state' });
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === qCard.id)?.phase).toBe('open');

    // Clearing stopping allows clean retry.
    store.updateRun(run.id, { stopping: false });
    const retried = await manager.submitCard(run.id, qCard.id, { q_0: 'Staging' }, OPERATOR_ACTOR);
    expect(retried).toMatchObject({ submitted: true, resumed: true, card: { phase: 'submitted' } });

    // Barrier already at CARD_BARRIER_OUTCOMES_MAX (32) skips question card creation cleanly.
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
    await manager.squawkToolHandlers(capped.id, toolGenerationOf(capped.id)).ask({
      context: 'Capped barrier fallback.',
      questions: [{ header: 'Pick', question: 'A or B?', options: [{ label: 'A' }, { label: 'B' }] }],
    }, new AbortController().signal);
    releaseCapped();
    await until(() => store.getRun(capped.id)?.status === RUN_STATUS.waiting);
    expect(store.getRun(capped.id)?.cards?.some((c) => c.kind === 'question')).toBe(false);
  });
});
