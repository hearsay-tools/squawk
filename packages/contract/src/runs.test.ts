import { expect, it } from 'vitest';
import { createRunInputSchema } from './runs.ts';

const start = { task: 'test', workflow: 'quick-task' };
it('accepts at most 16 boolean option ids and strips the retired start flag', () => {
  const options = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`test-${i}`, false]));
  expect(createRunInputSchema.parse({ ...start, pluginOptions: options, notify: true })).toEqual({ ...start, pluginOptions: options });
  for (const pluginOptions of [{ ...options, extra: true }, { bad: 'true' }, { 'bad key': true }, { ['__proto__']: true }, [], null]) {
    expect(createRunInputSchema.safeParse({ ...start, pluginOptions }).success).toBe(false);
  }
});
