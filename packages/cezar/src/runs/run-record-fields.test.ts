import { describe, expect, it } from 'vitest';
import { makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import { taskStage } from '@open-mercato/cezar-contract/run-predicates';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';
import { decodeRunRecord, runRecordSchema } from './run-decode.ts';

/**
 * The run store keeps rows that older versions wrote, and every reader parses them with
 * `runRecordSchema`. A new top-level `RunRecord` field is optional or has a default, so such a
 * row still parses. Only the fields every version has written may be required.
 */
const REQUIRED_SINCE_THE_FIRST_VERSION = ['createdAt', 'id', 'status', 'steps', 'task', 'title', 'tokensUsed', 'workflow'];

describe('RunRecord fields', () => {
  it('requires only the fields every stored row has', () => {
    const shape = runRecordSchema.shape as Record<string, { safeParse(value: unknown): { success: boolean } }>;
    const required = Object.keys(shape).filter(key => !shape[key]!.safeParse(undefined).success).sort();
    expect(required, 'A new RunRecord field must be optional or have a default, so a row an older version wrote still parses.')
      .toEqual(REQUIRED_SINCE_THE_FIRST_VERSION);
  });

  it('opens old and damaged last-output rows and keeps a valid output off the summary', () => {
    const run = makeRunRecord();
    const lastOutput = { at: run.createdAt, lines: ['Done'] };
    const decode = (value: unknown) => decodeRunRecord(JSON.stringify({ ...run, lastOutput: value }));
    const saved = decode(lastOutput)!;
    expect(saved.lastOutput).toEqual(lastOutput);
    expect(toRunSummary(saved)).toEqual(toRunSummary(run));
    for (const value of [undefined, null, { at: 'invalid', lines: [] }, { at: run.createdAt, lines: ['a\nb'] }]) {
      const restored = decode(value);
      expect(restored?.id).toBe(run.id);
      expect(restored?.lastOutput).toBeUndefined();
    }
  });
});

describe('stage history', () => {
  it('uses the facts of an old record without history until its first declaration', () => {
    const old = makeRunRecord({ worktreePath: '/work', diffStat: { files: 1, adds: 1, dels: 0 } });
    const run = decodeRunRecord(JSON.stringify(old))!;
    expect(taskStage(run)).toBe('build');
    expect(taskStage({ ...run, stageHistory: { declared: { value: 'plan', at: 1 } } })).toBe('plan');
  });

  it('keeps an old task and workflow readable, and the history off its summary', () => {
    const run = makeRunRecord({ workflowDef: { name: 'two', source: 'file', steps: [
      { id: 'one', prompt: 'plan' }, { id: 'two', command: 'check' },
    ] } });
    const decode = (row: unknown) => decodeRunRecord(JSON.stringify(row));
    expect(decode(run)?.workflowDef).toEqual(run.workflowDef);
    expect(decode(run)?.stageHistory).toBeUndefined();
    const stageHistory = { derived: { value: 'plan', at: 1 }, declared: { value: 'build', at: 2 } };
    const saved = decode({ ...run, stageHistory })!;
    expect(saved.stageHistory).toEqual(stageHistory);
    expect(toRunSummary(saved)).toEqual(toRunSummary(run));
    expect(decode({ ...run, stageHistory: { declared: { value: 'unknown', at: 2 } } })?.id).toBe(run.id);
    const steps = [{ id: 'one', prompt: 'plan', stage: 'other' }, { id: 'two', command: 'check', stage: 'verify' }];
    expect(decode({ ...run, workflowDef: { ...run.workflowDef, steps } })?.workflowDef?.steps).toEqual([run.workflowDef!.steps[0], steps[1]]);
  });
});
