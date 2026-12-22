import '../server/start-task-card.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../core/created-runners.testkit.ts';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CardAttachment } from '@open-mercato/cezar-contract/card-attachments';
import { CARD_OPEN_LIMIT, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { CardWaitEntry } from '@open-mercato/cezar-contract/waits';
import { OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { artifactDirectory, publishArtifact } from '../task-files/artifact-kind.ts';
import { MAX_AUTO_CONTINUES } from './run.ts';
import { stateOf } from './run-states.ts';
import { LIVE_SESSION_PICK_REFUSAL } from './run/pending-question-answer.ts';
import { controlledWire, manager, parent, restart, root, store, toolGenerationOf, until, useWorkerWaitFixture } from './worker-wait-core.testkit.ts';
import { submitAsShown } from './run/submit-card.testkit.ts';

sealTestRunners(claudeRunner);

/**
 * Questions as ordinary Supervisor Cards (`.ai/specs/2026-12-10-questions-as-cards.md`,
 * hearsay-tools/squawk#5226): each `squawk_ask` opens its own blocking `question` card on the
 * card barrier; answers submit cards; the agent wakes once with every answer.
 */

const signal = () => new AbortController().signal;
const ask = (header: string, question: string) => ({
  context: `About ${header}.`,
  questions: [{ header, question, options: [{ label: 'Yes' }, { label: 'No' }] }],
});

async function heldParent() {
  const gate = join(root, `release-${randomUUID()}`);
  const wire = controlledWire({ firstResultGate: gate, replay: true });
  const run = await parent();
  await until(wire.initialReceived);
  return { run, wire, release: () => writeFileSync(gate, 'release') };
}

const tools = (runId: string) => manager.squawkToolHandlers(runId, toolGenerationOf(runId));
const questionCards = (runId: string): SupervisorCard[] => (store.getRun(runId)?.cards ?? []).filter((card) => card.kind === 'question');
const openQuestions = (runId: string) => questionCards(runId).filter((card) => card.phase === 'open');
const barrier = (runId: string) => store.getRun(runId)?.waits?.find((wait): wait is CardWaitEntry => wait.kind === WAIT_KIND.card && wait.phase === WAIT_PHASE.open);
const humanOpen = (runId: string) => store.getRun(runId)?.waits?.filter((wait) => wait.kind === WAIT_KIND.human && wait.phase === WAIT_PHASE.open) ?? [];

async function opened(runId: string, request: ReturnType<typeof ask> & { attachments?: CardAttachment[] }): Promise<{ waitId: string; cardId: string }> {
  const answer = await tools(runId).ask(request, signal());
  if (!answer.ok) throw new Error(`squawk_ask refused: ${answer.code}`);
  return { waitId: answer.wait_id, cardId: answer.card_id };
}

describe('questions as cards (hearsay-tools/squawk#5226)', () => {
  useWorkerWaitFixture({});
  afterEach(() => { vi.restoreAllMocks(); });

  it('R1: two different asks in one turn open two cards on one barrier and no human wait', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    const second = await opened(run.id, ask('Docs', 'Update the docs?'));
    expect(second.cardId).not.toBe(first.cardId);
    expect(second.waitId).toBe(first.waitId);
    expect(openQuestions(run.id).map((card) => card.id)).toEqual([first.cardId, second.cardId]);
    expect(barrier(run.id)?.cardIds).toEqual([first.cardId, second.cardId]);
    expect(humanOpen(run.id)).toEqual([]);
    // Each card keeps its own ask: `--ask N` reaches it.
    const asks = store.eventLog.readEvents(run.id).filter((event) => event.type === 'ask.requested');
    expect(asks.map((event) => event.cardId)).toEqual([first.cardId, second.cardId]);
    expect(questionCards(run.id).find((card) => card.payload.askSeq === asks[1]!.seq)?.id).toBe(second.cardId);
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
  });

  it('R1: a different ask after the first is shown opens a second card and leaves the first unchanged', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    const shown = questionCards(run.id).find((card) => card.id === first.cardId);
    expect(shown).toMatchObject({ blocking: true, notify: 'while-open' });
    const second = await opened(run.id, ask('Env', 'Ship to production?'));
    expect(second.cardId).not.toBe(first.cardId);
    expect(questionCards(run.id).find((card) => card.id === first.cardId)).toEqual(shown);
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
  });

  it('R1: an exact repeat returns the same card and wait id and opens nothing new', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    const again = await opened(run.id, ask('Env', 'Ship to staging?'));
    expect(again).toEqual(first);
    expect(questionCards(run.id)).toHaveLength(1);
    expect(store.eventLog.readEvents(run.id).filter((event) => event.type === 'ask.requested')).toHaveLength(1);
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
  });

  it('R2: the agent withdraws a shown question with squawk_action clear or squawk_cancel_wait', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    const second = await opened(run.id, ask('Docs', 'Update the docs?'));
    const cleared = await manager.handleCardAction(run.id, { action: 'clear', cardId: first.cardId }, toolGenerationOf(run.id));
    expect(cleared).toMatchObject({ ok: true });
    expect(questionCards(run.id).find((card) => card.id === first.cardId)).toMatchObject({ phase: 'cleared' });
    expect(barrier(run.id)?.cardIds).toEqual([second.cardId]);
    expect(manager.cancelWait(run.id, second.cardId, toolGenerationOf(run.id))).toMatchObject({ cancelled: true });
    expect(questionCards(run.id).find((card) => card.id === second.cardId)).toMatchObject({ phase: 'cleared' });
    expect(barrier(run.id)).toBeUndefined();
    release();
  });

  it('R3: two open questions answered by card submit and by askSeq wake the agent once with both answers', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    const second = await opened(run.id, ask('Docs', 'Update the docs?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    const submitted = await submitAsShown(manager, store, run.id, first.cardId, { q_0: 'Yes' }, OPERATOR_ACTOR);
    expect(submitted).toMatchObject({ submitted: true, resumed: false });
    expect(stateOf(store.getRun(run.id)!)).toBe('waiting:card');
    const secondSeq = questionCards(run.id).find((card) => card.id === second.cardId)!.payload.askSeq as number;
    expect(manager.answerPendingQuestion(run.id, { text: 'Docs: No', source: 'user', askSeq: secondSeq }))
      .toEqual({ ok: true, askSeq: secondSeq, state: 'delivered' });
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((wait) => wait.kind === WAIT_KIND.card && wait.id === first.waitId && wait.phase === WAIT_PHASE.delivered)));
    const wakes = store.getRun(run.id)?.agentInputs?.filter((input) => input.text.includes('Env: Yes') || input.text.includes('Docs: No')) ?? [];
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.text).toContain('Env: Yes');
    expect(wakes[0]!.text).toContain('Docs: No');
  });

  it('R3: a person\'s answer, by card submit or by askSeq, is their message in the transcript before its receipt', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    const second = await opened(run.id, ask('Docs', 'Update the docs?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    const seqOf = (cardId: string) => questionCards(run.id).find((card) => card.id === cardId)!.payload.askSeq as number;
    await submitAsShown(manager, store, run.id, first.cardId, { q_0: 'Yes' }, OPERATOR_ACTOR);
    expect(manager.answerPendingQuestion(run.id, { text: 'Docs: No', source: 'user', askSeq: seqOf(second.cardId) })).toMatchObject({ ok: true });
    const answers = store.eventLog.readEvents(run.id).filter((event) => event.type === 'user-message' || event.type === 'human-input-delivered')
      .map((event) => event.type === 'user-message' ? { type: event.type, text: event.text } : { type: event.type, askSeq: event.askSeq, source: event.source });
    expect(answers.slice(-4)).toEqual([
      { type: 'user-message', text: expect.stringContaining('Yes') },
      { type: 'human-input-delivered', askSeq: seqOf(first.cardId), source: 'human' },
      { type: 'user-message', text: 'Docs: No' },
      { type: 'human-input-delivered', askSeq: seqOf(second.cardId), source: 'human' },
    ]);
  });

  // An answer with images (review B2 on hearsay-tools/squawk#5246) is the person's message: it closes
  // its card, leaves the barrier and reaches the agent as itself, images included, recorded once.
  it('R3: an answer with images closes its card and reaches the agent as the person\'s message with the images', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card' && manager.isActive(run.id));
    const askSeq = questionCards(run.id).find((card) => card.id === first.cardId)!.payload.askSeq as number;
    const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: Buffer.from('png bytes').toString('base64') } };
    expect(manager.answerPendingQuestion(run.id, { text: 'Env: Yes, see the shot', source: 'user', askSeq, images: [image] }))
      .toEqual({ ok: true, askSeq, state: 'delivered' });
    expect(questionCards(run.id).find((card) => card.id === first.cardId)).toMatchObject({ phase: 'submitted', resolvedBy: 'operator' });
    expect(barrier(run.id)).toBeUndefined();
    await until(() => store.eventLog.readEvents(run.id).some((event) => event.type === 'user-message' && event.imageCount === 1));
    const messages = store.eventLog.readEvents(run.id).filter((event) => event.type === 'user-message' && String(event.text).includes('see the shot'));
    expect(messages).toHaveLength(1);
  });

  // R3: a human's answer restarts the automatic-wake budget and clears the failed delivery count,
  // as a human message does, whether it goes through the card submit route or by askSeq.
  it('R3: a human card submit at the spent budget resets the budget and the failure count, and wakes the agent', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES, waitDeliveryFailures: 2 });
    expect(await submitAsShown(manager, store, run.id, first.cardId, { q_0: 'Yes' }, OPERATOR_ACTOR)).toMatchObject({ submitted: true });
    expect(store.getRun(run.id)).toMatchObject({ automaticWakes: 0, waitDeliveryFailures: undefined });
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((wait) => wait.id === first.waitId && wait.phase === WAIT_PHASE.delivered)));
  });

  it('R7: squawk_done refuses blocking_card_pending, Finish closes questions unanswered', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    expect(await tools(run.id).finishTurn({}, signal())).toMatchObject({ ok: false, code: 'blocking_card_pending' });
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    expect(manager.finish(run.id)).toBe(true);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.done || store.getRun(run.id)?.status === RUN_STATUS.review);
    expect(questionCards(run.id).find((card) => card.id === first.cardId)).toMatchObject({ phase: 'cleared' });
    expect(barrier(run.id)).toBeUndefined();
  });

  it('R7: Stop clears every open question card', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    const second = await opened(run.id, ask('Docs', 'Update the docs?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    expect(manager.cancel(run.id)).toBe(true);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.cancelled);
    for (const id of [first.cardId, second.cardId]) {
      expect(questionCards(run.id).find((card) => card.id === id)).toMatchObject({ phase: 'cleared', resolvedBy: 'stop' });
    }
  });

  // An answer delivered as the person's message closes its card only once it is delivered (review B6
  // on hearsay-tools/squawk#5246): a refused delivery leaves the question open, and a retry answers it.
  it('R3: an image answer whose delivery is refused leaves its card open and answerable', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    await restart();
    const askSeq = questionCards(run.id).find((card) => card.id === first.cardId)!.payload.askSeq as number;
    const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: Buffer.from('png bytes').toString('base64') } };
    const refused = vi.spyOn(manager, 'continueRun').mockReturnValue({ ok: false, error: 'parent finish is pending' });
    expect(manager.answerPendingQuestion(run.id, { text: 'Env: Yes, see the shot', source: 'user', askSeq, images: [image] }))
      .toEqual({ ok: false, code: 'incompatible_state', error: 'parent finish is pending' });
    expect(openQuestions(run.id).map((card) => card.id)).toEqual([first.cardId]);
    expect(barrier(run.id)?.cardIds).toEqual([first.cardId]);
    expect(store.eventLog.readEvents(run.id).some((event) => event.type === 'human-input-delivered' && event.askSeq === askSeq)).toBe(false);
    refused.mockReturnValue({ ok: true });
    expect(manager.answerPendingQuestion(run.id, { text: 'Env: Yes, see the shot', source: 'user', askSeq, images: [image] }))
      .toEqual({ ok: true, askSeq, state: 'queued' });
    expect(questionCards(run.id).find((card) => card.id === first.cardId)).toMatchObject({ phase: 'submitted', resolvedBy: 'operator' });
    expect(barrier(run.id)).toBeUndefined();
  });

  // A Continue's runner, model or effort pick goes with its answer: the answer is the person's
  // message, delivered by that Continue through its real admission on a closed session.
  it('R4: an answer a Continue carries with a runner pick reopens a closed session whose runner was removed, then closes its card', async () => {
    const { run, release, wire } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    await restart();
    expect(manager.isActive(run.id)).toBe(false);
    store.updateRun(run.id, { removedRunner: 'cursor' });
    const askSeq = questionCards(run.id).find((card) => card.id === first.cardId)!.payload.askSeq as number;
    const starts = () => wire.inputs().split('\n').filter((line) => line.endsWith(' start')).length;
    const before = starts();
    expect(manager.answerPendingQuestion(run.id, { text: 'Env: Yes', source: 'user', askSeq, continueWith: { runner: 'claude' } }))
      .toEqual({ ok: true, askSeq, state: 'queued' });
    expect(questionCards(run.id).find((card) => card.id === first.cardId)).toMatchObject({ phase: 'submitted', resolvedBy: 'operator' });
    expect(barrier(run.id)).toBeUndefined();
    expect(store.getRun(run.id)?.removedRunner).toBeUndefined();
    await until(() => starts() > before);
  });

  async function setupManualAndAsk(humanAnswerGate?: string) {
    const firstGate = join(root, `release-${randomUUID()}`);
    const wire = controlledWire({ firstResultGate: firstGate, ...(humanAnswerGate ? { humanAnswerGate } : {}), replay: true });
    const run = await parent();
    await until(wire.initialReceived);
    const manualRes = await manager.handleCardAction(
      run.id,
      { action: 'set', kind: 'manual', title: 'Approve schema', blocking: true, notify: 'while-open' },
      toolGenerationOf(run.id),
    );
    if (!manualRes.ok) throw new Error(manualRes.message);
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    writeFileSync(firstGate, 'release');
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    await restart();
    const askSeq = questionCards(run.id).find((card) => card.id === first.cardId)!.payload.askSeq as number;
    return { run, wire, manualCard: manualRes.card, first, askSeq };
  }

  // hearsay-tools/squawk#5222: a directly-delivered squawk_ask answer (e.g. continueWith) detaches
  // from a multi-card barrier without keeping waitId (so a later restart never re-attaches it as a
  // duplicate outcome), and resolves prior outcomes without waking while the Continue starts.
  it('R4: a continueWith answer detaches a squawk_ask card from a multi-card barrier without re-attaching on restart', async () => {
    const { run, manualCard, first, askSeq } = await setupManualAndAsk();
    expect(manager.answerPendingQuestion(run.id, { text: 'Env: Yes', source: 'user', askSeq, continueWith: { runner: 'claude' } }))
      .toEqual({ ok: true, askSeq, state: 'queued' });
    const submitted = questionCards(run.id).find((card) => card.id === first.cardId);
    expect(submitted).toMatchObject({ phase: 'submitted', resolvedBy: 'operator' });
    expect(submitted?.waitId).toBeUndefined();
    expect(barrier(run.id)).toMatchObject({ id: first.waitId, cardIds: [manualCard.id] });
    expect(barrier(run.id)?.outcomes ?? []).toHaveLength(0);

    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card' && manager.isActive(run.id));
    await restart();
    expect(barrier(run.id)).toMatchObject({ id: first.waitId, cardIds: [manualCard.id] });
    expect(barrier(run.id)?.outcomes ?? []).toHaveLength(0);

    expect(await submitAsShown(manager, store, run.id, manualCard.id, { note: 'Approved' }, OPERATOR_ACTOR))
      .toMatchObject({ submitted: true, resumed: true });
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((wait) => wait.id === first.waitId && wait.phase === WAIT_PHASE.delivered)));
    const delivered = store.getRun(run.id)!.lastWaits!.find(
      (wait): wait is CardWaitEntry => wait.kind === WAIT_KIND.card && wait.id === first.waitId && wait.phase === WAIT_PHASE.delivered,
    );
    expect(delivered?.outcomes?.map((o) => o.cardId)).toEqual([manualCard.id]);
  });

  it('R4: a continueWith answer on the last open squawk_ask card resolves prior barrier outcomes without waking while Continue starts', async () => {
    const answerGate = join(root, `answer-${randomUUID()}`);
    const { run, wire, manualCard, first, askSeq } = await setupManualAndAsk(answerGate);

    expect(await submitAsShown(manager, store, run.id, manualCard.id, { note: 'Approved first' }, OPERATOR_ACTOR))
      .toMatchObject({ submitted: true, resumed: false });
    expect(manager.answerPendingQuestion(run.id, {
      text: 'human answer mock:hold',
      source: 'user',
      askSeq,
      continueWith: { runner: 'claude' },
    })).toEqual({ ok: true, askSeq, state: 'queued' });
    await until(() => wire.received() === 1);
    try {
      const midTurn = store.getRun(run.id)!;
      expect(midTurn.cards?.find((c) => c.id === first.cardId)?.waitId).toBeUndefined();
      const resolvedBarrier = midTurn.waits?.find((w): w is CardWaitEntry => w.kind === WAIT_KIND.card && w.id === first.waitId);
      expect(resolvedBarrier).toMatchObject({ phase: WAIT_PHASE.resolved, cardIds: [] });
      expect(resolvedBarrier?.outcomes?.map((o) => o.cardId)).toEqual([manualCard.id]);
      expect(wire.received()).toBe(1);
    } finally {
      writeFileSync(answerGate, 'release');
    }

    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((wait) => wait.id === first.waitId && wait.phase === WAIT_PHASE.delivered)));
    const delivered = store.getRun(run.id)!.lastWaits!.find(
      (wait): wait is CardWaitEntry => wait.kind === WAIT_KIND.card && wait.id === first.waitId && wait.phase === WAIT_PHASE.delivered,
    );
    expect(delivered?.outcomes?.map((o) => o.cardId)).toEqual([manualCard.id]);
    expect(wire.received()).toBe(1);
  });

  // Only a Continue carries a pick, and a Continue needs the session closed: a pick on a live
  // session is refused with that reason before the card changes.
  it('R4: an answer with a runner, model or effort pick on a live session is refused and leaves its card open', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card' && manager.isActive(run.id));
    const askSeq = questionCards(run.id).find((card) => card.id === first.cardId)!.payload.askSeq as number;
    const before = store.getRun(run.id)!.cards;
    for (const continueWith of [{ runner: 'claude' }, { model: 'opus' }, { effort: 'high' }]) {
      expect(manager.answerPendingQuestion(run.id, { text: 'Env: Yes', source: 'user', askSeq, continueWith }))
        .toEqual({ ok: false, code: 'incompatible_state', error: LIVE_SESSION_PICK_REFUSAL });
    }
    expect(store.getRun(run.id)!.cards).toEqual(before);
    expect(barrier(run.id)?.cardIds).toEqual([first.cardId]);
  });

  // The message that answers a card is delivered while that card is `submitting`: its open-waits
  // footer does not list the card it answers as still open.
  it('R3: an image answer delivered to a live session does not name its own card as still open', async () => {
    const { run, release, wire } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card' && manager.isActive(run.id));
    const askSeq = questionCards(run.id).find((card) => card.id === first.cardId)!.payload.askSeq as number;
    const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: Buffer.from('png bytes').toString('base64') } };
    const lines = () => wire.inputs().split('\n').filter((line) => line.includes(' line '));
    const before = lines().length;
    expect(manager.answerPendingQuestion(run.id, { text: 'Env: Yes, see the shot', source: 'user', askSeq, images: [image] }))
      .toMatchObject({ ok: true, askSeq });
    await until(() => lines().length > before);
    expect(lines().slice(before).join('\n')).not.toContain('blocking card');
    expect(questionCards(run.id).find((card) => card.id === first.cardId)).toMatchObject({ phase: 'submitted', resolvedBy: 'operator' });
  });

  it('§7: a restart without a session keeps open question cards and their barrier', async () => {
    const { run, release } = await heldParent();
    const first = await opened(run.id, ask('Env', 'Ship to staging?'));
    const second = await opened(run.id, ask('Docs', 'Update the docs?'));
    release();
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    await restart();
    expect(openQuestions(run.id).map((card) => card.id)).toEqual([first.cardId, second.cardId]);
    expect(barrier(run.id)).toMatchObject({ id: first.waitId, cardIds: [first.cardId, second.cardId] });
    expect(humanOpen(run.id)).toEqual([]);
  });

  it('attachments reach the question card and its event, and an exact repeat returns the card after its artifact is gone', async () => {
    const { run, release } = await heldParent();
    const source = join(root, `shot-${randomUUID()}.png`);
    writeFileSync(source, 'content');
    const directory = artifactDirectory(store.claims.sourceDataDir(run.id), run.id);
    const { id } = await publishArtifact(directory, run.id, source);
    const attachments: CardAttachment[] = [{ type: 'image', artifact: { runId: run.id, artifactId: id }, alt: 'Before' }, { type: 'markdown', text: 'Note' }];
    const request = { ...ask('Env', 'Ship to staging?'), attachments };
    const first = await opened(run.id, request);
    expect(questionCards(run.id)[0]?.attachments).toEqual(attachments);
    expect(store.eventLog.readEvents(run.id).find((event) => event.type === 'ask.requested')?.attachments).toEqual(attachments);

    rmSync(directory, { recursive: true, force: true });
    expect(await opened(run.id, request)).toEqual(first);
    // The same question with other attachments is another card.
    expect((await opened(run.id, { ...request, attachments: [attachments[1]!] })).cardId).not.toBe(first.cardId);
    expect((await opened(run.id, ask('Env', 'Ship to staging?'))).cardId).not.toBe(first.cardId);
    release();
  });

  it('refuses a question whose attachment names a missing artifact or one of another task, and opens no card', async () => {
    const { run, release } = await heldParent();
    const other = store.createRun({ title: 'other', workflow: 'quick-task', task: 't', steps: [] });
    const source = join(root, `other-${randomUUID()}.png`);
    writeFileSync(source, 'content');
    const { id } = await publishArtifact(artifactDirectory(store.claims.sourceDataDir(other.id), other.id), other.id, source);
    for (const artifact of [{ runId: other.id, artifactId: id }, { runId: run.id, artifactId: randomUUID() }]) {
      const refused = await tools(run.id).ask({ ...ask('Env', 'Ship to staging?'), attachments: [{ type: 'artifact', artifact, label: 'Report' }] }, signal());
      expect(refused).toMatchObject({ ok: false, code: 'attachment_not_found', message: expect.stringContaining('`attachments.0.artifact`') });
    }
    expect(questionCards(run.id)).toEqual([]);
    expect(store.eventLog.readEvents(run.id).filter((event) => event.type === 'ask.requested')).toEqual([]);
    release();
  });

  it(`R1: a sixth open card is refused cards_full with the open cards listed`, async () => {
    const { run, release } = await heldParent();
    for (let n = 0; n < CARD_OPEN_LIMIT; n++) await opened(run.id, ask(`Q${n}`, `Question ${n}?`));
    const refused = await tools(run.id).ask(ask('Extra', 'One more?'), signal());
    expect(refused).toMatchObject({ ok: false, code: 'cards_full' });
    expect(refused.ok === false && refused.open_cards).toHaveLength(CARD_OPEN_LIMIT);
    expect(questionCards(run.id)).toHaveLength(CARD_OPEN_LIMIT);
    expect(humanOpen(run.id)).toEqual([]);
    release();
  });
});
