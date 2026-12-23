import { expect, it } from 'vitest';
import { createRunInputSchema, runRecordSchema, runSummarySchema, toRunSummary } from './runs.ts';
import { makeRunRecord } from './test-factories.testkit.ts';

const start = { task: 'test', workflow: 'quick-task' };
it('accepts at most 16 boolean option ids and strips the retired start flag', () => {
  const options = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`test-${i}`, false]));
  expect(createRunInputSchema.parse({ ...start, pluginOptions: options, notify: true })).toEqual({ ...start, pluginOptions: options });
  for (const pluginOptions of [{ ...options, extra: true }, { bad: 'true' }, { 'bad key': true }, { ['__proto__']: true }, [], null]) {
    expect(createRunInputSchema.safeParse({ ...start, pluginOptions }).success).toBe(false);
  }
});

it('persists bounded pluginOptions on RunRecord and projects them onto RunSummary', () => {
  const base = makeRunRecord({ id: 'run-opt', title: 'Opt', task: 'Opt' });
  const options = { 'custom-flag': true, 'other-flag': false };
  const parsed = runRecordSchema.parse({ ...base, pluginOptions: options });
  expect(parsed.pluginOptions).toEqual(options);
  const summary = toRunSummary(parsed);
  expect(summary.pluginOptions).toEqual(options);
  expect(runSummarySchema.parse(summary).pluginOptions).toEqual(options);
  expect('pluginOptions' in toRunSummary(base)).toBe(false);
  expect(runRecordSchema.safeParse({ ...base, pluginOptions: { 'bad key': true } }).success).toBe(false);
  expect(runRecordSchema.safeParse({ ...base, pluginOptions: { custom: 'yes' } }).success).toBe(false);
});

it('saves up to 32 options on a task and its summary, twice what a start may send', () => {
  const base = makeRunRecord();
  const options = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`test-${i}`, true]));
  expect(runRecordSchema.parse({ ...base, pluginOptions: options }).pluginOptions).toEqual(options);
  expect(runSummarySchema.parse(toRunSummary({ ...base, pluginOptions: options })).pluginOptions).toEqual(options);
  const tooMany = { ...options, extra: true };
  for (const [schema, saved] of [[runRecordSchema, base], [runSummarySchema, toRunSummary(base)]] as const) {
    expect(schema.safeParse(saved).success).toBe(true);
    expect(schema.safeParse({ ...saved, pluginOptions: tooMany }).error?.issues.map(issue => issue.path)).toEqual([['pluginOptions']]);
  }
});
