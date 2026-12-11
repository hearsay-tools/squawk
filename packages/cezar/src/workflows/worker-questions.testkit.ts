// Its fixtures delete, reclaim or archive runs, or start worker executions: the shipped removal slots.
import '../built-in-run-slots.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, expect, vi } from 'vitest';
import { CredentialRegistry, type Caller } from '../core/session-credentials.ts';
import { TaskSessionClient } from '../server/task-session-client.testkit.ts';
import { bookkeeping, delegatingParent, eventCheckpoint, fixtureUpdateRun, manager, parent, restart, root, store, toolGenerationOf, until, useWorkerWaitFixture, worker } from './worker-wait-claude.testkit.ts';
import { setRunStatus, hasPendingAsk } from '../runs/run-store.testkit.ts';
import { monitoringWakeOf } from './waits.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { uuidFrom } from '../core/uuid-from.ts';
import { questionAnswerInputId, questionNoticeProjectionId, WorkerQuestions } from './run/worker-questions.ts';
import { recordQuestionAnswerBinding } from './run/pending-question-answer.ts';
import { questionCardOfAsk } from './run/question-cards.ts';

export const conversationOf = (rootId: string) => { const d = store.getRun(rootId)?.delegation; return d?.role === 'root' ? d.conversation : undefined; };

export const eventsOf = (runId: string, type: string) => store.eventLog.readEvents(runId).filter(event => event.type === type);

export const squawkAnswered = (runId: string) => eventsOf(runId, 'human-input-delivered').filter(event => event.source === 'cezar');

export const closedAs = (runId: string) => eventsOf(runId, 'human-ask-closed').map(event => event.reason);

export const noHumanCard = (runId: string) => {
    expect(eventsOf(runId, 'worker-question-fallback')).toEqual([]);
    if (hasPendingAsk(store, runId)) {
      const ask = store.transcriptFacts.transcriptFacts(runId).pendingAsk!;
      expect(!ask.fallback && (!!ask.routedMessageId || store.eventLog.hasProjection(runId, questionNoticeProjectionId(ask.seq))) ||
        store.getRun(runId)?.agentInputs?.some(input => !input.deliveredAt && input.purpose === 'undelivered-question')).toBe(true);
    }
  };

export async function steeringParent(task = 'mock:hold') {
    const p = await parent(task);
    const delegation = store.getRun(p.id)!.delegation!;
    if (delegation.role !== 'root') throw Error('missing root');
    store.commitDelegation([{ id: p.id, delegation: { ...delegation, permissions: [...delegation.permissions, 'steer'] } }]);
    return p;
  }

export async function parentAtLastSlot(service: TaskSessionClient, callerFor: (id: string) => import('../core/session-credentials.ts').Caller, parentId: string) {
    const now = new Date().toISOString();
    fixtureUpdateRun(parentId, { agentInputs: Array.from({ length: 31 }, () => ({ id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId: parentId, text: 'queued', createdAt: now })) });
    const peer = store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', runner: 'claude', steps: [] });
    setRunStatus(store, peer.id, RUN_STATUS.running, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    const request = await service.send(callerFor(parentId), { id: randomUUID(), recipientRunId: peer.id, kind: 'request', text: 'Which versions?', timeoutSeconds: 600 });
    const reply = () => service.send(callerFor(peer.id), { id: randomUUID(), recipientRunId: parentId, kind: 'reply', requestId: request.message.id, text: 'zod 4', timeoutSeconds: 600 });
    return { reply, undelivered: () => store.getRun(parentId)?.agentInputs?.filter(input => !input.deliveredAt).length ?? 0 };
  }

export const fillInbox = (parentId: string) => {
    const now = new Date().toISOString();
    fixtureUpdateRun(parentId, { agentInputs: Array.from({ length: 32 }, () => ({ id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId: parentId, text: 'queued', createdAt: now })) });
  };

export async function idleWorker() {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id); manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 1 && store.getRun(w.id)?.status === 'waiting');
    return { p, w, askSeq: eventsOf(w.id, 'ask.requested')[0]!.seq, requestId: String(eventsOf(w.id, 'supervisor-question-notified')[0]!.noticeId) };
  }

export const steer = (workerId: string, parentRunId: string, text: string) => {
    const id = randomUUID();
    return { id, result: manager.steerWorker(workerId, { id, source: agentInputSchema.shape.source.enum.agent, parentRunId, text, createdAt: new Date().toISOString() }) };
  };

