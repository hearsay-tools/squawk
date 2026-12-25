import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { copyGitTemplate } from '../git-fixture.testkit.ts';
import { crashStore } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { echoAgent } from './echo-agent.testkit.ts';
import { createFixtureManager, drainFixtureManagers } from './fixture-claude.testkit.ts';
import { askQuestion, dieAfterWrites, onCardOnly, questionRecords, settlementOver, type AskedQuestion, type QuestionKind, type QuestionRecords, type SettlementFixture } from './run/question-settlement.testkit.ts';

/**
 * The process dies after each durable write of a settlement, and the project opens again
 * (hearsay-tools/squawk#5876): the real recovery completes the records from every such point. A
 * write is a transcript event, an outcome commit, an input queue commit, a wait commit or a row update.
 */
export interface Scenario {
  readonly name: string;
  readonly kind: QuestionKind;
  /** False: the question has not reached its supervisor yet. */
  readonly told?: boolean;
  /** What the store holds before the verb, beside the question. */
  readonly before?: (store: RunStore, q: AskedQuestion) => void;
  readonly settle: (store: RunStore, f: SettlementFixture, q: AskedQuestion) => void;
}

export interface Recovered { readonly landed: number; readonly store: RunStore; readonly dir: string; readonly q: AskedQuestion;
  /** Every text an agent was sent after the crash, the supervisor's included. */
  readonly heard: readonly string[] }

/** A git project in a new directory, removed when the test ends. `dir` is its store's directory. */
export function crashProject(): { readonly root: string; readonly dir: string; readonly headSha: string } {
  const root = mkdtempSync(join(tmpdir(), 'cez-settlement-crash-'));
  onTestFinished(async () => { await drainFixtureManagers(root); rmSync(root, { recursive: true, force: true }); });
  return { root, dir: join(root, '.ai/squawk'), headSha: copyGitTemplate(root) };
}

/** Settle, die after `writes` writes, open the project again and recover. */
export async function recovered(scenario: Scenario, writes: number): Promise<Recovered> {
  const { root, dir, headSha } = crashProject();
  const dying = RunStore.open(dir, { keepLive: true });
  const f = settlementOver(dying, dir);
  const q = askQuestion(dying, f, scenario.kind, { baselineSha: headSha, told: scenario.told });
  scenario.before?.(dying, q);
  dying.persistence.flush();
  const { landed, missed } = dieAfterWrites(dying, writes);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  try { scenario.settle(dying, f, q); } catch (error) { expect(String(error)).toContain('the process died'); }
  vi.restoreAllMocks();
  expect(missed).toEqual([]);
  crashStore(dying);
  const store = RunStore.open(dir, { keepLive: true });
  const agent = echoAgent();
  const manager = createFixtureManager(store, root, { createRunner: agent.createRunner });
  await manager.recover();
  await vi.waitFor(() => {
    expect(questionRecords(store, q).answers).toEqual([]);
    expect(store.getRun(q.runId)!.continuationMessage).toBeUndefined();
    for (const id of [q.runId, q.parentId]) expect([RUN_STATUS.queued, RUN_STATUS.running]).not.toContain(store.getRun(id)!.status);
  }, { timeout: 15_000, interval: 5 });
  return { landed: landed(), store, dir, q, heard: agent.heard };
}

/** Check the project recovered from a death after each of the `writes`. The run that counts them is the last one. */
export async function afterEveryWrite(scenario: Scenario, check: (stop: Recovered, write: number, writes: number) => void): Promise<void> {
  const whole = await recovered(scenario, Number.POSITIVE_INFINITY);
  for (let write = 1; write < whole.landed; write += 1) check(await recovered(scenario, write), write, whole.landed);
  check(whole, whole.landed, whole.landed);
}

export const expectAfterEveryWrite = (scenario: Scenario, records: QuestionRecords) => afterEveryWrite(scenario, ({ landed, store, q }, write, writes) => {
  expect(writes).toBeGreaterThan(1);
  expect(landed).toBe(write);
  expect({ afterWrite: write, ...questionRecords(store, q) }).toEqual({ afterWrite: write, ...records });
});

export const ANSWERED: QuestionRecords = { ask: 'closed', card: undefined, wait: WAIT_PHASE.delivered, notice: 'gone', answers: [] };
export const CLOSED: QuestionRecords = { ...ANSWERED, wait: WAIT_PHASE.cancelled };
/** A saved ask with a card also has that card to settle. */
export const answeredRecords = (kind: QuestionKind): QuestionRecords => ({ ...ANSWERED, card: kind === 'saved-with-card' ? 'submitted' : undefined });
export const closedRecords = (kind: QuestionKind): QuestionRecords => onCardOnly(kind) ? CARD_CLOSED : { ...CLOSED, card: kind === 'saved-with-card' ? 'cleared' : undefined };
export const CARD_CLOSED: QuestionRecords = { ask: 'card', card: 'cleared', wait: undefined, notice: 'gone', answers: [] };
