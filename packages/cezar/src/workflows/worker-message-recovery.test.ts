import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeTimerWait, WAIT_SOURCE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { toPastedContent } from './pasted-content.ts';
import { openCardBarrierWait } from './run/card-barrier.ts';
import { questionCardAskSeq } from './run/question-cards.ts';
import { questionNoticeId } from './run/worker-questions.ts';
import { controlledWire, crashCheckpoint, delegatingParent, manager, restart, root, semaphore, stopCheckpoint, store, toolGenerationOf, until, useWorkerWaitFixture, work, worker } from './worker-wait-claude.testkit.ts';

sealTestRunners(claudeRunner);
afterEach(() => { vi.restoreAllMocks(); });

/** The saved state now: as a clean stop leaves it, or with `crashCheckpoint` as a crash does. */
function snapshot(checkpoint = stopCheckpoint) {
  store.persistence.flush();
  return { disk: readPersistedRuns(join(root, '.ai/squawk')), events: checkpoint() };
}

/** Snapshot the real card and inbox writes without stopping the wire or changing the answer. */
async function interruptedWorker(boundary: string) {
  controlledWire({ replay: true });
  const { p, close } = await delegatingParent({ permissions: ['spawn', 'wait', 'steer'], worktree: false });
  await until(() => store.getRun(p.id)?.status === RUN_STATUS.waiting);
  vi.spyOn([...work.liveSessions][0]!, 'sendAgentMessage').mockReturnValue(false);
  // The worker asks during its first turn, which the gate holds open. The ask handler runs in process:
  // worker-questions-routing.test.ts covers the same question over the session's MCP server.
  const firstResultGate = join(root, randomUUID());
  const wire = controlledWire({ firstResultGate, humanAnswerGate: join(root, randomUUID()), replay: true });
  const { id } = await worker(p.id);
  manager.enqueueOwnedRun(id);
  await until(() => wire.inputs().includes(`task=${id} line`) && !!store.getRun(id)?.steps[0]?.sessionId, wire.inputs);
  expect(await manager.squawkToolHandlers(id, toolGenerationOf(id)).ask({
    context: 'A choice is needed before I continue.',
    questions: [{ header: 'Choice', question: 'Which framework?', options: [{ label: 'Vitest' }, { label: 'Other' }] }],
  }, new AbortController().signal)).toMatchObject({ ok: true });
  writeFileSync(firstResultGate, '');
  await until(() => store.getRun(id)?.status === RUN_STATUS.waiting && store.eventLog.readEvents(id).some(e => e.type === 'supervisor-question-notified'));
  const card = store.getRun(id)!.cards!.find(c => c.kind === 'question')!;
  const askSeq = questionCardAskSeq(card)!;
  const noticeId = questionNoticeId(id, askSeq);
  const notice = () => store.getRun(p.id)?.agentInputs?.find(input => input.id === noticeId);
  expect(notice()).toBeDefined();
  let saved: ReturnType<typeof snapshot> | undefined;
  const update = store.updateRun.bind(store);
  const spy = vi.spyOn(store, 'updateRun').mockImplementation((runId, patch) => {
    const next = runId === id && patch.cards?.find(c => c.id === card.id);
    if (next && !saved && boundary === 'unproven' && next.submittedValues?.acceptedMessage) saved = snapshot(crashCheckpoint);
    const result = update(runId, patch);
    if (next && !saved && (boundary === 'submitted' ? next.phase === 'submitted' : boundary === 'receipt' && next.submittedValues?.acceptedMessage)) saved = snapshot(crashCheckpoint);
    return result;
  });
  const images = [toPastedContent({ mediaType: 'image/png', data: 'cG5n' })];
  expect(manager.answerPendingQuestion(id, { source: 'user', text: 'human answer mock:hold', images, askSeq })).toMatchObject({ ok: true, state: 'delivered' });
  spy.mockRestore();
  if (boundary === 'normal') saved = snapshot(crashCheckpoint);
  const row = saved!.disk.find(run => run.id === id);
  expect(row.status).toBe(RUN_STATUS.running);
  const answer = row.cards[0];
  expect(answer.submittedValues?.acceptedMessage ?? answer.outcomeData?.acceptedMessage).toBe(boundary === 'unproven' ? undefined : 'live');
  expect(!!openCardBarrierWait(row)).toBe(boundary !== 'normal');
  await until(() => wire.received() === 1);
  close();
  return { id, card, notice, wire, saved: saved!, row, parentId: p.id };
}

