import '../features/conversations/boot.testkit.ts';
import { WAIT_SOURCE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { WakeAdmission } from './run/wake-admission.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { ClaudeCliRunner } from '../runners/claude/claude-cli-runner.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { InputDelivery } from './run/input-delivery.ts';
import { isNativeQuestionCard, questionCardAskSeq } from './run/question-cards.ts';
import { toPastedContent } from './pasted-content.ts';
import { toolGenerationOf, spendWorkerBudget, controlledWire, eventCheckpoint, manager, restart, root, semaphore, store, until, useWorkerWaitFixture } from './worker-wait-claude.testkit.ts';
import { conversationPair } from './worker-wait-conversations.testkit.ts';

sealTestRunners(claudeRunner);
afterEach(() => { vi.restoreAllMocks(); });

function snapshot() {
  store.persistence.flush();
  return { disk: readPersistedRuns(join(root, '.ai/squawk')), events: eventCheckpoint() };
}

async function earlierAnswer(id: string) {
  const tools = manager.squawkToolHandlers(id, toolGenerationOf(id));
  const questions = [{ header: 'Pick', question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }];
  expect((await tools.ask({ context: 'Pick a mode', questions }, new AbortController().signal)).ok).toBe(true);
  const askSeq = questionCardAskSeq(store.getRun(id)!.cards!.find(x => x.kind === 'question')!)!;
  const images = [toPastedContent({ mediaType: 'image/png', data: 'cG5n' })];
  expect(manager.answerPendingQuestion(id, { source: 'user', text: 'earlier answer', images, askSeq })).toMatchObject({ ok: true, state: 'delivered' });
  spendWorkerBudget(id);
  await until(() => store.getRun(id)?.status === RUN_STATUS.waiting);
}

/** Hold the opening turn before its acknowledgement. Inject the native provider's
 * ask and acceptance, then snapshot the actual card detach before live resume. */
async function interruptedOpening(prior: boolean) {
  controlledWire({ replay: true });
  const f = await conversationPair();
  const id = f.w.id;
  if (prior) await earlierAnswer(id);
  manager.finish(id);
  await until(() => !manager.isActive(id));
  controlledWire({ firstResultGate: join(root, randomUUID()), replay: true });
  let ask: (() => void) | undefined;
  const start = ClaudeCliRunner.prototype.startSession;
  const sessionSpy = vi.spyOn(ClaudeCliRunner.prototype, 'startSession').mockImplementation(function(this: ClaudeCliRunner, spec, event, options) {
    const session = start.call(this, spec, event, options);
    session.respondQuestion = () => true;
    ask = () => options?.onUiEvent?.({ type: 'ask.requested', requestId: 'native', questions: [
      { header: 'Mode', question: 'Which mode?', options: [{ label: 'Fast' }, { label: 'Safe' }] },
    ] });
    return session;
  });
  const mid = randomUUID();
  // oxlint-disable-next-line cez/test-enum-literal -- conversation request, not a wait kind
  await f.service.send(f.parentCaller, { id: mid, recipientRunId: id, kind: 'request', text: 'parent opening', resume: true, timeoutSeconds: 3600 });
  await until(() => !!store.getRun(id)?.agentInputs?.find(x => x.id === mid)?.deliveredAt);
  ask!();
  sessionSpy.mockRestore();
  const askSeq = questionCardAskSeq(store.getRun(id)!.cards!.find(isNativeQuestionCard)!)!;
  let saved: ReturnType<typeof snapshot> | undefined;
  const resume = InputDelivery.prototype.afterNativeQuestionAnswered;
  const spy = vi.spyOn(InputDelivery.prototype, 'afterNativeQuestionAnswered').mockImplementation(function(this: InputDelivery, runId) {
    saved = snapshot();
    resume.call(this, runId);
  });
  expect(manager.answerPendingQuestion(id, { source: 'user', text: 'Mode: Fast', askSeq })).toMatchObject({ ok: true, state: 'delivered' });
  spy.mockRestore();
  f.close();
  const row = saved!.disk.find(x => x.id === id);
  expect(row.status).toBe(RUN_STATUS.waiting);
  expect(row.waits ?? []).toHaveLength(0);
  expect(row.continuationMessage.agentInputId).toBe(mid);
  expect(row.agentInputs.find((x: { id: string }) => x.id === mid).consumedAt).toBeUndefined();
  return { id, mid, row, saved: saved!, wire: controlledWire({ replay: true }) };
}

function queuedHuman(createdAt: string) {
  return { id: randomUUID(), text: 'second human', images: [], createdAt, replayAfterOpen: true };
}

async function seededOpening(state: string) {
  const wire = controlledWire({ replay: true });
  const f = await conversationPair();
  const id = f.w.id;
  f.close();
  const saved = snapshot();
  const row = saved.disk.find(x => x.id === id);
  // Seed independent queue and owner combinations on a real parked worker.
  const createdAt = row.createdAt;
  const mid = randomUUID();
  const input = { id: mid, createdAt, source: WAIT_SOURCE.agent, parentRunId: f.p.id, text: 'owed instruction',
    conversation: { senderRunId: f.p.id, recipientRunId: id, kind: 'progress' } };
  row.queuedMessages = [queuedHuman(createdAt)];
  const wake = { id: 'continue-1', origin: 'lifecycle', createdAt, text: '', waitWake: true };
  row.continuationMessage = wake;
  if (state === 'owed') row.agentInputs = [input];
  if (state === 'consumed' || state === 'missing' || state === 'conflicting') {
    row.continuationMessage = { ...wake, waitWake: state === 'conflicting' || undefined, agentInputId: mid, text: 'obsolete instruction' };
    if (state === 'consumed') row.agentInputs = [{ ...input, deliveredAt: createdAt, consumedAt: createdAt }];
    if (state === 'conflicting') row.agentInputs = [input];
  }
  if (state === 'claimed') row.agentInputs = [{ ...input, inboxClaim: { generation: randomUUID(), receiptId: randomUUID(), expiresAt: new Date(Date.parse(createdAt) + 120_000).toISOString() } }];
  if (state === 'hold') row.autoResumeAt = new Date(Date.parse(createdAt) + 120_000).toISOString();
  return { wire, id, saved, row, mid };
}

describe('closed waiting worker input owners', { timeout: 45_000 }, () => {
  useWorkerWaitFixture();

  it.each([[false, false], [false, true], [true, false], [true, true]] as const)('resumes the parent opening (prior card %s, queued human %s)', async (prior, queued) => {
    const { id, mid, row, saved, wire } = await interruptedOpening(prior);
    // Only the independent native queue entry is seeded.
    if (queued) row.queuedMessages = [queuedHuman(row.createdAt)];
    const capacity = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
    for (const cp of [() => saved, snapshot]) {
      const { disk, events } = cp();
      await restart(false, disk, events);
      const run = store.getRun(id)!;
      expect(run.status).toBe(RUN_STATUS.queued);
      expect(manager.isActive(id)).toBe(true);
      expect(run.continuationMessage).toMatchObject({ agentInputId: mid, origin: 'lifecycle', text: row.continuationMessage.text });
      expect(run.queuedMessages ?? []).toEqual(row.queuedMessages ?? []);
      expect(run.agentInputs?.find(x => x.id === mid)?.consumedAt).toBeUndefined();
    }
    const before = wire.inputs();
    capacity.mockRestore();
    await semaphore.release();
    await until(() => !!store.getRun(id)?.agentInputs?.find(x => x.id === mid)?.consumedAt && !store.getRun(id)?.queuedMessages?.length);
    if (queued) await until(() => wire.inputs().includes('second human'));
    expect(store.getRun(id)?.continuationMessage).toBeUndefined();
    const ack = snapshot();
    await restart(false, ack.disk, ack.events);
    const after = wire.inputs().slice(before.length);
    expect(after.match(/parent opening/g) ?? []).toHaveLength(1);
    expect(after.match(/second human/g) ?? []).toHaveLength(queued ? 1 : 0);
    if (queued) expect(after.indexOf('second human')).toBeGreaterThan(after.indexOf('parent opening'));
    expect(after).not.toMatch(/earlier answer|Mode: Fast/);
    expect(store.eventLog.readEvents(id).filter(e => e.type === 'user-message' && String(e.text).includes('parent opening'))).toHaveLength(0);
  });

  it.each(['owed', 'empty', 'consumed', 'missing', 'conflicting', 'claimed', 'hold'])('respects %s ownership beside native queued input', async state => {
    const { wire, id, saved, row, mid } = await seededOpening(state);
    const capacity = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
    const gate = vi.spyOn(WakeAdmission.prototype, 'queueWaitWake').mockImplementation(() => {});
    await restart(false, saved.disk, saved.events);
    gate.mockRestore();
    expect(store.getRun(id)?.queuedMessages).toEqual(row.queuedMessages);
    if (state === 'claimed' || state === 'hold') {
      expect(manager.isActive(id)).toBe(false);
      expect(store.getRun(id)?.status).toBe(RUN_STATUS.waiting);
      expect(wire.inputs()).not.toContain('second human');
      return;
    }
    if (state === 'owed') {
      expect(manager.continueRun(id, { text: 'manual' })).toMatchObject({ ok: false, error: 'cannot continue a waiting run' });
      manager.deliverConversationInput(id);
      expect(store.getRun(id)?.continuationMessage).toMatchObject({ waitWake: true, origin: 'lifecycle' });
    } else if (state === 'missing' || state === 'conflicting') {
      expect(store.getRun(id)).toMatchObject({ status: RUN_STATUS.failed, error: expect.stringContaining('Cannot verify') });
      expect(manager.continueRun(id, { text: 'replacement instruction' })).toMatchObject({ ok: true });
    } else {
      expect(store.getRun(id)?.continuationMessage?.waitWake).toBeUndefined();
    }
    expect(manager.isActive(id)).toBe(true);
    capacity.mockRestore();
    await semaphore.release();
    await until(() => wire.inputs().includes('second human'), wire.inputs);
    if (state === 'owed') await until(() => !!store.getRun(id)?.agentInputs?.find(x => x.id === mid)?.consumedAt, wire.inputs);
    expect(wire.inputs()).not.toContain('obsolete instruction');
    expect(wire.inputs().match(/second human/g)).toHaveLength(1);
    if (state === 'owed') expect(wire.inputs().match(/owed instruction/g)).toHaveLength(1);
    if (state === 'missing' || state === 'conflicting') expect(wire.inputs()).toContain('replacement instruction');
  });
});
