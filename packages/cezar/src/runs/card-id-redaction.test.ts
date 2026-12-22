// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import '../core-registries.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardAttachment, SupervisorCard } from '@open-mercato/cezar-contract';
import { REDACTED } from '../core/secret-redaction.ts';
import { RunStore } from './store.ts';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ASK_ID = 'ask-0b8f1c9e-3a1d-4f5e-9c2b-7d6e5f4a3b21';
const NATIVE_ASK_ID = 'antigravity-ask-call_17972712994380128963';
const CARD_OPEN: SupervisorCard['phase'] = 'open';
const KEY = 'sk-proj-abcdefghijklmnopqrstuvwx';

const questionCard = (n: number, askRequestId: string): SupervisorCard => ({
  id: UUID(n),
  kind: 'question',
  authority: 'supervisor',
  blocking: true,
  notify: 'while-open',
  phase: CARD_OPEN,
  title: 'Question',
  payload: { context: `ctx ${KEY}`, questions: [{ header: 'Pick', question: 'Which one?' }], askSeq: n, askRequestId, native: true },
  createdAt: '2026-12-16T10:00:00.000Z',
  updatedAt: '2026-12-16T10:00:00.000Z',
  createdByRunId: UUID(1),
});

/** hearsay-tools/squawk#5426: `ask-<uuid>` ids contain `sk-<20+ chars>` and were stored as `a[REDACTED]`. */
describe('RunStore question card ids', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-card-id-redaction-'));
    vi.stubEnv('HSQ_REDACT_SECRETS', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('redacts the text of every attachment and keeps its artifact ids', () => {
    const store = RunStore.open(dir, { keepLive: true });
    const run = store.createRun({ title: 'card', workflow: 'quick-task', task: 't', steps: [] });
    const artifact = { runId: run.id, artifactId: UUID(9) };
    const attachments = (text: string): CardAttachment[] => [
      { type: 'image', artifact, alt: text },
      { type: 'table', columns: [text], rows: [[text]] },
      { type: 'checklist', items: [{ text, checked: true }] },
      { type: 'markdown', text },
      { type: 'artifact', artifact, label: text },
    ];
    store.updateRun(run.id, { cards: [{ ...questionCard(1, ASK_ID), attachments: attachments(`see ${KEY}`) }] });
    expect(store.getRun(run.id)?.cards?.[0]?.attachments).toEqual(attachments(`see ${REDACTED}`));
    store.close();
  });

  it('keeps askRequestId intact through write and reopen while a key in the same card is redacted', () => {
    const store = RunStore.open(dir, { keepLive: true });
    const run = store.createRun({ title: 'ask', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(run.id, { cards: [questionCard(1, ASK_ID), questionCard(2, NATIVE_ASK_ID)] });
    const check = (cards: readonly SupervisorCard[] | undefined) => {
      expect(cards?.map(card => card.payload.askRequestId)).toEqual([ASK_ID, NATIVE_ASK_ID]);
      expect(cards?.map(card => card.payload.context)).toEqual([`ctx ${REDACTED}`, `ctx ${REDACTED}`]);
    };
    check(store.getRun(run.id)?.cards);
    store.persistence.flush();
    store.close();

    const reopened = RunStore.open(dir, { keepLive: true });
    try {
      check(reopened.getRun(run.id)?.cards);
    } finally {
      reopened.close();
    }
  });
});