describe('owned worker image answer across restart', { timeout: 45_000 }, () => {
  useWorkerWaitFixture();

  it.each(['receipt', 'submitted', 'normal', 'unproven'])('recovers the %s boundary before admitting the parent', async boundary => {
    const { id, card, notice, wire, saved, row, parentId } = await interruptedWorker(boundary);
    // Exercise both live-loop orders. The ordinary parent was created first.
    if (boundary === 'submitted') row.createdAt = new Date(Date.parse(saved.disk.find(r => r.id === parentId).createdAt) - 1).toISOString();
    const proven = boundary !== 'unproven';
    for (const checkpoint of [() => saved, snapshot]) {
      const { disk, events } = checkpoint();
      await restart(false, disk, events);
      const run = store.getRun(id)!;
      expect(run.cards?.find(c => c.id === card.id)?.phase).toBe(proven ? 'submitted' : 'open');
      expect(!!openCardBarrierWait(run)).toBe(!proven);
      expect(store.eventLog.readEvents(id).filter(e => e.type === 'human-input-delivered')).toHaveLength(proven ? 1 : 0);
      expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
      if (!proven) {
        expect(run.status).toBe(RUN_STATUS.waiting);
        expect(notice()).toBeDefined();
        continue;
      }
      expect.soft(notice()).toBeUndefined();
      expect.soft(store.getRun(parentId)?.status).toBe(RUN_STATUS.waiting);
      expect.soft(run.status).toBe(RUN_STATUS.queued);
      expect.soft(run.continuationMessage).toBeDefined();
      expect.soft(manager.isActive(id)).toBe(true);
    }
  });

  it.each([false, true])('settles an already waiting worker only without obligations (other timer: %s)', async otherTimer => {
    const { id, notice, saved, row, wire } = await interruptedWorker('receipt');
    // Distinct from a live interrupted turn: the saved worker was already parked.
    row.status = RUN_STATUS.waiting;
    const timer = makeTimerWait({ deadline: new Date(Date.parse(row.createdAt) + 3_600_000).toISOString() });
    if (otherTimer) row.waits.push(timer);
    await restart(false, saved.disk, saved.events);
    expect(store.getRun(id)?.status).toBe(otherTimer ? RUN_STATUS.waiting : RUN_STATUS.done);
    expect(store.getRun(id)?.waits?.map(wait => wait.id) ?? []).toEqual(otherTimer ? [timer.id] : []);
    expect(notice()).toBeUndefined();
    expect(manager.isActive(id)).toBe(false);
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
  });

  it.each([
    ['absent', 'native'], ['prior', 'native'], ['current', 'native'],
    ['absent', 'checkpoint'], ['prior', 'checkpoint'], ['current', 'checkpoint'],
  ])('resumes saved input after %s detach with %s', async (history, source) => {
    const { id, saved, row, wire } = await interruptedWorker(history === 'current' ? 'receipt' : 'normal');
    // Model a worker parked between saving the separate human input and sending it.
    // Removing the closed card models retention pruning; the answer history remains.
    const capacity = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
    row.status = RUN_STATUS.waiting;
    row.steps[0].status = STEP_STATUS.waiting;
    if (history === 'absent') row.cards = [];
    const input = { text: 'separate human input', createdAt: row.createdAt };
    if (source === 'native') row.queuedMessages = [{ ...input, id: randomUUID(), images: [], replayAfterOpen: true }];
    else row.continuationMessage = { ...input, id: 'continue-1', origin: 'human' };
    for (const checkpoint of [() => saved, snapshot]) {
      const { disk, events } = checkpoint();
      await restart(false, disk, events);
      const run = store.getRun(id)!;
      expect(run.status).toBe(RUN_STATUS.queued);
      expect(manager.isActive(id)).toBe(true);
      if (source === 'native') expect(run.queuedMessages).toEqual(row.queuedMessages);
      else expect(run.continuationMessage).toMatchObject({ origin: 'human', text: input.text });
      expect(wire.inputs()).not.toContain(input.text);
    }
    capacity.mockRestore();
    await semaphore.release();
    await until(() => wire.inputs().includes(input.text) && !store.getRun(id)?.continuationMessage && !store.getRun(id)?.queuedMessages?.length);
    const acknowledged = snapshot();
    await restart(false, acknowledged.disk, acknowledged.events);
    expect(wire.inputs().match(/separate human input/g)).toHaveLength(1);
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
  });

  it.each(['claimed', 'consumed'])('does not replay a %s parent input as a human opening', async state => {
    const { id, parentId, saved, row, wire } = await interruptedWorker('normal');
    row.status = RUN_STATUS.waiting;
    const createdAt = row.createdAt;
    const input = { id: randomUUID(), source: WAIT_SOURCE.agent, parentRunId: parentId, text: 'parent only', createdAt };
    row.agentInputs = [state === 'claimed'
      ? { ...input, inboxClaim: { receiptId: randomUUID(), generation: randomUUID(), expiresAt: new Date(Date.parse(createdAt) + 60_000).toISOString() } }
      : { ...input, deliveredAt: createdAt, consumedAt: createdAt }];
    await restart(false, saved.disk, saved.events);
    expect(manager.isActive(id)).toBe(false);
    expect(store.getRun(id)?.status).toBe(state === 'claimed' ? RUN_STATUS.waiting : RUN_STATUS.done);
    expect(wire.inputs()).not.toContain(input.text);
    expect(wire.inputs().match(/human-answer/g)).toHaveLength(1);
  });
});
