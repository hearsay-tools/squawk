import '../server/start-task-card.testkit.ts';
import { CARD_CLOSED_RETENTION_LIMIT, pruneClosedCards } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeTimerWait, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import { submitAsShown } from './run/submit-card.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { historyPaths } from '../runs/history-file.ts';
import { readPersistedRuns, setRunStatus } from '../runs/run-store.testkit.ts';
import { WaitEngine } from './run/wait-engine.ts';
import { RunManager } from './run.ts';
import { recovered } from './question-settlement-crash.testkit.ts';
import { toPastedContent } from './pasted-content.ts';
import { barrierReferencedCardIds, openCardBarrierWait } from './run/card-barrier.ts';
import { questionCardAskSeq } from './run/question-cards.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { controlledWire, eventCheckpoint, manager, restart, root, semaphore, store, toolGenerationOf, until, useWorkerWaitFixture } from './worker-wait-core.testkit.ts';

sealTestRunners(claudeRunner);
afterEach(() => { vi.restoreAllMocks(); });

const answer = 'human answer mock:hold';
const images = [toPastedContent({ mediaType: 'image/png', data: 'cG5n' })];

async function ask({ worktree = false } = {}) {
  const wire = controlledWire({ firstResultGate: join(root, randomUUID()), replay: true });
  const { id } = manager.startRun(QUICK_TASK_WORKFLOW, { task: 'mock:hold', runner: 'claude', worktree });
  store.commitDelegation([{ id, delegation: { role: 'root', permissions: ['spawn', 'wait'], receipts: [] } }]);
  await until(() => wire.initialReceived() && !!store.getRun(id)?.steps[0]?.sessionId, wire.inputs);
  await manager.squawkToolHandlers(id, toolGenerationOf(id)).ask({
    context: 'Choose a parser.', questions: [{ header: 'Parser', question: 'Which one?' }],
  }, new AbortController().signal);
  const card = store.getRun(id)!.cards![0]!;
  return { id, wire, card, askSeq: questionCardAskSeq(card)! };
}

async function addSibling(id: string, owed: boolean) {
  const sibling = await manager.handleCardAction(id, {
    action: 'set', kind: 'manual', title: 'Approve schema', blocking: true, notify: 'while-open',
  }, toolGenerationOf(id));
  if (!sibling.ok) throw new Error(sibling.message);
  if (owed) await submitAsShown(manager, store, id, sibling.card.id, { note: 'Schema OK' }, OPERATOR_ACTOR);
  return sibling.card.id;
}

function stopBeforeClose() {
  const update = store.updateRun.bind(store);
  return vi.spyOn(store, 'updateRun').mockImplementation((id, patch) => {
    if (patch.cards?.some(card => card.kind === 'question' && card.phase === 'submitted')) throw new Error('stop before close');
    return update(id, patch);
  });
}

function stopBeforeProjection() {
  const append = store.eventLog.appendEvent.bind(store.eventLog);
  return vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
    if (event.type === 'card.submitted') throw new Error('card saved');
    return append(runId, event);
  });
}

function rearchive(id: string) {
  const { archivedAt, manualUnarchivedAt } = store.getRun(id)!;
  const later = new Date(Date.parse(archivedAt!) + 1);
  vi.useFakeTimers({ toFake: ['Date'], now: later });
  try {
    store.archive.setArchived(id, true);
  } finally {
    vi.useRealTimers();
  }
  expect(store.getRun(id)?.archivedAt).toBe(later.toISOString());
  expect(store.getRun(id)?.manualUnarchivedAt).toBe(manualUnarchivedAt);
}

function restoreForDelivery(id: string, next: string) {
  if (!next.startsWith('restore')) return;
  const before = store.getRun(id)?.manualUnarchivedAt;
  store.archive.setArchived(id, false);
  expect(store.getRun(id)?.manualUnarchivedAt).not.toBe(before);
  if (next === 'restore then archive') store.archive.setArchived(id, true);
}

function answerCheckpoint() {
  const events = eventCheckpoint();
  store.transcriptFacts.index.flush();
  for (const id of store.queries.listRunIds()) {
    const { facts } = historyPaths(join(root, '.ai/squawk'), id);
    events.set(facts, readFileSync(facts, 'utf8'));
  }
  return events;
}

async function reload() {
  const events = answerCheckpoint();
  await restart(false, readPersistedRuns(join(root, '.ai/squawk')), events);
}