export function expectFallbackIntact(f: Awaited<ReturnType<typeof idleWorker>>, waits: unknown, stopped = false) {
    expect(eventsOf(f.w.id, 'human-ask-closed').map(event => event.reason)).toEqual(stopped ? ['worker-stopped'] : []);
    expect(store.transcriptFacts.transcriptFacts(f.w.id).pendingAsk?.seq).toBe(stopped ? undefined : f.askSeq);
    expect(store.getRun(f.w.id)?.waits).toEqual(waits);
  }

export async function askedPair(parentTask = 'mock:hold'): Promise<{
  p: Awaited<ReturnType<typeof parent>>;
  w: Awaited<ReturnType<typeof worker>>;
  askSeq: number;
  questionId: string;
  answerInputId: string;
  service: TaskSessionClient;
  parentCaller: Caller;
  workerCaller: Caller;
  reply: (text: string, id?: string) => ReturnType<TaskSessionClient['answer']>;
  close: () => void;
}> {
    const { p, service, callerFor, close } = await delegatingParent({ task: parentTask, permissions: ['spawn', 'wait', 'steer'] });
    await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id, 'mock:cezar-ask'); manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'supervisor-question-notified').length === 1 && store.getRun(w.id)?.status === 'waiting');
    const notified = eventsOf(w.id, 'supervisor-question-notified')[0]!;
    const askSeq = Number(notified.askSeq);
    const questionId = String(notified.noticeId);
    const answerInputId = questionAnswerInputId(w.id, askSeq);
    const parentCaller = callerFor(p.id), workerCaller = callerFor(w.id);
    const reply = (text: string, id?: string) => service.answer(parentCaller!, { workerId: w.id }, { askSeq, text, ...(id ? { id } : {}) });
    return { p, w, askSeq, questionId, answerInputId, service, parentCaller: parentCaller!, workerCaller: workerCaller!, reply, close };
  }

/** A transcript-fold ask on `taskId`: an `ask.requested` without `cardId`, the shape a runner-native
 *  ask or a saved pre-E5 ask leaves. A `squawk_ask` question is a card (hearsay-tools/squawk#5226);
 *  only a fold ask still takes queued answers. With `routedTo`, it is a pre-E5 routed ask
 *  (`worker-question-routed`), which recovery keeps on its legacy path. Returns its `askSeq`. */
export function seedFoldAsk(taskId: string, routedTo?: string): number {
  const askSeq = store.eventLog.appendEvent(taskId, { type: 'ask.requested', requestId: randomUUID(), questions: [{ header: 'Choice', question: 'Which parser?' }] }).seq;
  if (routedTo !== undefined) {
    store.eventLog.appendEvent(taskId, { type: 'worker-question-routed', askSeq, messageId: uuidFrom(`worker-question:${taskId}:${askSeq}`), parentRunId: routedTo });
  }
  return askSeq;
}

/** `askedPair` on a pre-E5 routed fold ask: the state an upgrade keeps from a pre-E5 `squawk_ask`,
 *  its routed `ask.requested` (`seedFoldAsk`) and the agent's `human` wait for it. The ask lands
 *  inside the worker's first turn, as the pre-E5 tool call did, at its `squawk_wait` registration
 *  (`mock:cezar-wait`): the turn end parks the worker for the question and frees its slot, so
 *  answers to the ask queue as agent inputs. The timer is then withdrawn. */
export async function routedAskPair(parentTask = 'mock:hold'): Promise<Awaited<ReturnType<typeof askedPair>>> {
    const { p, service, callerFor, close } = await delegatingParent({ task: parentTask, permissions: ['spawn', 'wait', 'steer'] });
    await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id, 'mock:cezar-wait');
    let seeded: number | undefined;
    let seeding = false;
    const commitWait = store.commitWait.bind(store);
    const seed = vi.spyOn(store, 'commitWait').mockImplementation((...args: Parameters<typeof store.commitWait>) => {
      const result = commitWait(...args);
      if (args[0] === w.id && !seeding && seeded === undefined) {
        seeding = true;
        const askSeq = seedFoldAsk(w.id, p.id);
        commitWait(w.id, { kind: WAIT_KIND.human, id: randomUUID(), source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask, registeredAt: new Date().toISOString(), phase: WAIT_PHASE.open, turnId: 'turn-1', askSeq });
        seeded = askSeq;
      }
      return result;
    });
    manager.enqueueOwnedRun(w.id);
    await until(() => seeded !== undefined && store.getRun(w.id)?.status === 'waiting' && eventsOf(w.id, 'turn-end').length > 0);
    seed.mockRestore();
    // The timer only carried the turn: without it the worker waits on the question alone, as a
    // pre-E5 ask left it, and recovery does not reopen it to keep a timer.
    const timer = store.getRun(w.id)?.waits?.find(wait => wait.kind === WAIT_KIND.timer && wait.phase === WAIT_PHASE.open);
    expect(manager.cancelWait(w.id, timer!.id, toolGenerationOf(w.id))).toEqual({ cancelled: true });
    const askSeq = seeded!;
    const questionId = String(eventsOf(w.id, 'worker-question-routed').find(event => event.askSeq === askSeq)!.messageId);
    const answerInputId = questionAnswerInputId(w.id, askSeq);
    const parentCaller = callerFor(p.id), workerCaller = callerFor(w.id);
    const reply = (text: string, id?: string) => service.answer(parentCaller!, { workerId: w.id }, { askSeq, text, ...(id ? { id } : {}) });
    return { p, w, askSeq, questionId, answerInputId, service, parentCaller: parentCaller!, workerCaller: workerCaller!, reply, close };
  }

