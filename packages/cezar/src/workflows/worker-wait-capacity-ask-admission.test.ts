import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import '../runners/claude/claude-runner.testkit.ts';
import { openQuestionCards, questionCardAskSeq } from './run/question-cards.ts';
import { grantSteer, eventCheckpoint, timeline, controlledWire, fixtureUpdateRun, manager, parent, register, restart, root, store, until, waitOf, worker, work } from './worker-wait-claude.testkit.ts';
import { setRunStatus, readPersistedRuns } from '../runs/run-store.testkit.ts';
import { useWorkerCapacityFixture } from './worker-wait-capacity.testkit.ts';
sealTestRunners();

/** The run's one open `squawk_ask` question card (hearsay-tools/squawk#5226). */
function openQuestion(runId: string) {
  const [card, ...more] = openQuestionCards(store.getRun(runId));
  expect(more).toEqual([]);
  expect(card).toBeDefined();
  return { card: card!, askSeq: questionCardAskSeq(card!)! };
}

describe("worker waits through RunManager", { timeout: 30_000 }, () => {
  useWorkerCapacityFixture();

for (const mode of ['fresh', 'continuation'] as const) {
    it(`${mode}: an admitted undelivered wake cannot suppress a portable ask`, async () => {
      const p = await parent();
      await until(() => store.getRun(p.id)?.status === 'waiting');
      if (mode === 'continuation') {
        manager.finish(p.id); await until(() => !manager.isActive(p.id));
        expect(manager.continueRun(p.id, { text: 'mock:hold' }).ok).toBe(true);
        await until(() => store.getRun(p.id)?.status === 'waiting');
      }
      // hearsay-tools/cezarion#1235: the list's admission, not `workerWakeAdmitted`.
      expect(work.liveSessions.size).toBe(1);
      const [session] = work.liveSessions;
      const send = vi.spyOn(session!, 'sendAgentMessage').mockReturnValue(false);
      // A backend opening/ack window legitimately refuses non-human input.

      const w = await worker(p.id); const wait = register(p.id, [w.id]);
      await until(() => waitOf(store.getRun(p.id))?.phase === 'parked');
      fixtureUpdateRun(w.id, { status: RUN_STATUS.done });
      await until(() => send.mock.calls.length > 0);
      expect(store.getRun(p.id)?.agentInputs?.find(input => input.id === wait.id)?.deliveredAt).toBeUndefined();
      const boundaries = store.eventLog.readEvents(p.id).filter(event => event.type === 'turn-end').length;
      session!.sendMessage([{ type: 'text', text: 'mock:cezar-ask' }]);
      await until(() => store.eventLog.readEvents(p.id).filter(event => event.type === 'turn-end').length > boundaries);
      expect(store.eventLog.readEvents(p.id).some(event => event.type === 'ask.requested')).toBe(true);
      expect(waitOf(store.getRun(p.id))?.id).toBe(wait.id);
      expect(store.getRun(p.id)?.agentInputs?.[0]?.deliveredAt).toBeUndefined();
      expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toEqual([]);
      // hearsay-tools/squawk#5226: the ask is a blocking question card, and the card barrier holds
      // background results until its cards close (Supervisor Cards: `blocking`). The wake stays
      // owed while the question is open; the answer releases it beside the answer, nothing is lost.
      const { card, askSeq } = openQuestion(p.id);
      send.mockRestore();
      expect(store.getRun(p.id)?.agentInputs?.find(input => input.id === wait.id)?.deliveredAt).toBeUndefined();
      expect(manager.answerPendingQuestion(p.id, { askSeq, text: 'Vitest', source: 'user' })).toMatchObject({ ok: true, askSeq });
      await until(() => !!store.getRun(p.id)?.agentInputs?.find(input => input.id === wait.id)?.deliveredAt, () => timeline(p.id));
      expect(store.getRun(p.id)?.cards?.find(entry => entry.id === card.id)).toMatchObject({ phase: 'submitted', outcomeSummary: 'Vitest' });
      expect(waitOf(store.getRun(p.id))).toBeUndefined();
      expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq, answer: 'Vitest' })]);
    });
  }

