import '../features/pull-requests/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../runners/claude/claude-runner.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { fixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { FixtureAdapter } from '../runners/fixture/fixture-adapter.testkit.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeWorkerWait, WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../core/created-runners.testkit.ts';
import type { ProcessWaitResult } from '@open-mercato/cezar-contract';
import { HARNESS_ADAPTERS } from '../core/harness-parity-core.testkit.ts';
import { observationClock } from '../core/observation-clock.testkit.ts';
import { EOF_TERM_GRACE_MS } from '../core/runner-runtime.ts';
import { CredentialRegistry } from '../core/session-credentials.ts';
import { ProcessWaitSupervisor } from '../process-wait/supervisor.ts';
import { waitTaskActorRuns } from '../server/task-actor-runs.ts';
import { InputDelivery } from './run/input-delivery.ts';
import { MAX_AUTO_CONTINUES } from './run.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { ciNativeMessages, thenSay, toolCall } from './waits-parity.testkit.ts';
import {
  answered,
  fireTimer,
  github,
  label,
  nativeWire,
  openWait,
  pr,
  prompted,
  pump,
  questionBesideCi,
  session,
  settled,
  turnEnds,
  useWaitsWakeFixture,
  waitById,
} from './waits-wake.testkit.ts';
import { delegatingParent, fixtureUpdateRun, manager, root, semaphore, store, terminal, toolGenerationOf, until, worker } from './worker-wait-core.testkit.ts';

sealTestRunners(claudeRunner, fixtureRunner);

/** Its mock calls the tool socket itself. Claude's starts an MCP process for each Squawk tool call. */
const FIXTURE = fixtureRunner.id;

const children: ChildProcess[] = [];
const sleeper = () => {
  const proc = spawn('sleep', ['30'], { stdio: 'ignore' });
  children.push(proc);
  return proc.pid!;
};

function watchProcesses() {
  const watches: Array<{ settle: (result: ProcessWaitResult) => void }> = [];
  vi.spyOn(ProcessWaitSupervisor.prototype, 'watch').mockImplementation(() =>
    new Promise<ProcessWaitResult>(resolve => { watches.push({ settle: resolve }); }));
  return {
    settle: (result: Omit<ProcessWaitResult, 'observedAt'>) =>
      watches.at(-1)!.settle({ observedAt: new Date().toISOString(), ...result }),
  };
}

function sendPeerProgress(targetRunId: string, senderRunId: string, text: string): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  const run = store.getRun(targetRunId)!;
  const delegation = run.delegation?.role === 'root'
    ? run.delegation
    : { role: 'root' as const, permissions: ['spawn' as const, 'wait' as const], receipts: [] };
  if (run.delegation?.role !== 'root') store.commitDelegation([{ id: targetRunId, delegation }]);
  const conversation = delegation.conversation ?? { messages: [], outcomes: [] };
  store.commitConversation(targetRunId, {
    ...conversation,
    messages: [...conversation.messages, {
      id, senderRunId, recipientRunId: targetRunId, kind: 'progress', text,
      createdAt: now, requestHash: 'c'.repeat(64), state: 'accepted',
    }],
  }, {
    recipientRunId: targetRunId,
    input: {
      id, source: agentInputSchema.shape.source.enum.agent, parentRunId: targetRunId, text, createdAt: now,
      conversation: { senderRunId, recipientRunId: targetRunId, kind: 'progress', relationship: 'peer' },
    },
  });
  manager.deliverConversationInput(targetRunId);
  return id;
}

