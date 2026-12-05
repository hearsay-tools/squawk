import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../core/created-runners.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationMessage } from '@open-mercato/cezar-contract';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { workerOperationSchema } from '@open-mercato/cezar-contract/delegation';
import {
  holdNoticeId,
  noticeProjectionId,
  parkNoticeId,
  parkNoticeSkippedProjectionId,
} from './run/supervisor-notices.ts';
import { projectConversationEvents } from '../features/conversations/conversations.ts';
import { CONVERSATION_ARCHIVE_THRESHOLD } from '../runs/conversation-compaction.ts';
import { conversationOf as conversationState } from '../runs/task-rights.ts';
import { messagesPrompt } from './monitoring-turn.testkit.ts';
import { thenSay, toolCall } from './waits-parity.testkit.ts';
import { delegatingParent, eventCheckpoint, fixtureUpdateRun, manager, register, restart, semaphore, spendWorkerBudget, store, timeline, until, useWorkerWaitFixture, worker } from './worker-wait-core.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';

sealTestRunners(claudeRunner);

/** hearsay-tools/cezarion#1327, hearsay-tools/squawk#4780: single-runner paths of relation-based
 *  `source: 'lifecycle'` park and hold notices. The BUILT_IN_RUNNER_IDS cells U3n, U3r and U3d
 *  (`waits-parity-mixed-cells.testkit.ts`) pin it on every native wire. */