/** Hold every question route of `taskId` until the returned restore runs: its question cards open
 *  without notifying the supervisor, as a crash between the card's commit and its notice leaves them. */
export function holdQuestionRouting(taskId: string): () => void {
  const route = WorkerQuestions.prototype.routeWorkerQuestion;
  const spy = vi.spyOn(WorkerQuestions.prototype, 'routeWorkerQuestion').mockImplementation(function (this: WorkerQuestions, id: string) {
    if (id !== taskId) route.call(this, id);
  });
  return () => spy.mockRestore();
}

/** The `question` card of the agent's ask `askSeq` on `runId`, in any phase (hearsay-tools/squawk#5226). */
export const questionCardOf = (runId: string, askSeq: number) => questionCardOfAsk(store.getRun(runId), askSeq);

/** A supervisor answer `answerPendingQuestion` accepted and has not delivered: its ask binding,
 *  then the queued input, as production writes them (hearsay-tools/squawk#4779). */
export function queueAcceptedAnswer(f: { w: { id: string }; p: { id: string }; askSeq: number; answerInputId: string }, text: string): void {
  recordQuestionAnswerBinding(store, f.w.id, f.answerInputId, f.askSeq);
  store.commitAgentInputs(f.w.id, [...(store.getRun(f.w.id)?.agentInputs ?? []), {
    id: f.answerInputId, source: agentInputSchema.shape.source.enum.agent, parentRunId: f.p.id, text, createdAt: new Date().toISOString(),
  }]);
}

/** A pre-E5 queued `message reply` to `askSeq`: its routing event once per ask, a `native-ask`
 *  human wait when `nativeAsk`, and the reply input. Returns the reply's input ID. */
