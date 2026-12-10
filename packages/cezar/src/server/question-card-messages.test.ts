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
 * message with no `askSeq` answers the run's one open question card. Beside a second question or
 * another blocking card it is a plain message, and every card stays open.
 */
describe('a plain message and open question cards (spec R4)', () => {
  let repoRoot: string;
  let store: RunStore;
  let app: Hono;
  let record: RunRecord;
  const answerQuestionByMessage = vi.fn();
  const sendMessage = vi.fn(() => true);

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-question-messages-'));
    store = RunStore.open(join(repoRoot, '.ai/cezar'));
    record = store.createRun({ title: 't', workflow: '(planned)', task: 'the task', steps: [] });
    setRunStatus(store, record.id, RUN_STATUS.queued);
    answerQuestionByMessage.mockReset();
    sendMessage.mockClear();
    const manager = { sendMessage, answerQuestionByMessage } as unknown as RunManager;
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
  const post = (body: unknown) => apiRequest(app, `/api/v1/runs/${record.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it('answers the one open question card with the message', async () => {
    const card = question(4);
    store.updateRun(record.id, { cards: [card] });
    const res = await post({ text: 'A, please' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ delivered: true });
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(answerQuestionByMessage).toHaveBeenCalledWith(record.id, card.id, 'A, please');
  });

  it('delivers the message and answers no card while two questions are open', async () => {
    store.updateRun(record.id, { cards: [question(4), question(7)] });
    const res = await post({ text: 'Both: A' });
    expect(res.status).toBe(200);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(answerQuestionByMessage).not.toHaveBeenCalled();
  });

  it('delivers the message and answers no card beside another blocking card', async () => {
    store.updateRun(record.id, { cards: [question(4), manual()] });
    const res = await post({ text: 'A' });
    expect(res.status).toBe(200);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(answerQuestionByMessage).not.toHaveBeenCalled();
  });
});
