import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../runners/claude/claude-runner.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { RunStore } from '../runs/store.ts';
import { acceptanceOver } from './continuation-acceptance-fakes.testkit.ts';
import { askQuestion, questionRecords, settlementOver } from './run/question-settlement.testkit.ts';

sealTestRunners();

/** What an accepted Continue settles of the question it opens on (hearsay-tools/squawk#5876). */
let root: string;
let store: RunStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cez-continue-question-'));
  store = RunStore.open(join(root, '.ai/squawk'), { keepLive: true });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

it.each([
  { origin: 'human', opts: {}, card: 'submitted', notice: 'gone' },
  { origin: 'lifecycle', opts: { waitWake: true }, card: 'open', notice: 'unread' },
] as const)('a deferred $origin Continue leaves the card $card and the notice $notice', ({ origin, opts, card, notice }) => {
  const f = settlementOver(store, join(root, '.ai/squawk'));
  const q = askQuestion(store, f, 'saved-with-card');
  const { continueRun } = acceptanceOver(store, root, f.settlement);
  store.updateRun(q.runId, { continuationMessage: { id: 'continue-1', text: 'use zod', origin, createdAt: new Date().toISOString() } });
  expect(continueRun(q.runId, opts, true)).toEqual({ ok: true });
  expect(questionRecords(store, q)).toMatchObject({ ask: 'open', card, notice });
});
