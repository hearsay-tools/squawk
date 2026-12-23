import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openTaskQuestion, taskStatus } from '@hearsay-tools/squawk/plugin/feature';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { runTaskCommand } from '../task-cli/cli.ts';
import { startTestCockpit, type TestCockpit } from '../task-cli/cockpit.testkit.ts';
import { threadUrl } from '../task-cli/http.ts';

sealTestRunners(claudeRunner);

const questions = [{ header: 'Choice', question: 'Which module?', options: [{ label: 'Parser' }, { label: 'Runner', description: 'The executor' }] }];

let harness: TestCockpit;
let store: RunStore;
beforeEach(async () => { harness = await startTestCockpit(); ({ store } = harness); });
afterEach(() => harness.close());

const command = async (...args: string[]) => {
  const out: string[] = [];
  const io = { stdout: (line: string) => { out.push(line); }, stdin: async () => '', discover: async () => harness.cockpit, open: () => {} };
  expect(await runTaskCommand(args, {}, io)).toBe(0);
  return JSON.parse(out.at(-1)!) as Record<string, unknown>;
};
/** A task that waits on a question which only its transcript holds. */
const waitingTask = async () => {
  const id = (await command('start', 'do the thing')).id as string;
  store.eventLog.appendEvent(id, { type: 'ask.requested', requestId: 'ask-1', context: '## Findings', questions });
  store.commitWait(id, { id: randomUUID(), kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask, registeredAt: new Date().toISOString(), phase: WAIT_PHASE.open, turnId: 'turn-1' });
  setRunStatus(store, id, RUN_STATUS.waiting);
  return id;
};
const status = async (id: string) =>
  JSON.parse(JSON.stringify(taskStatus(store.getRun(id)!, threadUrl(harness.cockpit, id), await openTaskQuestion(store, id)))) as unknown;

it('gives the question and the status that `hsq task status` prints', async () => {
  const id = await waitingTask();
  expect(await openTaskQuestion(store, id)).toMatchObject({ context: '## Findings', questions });
  const printed = await command('status', id);
  expect(printed).toMatchObject({ question: questions, questionContext: '## Findings' });
  expect(await status(id)).toEqual(printed);
});

it('gives no question for a task that waits on none, and for a task the store does not have', async () => {
  const { id } = await command('start', 'do the thing');
  expect(await openTaskQuestion(store, id as string)).toBeUndefined();
  expect(await status(id as string)).toEqual(await command('status', id as string));
  expect(await openTaskQuestion(store, 'gone')).toBeUndefined();
});

it('reads an open question card before the first await, and does not open the transcript for it', async () => {
  const id = await waitingTask();
  // oxlint-disable-next-line cez/test-enum-literal -- the phase of a card, not of a wait
  const card = { kind: 'question', blocking: true, phase: 'open', context: 'From the card', payload: { questions } };
  let run: unknown = { ...store.getRun(id)!, cards: [card] };
  const claims = { sourceDataDir: (): string => { throw new Error('the transcript must stay closed'); } };
  const question = openTaskQuestion({ getRun: () => run as RunRecord, claims }, id);
  run = store.getRun(id);
  expect(await question).toEqual({ questions, context: 'From the card' });
});

it('gives no question when the transcript cannot be read', async () => {
  const id = await waitingTask();
  const claims = { sourceDataDir: (): string => { throw new Error('gone'); } };
  expect(await openTaskQuestion({ getRun: () => store.getRun(id), claims }, id)).toBeUndefined();
});
