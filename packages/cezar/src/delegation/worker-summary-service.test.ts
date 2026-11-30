import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { fixture } from './service.testkit.ts';

sealTestRunners();

describe('reading a worker final message that collect cut (hearsay-tools/squawk#4556)', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(async () => { await f?.close(); });

  async function settledSharedWorker(finalText: string) {
    const { workerId } = await f.service.spawn(f.caller, { task: 'review', workspace: 'shared', requestId: randomUUID() });
    f.store.eventLog.appendEvent(workerId, { type: 'text', text: 'Starting the review.' });
    const event = f.store.eventLog.appendEvent(workerId, { type: 'text', text: finalText });
    setRunStatus(f.store, workerId, RUN_STATUS.done);
    const generation = f.store.workerExecutions.commitWorkerExecutionStart(workerId); f.store.workerExecutions.commitWorkerExecutionComplete(workerId, generation);
    return { workerId, seq: event.seq };
  }

  it('names the summary command in a cut collect result, and the command returns every line by ranges', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `finding line ${i + 1}: ${'detail '.repeat(4)}`);
    const { workerId, seq } = await settledSharedWorker(lines.join('\n'));
    const collected = await f.service.collect(f.caller, { workerId });
    expect(collected.diff.state).toBe('unavailable');
    expect(collected.artifacts).toMatchObject({ state: 'available', items: [] });
    expect(collected.summary).toMatchObject({ state: 'available', truncated: true, totalLines: 300, fullCommand: expect.stringMatching(new RegExp(`worker summary ${workerId}$`)) });

    const first = await f.service.summary(f.caller, { workerId }, { limit: 120 });
    expect(first).toMatchObject({ workerId, revision: 0, source: 'assistant', seq, totalLines: 300, offset: 1, lineCount: 120, nextOffset: 121 });
    const read = [first.text];
    for (let next = first.nextOffset; next !== undefined;) {
      const page = await f.service.summary(f.caller, { workerId }, { offset: next, limit: 120 });
      read.push(page.text); next = page.nextOffset;
    }
    expect(read.join('\n')).toBe(lines.join('\n'));
  });

  it('reports the line count and no command when the message fits', async () => {
    const { workerId } = await settledSharedWorker('No findings.\nThe change is safe.');
    const collected = await f.service.collect(f.caller, { workerId });
    expect(collected.summary).toEqual(expect.objectContaining({ truncated: false, totalLines: 2 }));
    expect(collected.summary).not.toHaveProperty('fullCommand');
    expect(await f.service.summary(f.caller, { workerId }, {})).toMatchObject({ totalLines: 2, lineCount: 2, text: 'No findings.\nThe change is safe.' });
  });

  it('redacts session secrets in the full message', async () => {
    f.store.redaction.registerSessionSecret(f.token);
    const { workerId } = await settledSharedWorker(`token ${f.token}\n${'x'.repeat(5000)}`);
    const page = await f.service.summary(f.caller, { workerId }, {});
    expect(page.text).not.toContain(f.token);
    expect(page.text).toContain('[REDACTED]');
  });

  it('refuses a worker with no final message yet', async () => {
    const { workerId } = await f.service.spawn(f.caller, { task: 'review', workspace: 'shared', requestId: randomUUID() });
    await expect(f.service.summary(f.caller, { workerId }, {})).rejects.toMatchObject({ code: 'incompatible_state' });
  });
});
