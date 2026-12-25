import '../built-in-wait-kinds.testkit.ts';
import { waitPartDescribers, github, nativeWire, turnEnds, pr, stepStatus, prompted, ASK_CONTEXT, questions, humanOpen, sessionOf, settled, gated, parentTurn, turnGate, blockedDone, parkedOnQuestion, openQuestionCards, cardBarrier, answerQuestion, askSeqOf, answered, questionCards } from './waits-parity-fixture.testkit.ts';
import { NO_WAIT_NUDGE_NOTE, MAX_AUTO_CONTINUES, NO_WAIT_NOTE } from './run.ts';
import { rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { it as registerTest, expect, vi } from 'vitest';
import { deriveAttention } from '@open-mercato/cezar-contract/attention';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { WAIT_KIND, WAIT_PHASE, WAIT_VIA, WAIT_SOURCE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';
import type { RunRecord } from '@open-mercato/cezar-contract';
import { enqueueAgentInput } from '../core/agent-input-queue.ts';

import { HARNESS_ADAPTERS, exemptionFor } from '../core/harness-parity-core.testkit.ts';
import { root, parent, until, store, worker, manager, collect, terminal, timeline } from './worker-wait-core.testkit.ts';
import { workflowDefSchema, QUICK_TASK_WORKFLOW } from './types.ts';
import { noWaitNudge, DONE_KEPT_NOTE } from './turn-end.ts';
import { expectNoWaitNudgeKinds } from './turn-end.testkit.ts';
import { recordCommits } from '../runs/outcome-crash.testkit.ts';
import { toolCall, subagentCall, gate } from './waits-parity.testkit.ts';

// The done part of the wait parity cells (`WAIT_PARITY_PARTS` in `waits-parity-catalog.testkit.ts`).
// A wait parity file imports this module first, so it loads no other part's cells (hearsay-tools/cezarion#3242).
export const { describeWaitParity } = waitPartDescribers('done', doneCells);

export function doneCells(runners: string[], it: typeof registerTest = registerTest): void {
  for (const runner of runners) {
    it(`${runner} U6 squawk_done is refused with live workers and with settled but uncollected workers, accepted once collected, and open waits are cancelled`, async () => {
      const external = github();
      nativeWire(runner);
      const answers = join(root, 'done-answers');
      process.env.HSQ_MOCK_CI_RESULT = answers;
      const p = await parent(HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner);
      await until(() => store.getRun(p.id)?.status === 'waiting');
      const w = await worker(p.id, undefined, 'fixture');
      /** One turn through the native wire; the answer of its last Squawk tool call. */
      const turn = async (text: string) => {
        const turns = turnEnds(p.id);
        rmSync(answers, { force: true });
        expect(manager.sendMessage(p.id, [{ type: 'text', text }])).toBe(true);
        await until(() => turnEnds(p.id) > turns && existsSync(answers) && store.getRun(p.id)?.status !== 'running');
        return JSON.parse(JSON.parse(readFileSync(answers, 'utf8')).response.content[0].text.split('\n')[0]);
      };
      const outstanding = await turn(toolCall('squawk_done', {}));
      expect(outstanding).toMatchObject({ ok: false, code: 'workers_outstanding', workers: [{ worker_id: w.id, reason: 'outstanding' }] });
      expect(outstanding.message).toContain('worker wait');
      expect(outstanding.message).toContain(`worker stop ${w.id}`);
      expect(manager.isActive(p.id)).toBe(true);
      manager.requestWorkerStop(w.id);
      expect(await manager.awaitRunTermination(w.id, 15_000)).toBe(true);
      const uncollected = await turn(toolCall('squawk_done', {}));
      expect(uncollected).toMatchObject({ ok: false, code: 'workers_uncollected', workers: [{ worker_id: w.id, reason: 'uncollected' }] });
      expect(uncollected.message).toContain(`worker collect ${w.id}`);
      await collect(w.id);
      const accepted = await turn(`${toolCall('squawk_wait', { kind: WAIT_KIND.pr, pr })} ${toolCall('squawk_done', {})}`);
      const ci = store.getRun(p.id)?.lastWaits?.find(wait => wait.kind === 'pr');
      expect(accepted).toMatchObject({ ok: true, finishes: 'at_turn_end' });
      expect(accepted.open_waits).toEqual(expect.arrayContaining([expect.objectContaining({ wait_id: ci?.id, kind: WAIT_KIND.pr })]));
      await until(() => terminal.includes(store.getRun(p.id)?.status ?? '') && !manager.isActive(p.id));
      expect(ci).toMatchObject({ phase: WAIT_PHASE.cancelled, via: WAIT_VIA.squawk_wait });
      expect(store.getRun(p.id)?.waits ?? []).toEqual([]);
      expect(external.aborted()).toBe(true);
      const closed = store.eventLog.readEvents(p.id).filter(event => event.type === 'lifecycle' && event.message === 'goal achieved — session closed');
      expect(closed).toEqual([expect.objectContaining({ via: 'squawk_done' })]);
    });

    it(`${runner} U6n squawk_done from a native subagent is refused each time and changes nothing, and the session's own squawk_done is still accepted`, async () => {
      const external = github();
      nativeWire(runner);
      const answers = join(root, 'subagent-answers');
      process.env.HSQ_MOCK_CI_RESULT = answers;
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner });
      await until(() => store.getRun(run.id)?.status === 'waiting');
      const accept = vi.spyOn(manager, 'acceptDone');
      const ended = () => until(() => terminal.includes(store.getRun(run.id)?.status ?? '') && !manager.isActive(run.id), () => timeline(run.id));
      const exemption = exemptionFor('U6n', runner);
      if (exemption) {
        // capability-absent: this wire names no caller, so the call counts as the session's own.
        expect(exemption.kind).toBe('capability-absent');
        expect(manager.sendMessage(run.id, [{ type: 'text', text: subagentCall('squawk_done', {}) }])).toBe(true);
        await ended();
        expect(accept.mock.results.map(result => result.value)).toEqual([expect.objectContaining({ ok: true })]);
        return;
      }
      const answer = () => JSON.parse(JSON.parse(readFileSync(answers, 'utf8')).response.content[0].text.split('\n')[0]);
      const openTimer = () => store.getRun(run.id)?.waits?.find(wait => wait.kind === 'timer' && wait.phase === WAIT_PHASE.open);
      await parentTurn(run.id, toolCall('squawk_wait', { kind: WAIT_KIND.timer, seconds: 600, note: 'u6n' }), () => openTimer() !== undefined);
      const timer = openTimer()!;
      const refused = { ok: false, code: 'native_subagent', message: 'You are a subagent, so you cannot finish this task. Return your result to the agent that started you. Only that agent calls squawk_done.' };
      for (const summary of ['first', 'again']) {
        rmSync(answers, { force: true });
        await parentTurn(run.id, subagentCall('squawk_done', { summary }), () => existsSync(answers));
        expect(answer()).toEqual(refused);
        expect(openTimer()).toEqual(timer);
        expect(store.getRun(run.id)?.doneAccepted).toBeUndefined();
        expect(manager.isActive(run.id)).toBe(true);
      }
      expect(accept).not.toHaveBeenCalled();
      // One turn: a refusal beside a wait result still to be delivered, the session's own done, then two refusals after it was accepted.
      const [owed, own, first, again, end] = ['owed', 'own', 'first', 'again', 'end'].map(turnGate);
      const nested = subagentCall('squawk_done', {});
      const done = toolCall('squawk_done', {});
      expect(manager.sendMessage(run.id, [{ type: 'text', text: [toolCall('squawk_wait', { kind: WAIT_KIND.pr, pr }), owed!.token, nested, own!.token, done, done, first!.token, nested, again!.token, nested, end!.token].join(' ') }])).toBe(true);
      const prWait = () => store.getRun(run.id)?.waits?.find(wait => wait.kind === 'pr');
      await until(() => answer().wait_id !== undefined && answer().wait_id === prWait()?.id);
      external.settle();
      await until(() => prWait()?.phase === WAIT_PHASE.resolved);
      const refusedUnchanged = async (hold: ReturnType<typeof turnGate>) => {
        const state = () => { const { waits, agentInputs, doneAccepted } = store.getRun(run.id)!; return structuredClone({ waits, agentInputs, doneAccepted }); };
        const before = state();
        rmSync(answers, { force: true });
        hold.open();
        await until(() => existsSync(answers));
        expect(answer()).toEqual(refused);
        expect(state()).toEqual(before);
      };
      await refusedUnchanged(owed!);
      expect(accept).not.toHaveBeenCalled();
      own!.open();
      await until(() => existsSync(answers) && answer().ok === true);
      expect(accept.mock.results.map(result => result.value)).toEqual([
        expect.objectContaining({ ok: false, code: 'input_pending', delivered: [expect.objectContaining({ kind: 'wait_result', wait_kind: WAIT_KIND.pr })] }),
        expect.objectContaining({ ok: true, finishes: 'at_turn_end' }),
      ]);
      expect(store.getRun(run.id)?.doneAccepted).toBeDefined();
      for (const hold of [first!, again!]) await refusedUnchanged(hold);
      end!.open();
      await ended();
      expect(accept).toHaveBeenCalledTimes(2);
      expect(store.getRun(run.id)?.lastWaits?.find(wait => wait.id === timer.id)).toMatchObject({ phase: WAIT_PHASE.cancelled });
    });

    // hearsay-tools/squawk#2587: the incident. The PR wait resolves after the agent's done was
    // accepted and before its turn ends, with the wake budget spent. Its result is delivered with
    // the done note, and the turn that receives it ends the task: no budget human wait, no Needs you.
    it(`${runner} U6r a wait result that arrives after an accepted squawk_done is delivered with the done note, and the run finishes when that turn ends, also with the wake budget spent`, async () => {
      const external = github();
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner });
      await until(() => store.getRun(run.id)?.status === 'waiting');
      const prWait = () => store.getRun(run.id)?.waits?.find(wait => wait.kind === 'pr');
      await parentTurn(run.id, toolCall('squawk_wait', { kind: WAIT_KIND.pr, pr }), () => prWait()?.phase === WAIT_PHASE.open);
      await blockedDone(run.id, async () => {
        // The human message that opened this turn restarted the budget: spend it again.
        store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES });
        external.settle();
        await until(() => prWait()?.phase === WAIT_PHASE.resolved);
      });
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? '') && !manager.isActive(run.id), () => timeline(run.id));
      const finished = store.getRun(run.id)!;
      expect(finished.lastWaits?.find(wait => wait.kind === 'pr')).toMatchObject({ phase: WAIT_PHASE.delivered });
      expect(finished.lastWaits?.some(wait => wait.kind === 'human' && wait.via === WAIT_VIA.budget)).toBe(false);
      expect(finished.automaticWakes).toBe(MAX_AUTO_CONTINUES);
      expect(finished.doneAccepted).toBeUndefined();
      expect(prompted(runner, DONE_KEPT_NOTE)).toHaveLength(1);
      const closed = store.eventLog.readEvents(run.id).filter(event => event.type === 'lifecycle' && event.message === 'goal achieved — session closed');
      expect(closed).toEqual([expect.objectContaining({ via: 'squawk_done' })]);
    });

    // hearsay-tools/squawk#2587, hearsay-tools/squawk#4697: squawk_done delivers ready wait results
    // and queued messages directly inside input_pending, commits receipts and wait retirement
    // without redelivering at turn end, and lets a second same-turn squawk_done finish the run.
    it(`${runner} U6p squawk_done delivers ready wait results and queued messages inside input_pending without redelivering at turn end`, async () => {
      const external = github();
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner });
      await until(() => store.getRun(run.id)?.status === 'waiting');
      const prWait = () => store.getRun(run.id)?.waits?.find(wait => wait.kind === 'pr');
      await parentTurn(run.id, toolCall('squawk_wait', { kind: WAIT_KIND.pr, pr }), () => prWait()?.phase === WAIT_PHASE.open);
      const wait = prWait()!;
      const doneSpy = vi.spyOn(manager, 'acceptDone');
      const queuedText = 'Queued peer progress before done';
      const queuedInput = {
        id: randomUUID(),
        source: agentInputSchema.shape.source.enum.agent,
        parentRunId: run.id,
        text: queuedText,
        createdAt: new Date().toISOString(),
        conversation: { senderRunId: randomUUID(), recipientRunId: run.id, kind: 'progress' as const, relationship: 'peer' as const },
      };
      // Hold the turn at the gate until both the PR wait result and a queued message are ready,
      // then call squawk_done twice in the same turn.
      const held = join(root, `gate-pending-${randomUUID()}`);
      const turns = turnEnds(run.id);
      expect(manager.sendMessage(run.id, [{ type: 'text', text: `${gate(held)} ${toolCall('squawk_done', {})} ${toolCall('squawk_done', { summary: 'handled in same turn' })}` }])).toBe(true);
      store.commitAgentInputs(run.id, enqueueAgentInput(store.getRun(run.id)!, queuedInput));
      external.settle();
      await until(() => prWait()?.phase === WAIT_PHASE.resolved);
      writeFileSync(held, '');
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? '') && !manager.isActive(run.id), () => timeline(run.id));
      const callResults = doneSpy.mock.calls
        .map(([id], index) => (id === run.id ? doneSpy.mock.results[index]?.value : undefined))
        .filter((value): value is ReturnType<typeof manager.acceptDone> => value !== undefined);
      expect(callResults).toHaveLength(2);
      expect(callResults[0]).toMatchObject({
        ok: false,
        code: 'input_pending',
        delivered: [
          { kind: 'wait_result', wait_id: wait.id, wait_kind: WAIT_KIND.pr, text: expect.stringContaining('CI wait observation') },
          { kind: 'queued', input_id: queuedInput.id, source: 'peer', text: expect.stringContaining(queuedText) },
        ],
      });
      expect(callResults[0]!.ok === false && callResults[0]!.owed).toBeUndefined();
      expect(callResults[1]).toMatchObject({ ok: true, finishes: 'at_turn_end' });
      // Finished in the same single turn with zero extra wake turn or redelivery.
      expect(turnEnds(run.id)).toBe(turns + 1);
      expect(prompted(runner, 'CI wait observation')).toEqual([]);
      expect(prompted(runner, queuedText)).toEqual([]);
      const finished = store.getRun(run.id)!;
      expect(finished.lastWaits?.find(entry => entry.id === wait.id)).toMatchObject({ phase: WAIT_PHASE.delivered });
      const storedQueued = finished.agentInputs?.find(entry => entry.id === queuedInput.id);
      expect(storedQueued?.deliveredAt).toBeTruthy();
      expect(storedQueued?.consumedAt).toBeTruthy();
      expect(store.eventLog.readEvents(run.id).some(event => event.type === 'lifecycle' && event.message === 'goal achieved — session closed')).toBe(true);
    });

    // hearsay-tools/cezarion#1620: every agent step accepts the done. In a step that is not the
    // last, it completes that step, says which step starts, and the next step runs.
    it(`${runner} U6s squawk_done in a workflow step that is not the last completes that step, and the next step runs`, async () => {
      nativeWire(runner);
      const answers = join(root, 'done-answers');
      process.env.HSQ_MOCK_CI_RESULT = answers;
      const chain = workflowDefSchema.parse({ name: 'done-chain', source: 'file', steps: [
        { id: 'implement', prompt: '{{task}}' },
        { id: 'review', name: 'Review', prompt: HARNESS_ADAPTERS[runner]!.scenarios.baseline! },
      ] });
      const run = manager.startRun(chain, { task: toolCall('squawk_done', { summary: 'step shipped' }), runner });
      await until(() => stepStatus(run.id, 'review') === 'waiting' && existsSync(answers));
      const answer = JSON.parse(JSON.parse(readFileSync(answers, 'utf8')).response.content[0].text.split('\n')[0]);
      expect(answer).toMatchObject({ ok: true, finishes: 'at_turn_end', completes: 'step', next_step: 'Review' });
      expect(store.getRun(run.id)!.steps.map(step => [step.id, step.status])).toEqual([['implement', 'done'], ['review', 'waiting']]);
      const closings = store.eventLog.readEvents(run.id).filter(event => event.type === 'lifecycle' && String(event.message).endsWith('session closed'));
      expect(closings).toEqual([expect.objectContaining({ message: 'step complete — session closed', via: 'squawk_done' })]);
      expect(store.eventLog.readEvents(run.id).some(event => event.type === 'note' && event.message === 'step shipped')).toBe(true);
      // The step that signalled done is never nudged; only the next step's quiet turn end is.
      const noWaitNudges = store.eventLog.readEvents(run.id).filter(event => event.type === 'note' && String(event.message).startsWith(NO_WAIT_NUDGE_NOTE));
      expect(noWaitNudges.map(event => event.stepId)).toEqual(['review']);
    });

    it(`${runner} U7d squawk_done finishes through the done path in a message turn and in a Continue`, async () => {
      nativeWire(runner);
      const closings = (id: string) => store.eventLog.readEvents(id).filter(event => event.type === 'lifecycle' && event.message === 'goal achieved — session closed');
      const finished = (id: string) => terminal.includes(store.getRun(id)?.status ?? '') && !manager.isActive(id);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner });
      await until(() => store.getRun(run.id)?.status === 'waiting');
      // A turn that ends on an accepted done gets no no-wait nudge, fresh or continued.
      const nudged = prompted(runner, noWaitNudge()).length;
      expect(manager.sendMessage(run.id, [{ type: 'text', text: toolCall('squawk_done', { summary: 'u7d shipped' }) }])).toBe(true);
      await until(() => finished(run.id));
      const status = store.getRun(run.id)!.status;
      expect(closings(run.id)).toEqual([expect.objectContaining({ via: 'squawk_done' })]);
      expect(prompted(runner, noWaitNudge())).toHaveLength(nudged);
      // The summary is the note right before the closing event.
      const events = store.eventLog.readEvents(run.id);
      expect(events[events.findIndex(event => event.seq === closings(run.id)[0]!.seq) - 1]).toMatchObject({ type: 'note', message: 'u7d shipped' });
      // A Continue turn finishes through the same path on its own handler.
      expect(manager.continueRun(run.id, { text: toolCall('squawk_done', {}) }).ok).toBe(true);
      await until(() => closings(run.id).length === 2 && finished(run.id));
      expect(closings(run.id).map(event => event.via)).toEqual(['squawk_done', 'squawk_done']);
      expect(store.getRun(run.id)!.status).toBe(status);
      expect(prompted(runner, noWaitNudge())).toHaveLength(nudged);
      expect(store.eventLog.readEvents(run.id).filter(event => event.type === 'note' && String(event.message).startsWith(NO_WAIT_NUDGE_NOTE))).toHaveLength(nudged);
    });

    // The answer a wake turn opens with is no longer a pending question to squawk_done.
    // hearsay-tools/squawk#5226: the answer submits the question card by its askSeq, and the card
    // barrier's wake carries it to a session that had closed, at a spent wake budget.
    it(`${runner} U7d an answer to the question card finishes through squawk_done in its wake turn`, async () => {
      nativeWire(runner);
      const answers = join(root, 'done-answers');
      process.env.HSQ_MOCK_CI_RESULT = answers;
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: toolCall('squawk_ask', { context: ASK_CONTEXT, questions }), runner });
      await until(() => parkedOnQuestion(run.id));
      const [card] = openQuestionCards(run.id);
      const barrier = cardBarrier(run.id)!;
      sessionOf(run.id).end();
      await until(() => !manager.isActive(run.id));
      rmSync(answers, { force: true });
      store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES, waitDeliveryFailures: 2 });
      // What a crash after any commit would leave (hearsay-tools/cezarion#1805): every committed row.
      const commits = recordCommits(join(root, '.ai/squawk'));
      const answer = toolCall('squawk_done', { summary: 'answered and shipped' });
      expect(answerQuestion(run.id, card!, answer)).toMatchObject({ ok: true, askSeq: askSeqOf(card!) });
      // File creation precedes write completion in the mock child. Read its response only
      // after the native turn has finished, when the child has completed the write.
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? '') && !manager.isActive(run.id));
      commits.stop();
      // The barrier is never delivered in a row that lost the wake that carries the answer: a row
      // with it delivered holds that wake delivered, or owed as the continuation's opening input.
      const wakeOwed = (row: RunRecord) => !!row.agentInputs?.find(input => input.id === barrier.id)?.deliveredAt || row.continuationMessage?.agentInputId === barrier.id;
      commits.expectEveryCommit(run.id, row => !row.lastWaits?.some(entry => entry.id === barrier.id && entry.phase === 'delivered') || wakeOwed(row), 'an answered question card and its wake');
      expect(JSON.parse(JSON.parse(readFileSync(answers, 'utf8')).response.content[0].text.split('\n')[0])).toMatchObject({ ok: true, finishes: 'at_turn_end' });
      expect(store.eventLog.readEvents(run.id).filter(event => event.type === 'lifecycle' && event.message === 'goal achieved — session closed'))
        .toEqual([expect.objectContaining({ via: 'squawk_done' })]);
      expect(settled(run.id, barrier.id)?.phase).toBe('delivered');
      expect(questionCards(run.id).find(entry => entry.id === card!.id)).toMatchObject({ phase: 'submitted' });
      expect(answered(run.id, askSeqOf(card!))).toBe(true);
      expect(humanOpen(run.id)).toEqual([]);
    });

    // hearsay-tools/cezarion#1234 phase 2b: one turn-end rule. Nothing reads the turn's prose.
    it(`${runner} U5 a turn end with no wait gets one nudge, then a second no-wait turn end opens a no-wait human wait and reads needs you`, async () => {
      nativeWire(runner);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { runner, task: HARNESS_ADAPTERS[runner]!.scenarios.baseline! });
      await until(() => gated(run.id));
      expect(prompted(runner, noWaitNudge())).toHaveLength(1);
      expectNoWaitNudgeKinds(prompted(runner, noWaitNudge())[0]!);
      const [wait, ...more] = humanOpen(run.id);
      expect(more).toEqual([]);
      expect(wait).toMatchObject({ kind: WAIT_KIND.human, via: WAIT_VIA['no-wait'], source: WAIT_SOURCE.cezar, phase: WAIT_PHASE.open });
      expect(wait!.questions).toBeUndefined();
      expect(store.getRun(run.id)?.automaticWakes).toBe(1);
      expect(store.eventLog.readEvents(run.id).filter(event => event.type === 'note' && event.message === NO_WAIT_NOTE)).toHaveLength(1);
      expect(toRunSummary(store.getRun(run.id)!).waitingOn).toEqual({ kind: WAIT_KIND.human, shown: true });
      expect(deriveAttention(store.getRun(run.id)!).label).toBe('needs you');
      // The user's reply answers it and restarts the budget; the reply's own turn is nudged again.
      expect(manager.sendMessage(run.id, [{ type: 'text', text: 'carry on' }])).toBe(true);
      await until(() => settled(run.id, wait!.id)?.phase === 'delivered');
      await until(() => prompted(runner, noWaitNudge()).length === 2 && gated(run.id));
      for (const nudge of prompted(runner, noWaitNudge())) expectNoWaitNudgeKinds(nudge);
      expect(store.getRun(run.id)?.automaticWakes).toBe(1);
      expect(manager.finish(run.id)).toBe(true);
      await until(() => terminal.includes(store.getRun(run.id)?.status ?? ''));
    });

    // hearsay-tools/cezarion#1805: a message deferred while its session started up
    // (open-mercato/cezar#472) is queued beside the waits. When it answers the question, the answered
    // wait and the removed queue entry are one commit: a reopened store never replays an answer it
    // shows delivered, nor shows the question open after dropping the answer.
  }
}
