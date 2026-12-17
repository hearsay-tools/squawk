import '../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RunStore, type RunRecord } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { connectedProviderAuth } from './provider-auth.testkit.ts';
import { createApp } from './server.ts';

sealTestRunners(claudeRunner);

/**
 * Spec R4 (`.ai/specs/2026-12-10-questions-as-cards.md`, hearsay-tools/squawk#5226): a plain
 * message with no `askSeq` submits the run's one open question card with its text, and goes to the
 * agent only as that card's answer. Beside a second question or another blocking card it is a
 * plain message, and every card stays open.
 */
describe('a plain message and open question cards (spec R4)', () => {
  let repoRoot: string;
  let store: RunStore;
  let app: Hono;
  let record: RunRecord;
  const answerPendingQuestion = vi.fn((_id: string, opts: { askSeq?: number }) => ({ ok: true, askSeq: opts.askSeq, state: 'delivered' }));
  const sendMessage = vi.fn(() => true);
  const isActive = vi.fn(() => true);
  const image = { mediaType: 'image/png', data: Buffer.from('png bytes').toString('base64') };

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-question-messages-'));
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    record = store.createRun({ title: 't', workflow: '(planned)', task: 'the task', steps: [] });
    setRunStatus(store, record.id, RUN_STATUS.queued);
    answerPendingQuestion.mockClear();
    sendMessage.mockClear();
    isActive.mockReset().mockReturnValue(true);
    const manager = { sendMessage, answerPendingQuestion, isActive } as unknown as RunManager;
    app = createApp({ home: testHome(), repoRoot, store, manager, version: '0.0.0-test', providerAuth: connectedProviderAuth() });
  });

  afterEach(() => {
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  const question = (askSeq: number): SupervisorCard => ({
    id: randomUUID(), key: `ask:${askSeq}`, kind: 'question', authority: 'supervisor', blocking: true, notify: 'while-open',
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    phase: 'open', title: `Question ${askSeq}?`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), createdByRunId: record.id,
    payload: { questions: [{ header: 'Pick', question: `Question ${askSeq}?`, options: [{ label: 'A' }, { label: 'B' }] }], askSeq },
  });
  const manual = (): SupervisorCard => ({ ...question(99), kind: 'manual', title: 'Approve', payload: {} });
  const post = (body: unknown, route = 'messages') => apiRequest(app, `/api/v1/runs/${record.id}/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it('submits the one open question card with the message, which goes to the agent only as its answer', async () => {
    store.updateRun(record.id, { cards: [question(4)] });
    const res = await post({ text: 'A, please' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ delivered: true });
    expect(answerPendingQuestion).toHaveBeenCalledWith(record.id, { text: 'A, please', source: 'user', askSeq: 4, images: [] });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('submits the one open question card with Continue text', async () => {
    store.updateRun(record.id, { cards: [question(4)] });
    const res = await post({ text: 'B' }, 'continue');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ continued: true });
    expect(answerPendingQuestion).toHaveBeenCalledWith(record.id, { text: 'B', source: 'user', askSeq: 4, images: [] });
  });

  // A Continue that answers a card keeps its gates and its pick (hearsay-tools/squawk#5246 reviews B1
  // and B7): a runner, model or effort pick goes with the answer to the Continue that delivers it.
  it('answers the card by a Continue that carries its runner, model or effort pick', async () => {
    store.updateRun(record.id, { cards: [question(4)] });
    for (const [pick, continueWith] of [
      [{ model: 'claude-opus-5-5' }, { runner: undefined, model: 'claude-opus-5-5', effort: undefined }],
      [{ effort: 'high' }, { runner: undefined, model: undefined, effort: 'high' }],
      [{ runner: 'claude' }, { runner: 'claude', model: undefined, effort: undefined }],
    ] as const) {
      answerPendingQuestion.mockClear();
      const res = await post({ text: 'B', ...pick }, 'continue');
      expect(res.status).toBe(200);
      expect(answerPendingQuestion).toHaveBeenCalledWith(record.id, { text: 'B', source: 'user', askSeq: 4, images: [], continueWith });
    }
  });

  it('refuses a Continue that answers the card while the run\'s runner was removed and picks none, and answers nothing', async () => {
    store.updateRun(record.id, { cards: [question(4)], removedRunner: 'cursor' });
    const res = await post({ text: 'B' }, 'continue');
    expect(res.status).toBe(409);
    expect(answerPendingQuestion).not.toHaveBeenCalled();
  });

  it('answers the card of a run whose runner was removed by a Continue that picks a runner', async () => {
    store.updateRun(record.id, { cards: [question(4)], removedRunner: 'cursor' });
    const res = await post({ text: 'B', runner: 'claude' }, 'continue');
    expect(res.status).toBe(200);
    expect(answerPendingQuestion).toHaveBeenCalledWith(record.id, expect.objectContaining({ askSeq: 4, continueWith: expect.objectContaining({ runner: 'claude' }) }));
  });

  // An answer with images still answers its card (review B2): bound by askSeq or to the one open card.
  it('answers the card with a message that carries images, bound or plain, in a live session', async () => {
    store.updateRun(record.id, { cards: [question(4)] });
    for (const body of [{ text: 'A, see the shot', images: [image], askSeq: 4 }, { text: 'A, see the shot', images: [image] }, { images: [image] }]) {
      answerPendingQuestion.mockClear();
      const res = await post(body);
      expect(res.status).toBe(200);
      expect(answerPendingQuestion).toHaveBeenCalledWith(record.id, expect.objectContaining({ source: 'user', askSeq: 4, images: [expect.objectContaining({ type: 'image' })] }));
    }
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('sends an image answer through Continue and its gates when no session is live', async () => {
    store.updateRun(record.id, { cards: [question(4)] });
    isActive.mockReturnValue(false);
    const closed = await post({ text: 'A', images: [image], askSeq: 4 });
    expect(closed.status).toBe(409);
    expect(await closed.json()).toEqual({ error: 'session closed' });
    expect(answerPendingQuestion).not.toHaveBeenCalled();
    const resumed = await post({ text: 'A', images: [image], askSeq: 4 }, 'continue');
    expect(resumed.status).toBe(200);
    expect(answerPendingQuestion).toHaveBeenCalledWith(record.id, expect.objectContaining({ askSeq: 4, images: [expect.objectContaining({ type: 'image' })] }));
  });

  it('delivers the message and answers no card while two questions are open', async () => {
    store.updateRun(record.id, { cards: [question(4), question(7)] });
    const res = await post({ text: 'Both: A' });
    expect(res.status).toBe(200);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(answerPendingQuestion).not.toHaveBeenCalled();
  });

  it('delivers the message and answers no card beside another blocking card', async () => {
    store.updateRun(record.id, { cards: [question(4), manual()] });
    const res = await post({ text: 'A' });
    expect(res.status).toBe(200);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(answerPendingQuestion).not.toHaveBeenCalled();
  });
});
