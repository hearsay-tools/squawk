// real-clock: fixed dates are stored in events, never compared with now.
import '../core-registries.testkit.ts';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { SquawkToolHandlers } from '../ci-wait/controller.ts';
import type { AgentToolSession } from '../ci-wait/tool-registry.ts';
import { historyPaths } from '../runs/history-file.ts';
import type { RunRecord } from '../runs/store.ts';
import { ownHistoryAgentTools } from './history-tools.ts';

const ts = '2098-01-01T00:00:00.000Z';
let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'hsq-own-history-')); mkdirSync(join(dataDir, 'runs')); });
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function call(name: string, input: unknown, run: RunRecord | undefined) {
  const tool = ownHistoryAgentTools.find(entry => entry.name === name)!;
  const session = { runId: 'own', dataDir, run: { read: () => run } } as unknown as AgentToolSession;
  return tool.handle(tool.sessionHandlers!(session) as SquawkToolHandlers, tool.schema.parse(input), new AbortController().signal);
}

it('reads the own task without an ID or a task credential', async () => {
  const run = makeRunRecord({ id: 'own', task: 'First prompt', createdAt: ts, status: RUN_STATUS.running }) as RunRecord;
  appendFileSync(historyPaths(dataDir, 'own').plain, `${JSON.stringify({ type: 'user-message', text: 'Earlier session', seq: 4, ts })}\n`);
  expect(await call('squawk_history_search', { query: 'earlier' }, run)).toMatchObject({ taskId: 'own', matches: [{ number: 4 }] });
  expect(await call('squawk_history_read', {}, run)).toMatchObject({ entries: [{ number: 0 }, { number: 4 }] });
  for (const tool of ownHistoryAgentTools) {
    expect(tool.enabled?.({}) ?? true).toBe(true);
    expect(tool.schema.safeParse({ query: 'a', id: 'other' }).success).toBe(false);
  }
});

it('answers unavailable when the session has no task', async () => {
  const answer = await call('squawk_history_read', {}, undefined);
  expect(answer).toMatchObject({ code: 'unavailable' });
  expect(ownHistoryAgentTools[0]!.format!(answer)).toMatchObject({ isError: true });
});