describe('message answer interrupted before card close', () => {
  useWorkerWaitFixture({});

  it.each(['before', 'during'])('delivers an image when archived %s submission', async timing => {
    const { id, wire, askSeq } = await ask();
    if (timing === 'before') store.archive.setArchived(id, true);
    const append = store.eventLog.appendEvent.bind(store.eventLog);
    const preparation = vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
      const saved = append(runId, event);
      if (timing === 'during' && event.type === 'user-message') store.archive.setArchived(id, true);
      return saved;
    });
    expect(manager.answerPendingQuestion(id, { source: 'user', text: answer, images, askSeq })).toMatchObject({ ok: true, state: 'delivered' });
    preparation.mockRestore();
    await until(() => wire.inputs().includes('human-answer'));
    expect(store.getRun(id)).toMatchObject({ archived: true, cards: [{ phase: 'submitted' }] });
    store.archive.setArchived(id, false);
    expect(manager.answerPendingQuestion(id, { source: 'user', text: answer, images, askSeq }).ok).toBe(false);
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
  });

  it('keeps archive on refusal and restores only on accepted picked Continue', async () => {
    const { id, askSeq, card } = await ask();
    await reload();
    store.archive.setArchived(id, true);
    const input = { source: 'user' as const, text: answer, askSeq, continueWith: { runner: 'claude' as const, effort: 'high' as const } };
    vi.spyOn(manager, 'continueRun').mockReturnValueOnce({ ok: false, error: 'refused' });
    expect(manager.answerPendingQuestion(id, input).ok).toBe(false);
    expect(store.getRun(id)?.archived).toBe(true);
    expect(store.getRun(id)?.cards?.[0]?.id).toBe(card.id);
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('open');
    vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
    expect(manager.answerPendingQuestion(id, input).ok).toBe(true);
    expect(store.getRun(id)).toMatchObject({ archived: false, effort: 'high', cards: [{ phase: 'submitted' }] });
  });

  it.each([true, false])('reconciles an archived attempt on explicit access (receipt: %s)', async accepted => {
    const { id, askSeq, wire, card } = await ask();
    store.archive.setArchived(id, true);
    const input = { source: 'user' as const, text: answer, images, askSeq };
    let disk: readonly unknown[] = [];
    const update = store.updateRun.bind(store);
    const stop = vi.spyOn(store, 'updateRun').mockImplementation((runId, patch) => {
      const saved = update(runId, patch);
      const scratch = patch.cards?.[0]?.submittedValues;
      if (scratch?.messageBinding && Boolean(scratch.acceptedMessage) === accepted) {
        store.persistence.flush();
        disk = readPersistedRuns(join(root, '.ai/squawk'));
        throw new Error('archive interruption');
      }
      return saved;
    });
    expect(() => manager.answerPendingQuestion(id, input)).toThrow('archive interruption');
    stop.mockRestore();
    if (accepted) await until(() => wire.inputs().includes('human-answer'));
    await restart(false, disk, eventCheckpoint());
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await reload();
      const resume = vi.spyOn(manager, 'continueRun').mockReturnValue({ ok: false, error: 'refused' });
      expect(manager.answerPendingQuestion(id, input).ok).toBe(false);
      expect(resume).toHaveBeenCalledTimes(accepted ? 0 : 1);
      resume.mockRestore();
      expect(store.getRun(id)).toMatchObject({ archived: true, cards: [{ id: card.id, phase: accepted ? 'submitted' : 'open' }] });
      expect(manager.isActive(id)).toBe(false);
      expect(store.eventLog.readEvents(id).filter(e => e.type === 'human-input-delivered')).toHaveLength(accepted ? 1 : 0);
    }
    store.archive.setArchived(id, false);
    expect(manager.answerPendingQuestion(id, { ...input, images: [] }).ok).toBe(!accepted);
    expect(wire.inputs().match(/human-answer/g) ?? []).toHaveLength(accepted ? 1 : 0);
  });

  it('detaches an accepted live image without a second send on either restart', async () => {
    const { id, wire, askSeq } = await ask();
    const stop = stopBeforeClose();
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: answer, images, askSeq })).toThrow('stop before close');
    stop.mockRestore();
    await until(() => wire.inputs().includes('human-answer'));
    for (let pass = 0; pass < 2; pass++) {
      await reload();
      expect(store.getRun(id)?.cards?.[0]?.phase).toBe('submitted');
      expect(openCardBarrierWait(store.getRun(id))).toBeUndefined();
      expect(store.eventLog.readEvents(id).filter(e => e.type === 'human-input-delivered' && e.askSeq === askSeq)).toHaveLength(1);
      expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
    }
  });

  it('retains the picked Continue and detaches the card on restart', async () => {
    const { id, askSeq, wire } = await ask({ worktree: true });
    await reload();
    controlledWire({ replay: true });
    const capacity = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
    const stop = stopBeforeClose();
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: answer, askSeq, continueWith: { runner: 'claude', effort: 'high' } })).toThrow('stop before close');
    stop.mockRestore();
    expect(store.getRun(id)?.continuationMessage).toMatchObject({ text: answer, origin: 'human' });
    await reload();
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('submitted');
    expect(openCardBarrierWait(store.getRun(id))).toBeUndefined();
    expect(store.getRun(id)?.effort).toBe('high');
    capacity.mockRestore();
    await semaphore.release();
    await until(() => wire.inputs().includes('human-answer') && !store.getRun(id)?.continuationMessage && store.getRun(id)?.status === RUN_STATUS.waiting);
    await reload();
    expect(manager.isActive(id)).toBe(false);
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
    // The runner capability probe has no task ID. Count only the initial task and its Continue.
    expect(wire.inputs().split('\n').filter(line => line.endsWith(`task=${id} start`))).toHaveLength(2);
  });

  it('delivers an owed sibling outcome once without replaying the image answer', async () => {
    const { id, wire, askSeq } = await ask();
    await addSibling(id, true);
    expect(openCardBarrierWait(store.getRun(id))?.outcomes).toHaveLength(1);
    const stop = stopBeforeClose();
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: answer, images, askSeq })).toThrow('stop before close');
    stop.mockRestore();
    await until(() => wire.inputs().includes('human-answer'));
    controlledWire({ replay: true });
    await reload();
    await until(() => store.getRun(id)?.agentInputs?.some(input => input.text.includes('Approve schema') && !!input.deliveredAt) === true);
    await reload();
    const owed = store.getRun(id)?.agentInputs?.filter(input => input.text.includes('Approve schema'));
    expect(owed).toHaveLength(1);
    expect(owed?.[0]?.text).not.toContain(answer);
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
    expect(openCardBarrierWait(store.getRun(id))).toBeUndefined();
  });

  it.each([
    ['none', 'restore'], ['open', 'restore'], ['owed', 'restore'], ['owed', 'restore then archive'],
    ['owed', 'independent timer'], ['owed', 'open timer'], ['owed', 'new outcome'],
  ])('repairs and detaches the archived answer on explicit retry (sibling: %s, then %s)', async (sibling, next) => {
    const { id, askSeq, card, wire } = await ask();
    const siblingId = sibling === 'none' ? undefined : await addSibling(id, sibling === 'owed');
    store.archive.setArchived(id, true);
    const input = { source: 'user' as const, text: answer, images, askSeq, answerInputId: randomUUID() };
    const mismatch = { ...input, text: 'not the saved answer', answerInputId: randomUUID() };
    const stop = stopBeforeProjection();
    expect(() => manager.answerPendingQuestion(id, input)).toThrow('card saved');
    stop.mockRestore();
    const events = answerCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/squawk'));
    expect(disk[0].cards[0]).toMatchObject({ phase: 'submitted', outcomeData: { retryId: input.answerInputId } });
    await until(() => wire.inputs().includes('human-answer'));
    const resume = vi.spyOn(RunManager.prototype, 'continueRun');
    await restart(false, disk, events);
    const barrier = openCardBarrierWait(store.getRun(id));
    expect(barrier?.cardIds).toContain(card.id);
    expect(store.eventLog.readEvents(id).filter(e => (e.type === 'card.submitted' && e.cardId === card.id) || e.type === 'supervisor-question-answer-bound')).toEqual([]);
    for (let pass = 0; pass < 3; pass++) {
      if (pass) await reload();
      expect(manager.answerPendingQuestion(id, mismatch)).toMatchObject({ ok: false, code: 'stale_question' });
      expect(manager.answerPendingQuestion(id, input)).toEqual({ ok: true, askSeq, state: 'delivered' });
      const log = store.eventLog.readEvents(id);
      expect(log.filter(e => e.type === 'card.submitted' && e.cardId === card.id)).toHaveLength(1);
      expect(openCardBarrierWait(store.getRun(id))?.cardIds).toEqual(sibling === 'open' ? [siblingId] : undefined);
      if (sibling === 'owed') expect(store.getRun(id)?.waits?.find(wait => wait.id === barrier?.id)).toMatchObject({
        phase: WAIT_PHASE.resolved, outcomes: [{ cardId: siblingId }],
      });
      expect(log.filter(e => e.type === 'supervisor-question-answer-bound')).toMatchObject([{ askSeq, answerInputId: input.answerInputId }]);
      expect(log.filter(e => e.type === 'human-input-delivered')).toMatchObject([{ askSeq, answer }]);
      expect(store.getRun(id)?.archived).toBe(true);
      expect(manager.isActive(id)).toBe(false);
      expect(resume).not.toHaveBeenCalled();
      expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
    }
    restoreForDelivery(id, next);
    expect(openCardBarrierWait(store.getRun(id))?.cardIds).toEqual(sibling === 'open' ? [siblingId] : undefined);
    if (sibling === 'owed') {
      controlledWire({ replay: true });
      const saved = readPersistedRuns(join(root, '.ai/squawk'));
      if (next === 'independent timer') saved[0].waits.push(makeTimerWait({ phase: WAIT_PHASE.resolved }));
      if (next === 'open timer') saved[0].waits.push(makeTimerWait({ deadline: new Date(0).toISOString() }));
      if (next === 'new outcome') saved[0].waits[0].outcomes.push({ ...saved[0].waits[0].outcomes[0], cardId: randomUUID(), title: 'Later approval' });
      await restart(false, saved, answerCheckpoint());
      await until(() => store.getRun(id)?.agentInputs?.some(input => input.text.includes('Approve schema') && !!input.deliveredAt) === true);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(store.getRun(id)?.agentInputs?.filter(input => input.text.includes('Approve schema'))).toHaveLength(1);
      expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
    }
  });

  it.each(['submitting', 'submitted'])('holds the same result across re-archive and card eviction after %s repair', async phase => {
    const { id, askSeq, wire, card } = await ask();
    const siblingId = await addSibling(id, true);
    if (phase === 'submitting') {
      store.archive.setArchived(id, true);
      store.archive.setArchived(id, false);
      expect(store.getRun(id)?.manualUnarchivedAt).toEqual(expect.any(String));
    } else expect(store.getRun(id)?.manualUnarchivedAt).toBeUndefined();
    store.archive.setArchived(id, true);
    const input = { source: 'user' as const, text: answer, images, askSeq, answerInputId: randomUUID() };
    const stop = phase === 'submitting' ? stopBeforeClose() : stopBeforeProjection();
    expect(() => manager.answerPendingQuestion(id, input)).toThrow(phase === 'submitting' ? 'stop before close' : 'card saved');
    stop.mockRestore();
    await until(() => wire.inputs().includes('human-answer'));
    await reload();
    const resume = vi.spyOn(RunManager.prototype, 'continueRun');
    if (phase === 'submitting') {
      const append = store.eventLog.appendEvent.bind(store.eventLog);
      const interrupt = vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
        const saved = append(runId, event);
        if (event.type === 'question-answer-barrier-held') throw new Error('before detach');
        return saved;
      });
      expect(() => manager.answerPendingQuestion(id, input)).toThrow('before detach');
      interrupt.mockRestore();
      expect(openCardBarrierWait(store.getRun(id))?.cardIds).toEqual([card.id]);
      rearchive(id);
      await reload();
    }
    expect(manager.answerPendingQuestion(id, input)).toMatchObject({ ok: true, state: 'delivered' });
    rearchive(id);
    for (let pass = 0; pass < 2; pass++) {
      const saved = readPersistedRuns(join(root, '.ai/squawk'));
      if (pass) {
        const run = store.getRun(id)!;
        const resolvedAt = new Date(Date.parse(run.cards![0]!.resolvedAt!) + 1).toISOString();
        const newer = Array.from({ length: CARD_CLOSED_RETENTION_LIMIT }, () => ({ ...run.cards![1]!, id: randomUUID(), resolvedAt }));
        saved[0].cards = pruneClosedCards([...run.cards!, ...newer], barrierReferencedCardIds(run));
        expect(saved[0].cards).not.toContainEqual(expect.objectContaining({ id: card.id }));
      }
      await restart(false, saved, answerCheckpoint());
      expect(store.getRun(id)).toMatchObject({ archived: true, waits: [{ phase: WAIT_PHASE.resolved, outcomes: [{ cardId: siblingId }] }] });
      expect(store.eventLog.readEvents(id).filter(e => e.type === 'question-answer-barrier-held')).toHaveLength(1);
      expect(resume).not.toHaveBeenCalled();
      expect(manager.isActive(id)).toBe(false);
      expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
    }
  });

  it('repairs missing answer bookkeeping and preserves the other open card and retry ID', async () => {
    const { id, askSeq, card } = await ask();
    const sibling = await manager.handleCardAction(id, {
      action: 'set', kind: 'manual', title: 'Approve', blocking: true, notify: 'while-open',
    }, toolGenerationOf(id));
    if (!sibling.ok) throw new Error(sibling.message);
    const answerInputId = randomUUID();
    const stop = stopBeforeProjection();
    const input = { source: 'user' as const, text: answer, images, askSeq, answerInputId };
    expect(() => manager.answerPendingQuestion(id, input)).toThrow('card saved');
    stop.mockRestore();
    for (let pass = 0; pass < 2; pass++) {
      await reload();
      const barrier = openCardBarrierWait(store.getRun(id));
      expect(barrier?.cardIds).toEqual([sibling.card.id]);
      expect(barrier?.outcomes ?? []).toEqual([]);
      expect(store.eventLog.readEvents(id).filter(e => e.type === 'human-input-delivered' && e.askSeq === askSeq)).toHaveLength(1);
      expect(store.eventLog.readEvents(id).filter(e => e.type === 'card.submitted' && e.cardId === card.id)).toHaveLength(1);
      expect(manager.answerPendingQuestion(id, input)).toEqual({ ok: true, askSeq, state: 'delivered' });
    }
  });

  it('does not retry a send when the receipt write fails', async () => {
    const { id, wire, askSeq } = await ask();
    const update = store.updateRun.bind(store);
    const stop = vi.spyOn(store, 'updateRun').mockImplementation((runId, patch) => {
      if (patch.cards?.some(card => card.submittedValues?.acceptedMessage)) throw new Error('no receipt');
      return update(runId, patch);
    });
    const resume = vi.spyOn(manager, 'continueRun');
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: answer, images, askSeq })).toThrow('no receipt');
    expect(resume).not.toHaveBeenCalled();
    stop.mockRestore();
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('open');
    await until(() => wire.inputs().includes('human-answer'));
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
    expect(manager.answerPendingQuestion(id, { source: 'user', text: 'manual retry', askSeq }).ok).toBe(true);
  });

  it.each(['binding', 'preparation'])('respects Stop during %s without sending or falling back', async boundary => {
    const { id, askSeq, wire, card } = await ask();
    const resume = vi.spyOn(manager, 'continueRun');
    const update = store.updateRun.bind(store);
    const append = store.eventLog.appendEvent.bind(store.eventLog);
    const binding = vi.spyOn(store, 'updateRun').mockImplementation((runId, patch) => {
      const result = update(runId, patch);
      if (boundary === 'binding' && patch.cards?.some(entry => entry.submittedValues?.messageBinding)) manager.cancel(id);
      return result;
    });
    const preparation = vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
      const saved = append(runId, event);
      if (boundary === 'preparation' && event.type === 'user-message') manager.cancel(id);
      return saved;
    });
    const input = { source: 'user' as const, text: answer, images, askSeq };
    expect(manager.answerPendingQuestion(id, input).ok).toBe(false);
    binding.mockRestore();
    preparation.mockRestore();
    expect(resume).not.toHaveBeenCalled();
    await until(() => !manager.isActive(id));
    for (let pass = 0; pass < 2; pass++) {
      await reload();
      expect(store.getRun(id)?.cards?.[0]).toMatchObject({ id: card.id, phase: 'cleared', resolvedBy: 'stop' });
      expect(manager.isActive(id)).toBe(false);
      expect(manager.answerPendingQuestion(id, input).ok).toBe(false);
      expect(wire.inputs()).not.toContain('human-answer');
      expect(store.eventLog.readEvents(id).some(e => e.type === 'human-input-delivered')).toBe(false);
    }
  });

  it('restores a refused attempt on failure but only accepts a retry after explicit Continue', async () => {
    const { id, askSeq, wire, card } = await ask();
    await reload();
    let interrupted: readonly unknown[] = [];
    vi.spyOn(manager, 'continueRun').mockImplementationOnce(() => {
      setRunStatus(store, id, RUN_STATUS.failed);
      store.persistence.flush();
      interrupted = readPersistedRuns(join(root, '.ai/squawk'));
      return { ok: false, error: 'launch refused' };
    });
    const input = { source: 'user' as const, text: answer, images, askSeq };
    expect(manager.answerPendingQuestion(id, { ...input, continueWith: { runner: 'claude' } }).ok).toBe(false);
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('open');
    await restart(false, interrupted, answerCheckpoint());
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await reload();
      expect(store.getRun(id)?.status).toBe(RUN_STATUS.failed);
      const restored = store.getRun(id)?.cards?.[0];
      expect(restored?.id).toBe(card.id);
      expect(restored?.phase).toBe('open');
      expect(questionCardAskSeq(restored!)).toBe(askSeq);
      // Failed runs without owed results cancel waits, not the unanswered question.
      expect(openCardBarrierWait(store.getRun(id))).toBeUndefined();
      expect(manager.isActive(id)).toBe(false);
    }
    expect(manager.answerPendingQuestion(id, input).ok).toBe(false);
    expect(manager.continueRun(id, {})).toMatchObject({ ok: false, error: 'pending blocking card' });
    expect(wire.inputs()).not.toContain('human-answer');
    expect(manager.continueRun(id, { text: 'Resume beside the question' }).ok).toBe(true);
    // The open-question footer can push the prompt out of the wire log's 80-character preview.
    await until(() => wire.inputs().split('\n').filter(line => line.includes(`task=${id} line`)).length === 2, wire.inputs);
    expect(manager.answerPendingQuestion(id, input).ok).toBe(true);
    await until(() => wire.inputs().includes('human-answer'));
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
  });

  async function interruptedAnswer(phase: string, archived = false) {
    const { id, askSeq, wire, card } = await ask();
    const siblingId = await addSibling(id, true);
    if (archived) store.archive.setArchived(id, true);
    const input = { source: 'user' as const, text: answer, images, askSeq, answerInputId: randomUUID() };
    const stop = phase === 'submitted' ? stopBeforeProjection() : stopBeforeClose();
    expect(() => manager.answerPendingQuestion(id, input)).toThrow(phase === 'submitted' ? 'card saved' : 'stop before close');
    stop.mockRestore();
    await until(() => wire.inputs().includes('human-answer'));
    const disk = readPersistedRuns(join(root, '.ai/squawk'));
    const barrier = openCardBarrierWait(disk[0])!;
    expect(barrier).toMatchObject({ cardIds: [card.id], outcomes: [{ cardId: siblingId }] });
    expect(disk[0].cards[0].phase).toBe(phase);
    return { id, disk, wire, input, siblingId, waitId: barrier.id };
  }

  it.each(['submitting', 'submitted'])('holds the sibling across failed recovery of a proven %s answer', async phase => {
    const { id, disk, wire, input, siblingId, waitId } = await interruptedAnswer(phase);
    disk[0].status = RUN_STATUS.failed;
    const resume = vi.spyOn(RunManager.prototype, 'continueRun');
    await restart(false, disk, answerCheckpoint());
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await reload();
      const run = store.getRun(id)!;
      expect(run.status).toBe(RUN_STATUS.failed);
      expect(run.cards?.[0]?.phase).toBe('submitted');
      expect(run.waits).toMatchObject([{ id: waitId, phase: WAIT_PHASE.resolved, outcomes: [{ cardId: siblingId }] }]);
      expect(run.agentInputs?.filter(i => i.text.includes('Approve schema') && !i.deliveredAt)).toHaveLength(1);
      const events = store.eventLog.readEvents(id);
      expect(events.filter(e => e.type === 'human-input-delivered')).toMatchObject([{ answer }]);
      expect(events.filter(e => e.type === 'supervisor-question-answer-bound')).toMatchObject([{ answerInputId: input.answerInputId }]);
      expect(manager.isActive(id)).toBe(false);
      expect(resume).not.toHaveBeenCalled();
    }
    if (phase === 'submitted') {
      expect(manager.cancel(id)).toBe(true);
      expect(store.getRun(id)?.waits ?? []).toEqual([]);
      expect(store.getRun(id)?.agentInputs ?? []).toEqual([]);
    } else {
      controlledWire({ replay: true });
      expect(manager.continueRun(id, {}).ok).toBe(true);
      await until(() => store.getRun(id)?.agentInputs?.some(i => i.text.includes('Approve schema') && !!i.deliveredAt) === true);
      expect(store.getRun(id)?.agentInputs?.filter(i => i.text.includes('Approve schema'))).toHaveLength(1);
    }
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
  });

  it('recovers a second interruption after durable sibling resolution before question close', async () => {
    const { id, disk, waitId, siblingId, wire } = await interruptedAnswer('submitting');
    disk[0].status = RUN_STATUS.failed;
    const resolve = WaitEngine.prototype.resolveWait;
    let checkpoint: readonly unknown[] | undefined;
    let events: Map<string, string> | undefined;
    const spy = vi.spyOn(WaitEngine.prototype, 'resolveWait').mockImplementation(function (this: WaitEngine, ...args) {
      resolve.apply(this, args);
      if (args[1] !== waitId) return;
      checkpoint = readPersistedRuns(join(root, '.ai/squawk'));
      events = answerCheckpoint();
    });
    await restart(false, disk, answerCheckpoint());
    spy.mockRestore();
    expect(checkpoint).toMatchObject([{ cards: [{ phase: 'submitting' }, { phase: 'submitted' }], waits: [{ phase: WAIT_PHASE.resolved }] }]);
    await restart(false, checkpoint, events);
    await reload();
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('submitted');
    expect(store.getRun(id)?.waits).toMatchObject([{ id: waitId, phase: WAIT_PHASE.resolved, outcomes: [{ cardId: siblingId }] }]);
    expect(store.eventLog.readEvents(id).filter(e => e.type === 'human-input-delivered')).toHaveLength(1);
    expect(manager.isActive(id)).toBe(false);
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
  });

  it('holds a failed archived result without opening the task or closing its question', async () => {
    const { id, disk, siblingId } = await interruptedAnswer('submitting', true);
    disk[0].status = RUN_STATUS.failed;
    const resume = vi.spyOn(RunManager.prototype, 'continueRun');
    await restart(false, disk, answerCheckpoint());
    await reload();
    expect(store.getRun(id)).toMatchObject({ archived: true, status: RUN_STATUS.failed,
      waits: [{ phase: WAIT_PHASE.resolved, outcomes: [{ cardId: siblingId }] }] });
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('submitting');
    expect(resume).not.toHaveBeenCalled();
  });

  it.each(['missing', 'wrong'])('does not resolve a failed barrier from a %s receipt', async proof => {
    const { id, disk } = await interruptedAnswer('submitting');
    disk[0].status = RUN_STATUS.failed;
    const values = disk[0].cards[0].submittedValues;
    if (proof === 'missing') delete values.acceptedMessage;
    else values.messageBinding = randomUUID();
    await restart(false, disk, answerCheckpoint());
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('open');
    expect(store.getRun(id)?.waits ?? []).toEqual([]);
    expect(store.eventLog.readEvents(id).filter(e => e.type === 'human-input-delivered')).toEqual([]);
    expect(manager.isActive(id)).toBe(false);
  });

  it.each([true, false])('delivers only the sibling on restored retry (matching ID: %s)', async matching => {
    const { id, disk, wire, input } = await interruptedAnswer('submitting', true);
    await restart(false, disk, answerCheckpoint());
    controlledWire({ replay: true });
    const resume = vi.spyOn(manager, 'continueRun');
    store.archive.setArchived(id, false);
    expect(resume).not.toHaveBeenCalled();
    const result = manager.answerPendingQuestion(id, matching ? input : { ...input, answerInputId: randomUUID(), text: 'different' });
    expect(result).toMatchObject(matching ? { ok: true, state: 'delivered' } : { ok: false, code: 'stale_question' });
    await until(() => store.getRun(id)?.agentInputs?.some(i => i.text.includes('Approve schema') && !!i.deliveredAt) === true);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(store.getRun(id)?.agentInputs?.filter(i => i.text.includes('Approve schema'))).toHaveLength(1);
    expect(store.getRun(id)?.agentInputs?.some(i => i.text.includes(answer))).toBe(false);
    expect(store.eventLog.readEvents(id).filter(e => e.type === 'supervisor-question-answer-bound')).toMatchObject([{ answerInputId: input.answerInputId }]);
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
  });

  it('repairs a submitted answer without a wait after Continue beside a failed question', async () => {
    const { id, askSeq, wire } = await ask();
    const disk = readPersistedRuns(join(root, '.ai/squawk'));
    disk[0].status = RUN_STATUS.failed;
    await restart(false, disk, answerCheckpoint());
    expect(manager.continueRun(id, { text: 'Resume beside the question' }).ok).toBe(true);
    await until(() => wire.inputs().split('\n').filter(line => line.includes(`task=${id} line`)).length === 2, wire.inputs);
    const stop = stopBeforeProjection();
    const answerInputId = randomUUID();
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: answer, images, askSeq, answerInputId })).toThrow('card saved');
    stop.mockRestore();
    expect(store.getRun(id)?.waits ?? []).toEqual([]);
    await until(() => wire.inputs().includes('human-answer'));
    await reload();
    expect(store.eventLog.readEvents(id).filter(e => e.type === 'human-input-delivered')).toMatchObject([{ answer }]);
    expect(store.eventLog.readEvents(id).filter(e => e.type === 'supervisor-question-answer-bound')).toMatchObject([{ answerInputId }]);
  });

  it('repairs a submitted message before failed recovery cancels its last wait', async () => {
    const { id, askSeq, wire } = await ask();
    const stop = stopBeforeProjection();
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: answer, images, askSeq })).toThrow('card saved');
    stop.mockRestore();
    const events = answerCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/squawk'));
    expect(openCardBarrierWait(disk[0])?.cardIds).toContain(disk[0].cards[0].id);
    disk[0].status = RUN_STATUS.failed;
    await until(() => wire.inputs().includes('human-answer'));
    await restart(false, disk, events);
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await reload();
      expect(store.getRun(id)?.status).toBe(RUN_STATUS.failed);
      expect(openCardBarrierWait(store.getRun(id))).toBeUndefined();
      expect(store.eventLog.readEvents(id).filter(e => e.type === 'card.submitted')).toHaveLength(1);
      expect(store.eventLog.readEvents(id).filter(e => e.type === 'human-input-delivered')).toMatchObject([{ askSeq, answer }]);
      expect(manager.isActive(id)).toBe(false);
      expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
    }
  });

  it('retains a committed long answer on a failed run without waking it', async () => {
    const { id, askSeq, wire } = await ask();
    const text = answer.repeat(100);
    const update = store.updateRun.bind(store);
    const stop = vi.spyOn(store, 'updateRun').mockImplementation((runId, patch) => {
      const saved = update(runId, patch);
      if (patch.cards?.some(card => card.submittedValues?.acceptedMessage)) throw new Error('receipt committed');
      return saved;
    });
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text, images, askSeq })).toThrow('receipt committed');
    stop.mockRestore();
    await until(() => wire.inputs().includes('human-answer'));
    const disk = readPersistedRuns(join(root, '.ai/squawk'));
    disk[0].status = RUN_STATUS.failed;
    await restart(false, disk, answerCheckpoint());
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await reload();
      expect(store.getRun(id)?.status).toBe(RUN_STATUS.failed);
      expect(store.getRun(id)?.cards?.[0]).toMatchObject({ phase: 'submitted', outcomeData: { formattedAnswer: text } });
      expect(store.eventLog.readEvents(id).filter(e => e.type === 'human-input-delivered')).toMatchObject([{ answer: text }]);
      expect(manager.isActive(id)).toBe(false);
    }
  });

  it('uses the normal image-only summary for a recovered receipt', async () => {
    const { id, askSeq } = await ask();
    const stop = stopBeforeClose();
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: '', images, askSeq })).toThrow('stop before close');
    stop.mockRestore();
    await reload();
    expect(store.getRun(id)?.cards?.[0]).toMatchObject({ phase: 'submitted', outcomeSummary: 'Answered' });
  });

  it('ignores a receipt from a different attempt', async () => {
    const { id, askSeq } = await ask();
    const stop = stopBeforeClose();
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: answer, images, askSeq })).toThrow('stop before close');
    stop.mockRestore();
    const submitting = store.getRun(id)!.cards![0]!;
    store.updateRun(id, { cards: [{ ...submitting, submitToken: randomUUID() }] });
    await reload();
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('open');
  });

  it('reopens after preparation alone and accepts a manual retry', async () => {
    const { id, askSeq, card } = await ask();
    let prepared: readonly unknown[] = [];
    const append = store.eventLog.appendEvent.bind(store.eventLog);
    const stop = vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
      const saved = append(runId, event);
      if (event.type === 'user-message') {
        prepared = readPersistedRuns(join(root, '.ai/squawk'));
        throw new Error('prepared only');
      }
      return saved;
    });
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: '', images, askSeq })).toThrow('prepared only');
    stop.mockRestore();
    await restart(false, prepared, eventCheckpoint());
    expect(openCardBarrierWait(store.getRun(id))?.cardIds).toEqual([card.id]);
    expect(manager.answerPendingQuestion(id, { source: 'user', text: 'retry', askSeq }).ok).toBe(true);
  });
});

it('does not deliver a saved ask twice after its card write but before detach', async () => {
  process.env.HSQ_DRY_RUN = '1';
  const result = await recovered({
    name: 'saved ask message', kind: 'saved-with-card',
    before: (disk, q) => { disk.commitAgentInputs(q.runId, []); },
    settle: (_disk, f, q) => f.settlement.answered(q.runId, q.askSeq, { answer }),
  }, 1);
  expect(result.heard.filter(text => text.includes(answer))).toEqual([]);
  expect(result.store.getRun(result.q.runId)?.agentInputs?.some(input => input.text.includes(answer))).not.toBe(true);
});