describe('sessionless single-turn wake delivery (hearsay-tools/squawk#4689)', { timeout: 45_000 }, () => {
  useWaitsWakeFixture();
  // The baseline answers its no-wait reminder in plain text, so the run waits on Squawk's own wait
  // and not on a question card, whose barrier is an open wait of its own (hearsay-tools/squawk#5226).
  beforeEach(() => { vi.stubEnv('HSQ_MOCK_NUDGE_REPLY', 'plain'); });
  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.HSQ_MOCK_RELEASE_FILE;
    for (const proc of children.splice(0)) if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  });

  it.each(['pr', 'timer', 'worker', 'peer', 'process'] as const)(
    'delivers a resolved %s wait directly on Turn 1 without a placeholder turn',
    async kind => {
      const gh = github();
      const proc = watchProcesses();
      nativeWire(FIXTURE);
      const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[FIXTURE]!.scenarios.baseline!, runner: FIXTURE });
      store.commitDelegation([{ id: run.id, delegation: { role: 'root', permissions: ['spawn', 'wait'], receipts: [] } }]);
      await until(() => store.getRun(run.id)?.status === 'waiting');
      const runSession = session();

      let waitId = '';
      let expected = '';
      let resolveWait!: () => void;

      if (kind === 'pr') {
        const wait = await openWait(run.id, { kind: WAIT_KIND.pr, pr, timeout_seconds: 600 });
        waitId = wait.id;
        expected = `CI wait observation ${wait.id}`;
        resolveWait = () => gh.settle();
      } else if (kind === 'timer') {
        const wait = await openWait(run.id, { kind: WAIT_KIND.timer, seconds: 60, note: 'single-turn-timer' });
        waitId = wait.id;
        expected = `Timer ${wait.id} fired: single-turn-timer`;
        resolveWait = () => fireTimer(wait.id);
      } else if (kind === 'worker') {
        const w = await worker(run.id, undefined, FIXTURE);
        const wait = manager.registerTaskWait(run.id, { ids: [w.id], timeoutSeconds: 600 }, 'task_wait');
        waitId = wait.id;
        expected = `Worker wait ${wait.id}`;
        resolveWait = () => fixtureUpdateRun(w.id, { status: RUN_STATUS.done });
      } else if (kind === 'peer') {
        const peer = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[FIXTURE]!.scenarios.baseline!, runner: FIXTURE });
        await until(() => store.getRun(peer.id)?.status === 'waiting');
        const wait = manager.registerTaskWait(run.id, { ids: [peer.id], timeoutSeconds: 600 }, 'task_wait');
        waitId = wait.id;
        expected = `Peer wait ${wait.id}`;
        resolveWait = () => {
          expect(manager.finish(peer.id)).toBe(true);
        };
      } else {
        const pid = sleeper();
        const wait = await openWait(run.id, { kind: WAIT_KIND.process, pid, note: 'single-turn-proc', timeout_seconds: 600 });
        waitId = wait.id;
        expected = `Process wait ${wait.id}`;
        resolveWait = () => proc.settle({ outcome: 'exited', exitCode: 0 });
      }

      runSession.end();
      await until(() => !manager.isActive(run.id));
      const promptsBefore = ciNativeMessages(FIXTURE, root).length;
      const submit = vi.spyOn(InputDelivery.prototype, 'submitAgentInput');

      resolveWait();
      await until(() => settled(run.id, waitId)?.phase === 'delivered' && store.getRun(run.id)?.status === 'waiting');

      const reopenedPrompts = ciNativeMessages(FIXTURE, root).slice(promptsBefore);
      expect(reopenedPrompts[0]).toContain(expected);
      expect(prompted(FIXTURE, 'Resume to receive')).toEqual([]);
      expect(submit.mock.calls.filter(([, , , inputs]) => (inputs?.length ?? 0) > 0)).toEqual([]);
    },
  );

  it('delivers a peer message directly on Turn 1 when waking an idle-closed session and charges one automatic wake', async () => {
    const { run } = await parkedOnSingleTimer('peer-message-host');
    const runSession = session();
    const peer = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[FIXTURE]!.scenarios.baseline!, runner: FIXTURE });
    await until(() => store.getRun(peer.id)?.status === 'waiting');

    runSession.end();
    let wakesBefore = 0;
    await until(() => {
      if (manager.isActive(run.id)) return false;
      wakesBefore = store.getRun(run.id)?.automaticWakes ?? 0;
      return true;
    });
    const promptsBefore = ciNativeMessages(FIXTURE, root).length;
    const submit = vi.spyOn(InputDelivery.prototype, 'submitAgentInput');

    const messageId = sendPeerProgress(run.id, peer.id, 'Peer update on Turn 1');
    await until(() => store.getRun(run.id)?.agentInputs?.some(input => input.id === messageId && !!input.deliveredAt) === true &&
      store.getRun(run.id)?.status === 'waiting');

    const reopenedPrompts = ciNativeMessages(FIXTURE, root).slice(promptsBefore);
    expect(reopenedPrompts[0]).toContain('Peer update on Turn 1');
    expect(prompted(FIXTURE, 'Resume to receive')).toEqual([]);
    expect(submit.mock.calls.filter(([, , , inputs]) => (inputs?.length ?? 0) > 0)).toEqual([]);
    expect(store.getRun(run.id)?.automaticWakes).toBeGreaterThanOrEqual(wakesBefore + 1);
  });

  // hearsay-tools/squawk#5226: an open question card holds no delivery. The CI result reopens the
  // closed session on Turn 1 beside it, and the card stays open and answerable.
  it('keeps an open question card pending and answerable after a sessionless wake delivers on Turn 1 beside it', async () => {
    const gh = github();
    const { run, ci, askSeq } = await questionBesideCi(FIXTURE);

    session().end();
    await until(() => !manager.isActive(run.id));
    const promptsBefore = ciNativeMessages(FIXTURE, root).length;
    const submit = vi.spyOn(InputDelivery.prototype, 'submitAgentInput');

    gh.settle();
    await until(() => settled(run.id, ci.id)?.phase === WAIT_PHASE.delivered && store.getRun(run.id)?.status === RUN_STATUS.waiting);

    const reopenedPrompts = ciNativeMessages(FIXTURE, root).slice(promptsBefore);
    expect(reopenedPrompts[0]).toContain(`CI wait observation ${ci.id}`);
    expect(prompted(FIXTURE, 'Resume to receive')).toEqual([]);
    expect(submit.mock.calls.filter(([, , , inputs]) => (inputs?.length ?? 0) > 0)).toEqual([]);
    expect(label(run.id)).toBe('needs you');
    expect(answered(run.id, askSeq)).toBe(false);

    expect(manager.answerPendingQuestion(run.id, { text: 'Choice: Parser', source: 'user', askSeq })).toMatchObject({ ok: true });
    await until(() => answered(run.id, askSeq));
  });

  async function parkedOnSingleTimer(note: string, runner = FIXTURE) {
    nativeWire(runner);
    const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner });
    await until(() => store.getRun(run.id)?.status === 'waiting');
    return { run, timer: await parkOnTimer(run.id, note) };
  }

  /** The live session's agent registers a 60 s timer, which replaces Squawk's own wait: the run
   *  stays `waiting` once its session closes. */
  async function parkOnTimer(runId: string, note: string) {
    const turns = turnEnds(runId);
    expect(manager.sendMessage(runId, [{
      type: 'text',
      text: toolCall('squawk_wait', { kind: WAIT_KIND.timer, seconds: 60, note }),
    }])).toBe(true);
    let timer = store.getRun(runId)?.waits?.find(wait => wait.kind === WAIT_KIND.timer);
    await until(() => {
      if (turnEnds(runId) <= turns || store.getRun(runId)?.status !== 'waiting') return false;
      timer = store.getRun(runId)?.waits?.find(wait => wait.kind === WAIT_KIND.timer);
      return timer !== undefined;
    });
    return timer!;
  }

  it('accepts squawk_done on Turn 1 of a sessionless wake in one turn without input_pending refusal', async () => {
    const { run, timer } = await parkedOnSingleTimer(`${toolCall('squawk_done', {})} ${thenSay('Completed on turn 1.')}`);

    session().end();
    await until(() => !manager.isActive(run.id));
    const turnsBefore = turnEnds(run.id);
    const acceptDone = vi.spyOn(manager, 'acceptDone');

    fireTimer(timer.id);
    await until(() => terminal.includes(store.getRun(run.id)?.status ?? '') && !manager.isActive(run.id));

    expect(turnEnds(run.id) - turnsBefore).toBe(1);
    expect(settled(run.id, timer.id)?.phase).toBe('delivered');
    expect(prompted(FIXTURE, 'Resume to receive')).toEqual([]);
    expect(acceptDone.mock.results.some(result => (result.value as { ok?: boolean } | undefined)?.ok === true)).toBe(true);
  });

  /** A timer reopens the closed session of a run with these counts. The turn holds until `release`,
   *  and squawk_done delivers a process result in it. */
  async function processResultInTimerTurn(counts: Parameters<typeof store.updateRun>[1], runner = FIXTURE) {
    const proc = watchProcesses();
    const { run, timer } = await parkedOnSingleTimer(HARNESS_ADAPTERS[runner]!.scenarios['hold-gated']!, runner);
    session().end();
    await until(() => !manager.isActive(run.id));
    store.updateRun(run.id, { wakeLimit: 100, ...counts });

    const release = join(root, `opening-timer-release-${randomUUID()}`);
    process.env.HSQ_MOCK_RELEASE_FILE = release;
    const promptsBefore = ciNativeMessages(runner, root).length;
    fireTimer(timer.id);
    await until(() => manager.isActive(run.id) && ciNativeMessages(runner, root).length > promptsBefore && !store.getRun(run.id)?.automaticWakes);

    // An open timer: the turn end sends no reminder, which would count too.
    await openWait(run.id, { kind: WAIT_KIND.timer, seconds: 7200, note: 'later' });
    const ended = await openWait(run.id, { kind: WAIT_KIND.process, pid: sleeper(), timeout_seconds: 600 });
    proc.settle({ outcome: 'exited', exitCode: 0 });
    await until(() => waitById(run.id, ended.id)?.phase === WAIT_PHASE.resolved);
    expect(manager.acceptDone(run.id, toolGenerationOf(run.id), {})).toMatchObject({ ok: false, delivered: [{ wait_id: ended.id }] });
    expect(store.getRun(run.id)).toMatchObject({ automaticWakes: 1 });
    return { run, timer, release: () => writeFileSync(release, '') };
  }

  it('counts a process result that squawk_done delivers in the turn a timer opened, after that timer restarted the count (hearsay-tools/squawk#188)', async () => {
    const { run, release } = await processResultInTimerTurn({ automaticWakes: MAX_AUTO_CONTINUES });
    release();
    await until(() => {
      const { status, timerWakes, automaticWakes } = store.getRun(run.id)!;
      return status === RUN_STATUS.waiting && timerWakes === 1 && automaticWakes === 1;
    });
  });

  it('fails the run at the third failed delivery of a timer, also when squawk_done delivered another result in its turn (hearsay-tools/squawk#188)', async () => {
    const { run, timer } = await processResultInTimerTurn({ waitDeliveryFailures: 2 }, claudeRunner.id);
    // The held turn ignores EOF, so the session closes when its EOF grace expires.
    const eofGrace = observationClock(delay => delay === EOF_TERM_GRACE_MS);
    session().end();
    expect(eofGrace.pending).toBe(1);
    eofGrace.fire(0);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.failed);
    expect(waitById(run.id, timer.id)?.phase).toBe(WAIT_PHASE.resolved);
  });

  it('retires an empty sessionless wake before launch without spawning a runner', async () => {
    const { run, timer } = await parkedOnSingleTimer('cancelled-before-launch');

    session().end();
    await until(() => !manager.isActive(run.id));
    const capacity = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
    const startSession = vi.spyOn(FixtureAdapter.prototype, 'startSession');

    fireTimer(timer.id);
    await until(() => store.getRun(run.id)?.status === 'queued' && store.getRun(run.id)?.continuationMessage?.waitWake === true);
    expect(waitById(run.id, timer.id)?.phase).toBe('resolved');

    // Clear the owed wait before the continuation gets a slot.
    store.commitOutcome(run.id, { kind: 'cancelled', waitIds: [timer.id] });
    capacity.mockRestore();
    await pump();
    await until(() => store.getRun(run.id)?.status === 'waiting' && !manager.isActive(run.id));

    expect(startSession).not.toHaveBeenCalled();
    expect(store.getRun(run.id)?.continuationMessage).toBeUndefined();
    expect(store.getRun(run.id)?.steps.at(-1)?.status).toBe('cancelled');
    expect(store.getRun(run.id)?.waits ?? []).toEqual([]);
  });

  it('opens a budget human wait without spawning a runner when a queued sessionless timer hits the cap before launch', async () => {
    const { run, timer } = await parkedOnSingleTimer('capped-before-launch');

    session().end();
    await until(() => !manager.isActive(run.id));
    const capacity = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
    const startSession = vi.spyOn(FixtureAdapter.prototype, 'startSession');

    fireTimer(timer.id);
    await until(() => store.getRun(run.id)?.status === 'queued' && store.getRun(run.id)?.continuationMessage?.waitWake === true);

    store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES });
    capacity.mockRestore();
    await pump();
    await until(() => store.getRun(run.id)?.status === 'waiting' && !manager.isActive(run.id));

    expect(startSession).not.toHaveBeenCalled();
    expect(store.getRun(run.id)?.continuationMessage).toBeUndefined();
    expect(settled(run.id, timer.id)?.phase).toBe('cancelled');
    expect(store.getRun(run.id)?.waits).toEqual([
      expect.objectContaining({ kind: WAIT_KIND.human, via: WAIT_VIA.budget }),
    ]);
  });

  it('preserves an unacknowledged human Continue checkpoint when a wake retry queues', async () => {
    const { run, timer } = await parkedOnSingleTimer('b1-preserve-human-checkpoint');
    session().end();
    await until(() => !manager.isActive(run.id));
    store.updateRun(run.id, {
      continuationMessage: { id: 'continue-1', text: 'keep this human prompt', createdAt: new Date().toISOString(), origin: 'human', task: run.task },
    });
    const capacity = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
    fireTimer(timer.id);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.queued);
    expect(store.getRun(run.id)?.continuationMessage).toMatchObject({ origin: 'human', text: 'keep this human prompt' });
    expect(store.getRun(run.id)?.continuationMessage?.waitWake).toBeUndefined();
    capacity.mockRestore();
    await pump();
    await until(() => settled(run.id, timer.id)?.phase === WAIT_PHASE.delivered && store.getRun(run.id)?.status === RUN_STATUS.waiting);
    expect(prompted(FIXTURE, 'keep this human prompt')).toHaveLength(1);
    expect(prompted(FIXTURE, 'b1-preserve-human-checkpoint')).toHaveLength(1);
  });

  it('drains a full inbox behind a migrated worker wait and backs off when all queued inputs are blocked', async () => {
    nativeWire(FIXTURE);
    const now = new Date().toISOString();
    const resolveMigrated = (runId: string, id: string, workerId: string) => {
      store.commitWait(runId, makeWorkerWait({ id, phase: WAIT_PHASE.open, ids: [workerId], mode: 'one' }));
      store.commitWait(runId, makeWorkerWait({
        id, phase: WAIT_PHASE.resolved, ids: [workerId], mode: 'one', resolvedAt: now,
        outcomes: [{ taskId: workerId, revision: 0, reason: 'settled', relation: 'supervised', status: RUN_STATUS.done, observedAt: now }],
      }));
    };
    const { p, w } = await delegatingParent({ task: HARNESS_ADAPTERS[FIXTURE]!.scenarios.baseline!, runner: FIXTURE, permissions: ['spawn', 'wait'] })
      .then(async f => ({ p: f.p, w: await worker(f.p.id, undefined, FIXTURE) }));
    await until(() => store.getRun(p.id)?.status === RUN_STATUS.waiting);
    await parkOnTimer(p.id, 'drain-host');
    session().end();
    await until(() => !manager.isActive(p.id));
    const queued = Array.from({ length: 32 }, (_, i) => agentInputSchema.parse({
      id: randomUUID(), parentRunId: p.id, source: WAIT_SOURCE.agent, text: `queued-drain-${i}`, createdAt: now,
      conversation: { kind: 'progress', senderRunId: w.id, recipientRunId: p.id },
    }));
    const drainId = randomUUID();
    const blockedId = randomUUID();
    store.commitAgentInputs(p.id, queued);
    resolveMigrated(p.id, drainId, w.id);
    expect(manager.continueRun(p.id, { waitWake: true }, true)).toEqual({ ok: true });
    await until(() => settled(p.id, drainId)?.phase === WAIT_PHASE.delivered && store.getRun(p.id)?.status === RUN_STATUS.waiting);
    expect(prompted(FIXTURE, 'queued-drain-0')).toHaveLength(1);

    // When every queued input is blocked by a live inbox claim, backoff counts the failure instead of spinning.
    session().end();
    await until(() => !manager.isActive(p.id));
    const claimed = Array.from({ length: 32 }, (_, i) => agentInputSchema.parse({
      id: randomUUID(), parentRunId: p.id, source: WAIT_SOURCE.agent, text: `claimed-${i}`, createdAt: now,
      inboxClaim: { receiptId: randomUUID(), generation: randomUUID(), expiresAt: new Date(Date.parse(now) + 60_000).toISOString() },
    }));
    const startSession = vi.spyOn(FixtureAdapter.prototype, 'startSession');
    store.commitAgentInputs(p.id, claimed);
    resolveMigrated(p.id, blockedId, w.id);
    expect(manager.continueRun(p.id, { waitWake: true }, true)).toEqual({ ok: true });
    await until(() => (store.getRun(p.id)?.waitDeliveryFailures ?? 0) === 1 && !manager.isActive(p.id));
    expect(startSession).not.toHaveBeenCalled();
  });

  // hearsay-tools/squawk#5012: a peer wait registered during Turn 1 of a sessionless wake must not
  // re-match the peer message that opened the turn, whether registered via POST /runs/wait or directly.
  it('keeps a peer wait open on Turn 1 of a sessionless wake instead of re-matching the opening message', async () => {
    const { run } = await parkedOnSingleTimer('peer-wait-host');
    const peer = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[FIXTURE]!.scenarios.baseline!, runner: FIXTURE });
    await until(() => store.getRun(peer.id)?.status === RUN_STATUS.waiting);

    session().end();
    await until(() => !manager.isActive(run.id));

    const release = join(root, `opening-peer-release-${randomUUID()}`);
    process.env.HSQ_MOCK_RELEASE_FILE = release;
    const holdPrompt = HARNESS_ADAPTERS[FIXTURE]!.scenarios['hold-gated']!;
    const promptsBefore = ciNativeMessages(FIXTURE, root).length;
    const turnsBefore = turnEnds(run.id);

    const firstMessageId = sendPeerProgress(run.id, peer.id, holdPrompt);
    await until(() => manager.isActive(run.id) && ciNativeMessages(FIXTURE, root).length > promptsBefore);
    expect(turnEnds(run.id)).toBe(turnsBefore);
    // The opening peer message is carried on Turn 1; its deliveredAt receipt commits at turn-end.
    expect(store.getRun(run.id)?.agentInputs?.find(input => input.id === firstMessageId)?.deliveredAt).toBeUndefined();

    // 1. POST /runs/wait (`task_wait`) must not immediately resolve on the opening message; it must park.
    const credentials = new CredentialRegistry();
    const caller = credentials.authenticate(credentials.issue('project', run.id, randomUUID()))!;
    const waitRes = await waitTaskActorRuns(
      { id: 'project', store, manager } as never,
      caller,
      { ids: [peer.id], mode: 'one', for: ['message', 'settled'], timeoutSeconds: 600, holdSeconds: 1 },
      true,
      undefined,
      true,
    );
    credentials.close();
    expect(waitRes.status).toBe(200);
    if (waitRes.status !== 200) throw new Error('expected 200 from waitTaskActorRuns');
    expect(waitRes.body).toMatchObject({ done: false, parked: true });
    const parkedWaitId = waitRes.body.waitId!;
    expect(waitById(run.id, parkedWaitId)?.phase).toBe(WAIT_PHASE.open);

    // Direct parked peer-wait registration (`hsq message wait --peer` path) also stays open on Turn 1.
    const directPeerWait = manager.registerPeerWait(run.id, { peerIds: [peer.id], timeoutSeconds: 600 }, 'cez-message-wait');
    expect(waitById(run.id, directPeerWait.id)?.phase).toBe(WAIT_PHASE.open);

    // 2. Releasing Turn 1 commits deliveredAt on the opening message while keeping the parked peer wait open.
    writeFileSync(release, '');
    await until(() =>
      turnEnds(run.id) > turnsBefore
      && !!store.getRun(run.id)?.agentInputs?.find(input => input.id === firstMessageId)?.deliveredAt
      && store.getRun(run.id)?.status === RUN_STATUS.waiting,
    );
    expect(waitById(run.id, parkedWaitId)?.phase).toBe(WAIT_PHASE.open);

    // 3. Only a new message from the peer resolves the parked wait.
    delete process.env.HSQ_MOCK_RELEASE_FILE;
    const secondMessageId = sendPeerProgress(run.id, peer.id, 'second peer update');
    await until(() => settled(run.id, parkedWaitId)?.phase === WAIT_PHASE.delivered);
    expect(settled(run.id, parkedWaitId)).toMatchObject({
      result: { reason: 'outcome' },
      outcomes: [expect.objectContaining({ taskId: peer.id, reason: 'message', messageId: secondMessageId })],
    });
  });

  // hearsay-tools/squawk#5012: an empty peer-wait deadline on an idle-closed run leaves the wake budget unchanged,
  // including at MAX_AUTO_CONTINUES, without cancelling the wait at cap.
  it('leaves the automatic-wake budget unchanged when a sessionless empty peer-wait deadline fires at cap', async () => {
    nativeWire(FIXTURE);
    const clock = observationClock(delay => delay !== undefined && delay > 590_000 && delay <= 600_000);
    const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[FIXTURE]!.scenarios.baseline!, runner: FIXTURE });
    store.commitDelegation([{ id: run.id, delegation: { role: 'root', permissions: ['spawn', 'wait'], receipts: [] } }]);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const peer = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[FIXTURE]!.scenarios.baseline!, runner: FIXTURE });
    const anchorPeer = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[FIXTURE]!.scenarios.baseline!, runner: FIXTURE });
    await until(() => store.getRun(peer.id)?.status === RUN_STATUS.waiting && store.getRun(anchorPeer.id)?.status === RUN_STATUS.waiting);

    const peerWait = manager.registerTaskWait(run.id, { ids: [peer.id], timeoutSeconds: 600 }, 'task_wait');
    const anchor = manager.registerTaskWait(run.id, { ids: [anchorPeer.id], timeoutSeconds: 720 }, 'task_wait');
    session().end();
    await until(() => !manager.isActive(run.id));

    store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES });
    clock.fire(0);
    await until(() => settled(run.id, peerWait.id)?.phase === WAIT_PHASE.delivered && store.getRun(run.id)?.status === RUN_STATUS.waiting);

    expect(settled(run.id, peerWait.id)).toMatchObject({ result: { reason: 'timeout' } });
    expect(store.getRun(run.id)?.automaticWakes).toBe(MAX_AUTO_CONTINUES);
    expect(waitById(run.id, anchor.id)?.phase).toBe(WAIT_PHASE.open);
    expect(store.eventLog.readEvents(run.id).filter(event => event.type === 'note' && String(event.message).includes('cap reached'))).toEqual([]);
  });
});