describe('a parked worker tells its waiting supervisor why (hearsay-tools/squawk#4780)', { timeout: 45_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  useWorkerWaitFixture();
  const conversationOf = (id: string): ConversationMessage[] => {
    const delegation = store.getRun(id)?.delegation;
    return delegation?.role === 'root' ? delegation.conversation?.messages ?? [] : [];
  };
  const notices = (supervisorId: string, workerId: string) => (store.getRun(supervisorId)?.agentInputs ?? []).filter(input =>
    input.source === 'lifecycle' && input.purpose === undefined && !input.conversation &&
    input.text.startsWith(`Squawk notice: your worker ${workerId} `));
  const parked = (id: string) => store.getRun(id)?.status === 'waiting';
  const turnEnds = (id: string) => store.eventLog.readEvents(id).filter(event => event.type === 'turn-end').length;
  /** A root parent, parked, that may message its workers, with a delegation service for both. */
  async function family() {
    const { p, service, callerFor } = await delegatingParent({ permissions: ['spawn', 'wait', 'steer'] });
    await until(() => parked(p.id));
    return { p, service, callerOf: callerFor };
  }
  /** A worker whose opening turn says `text` and plain-parks, as a spent budget makes it. */
  async function parkedWorker(parentId: string, text: string) {
    const w = await worker(parentId, messagesPrompt('claude', [text]));
    spendWorkerBudget(w.id);
    manager.enqueueOwnedRun(w.id);
    await until(() => parked(w.id) && turnEnds(w.id) > 0, () => timeline(w.id));
    return w;
  }

  it('posts the notice a crash lost before enqueue on recovery, and does not double it if a crash lost only the projection', async () => {
    const { p } = await family();
    const w = await worker(p.id, `${toolCall('squawk_wait', { kind: WAIT_KIND.timer, seconds: 600, note: 'Re-check the load run.' })} ${thenSay('Waiting on the load run.')}`);
    const wait = register(p.id, [w.id]);
    const expectedId = parkNoticeId(w.id, wait.id);
    // Crash 1: the worker parks, and its notice fails before enqueue (so neither inbox nor projection commits).
    const commitInputs = store.commitAgentInputs.bind(store);
    const lostEnqueue = vi.spyOn(store, 'commitAgentInputs').mockImplementation((id, inputs) => {
      if (id === p.id && inputs.some(entry => entry.id === expectedId)) throw new Error('simulated crash before enqueue');
      return commitInputs(id, inputs);
    });
    manager.enqueueOwnedRun(w.id);
    await until(() => parked(w.id) && (store.getRun(w.id)?.waits ?? []).some(entry => entry.kind === 'timer' && entry.phase === 'open'), () => timeline(w.id));
    expect(notices(p.id, w.id)).toEqual([]);
    expect(lostEnqueue.mock.calls.some(([id, inputs]) => id === p.id && inputs.some(entry => entry.id === expectedId))).toBe(true);
    // Recovery finalizes the parked worker's execution and enqueues the notice once.
    await restart(false, undefined, eventCheckpoint());
    expect(store.workerExecutions.readWorkerExecution(w.id)?.phase).toBe('complete');
    await until(() => notices(p.id, w.id).length > 0, () => timeline(w.id));
    const [notice, ...more] = notices(p.id, w.id);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ id: expectedId, source: 'lifecycle', parentRunId: p.id });
    expect(notice!.text).toMatch(/It waits on: timer [0-9a-f-]+ at \S+ \(Re-check the load run\.\)/);
    expect(notice!.text).toContain('Its last message:\n');
    expect(notice!.text).toContain('Registered. End your turn to wait');
    expect(notice!.text).toContain('…');
    expect(conversationOf(p.id).filter(message => message.id === expectedId)).toEqual([]);
    expect(store.eventLog.hasProjection(w.id, noticeProjectionId('park', wait.id))).toBe(true);
    // Crash 2: simulate a crash between inbox enqueue and projection append by stripping the
    // projection event from the worker's log before restarting; recovery repairs the projection
    // without doubling the supervisor's inbox entry.
    const events = eventCheckpoint();
    for (const [path, content] of events) {
      events.set(path, content.split('\n').filter(line => !line.includes(noticeProjectionId('park', wait.id))).join('\n'));
    }
    await restart(false, undefined, events);
    expect(notices(p.id, w.id)).toHaveLength(1);
    expect(store.getRun(p.id)?.agentInputs?.filter(entry => entry.id === expectedId)).toHaveLength(1);
    expect(store.eventLog.hasProjection(w.id, noticeProjectionId('park', wait.id))).toBe(true);
    // Recovery again finds the projection and posts nothing more.
    await restart();
    expect(notices(p.id, w.id)).toHaveLength(1);
  });

  it('sends one hold notice for a worker on an auto-resume hold, reports held multi-step settings, and recovery does not duplicate it', async () => {
    vi.stubEnv('CEZ_MOCK_LIMIT_RESET_SECONDS', '3600');
    const { p } = await family();
    const w = await worker(p.id, 'mock:limit Waiting on the account.');
    const wait = register(p.id, [w.id]);
    manager.enqueueOwnedRun(w.id);
    await until(() => parked(w.id) && store.getRun(w.id)?.autoResumeAt !== undefined && store.workerExecutions.readWorkerExecution(w.id)?.phase === 'complete', () => timeline(w.id));
    await until(() => notices(p.id, w.id).length > 0, () => timeline(w.id));
    const [notice, ...more] = notices(p.id, w.id);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ id: holdNoticeId(w.id, wait.id), source: 'lifecycle', parentRunId: p.id });
    expect(notice!.text).toContain('hit a usage limit and is on hold until');
    expect(notice!.text).toContain(`worker resume ${w.id}`);
    expect(notice!.text).toContain('[--model <model>] [--effort <level>]');
    expect(conversationOf(p.id).filter(message => message.id === holdNoticeId(w.id, wait.id))).toEqual([]);
    expect(store.eventLog.hasProjection(w.id, noticeProjectionId('hold', wait.id))).toBe(true);
    // Multi-step worker hold notice on the same parent reports the held step's runner, model and effort.
    const multi = await worker(p.id, 'multi-step');
    fixtureUpdateRun(multi.id, {
      status: RUN_STATUS.waiting,
      runner: 'codex',
      model: 'gpt-5.1-codex',
      effort: 'low',
      autoResumeAt: '2030-01-15T12:00:00.000Z',
      autoResumeReason: 'usage-limit',
      workflowDef: {
        name: 'mixed',
        source: 'file',
        steps: [
          { id: 'implement', prompt: 'impl', runner: 'codex', model: 'gpt-5.1-codex', effort: 'low' },
          { id: 'review', prompt: 'rev', runner: 'claude', model: 'opus', effort: 'high' },
        ],
      },
      workflowCursor: { mode: 'resume', stepId: 'review' },
    });
    store.addStep(multi.id, { id: 'review', name: 'Review', kind: STEP_KIND.agent });
    store.updateStep(multi.id, 'review', { status: STEP_STATUS.failed, backend: 'claude' });
    const multiWait = register(p.id, [multi.id]);
    const [multiNotice] = notices(p.id, multi.id);
    expect(multiNotice).toMatchObject({ id: holdNoticeId(multi.id, multiWait.id), source: 'lifecycle', parentRunId: p.id });
    expect(multiNotice!.text).toContain('Current settings: runner: claude, model: opus, effort: high.');
    expect(multiNotice!.text).not.toContain('gpt-5.1-codex');
    // Recovery's sweep keeps the single notice and posts no duplicate.
    await restart(false, undefined, eventCheckpoint());
    expect(store.getRun(w.id)).toMatchObject({ status: RUN_STATUS.waiting, autoResumeAt: expect.any(String) });
    expect(notices(p.id, w.id)).toHaveLength(1);
    expect(notices(p.id, multi.id)).toHaveLength(1);
  });

  // hearsay-tools/squawk#4192, hearsay-tools/squawk#4780: `supervisor-contact` on the worker's event
  // log suppresses a duplicate park notice even after ledger compaction archives the message.
  it('sends no notice when the turn that parked emitted supervisor-contact, including after ledger compaction', async () => {
    const { p, service, callerOf } = await family();
    const w = await parkedWorker(p.id, 'Parked after reporting.');
    const own = randomUUID();
    await service.send(callerOf(w.id), { id: own, recipientRunId: p.id, kind: 'progress', text: 'I wait on the CI run of PR 12.', timeoutSeconds: 600 });
    expect(store.eventLog.readEvents(w.id).some(event => event.type === 'supervisor-contact' && event.supervisorRunId === p.id && event.messageId === own)).toBe(true);
    // Before compaction: suppressed.
    const firstWait = register(p.id, [w.id]);
    expect(notices(p.id, w.id)).toEqual([]);
    expect(store.eventLog.hasProjection(w.id, noticeProjectionId('park', firstWait.id))).toBe(false);
    // Compact the ledger so `own` moves to the archive.
    const input = store.getRun(p.id)?.agentInputs?.find(entry => entry.id === own);
    if (!input?.deliveredAt) store.commitOutcome(p.id, { kind: 'delivered', inputIds: [own], at: new Date().toISOString() });
    const createdAt = new Date(Date.parse(store.getRun(w.id)!.createdAt) - 60_000).toISOString();
    const state = conversationState(store.getRun(p.id)) ?? { messages: [], outcomes: [] };
    store.commitConversation(p.id, { ...state, messages: [...state.messages, ...Array.from({ length: CONVERSATION_ARCHIVE_THRESHOLD }, (_, n): ConversationMessage =>
      ({ id: randomUUID(), senderRunId: p.id, recipientRunId: w.id, kind: 'progress', text: `m${n}`, createdAt, requestHash: 'a'.repeat(64), state: 'accepted' }))] });
    projectConversationEvents(store, store.getRun(p.id)!);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    try {
      store.compactConversation(p.id);
      register(p.id, [w.id]);
    } finally { vi.useRealTimers(); }
    expect(conversationOf(p.id).some(message => message.id === own)).toBe(false);
    expect(store.conversations.findMessage(p.id, own)?.id).toBe(own);
    expect(notices(p.id, w.id)).toEqual([]);

    // Retry repair of a pre-upgrade message preserves its original createdAt as sentAt so it does
    // not suppress the current turn's park notice.
    const w2 = await parkedWorker(p.id, 'Parked in a later turn.');
    const oldId = randomUUID();
    const oldText = 'Earlier turn update.';
    const oldCreatedAt = new Date(Date.parse(store.getRun(w2.id)!.createdAt) - 60_000).toISOString();
    const appendEvent = store.eventLog.appendEvent.bind(store.eventLog);
    const preUpgrade = vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((runId, event) => {
      if (runId === w2.id && event.type === 'supervisor-contact') return { seq: 0, ts: oldCreatedAt, ...event };
      return appendEvent(runId, event);
    });
    await service.send(callerOf(w2.id), { id: oldId, recipientRunId: p.id, kind: 'progress', text: oldText, timeoutSeconds: 600 });
    preUpgrade.mockRestore();
    const latestState = conversationState(store.getRun(p.id))!;
    store.commitConversation(p.id, {
      ...latestState,
      messages: latestState.messages.map(message => message.id === oldId ? { ...message, createdAt: oldCreatedAt } : message),
    });
    const retry = await service.send(callerOf(w2.id), { id: oldId, recipientRunId: p.id, kind: 'progress', text: oldText, timeoutSeconds: 600 });
    expect(retry.effect).toBe('unchanged');
    const repaired = store.eventLog.readEvents(w2.id).find(event => event.type === 'supervisor-contact' && event.messageId === oldId);
    expect(repaired).toMatchObject({ supervisorRunId: p.id, messageId: oldId, sentAt: oldCreatedAt });
    const w2Wait = register(p.id, [w2.id]);
    expect(notices(p.id, w2.id)).toMatchObject([{ id: parkNoticeId(w2.id, w2Wait.id), source: 'lifecycle', parentRunId: p.id }]);
  });

  it('a request wait on a reply from a parked worker gets the notice via awaitsTask, and defers while input is queued', async () => {
    const { p, service, callerOf } = await family();
    const w = await parkedWorker(p.id, 'Parked before the request.');
    // Part 1: request already delivered and worker parked again without replying.
    const request = randomUUID();
    const turns = turnEnds(w.id);
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    await service.send(callerOf(p.id), { id: request, recipientRunId: w.id, kind: 'request', text: messagesPrompt('claude', ['Read it; still blocked.']), timeoutSeconds: 600 });
    await until(() => turnEnds(w.id) > turns && parked(w.id), () => timeline(w.id));
    expect(notices(p.id, w.id)).toEqual([]);
    const wait = manager.registerWorkerListWait(p.id, { requestIds: [request], timeoutSeconds: 600 }, 'cez-worker-wait');
    const [notice, ...more] = notices(p.id, w.id);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ id: parkNoticeId(w.id, wait.id), source: 'lifecycle', parentRunId: p.id });
    expect(notice!.text).toContain('Its last message:\nRead it; still blocked.');
    expect(conversationOf(p.id).filter(message => message.id === parkNoticeId(w.id, wait.id))).toEqual([]);

    // Part 2: a worker with queued input sends no notice when the wait opens, and the turn that takes it sends it at its park.
    const w2 = await parkedWorker(p.id, 'Parked before second request.');
    const cap = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
    const projectCap = vi.spyOn(semaphore, 'projectMaxParallel').mockReturnValue(0);
    const request2 = randomUUID();
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    await service.send(callerOf(p.id), { id: request2, recipientRunId: w2.id, kind: 'request', text: messagesPrompt('claude', ['Took the request; still blocked.']), timeoutSeconds: 600 });
    const wait2 = manager.registerWorkerListWait(p.id, { requestIds: [request2], timeoutSeconds: 600 }, 'cez-worker-wait');
    expect(notices(p.id, w2.id)).toEqual([]);
    expect(store.getRun(w2.id)?.agentInputs?.some(input => input.id === request2 && !input.deliveredAt)).toBe(true);
    cap.mockRestore(); projectCap.mockRestore();
    await semaphore.release();
    await until(() => notices(p.id, w2.id).length > 0 && parked(w2.id), () => timeline(w2.id));
    const [notice2, ...more2] = notices(p.id, w2.id);
    expect(more2).toEqual([]);
    expect(notice2).toMatchObject({ id: parkNoticeId(w2.id, wait2.id), source: 'lifecycle', parentRunId: p.id });
    expect(notice2!.text).toContain('Its last message:\nTook the request; still blocked.');
  });

  // hearsay-tools/cezarion#1990 review: a peer that sends first under the notice's deterministic ID.
  it('a peer message that took the notice ID first sends no notice and notes it on the worker once', async () => {
    const { p, service, callerOf } = await family();
    const commitInputs = store.commitAgentInputs.bind(store);
    const notify = vi.spyOn(store, 'commitAgentInputs').mockImplementation((id, inputs) => {
      if (id === p.id && inputs.some(entry => entry.source === 'lifecycle' && entry.text.startsWith('Squawk notice: '))) {
        throw new Error('simulated lost enqueue before peer send');
      }
      return commitInputs(id, inputs);
    });
    const w = await parkedWorker(p.id, 'Parked behind a peer.');
    const wait = register(p.id, [w.id]);
    const id = parkNoticeId(w.id, wait.id);
    const peer = store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', runner: 'claude', steps: [] });
    setRunStatus(store, peer.id, RUN_STATUS.running, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    await service.send(callerOf(peer.id), { id, recipientRunId: p.id, kind: 'progress', text: 'Peer progress first', timeoutSeconds: 600 });
    expect(notify.mock.calls.some(([runId, inputs]) => runId === p.id && inputs.some(entry => entry.id === id))).toBe(true);
    notify.mockRestore();
    register(p.id, [(await worker(p.id)).id]);
    register(p.id, [(await worker(p.id)).id]);
    expect(notices(p.id, w.id)).toEqual([]);
    expect(store.eventLog.readEvents(w.id).filter(event => event.type === 'note' && String(event.message).includes('park notice ID is already in use'))).toHaveLength(1);
    expect(store.getRun(p.id)?.agentInputs?.filter(input => input.id === id)).toEqual([
      expect.objectContaining({ text: 'Peer progress first', conversation: expect.objectContaining({ senderRunId: peer.id, relationship: 'peer' }) })]);
  });

  it('a full supervisor inbox records park-notice-skipped once and sends no notice', async () => {
    const { p } = await family();
    const now = new Date().toISOString();
    // 32 undelivered plain inputs fill the supervisor's inbox; nothing wakes it.
    fixtureUpdateRun(p.id, { agentInputs: Array.from({ length: 32 }, () => ({ id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId: p.id, text: 'queued', createdAt: now })) });
    const w = await parkedWorker(p.id, 'Parked with a full inbox.');
    const wait = register(p.id, [w.id]);
    // Another registration sweeps the family again, and the same wait finds the inbox still full.
    register(p.id, [(await worker(p.id)).id]);
    expect(store.getRun(p.id)?.waits?.find(entry => entry.id === wait.id)?.phase).toBe('open');
    expect(notices(p.id, w.id)).toEqual([]);
    expect(store.eventLog.hasProjection(w.id, parkNoticeSkippedProjectionId(wait.id))).toBe(true);
    expect(store.eventLog.readEvents(w.id).filter(event => event.type === 'note' && String(event.message).includes('no park notice was sent'))).toHaveLength(1);
  });

  it('sends a sub-worker park notice directly to its supervising worker, not the root', async () => {
    const { p } = await family();
    // Supervising worker W: starts, parks, and holds permissions to wait on its own sub-worker.
    const w = await parkedWorker(p.id, 'Supervising worker parked.');
    store.commitDelegation([{
      id: w.id,
      delegation: { ...w.delegation!, permissions: [...workerOperationSchema.options], spawnGrant: { kinds: ['shared'], live: 2 } } as never,
    }]);
    // Sub-worker S supervised by W (not root P).
    const sub = await parkedWorker(w.id, 'Sub-worker parked waiting for instructions.');
    expect(store.getRun(sub.id)?.supervisorRunId).toBe(w.id);
    const wait = register(w.id, [sub.id]);
    await until(() => notices(w.id, sub.id).length > 0, () => timeline(sub.id));
    const [notice, ...more] = notices(w.id, sub.id);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ id: parkNoticeId(sub.id, wait.id), source: 'lifecycle', parentRunId: w.id });
    expect(notice!.text).toContain('Its last message:\nSub-worker parked waiting for instructions.');
    expect(store.eventLog.hasProjection(sub.id, noticeProjectionId('park', wait.id))).toBe(true);
    // Root receives no notice for the sub-worker, and no conversation ledger row is written.
    expect(notices(p.id, sub.id)).toEqual([]);
    expect(conversationOf(p.id).filter(message => message.id === parkNoticeId(sub.id, wait.id))).toEqual([]);
  });
});
