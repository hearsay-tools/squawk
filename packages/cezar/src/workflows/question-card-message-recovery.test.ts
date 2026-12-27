import '../server/start-task-card.testkit.ts';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { recovered } from './question-settlement-crash.testkit.ts';
import { toPastedContent } from './pasted-content.ts';
import { openCardBarrierWait } from './run/card-barrier.ts';
import { questionCardAskSeq } from './run/question-cards.ts';
import { controlledWire, eventCheckpoint, manager, parent, restart, root, store, toolGenerationOf, until, useWorkerWaitFixture } from './worker-wait-core.testkit.ts';

sealTestRunners(claudeRunner);
afterEach(() => { vi.restoreAllMocks(); });

const answer = 'human answer mock:hold';
const images = [toPastedContent({ mediaType: 'image/png', data: 'cG5n' })];

async function ask() {
  const wire = controlledWire({ firstResultGate: join(root, randomUUID()), replay: true });
  const { id } = await parent();
  await until(wire.initialReceived);
  await manager.squawkToolHandlers(id, toolGenerationOf(id)).ask({
    context: 'Choose a parser.', questions: [{ header: 'Parser', question: 'Which one?' }],
  }, new AbortController().signal);
  const card = store.getRun(id)!.cards![0]!;
  return { id, wire, card, askSeq: questionCardAskSeq(card)! };
}

function stopBeforeClose() {
  const update = store.updateRun.bind(store);
  return vi.spyOn(store, 'updateRun').mockImplementation((id, patch) => {
    if (patch.cards?.some(card => card.phase === 'submitted')) throw new Error('stop before close');
    return update(id, patch);
  });
}

async function reload() {
  const events = eventCheckpoint();
  await restart(false, readPersistedRuns(join(root, '.ai/squawk')), events);
}

describe('message answer interrupted before card close', () => {
  useWorkerWaitFixture({});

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
    const { id, askSeq } = await ask();
    await reload();
    const stop = stopBeforeClose();
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: answer, askSeq, continueWith: { runner: 'claude', effort: 'high' } })).toThrow('stop before close');
    stop.mockRestore();
    expect(store.getRun(id)?.continuationMessage).toMatchObject({ text: answer, origin: 'human' });
    await reload();
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('submitted');
    expect(openCardBarrierWait(store.getRun(id))).toBeUndefined();
    expect(store.getRun(id)?.effort).toBe('high');
  });

  it('repairs missing answer bookkeeping and preserves the other open card and retry ID', async () => {
    const { id, askSeq, card } = await ask();
    const sibling = await manager.handleCardAction(id, {
      action: 'set', kind: 'manual', title: 'Approve', blocking: true, notify: 'while-open',
    }, toolGenerationOf(id));
    if (!sibling.ok) throw new Error(sibling.message);
    const answerInputId = randomUUID();
    const append = store.eventLog.appendEvent.bind(store.eventLog);
    const stop = vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
      if (event.type === 'card.submitted') throw new Error('card saved');
      return append(runId, event);
    });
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
    await until(() => wire.inputs().includes('human-answer'));
    await reload();
    expect(store.getRun(id)?.cards?.[0]?.phase).toBe('open');
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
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
    const append = store.eventLog.appendEvent.bind(store.eventLog);
    const stop = vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
      const saved = append(runId, event);
      if (event.type === 'user-message') throw new Error('prepared only');
      return saved;
    });
    expect(() => manager.answerPendingQuestion(id, { source: 'user', text: '', images, askSeq })).toThrow('prepared only');
    stop.mockRestore();
    await reload();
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