export function queueLegacyReply(taskId: string, supervisorId: string, askSeq: number, text: string, nativeAsk = false, id: string = randomUUID()): string {
  const requestId = uuidFrom(`worker-question:${taskId}:${askSeq}`);
  const now = new Date().toISOString();
  if (!eventsOf(taskId, 'worker-question-routed').some(event => event.askSeq === askSeq)) {
    store.eventLog.appendEvent(taskId, { type: 'worker-question-routed', askSeq, messageId: requestId, parentRunId: supervisorId });
  }
  if (nativeAsk) {
    store.commitWait(taskId, { kind: WAIT_KIND.human, id: randomUUID(), source: WAIT_SOURCE.agent, via: WAIT_VIA['native-ask'], registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn-1', askSeq });
  }
  store.commitAgentInputs(taskId, [...(store.getRun(taskId)?.agentInputs ?? []), {
    id, source: agentInputSchema.shape.source.enum.agent, parentRunId: supervisorId, text, createdAt: now,
    conversation: { senderRunId: supervisorId, recipientRunId: taskId, kind: 'reply', requestId },
  }]);
  return id;
}

export const answered = (runId: string) => eventsOf(runId, 'human-input-delivered').filter(event => event.source === 'parent');

export const said = (runId: string, text: string) => store.eventLog.readEvents(runId).some(event => event.type === 'text' && String(event.text).includes(text));

export async function replyAfterRestart(holdResources = false) {
    const f = await askedPair();
    f.close();
    const parentIdle = async () => {
      // Routing and recovery can wake the parent. Finish that turn's real Git
      // bookkeeping before testing a one-shot reply into a quiescent worktree.
      // Recovery leaves a monitoring park inactive on its persisted timer (hearsay-tools/cezarion#1233).
      await until(() => store.getRun(f.p.id)?.status === 'waiting' || (!manager.isActive(f.p.id) && !!monitoringWakeOf(store.getRun(f.p.id))));
      await Promise.all(bookkeeping);
    };
    await parentIdle();
    // The restart keeps the worker's `starting` execution record with a dead controller, as a crash leaves it.
    expect(store.workerExecutions.readWorkerExecution(f.w.id)?.phase).toBe('starting');
    await restart(false, undefined, eventCheckpoint());
    const credentials = new CredentialRegistry();
    let releaseHolder: (() => Promise<void>) | undefined;
    try {
      const parentCaller = credentials.authenticate(credentials.issue('project', f.p.id, randomUUID()))!;
      const service = new TaskSessionClient();
      service.registerProject({ home: testHome(), id: 'project', root, store, manager });
      // Recovery resumes the parent; the worker's session stays closed on its pending question.
      await until(() => ['running', 'waiting'].includes(store.getRun(f.p.id)?.status ?? '') && store.getRun(f.w.id)?.status === 'waiting');
      await parentIdle();
      expect(manager.isActive(f.w.id)).toBe(false);
      if (holdResources) {
        await until(() => store.workerExecutions.readWorkerExecution(f.w.id)?.phase === 'complete');
        const delegation = store.getRun(f.w.id)!.delegation!;
        if (delegation.role !== 'worker') throw Error('missing worker');
        const holder = spawn(process.execPath, ['-e', "console.log('ready'); process.stdin.resume()"], {
          cwd: delegation.workspace.path, stdio: ['pipe', 'pipe', 'ignore'],
        });
        const exited = once(holder, 'exit');
        releaseHolder = async () => { holder.stdin.end(); await exited; };
        await once(holder.stdout, 'data');
        const resourcesSafe = store.workerExecutions.workerResourcesSafe.bind(store.workerExecutions);
        // Release a real holder only after the first resource check sees it.
        // Without the pre-reply wait, admission refuses the one-shot answer;
        // closing the holder afterward cannot turn that refusal into success.
        vi.spyOn(store.workerExecutions, 'workerResourcesSafe').mockImplementation((...args) => {
          const safe = resourcesSafe(...args);
          if (args[0] === f.w.id && !safe) holder.stdin.end();
          return safe;
        });
      }
      // Answer only after the crashed execution has no possible process
      // holders. Inactive only proves our manager released it: the real #469
      // scan can still see transient Git children or unreadable same-user host
      // processes. Recovery may already have finalized the execution, but that
      // does not prove its resources can be reused (hearsay-tools/cezarion#732).
      // Wait for that physical precondition without finalizing the proof,
      // suppressing any PIDs, or retrying the answer under test.
      await until(() => {
        const proof = store.workerExecutions.readWorkerExecution(f.w.id);
        const delegation = store.getRun(f.w.id)?.delegation;
        return !!proof && delegation?.role === 'worker' &&
          store.workerExecutions.workerResourcesSafe(f.w.id, proof.generation, delegation.workspace.resourceId);
      });
      await service.answer(parentCaller, { workerId: f.w.id }, { askSeq: f.askSeq, text: 'mock:agent-echo Use the parser' });
      await until(() => answered(f.w.id).length === 1);
      await until(() => said(f.w.id, 'Use the parser'));
      expect(eventsOf(f.w.id, 'user-message').some(event => String(event.text).includes('Use the parser'))).toBe(false);
      expect(answered(f.w.id)[0]).toMatchObject({ answer: 'mock:agent-echo Use the parser' });
    } finally { await releaseHolder?.(); credentials.close(); }
  }

export const expectSettledParentRefusal = (workerId: string, parentId: string, status: string) => {
    const before = JSON.stringify(store.getRun(workerId));
    const events = store.eventLog.readEvents(workerId).length;
    expect(manager.continueRun(workerId, { text: 'mock:agent-echo human answer' })).toEqual({ ok: false, error: `Parent task ${parentId} is ${status}; continue the parent before its worker.` });
    expect(JSON.stringify(store.getRun(workerId))).toBe(before);
    expect(store.eventLog.readEvents(workerId)).toHaveLength(events);
  };

export function fillConversation(parentId: string, workerId: string, count: number) {
    const now = new Date().toISOString();
    const state = conversationOf(parentId) ?? { messages: [], outcomes: [] };
    store.commitConversation(parentId, { ...state, messages: [...state.messages, ...Array.from({ length: count - state.messages.length }, () => ({
      id: randomUUID(), senderRunId: parentId, recipientRunId: workerId, kind: 'progress' as const, text: 'old', createdAt: now, requestHash: 'd'.repeat(64), state: 'accepted' as const,
    }))] });
  }

export function useWorkerQuestionsFixture() {
// afterEach runs in reverse registration order: keep process scoping alive
  // through the fixture's real session/autosave shutdown, then restore mocks.
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
useWorkerWaitFixture();
}