for (const role of ['root', 'worker'] as const) {
    it(`${role}: restart re-admits an answered question's wake before its first boundary`, async () => {
      const replyGate = join(root, 'release-human-reply'); const wire = controlledWire({ humanAnswerGate: replyGate });
      const p = await parent('mock:cezar-ask');
      await until(() => store.getRun(p.id)?.status === 'waiting');
      const w = await worker(p.id, 'mock:cezar-ask');
      const target = role === 'root' ? p : w;
      if (role === 'worker') {
        // A worker's question is its parent's to answer (hearsay-tools/cezarion#2410).
        grantSteer(p.id);
        manager.enqueueOwnedRun(w.id);
        await until(() => store.getRun(w.id)?.status === 'waiting' && store.eventLog.readEvents(w.id).some(event => event.type === 'supervisor-question-notified'));
      }
      const sessions = [...work.liveSessions];
      const session = role === 'root' ? sessions[0] : sessions[1];
      expect(session).toBeDefined();
      session!.end();
      await until(() => !manager.isActive(target.id));
      // hearsay-tools/squawk#5226: only an explicit answer answers the question: the human's on the
      // root, the parent's on the worker. It submits the question card at once (recording
      // human-input-delivered with its source), and the card barrier's wake reopens the session.
      const { card, askSeq } = openQuestion(target.id);
      const answered = manager.answerPendingQuestion(target.id, { askSeq, text: 'human answer mock:hold', source: role === 'root' ? 'user' : 'parent' });
      expect(answered).toMatchObject({ ok: true, askSeq });
      expect(store.getRun(target.id)?.cards?.find(entry => entry.id === card.id)).toMatchObject({ phase: 'submitted', outcomeSummary: 'human answer mock:hold' });
      const answerReceipt = [expect.objectContaining({ askSeq, source: role === 'root' ? 'human' : 'parent', answer: 'human answer mock:hold' })];
      expect(store.eventLog.readEvents(target.id).filter(event => event.type === 'human-input-delivered')).toEqual(answerReceipt);
      if (role === 'root') setRunStatus(store, w.id, RUN_STATUS.queued, { finishedAt: undefined });
      // The transcripts belong to the crash checkpoint too: the cancel below closes a worker's
      // question as it stops (hearsay-tools/cezarion#2410), which a crash never writes.
      store.persistence.flush(); const checkpoint = readPersistedRuns(join(root, '.ai/cezar')); const events = eventCheckpoint();
      await until(() => manager.isActive(target.id) && store.getRun(target.id)?.steps.some(step => !!step.sessionId) === true);
      // The real wire received the answer but cannot reply until released.
      await until(() => wire.received() === 1, () => `${wire.received()} human answers reached the wire; wire processes:\n${wire.inputs()}\n${timeline(target.id)}`);
      manager.cancel(target.id);
      await until(() => !manager.isActive(target.id));
      await restart(false, checkpoint, events);
      expect(store.getRun(target.id)?.status).not.toBe('failed');
      expect(store.getRun(w.id)?.status).not.toBe('cancelled');
      const restartedAt = store.eventLog.readEvents(target.id).at(-1)?.seq ?? 0;
      // A miss names the count, each wire's start and stdin lines, and the target's timeline
      // with event times (hearsay-tools/squawk#2535).
      await until(() => wire.received() === 2, () => `${wire.received()} human answers reached the wire; wire processes:\n${wire.inputs()}\n${timeline(target.id)}`);
      writeFileSync(replyGate, 'release');
      await until(() => store.eventLog.readEvents(target.id).some(event => event.seq > restartedAt && event.type === 'turn-end'), () => timeline(target.id, restartedAt));
      // The re-admitted wake carried the answer once; the answer was recorded once.
      expect(wire.received()).toBe(2);
      expect(store.eventLog.readEvents(target.id).filter(event => event.type === 'human-input-delivered')).toEqual(answerReceipt);
    });
  }
});
