import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MAX_AUTO_CONTINUES, WORKER_FALLBACK_HEADER, WORKER_FALLBACK_REPLY_NOTE } from './run.ts';
import { questionAnswerInputId } from './run/worker-questions.ts';
import '../core/created-runners.testkit.ts';
import { delegatingParent, manager, parent, root, store, until, worker } from './worker-wait-core.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { recordCommits } from '../runs/outcome-crash.testkit.ts';
import type { RunOutcome } from '../runs/outcome-commit.ts';
import type { RunRecord } from '../runs/store.ts';
import { eventsOf, idleWorker, steer, askedPair, answered, questionCardOf, said, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners(claudeRunner);

describe("worker questions route to the parent (hearsay-tools/cezarion#505)", { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

// hearsay-tools/cezarion#1301: Squawk's fallback question does not hold what the plain park let
  // through. A parent's steer supersedes it and is charged as its reply would be.
  it("a parent's steer supersedes the worker's fallback question and retires its unread notice", async () => {
    const f = await idleWorker();
    const wakes = store.getRun(f.w.id)?.automaticWakes ?? 0;
    const sent = steer(f.w.id, f.p.id, 'mock:agent-echo Also lint');
    await until(() => !!store.getRun(f.w.id)?.agentInputs?.find(input => input.id === sent.id)?.deliveredAt);
    expect(eventsOf(f.w.id, 'human-ask-closed')[0]).toMatchObject({ askSeq: f.askSeq, reason: 'superseded' });
    expect(store.eventLog.readEvents(f.w.id).filter(event => event.type === 'note' && String(event.message).startsWith(WORKER_FALLBACK_REPLY_NOTE))[0])
      .toMatchObject({ message: `${WORKER_FALLBACK_REPLY_NOTE} (${wakes + 1}/${MAX_AUTO_CONTINUES})` });
    expect(answered(f.w.id)).toEqual([]);
    await until(() => said(f.w.id, 'Also lint'));
  });

  it("a refused fallback answer commit keeps the answer's charge with its delivery", async () => {
    const { p, service, callerFor } = await delegatingParent({ permissions: ['spawn', 'wait', 'steer'] });
    await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id); manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 1 && store.getRun(w.id)?.status === 'waiting');
    const wakes = store.getRun(w.id)?.automaticWakes ?? 0;
    const commit = store.commitOutcome.bind(store);
    let refusals = 0;
    vi.spyOn(store, 'commitOutcome').mockImplementation((...args: Parameters<typeof store.commitOutcome>) => {
      const charged = ([args[1]].flat() as RunOutcome[]).some(outcome => outcome.kind === 'charged');
      if (args[0] === w.id && charged && !refusals++) throw Error('disk full');
      return commit(...args);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const commits = recordCommits(join(root, '.ai/squawk'));
    const askSeq = Number(eventsOf(w.id, 'supervisor-question-notified')[0]!.askSeq);
    const answerId = questionAnswerInputId(w.id, askSeq);
    await service.answer(callerFor(p.id), { workerId: w.id }, { askSeq, text: `${WORKER_FALLBACK_HEADER}: cez-dev` });
    await until(() => answered(w.id).length === 1);
    expect(refusals).toBeGreaterThan(0);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 2 && store.getRun(w.id)?.status === 'waiting');
    store.persistence.flush();
    const delivered = (row: RunRecord) => !!row.agentInputs?.find(input => input.id === answerId)?.deliveredAt;
    commits.expectEveryCommit(w.id, row => { return (row.automaticWakes ?? 0) === wakes || delivered(row); }, 'the reply\'s charge and its delivery');
    expect(commits.rows(w.id).find(row => row && delivered(row))?.automaticWakes).toBe(wakes + 1);
    // The answer, then the one no-wait nudge of the turn it opened.
    const disk = (readPersistedRuns(join(root, '.ai/squawk')) as RunRecord[]).find(run => run.id === w.id)!;
    expect({ wakes: disk.automaticWakes, delivered: delivered(disk) }).toEqual({ wakes: wakes + 2, delivered: true });
  });

// hearsay-tools/cezarion#2410: the stop closes Squawk's fallback question with the worker, so the
  // Continue that follows finds nothing to supersede and proceeds.
  it('a Continue on a stopped worker proceeds after the stop closed its fallback question', async () => {
    const f = await idleWorker();
    manager.requestWorkerStop(f.w.id); expect(await manager.awaitRunTermination(f.w.id, 15_000)).toBe(true);
    await until(() => eventsOf(f.w.id, 'human-ask-closed').length === 1);
    expect(eventsOf(f.w.id, 'human-ask-closed')).toEqual([expect.objectContaining({ askSeq: f.askSeq, reason: 'worker-stopped' })]);
    expect(manager.continueRun(f.w.id, { text: 'mock:hold' }, true)).toEqual({ ok: true });
    expect(eventsOf(f.w.id, 'human-ask-closed')).toHaveLength(1);
    await until(() => store.getRun(f.w.id)?.status === 'waiting');
  });

// hearsay-tools/squawk#5226: an open question card holds no delivery, a parent's steer included
  // (parent decision 2026-12-10). The steer is delivered beside the card, which stays open and
  // answerable, and the worker parks on the card barrier again.
  it("a parent's steer is delivered beside the worker's open question card, which stays answerable", async () => {
    const f = await askedPair();
    try {
      const sent = steer(f.w.id, f.p.id, 'mock:agent-echo Also lint');
      await until(() => !!store.getRun(f.w.id)?.agentInputs?.find(input => input.id === sent.id)?.deliveredAt && said(f.w.id, 'Also lint'));
      await until(() => store.getRun(f.w.id)?.status === 'waiting');
      expect(eventsOf(f.w.id, 'human-ask-closed')).toEqual([]);
      // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
      expect(questionCardOf(f.w.id, f.askSeq)?.phase).toBe('open');
      await f.reply('Use the parser');
      await until(() => answered(f.w.id).some(event => event.askSeq === f.askSeq));
    } finally { f.close(); }
  });

  // E5 S5: a root without the steer grant still receives supervisor question notices because
  // `POST /:workerId/answer` authorizes on the supervisor relation without requiring `steer`.
  it('notifies a supervisor even when it does not hold the steer grant', async () => {
    const p = await parent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id, 'mock:cezar-ask'); manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 1);
    expect(eventsOf(w.id, 'worker-question-undelivered')).toEqual([]);
  });
});
