import '../server/start-task-card.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../core/created-runners.testkit.ts';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CARD_OPEN_LIMIT, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, makeTimerWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { WAIT_LIMIT } from '@open-mercato/cezar-contract/wait-limits';
import type { CardWaitEntry } from '@open-mercato/cezar-contract/waits';
import { INBOX_LIMIT } from '../core/uuid-from.ts';
import type { AgentSession, SessionOptions } from '../core/agent-runner.ts';
import * as runners from '../core/runner-registry.ts';
import { OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import type { UiEvent } from '../core/ui-events.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { apiRequest } from '../server/loopback-request.testkit.ts';
import { connectedProviderAuth } from '../server/provider-auth.testkit.ts';
import { createApp } from '../server/server.ts';
import { stateOf } from './run-states.ts';
import { isNativeQuestionCard, NATIVE_ASK_SUPERSEDED_NOTE, openQuestionCards, questionCardAskSeq } from './run/question-cards.ts';
import { controlledWire, manager, parent, restart, root, store, toolGenerationOf, until, useWorkerWaitFixture, worker as spawnWorker } from './worker-wait-core.testkit.ts';
import { submitAsShown } from './run/submit-card.testkit.ts';

sealTestRunners(claudeRunner);

/**
 * Spec R5 (`.ai/specs/2026-12-10-questions-as-cards.md`, hearsay-tools/squawk#5233):
 * runner-native asks open blocking `question` cards (`payload.native: true`), answer immediately
 * via `respondQuestion` without disturbing open `squawk_ask` cards, supersede visibly instead of
 * silently dropping, enforce R4 plain-message rules, exempt the single live native card from
 * `CARD_OPEN_LIMIT`, and demote on restart.
 */

const signal = () => new AbortController().signal;
// oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
const CARD_OPEN: SupervisorCard['phase'] = 'open';
const askReq = (header: string, question: string) => ({
  context: `About ${header}.`,
  questions: [{ header, question, options: [{ label: 'Yes' }, { label: 'No' }] }],
});

describe('native runner asks as question cards (hearsay-tools/squawk#5233)', () => {
  useWorkerWaitFixture({});
  const callbacks = new Map<string, SessionOptions>();
  const sessions = new Map<string, AgentSession>();
  const respondSpies = new Map<string, ReturnType<typeof vi.fn<NonNullable<AgentSession['respondQuestion']>>>>();

  beforeEach(() => {
    callbacks.clear();
    sessions.clear();
    respondSpies.clear();
    const create = runners.createRunner;
    vi.spyOn(runners, 'createRunner').mockImplementation(async (...args) => {
      const runner = await create(...args);
      const start = runner.startSession.bind(runner);
      vi.spyOn(runner, 'startSession').mockImplementation((spec, onEvent, options) => {
        const taskId = spec.env!.HSQ_TASK_ID!;
        callbacks.set(taskId, options ?? {});
        const session = start(spec, onEvent, options);
        const respond = vi.fn<NonNullable<AgentSession['respondQuestion']>>(() => true);
        session.respondQuestion = respond;
        sessions.set(taskId, session);
        respondSpies.set(taskId, respond);
        return session;
      });
      return runner;
    });
  });

  afterEach(() => { vi.restoreAllMocks(); });

  async function heldParent() {
    const gate = join(root, `release-${randomUUID()}`);
    const wire = controlledWire({ firstResultGate: gate, replay: true });
    const run = await parent();
    await until(wire.initialReceived);
    return { run, release: () => writeFileSync(gate, 'release') };
  }

  const tools = (runId: string) => manager.squawkToolHandlers(runId, toolGenerationOf(runId));
  const emitNativeAsk = (runId: string, requestId: string, header = 'Mode', question = 'Which mode?') => {
    const event: UiEvent = {
      type: 'ask.requested',
      requestId,
      questions: [{ header, question, options: [{ label: 'Fast' }, { label: 'Safe' }] }],
    };
    callbacks.get(runId)?.onUiEvent?.(event);
  };
  const questionCards = (runId: string): SupervisorCard[] => (store.getRun(runId)?.cards ?? []).filter((c) => c.kind === 'question');
  const barrier = (runId: string) => store.getRun(runId)?.waits?.find((w): w is CardWaitEntry => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.open);

  it('answers a live native ask beside an open squawk_ask card immediately and keeps squawk_ask open', async () => {
    const { run, release } = await heldParent();
    const portable = await tools(run.id).ask(askReq('Env', 'Ship to staging?'), signal());
    if (!portable.ok) throw new Error('squawk_ask refused');

    emitNativeAsk(run.id, 'native-1');
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const open = openQuestionCards(store.getRun(run.id));
    expect(open).toHaveLength(2);
    const nativeCard = open.find(isNativeQuestionCard)!;
    const portableCard = open.find((c) => c.id === portable.card_id)!;
    expect(nativeCard).toBeDefined();
    expect(barrier(run.id)?.cardIds).toEqual([portableCard.id, nativeCard.id]);

    // Submitting the native card delivers immediately via respondQuestion and leaves squawk_ask open.
    const submitted = await submitAsShown(manager, store, run.id, nativeCard.id, { q_0: 'Fast' }, OPERATOR_ACTOR);
    expect(submitted).toMatchObject({ submitted: true, resumed: true });
    expect(respondSpies.get(run.id)).toHaveBeenCalledWith('native-1', 'Mode: Fast');
    expect(questionCards(run.id).find((c) => c.id === nativeCard.id)).toMatchObject({ phase: 'submitted', resolvedBy: 'operator' });
    expect(questionCards(run.id).find((c) => c.id === nativeCard.id)?.waitId).toBeUndefined();
    expect(questionCards(run.id).find((c) => c.id === portableCard.id)).toMatchObject({ phase: CARD_OPEN });
    expect(barrier(run.id)?.cardIds).toEqual([portableCard.id]);

    // Answering the remaining squawk_ask card reconciles cards and resolves the barrier with only the portable outcome.
    release();
    const portableSubmit = await submitAsShown(manager, store, run.id, portableCard.id, { q_0: 'Yes' }, OPERATOR_ACTOR);
    expect(portableSubmit).toMatchObject({ submitted: true });
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((w) => w.id === portable.wait_id && w.phase === WAIT_PHASE.delivered)));
    const delivered = store.getRun(run.id)?.lastWaits?.find((w): w is CardWaitEntry => w.id === portable.wait_id && w.kind === WAIT_KIND.card);
    expect(delivered?.outcomes?.map((outcome) => outcome.cardId)).toEqual([portableCard.id]);
  });

  it('holds an answered squawk_ask barrier outcome while a live native ask is open, then resolves when native is answered', async () => {
    const { run, release } = await heldParent();
    const portable = await tools(run.id).ask(askReq('Env', 'Ship to staging?'), signal());
    if (!portable.ok) throw new Error('squawk_ask refused');

    emitNativeAsk(run.id, 'native-hold');
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const nativeCard = openQuestionCards(store.getRun(run.id)).find(isNativeQuestionCard)!;

    // Answer squawk_ask first: barrier stays open waiting on the native card.
    const portableSubmit = await submitAsShown(manager, store, run.id, portable.card_id, { q_0: 'No' }, OPERATOR_ACTOR);
    expect(portableSubmit).toMatchObject({ submitted: true, resumed: false });
    expect(barrier(run.id)?.cardIds).toEqual([nativeCard.id]);
    expect(barrier(run.id)?.outcomes).toHaveLength(1);

    // Answer native ask via answerPendingQuestion (--ask N): detaches native card and resolves barrier!
    const nativeSeq = questionCardAskSeq(nativeCard)!;
    expect(manager.answerPendingQuestion(run.id, { text: 'Mode: Safe', source: 'user', askSeq: nativeSeq }))
      .toEqual({ ok: true, askSeq: nativeSeq, state: 'delivered' });
    expect(respondSpies.get(run.id)).toHaveBeenCalledWith('native-hold', 'Mode: Safe');
    release();
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((w) => w.id === portable.wait_id && w.phase === WAIT_PHASE.delivered)));
  });

  it('clears a superseded native ask visibly with note and deduplicates exact requestId repeats', async () => {
    const { run, release } = await heldParent();
    emitNativeAsk(run.id, 'native-first', 'First', 'First question?');
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const first = openQuestionCards(store.getRun(run.id)).find(isNativeQuestionCard)!;
    const firstSeq = questionCardAskSeq(first)!;

    // Exact repeat of same requestId (OpenCode retry re-emit) deduplicates without superseding.
    emitNativeAsk(run.id, 'native-first', 'First', 'First question?');
    expect(questionCards(run.id)).toHaveLength(1);

    // A second distinct native ask supersedes the first visibly.
    emitNativeAsk(run.id, 'native-second', 'Second', 'Second question?');
    const all = questionCards(run.id);
    expect(all).toHaveLength(2);
    expect(all.find((c) => c.id === first.id)).toMatchObject({
      phase: 'cleared',
      resolvedBy: 'agent',
      outcomeSummary: NATIVE_ASK_SUPERSEDED_NOTE,
    });
    const second = all.find((c) => c.phase === 'open')!;
    expect(second.payload.askRequestId).toBe('native-second');
    const events = store.eventLog.readEvents(run.id);
    expect(events).toContainEqual(expect.objectContaining({ type: 'card.cleared', cardId: first.id, resolvedBy: 'agent', outcomeSummary: NATIVE_ASK_SUPERSEDED_NOTE }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'human-ask-closed', askSeq: firstSeq, reason: 'superseded' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'note', message: 'Question replaced by a newer question' }));
    release();
  });

  it('enforces R4 plain messages: submits sole native card, refuses unbound plain message beside another card', async () => {
    const { run, release } = await heldParent();
    const app = createApp({ home: testHome(), repoRoot: root, store, manager, version: '0.0.0-test', providerAuth: connectedProviderAuth() });
    const post = (body: unknown) => apiRequest(app, `/api/v1/runs/${run.id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    const portable = await tools(run.id).ask(askReq('Env', 'Ship to staging?'), signal());
    if (!portable.ok) throw new Error('squawk_ask refused');
    emitNativeAsk(run.id, 'native-r4');
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);

    // Two blocking cards open: unbound plain message is refused (409) instead of hijacking native ask.
    const refused = await post({ text: 'plain unbound' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'A native question is waiting for an answer; submit its question card.' });
    expect(respondSpies.get(run.id)).not.toHaveBeenCalled();
    expect(openQuestionCards(store.getRun(run.id))).toHaveLength(2);

    // Clear squawk_ask so the native ask is the sole open blocking card: plain message submits it.
    await manager.handleCardAction(run.id, { action: 'clear', cardId: portable.card_id }, toolGenerationOf(run.id));
    const accepted = await post({ text: 'Mode: Fast' });
    expect(accepted.status).toBe(200);
    expect(respondSpies.get(run.id)).toHaveBeenCalledWith('native-r4', 'Mode: Fast');
    expect(openQuestionCards(store.getRun(run.id))).toEqual([]);
    release();
  });

  it('opens a live native ask card even when CARD_OPEN_LIMIT non-native cards are already open, and after session-end demotion', async () => {
    const { run, release } = await heldParent();
    for (let i = 0; i < CARD_OPEN_LIMIT; i += 1) {
      const opened = await tools(run.id).ask(askReq(`Q${i}`, `Question ${i}?`), signal());
      expect(opened.ok).toBe(true);
    }
    emitNativeAsk(run.id, 'native-over-limit');
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    expect(openQuestionCards(store.getRun(run.id))).toHaveLength(CARD_OPEN_LIMIT + 1);
    expect(openQuestionCards(store.getRun(run.id)).filter(isNativeQuestionCard)).toHaveLength(1);

    // Session closes: all 6 cards survive on the barrier (native card demoted). Reopening the
    // session and emitting another native ask must not fail on the 6-ID barrier cap.
    sessions.get(run.id)!.end();
    await until(() => !manager.isActive(run.id));
    expect(barrier(run.id)?.cardIds).toHaveLength(CARD_OPEN_LIMIT + 1);
    expect(openQuestionCards(store.getRun(run.id)).filter(isNativeQuestionCard)).toHaveLength(0);

    const nextGate = join(root, `reopen-${randomUUID()}`);
    controlledWire({ firstResultGate: nextGate, replay: true });
    expect(manager.continueRun(run.id, { text: 'continue beside 6 cards' }).ok).toBe(true);
    await until(() => manager.isActive(run.id) && sessions.get(run.id)?.open === true);
    emitNativeAsk(run.id, 'native-seventh');
    await until(() => openQuestionCards(store.getRun(run.id)).some(isNativeQuestionCard));
    const seventh = openQuestionCards(store.getRun(run.id)).find(isNativeQuestionCard)!;
    expect(seventh.waitId).toBeUndefined();
    expect(await submitAsShown(manager, store, run.id, seventh.id, { q_0: 'Fast' }, OPERATOR_ACTOR)).toMatchObject({ submitted: true, resumed: true });
    expect(respondSpies.get(run.id)).toHaveBeenCalledWith('native-seventh', 'Mode: Fast');
    writeFileSync(nextGate, 'release');
    release();
  });

  it('refuses agent withdrawal and squawk_done while native ask is live, allows Finish, and demotes on restart', async () => {
    const { run, release } = await heldParent();
    emitNativeAsk(run.id, 'native-guard');
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    const card = openQuestionCards(store.getRun(run.id)).find(isNativeQuestionCard)!;

    // Defensive withdrawal refusal while live.
    const cleared = await manager.handleCardAction(run.id, { action: 'clear', cardId: card.id }, toolGenerationOf(run.id));
    expect(cleared).toMatchObject({ ok: false });
    expect(manager.cancelWait(run.id, card.id, toolGenerationOf(run.id))).toMatchObject({ cancelled: false });
    expect(await tools(run.id).finishTurn({}, signal())).toMatchObject({ ok: false, code: 'human_question_pending' });

    // Restart demotes payload.native and leaves the card open on the barrier; Finish still closes it.
    release();
    await restart();
    const demoted = openQuestionCards(store.getRun(run.id)).find((c) => c.id === card.id)!;
    expect(demoted).toBeDefined();
    expect(isNativeQuestionCard(demoted)).toBe(false);
    expect(demoted.updatedAt).toBe(card.updatedAt);
    expect(barrier(run.id)?.cardIds).toEqual([card.id]);
    expect(manager.finish(run.id)).toBe(true);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.done || store.getRun(run.id)?.status === RUN_STATUS.review);
    expect(questionCards(run.id).find((c) => c.id === card.id)).toMatchObject({ phase: 'cleared' });
  });

  it('demotes a live native ask card when its owning session ends so answering uses barrier delivery', async () => {
    const { run, release } = await heldParent();
    emitNativeAsk(run.id, 'native-session-end');
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');
    const card = openQuestionCards(store.getRun(run.id)).find(isNativeQuestionCard)!;
    const barrierId = barrier(run.id)!.id;

    // Close the owning session (as idle close does) without restarting the manager.
    sessions.get(run.id)!.end();
    await until(() => !manager.isActive(run.id));
    const demoted = openQuestionCards(store.getRun(run.id)).find((c) => c.id === card.id)!;
    expect(isNativeQuestionCard(demoted)).toBe(false);
    expect(barrier(run.id)?.cardIds).toEqual([card.id]);

    // Submitting the demoted card, as it was read before, resolves the barrier instead of calling respondQuestion.
    release();
    const submitted = await manager.submitCard(run.id, card.id, { updatedAt: card.updatedAt, values: { q_0: 'Fast' } }, OPERATOR_ACTOR);
    expect(submitted).toMatchObject({ submitted: true });
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((w) => w.id === barrierId && w.phase === WAIT_PHASE.delivered)));
    expect(respondSpies.get(run.id)).not.toHaveBeenCalled();
  });

  it('preserves attachments when answering a live native ask via /messages', async () => {
    const { run, release } = await heldParent();
    const app = createApp({ home: testHome(), repoRoot: root, store, manager, version: '0.0.0-test', providerAuth: connectedProviderAuth() });
    emitNativeAsk(run.id, 'native-attach');
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card');

    const res = await apiRequest(app, `/api/v1/runs/${run.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Mode: Fast',
        images: [{ data: Buffer.from('fake-png').toString('base64'), mediaType: 'image/png' }],
      }),
    });
    expect(res.status).toBe(200);
    expect(respondSpies.get(run.id)).toHaveBeenCalledWith('native-attach', expect.stringContaining('Mode: Fast'));
    expect(respondSpies.get(run.id)).toHaveBeenCalledWith('native-attach', expect.stringContaining('saved on disk at:'));
    const userMessage = store.eventLog.readEvents(run.id).filter((e) => e.type === 'user-message').at(-1);
    expect(userMessage).toMatchObject({ imageCount: 1 });
    release();
  });

  it('routes automatic undelivered answers for a worker native ask through respondQuestion when supervisor inbox is full', async () => {
    const supervisor = await parent();
    await until(() => store.getRun(supervisor.id)?.status === RUN_STATUS.waiting);
    const fullInbox = Array.from({ length: INBOX_LIMIT }, (_, i) => ({
      id: randomUUID(), parentRunId: supervisor.id, source: 'lifecycle' as const,
      text: `fill ${i}`, createdAt: supervisor.createdAt,
    }));
    store.updateRun(supervisor.id, { agentInputs: fullInbox });
    const workerGate = join(root, `worker-${randomUUID()}`);
    controlledWire({ firstResultGate: workerGate, replay: true });
    const worker = await spawnWorker(supervisor.id, 'worker task');
    manager.enqueueOwnedRun(worker.id);
    await until(() => callbacks.has(worker.id));

    emitNativeAsk(worker.id, 'worker-native-undelivered');
    await until(() => respondSpies.get(worker.id)?.mock.calls.length === 1);
    expect(respondSpies.get(worker.id)).toHaveBeenCalledWith('worker-native-undelivered', expect.stringContaining('Not delivered to your parent task'));
    expect(questionCards(worker.id)).toMatchObject([{ phase: 'submitted', resolvedBy: 'auto-clear' }]);
    expect(questionCards(worker.id)[0]?.waitId).toBeUndefined();
    writeFileSync(workerGate, 'release');
  });

  it('keeps an unattached native card recoverable when the wait list is full until a wait slot frees', async () => {
    const { run, release } = await heldParent();
    const timers = Array.from({ length: WAIT_LIMIT }, (_, i) => makeTimerWait({ note: `t-${i}`, seconds: 7200 }));
    for (const timer of timers) store.commitWait(run.id, timer);
    emitNativeAsk(run.id, 'native-full-waits');
    await until(() => openQuestionCards(store.getRun(run.id)).some(isNativeQuestionCard));
    const card = openQuestionCards(store.getRun(run.id)).find(isNativeQuestionCard)!;
    expect(card.waitId).toBeUndefined();

    // Closing the session while wait list is full keeps payload.native intact and refuses dropping the answer.
    sessions.get(run.id)!.end();
    await until(() => !manager.isActive(run.id));
    expect(isNativeQuestionCard(openQuestionCards(store.getRun(run.id)).find((c) => c.id === card.id)!)).toBe(true);
    await expect(submitAsShown(manager, store, run.id, card.id, { q_0: 'Fast' }, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'incompatible_state' });
    expect(openQuestionCards(store.getRun(run.id)).find((c) => c.id === card.id)?.phase).toBe(CARD_OPEN);

    // Once one wait slot frees, submitting attaches the barrier and delivers the answer cleanly.
    store.commitOutcome(run.id, { kind: 'cancelled', waitIds: [timers[0]!.id] });
    release();
    const submitted = await submitAsShown(manager, store, run.id, card.id, { q_0: 'Fast' }, OPERATOR_ACTOR);
    expect(submitted).toMatchObject({ submitted: true, resumed: true });
    await until(() => Boolean(store.getRun(run.id)?.lastWaits?.some((w) => w.kind === WAIT_KIND.card && w.phase === WAIT_PHASE.delivered)));
  });
});
