import { expect, it } from 'vitest';
import { consumeDevChannel, legacyEnvNames, productEnvEntries, remoteEnvEnabled, inTaskContext, productEnv } from './product-env.ts';

it.each([
  [{ HSQ_X: 'new', CEZ_X: 'old' }, 'new'],
  [{ CEZ_X: 'old' }, undefined],
  [{}, undefined],
  [{ HSQ_X: '', CEZ_X: 'old' }, ''],
  [{ HSQ_X: undefined, CEZ_X: 'old' }, undefined],
] as const)('reads product settings by presence (%j)', (env, expected) => {
  expect(productEnv('X', env)).toBe(expected);
});

it('preserves case-insensitive child-env toggle reads with the new prefix first', () => {
  expect(productEnv('X', { hsq_x: '', CEZ_X: 'old' }, true)).toBe('');
  expect(productEnv('X', { CeZ_X: 'old' }, true)).toBeUndefined();
  expect(productEnv('X', { hsq_x: 'lower', HSQ_X: 'upper' }, true)).toBe('upper');
  expect(productEnv('X', { hsq_x: 'lower' })).toBeUndefined();
});

it('does not generate legacy names or take authority from them', () => {
  expect(productEnvEntries('TASK_ID', 'id')).toEqual({ HSQ_TASK_ID: 'id' });
  expect(remoteEnvEnabled({ CEZ_REMOTE: '1' })).toBe(false);
  expect(inTaskContext({ CEZ_TASK_ID: 'id' })).toBe(false);
});

it('collects legacy names independently of fallback reads', () => {
  expect(legacyEnvNames({ CEZ_X: 'hidden', HSQ_X: 'new', CEZ_UNREAD: '', CEZ_ABSENT: undefined, OTHER: 'value' }))
    .toEqual(['CEZ_UNREAD', 'CEZ_X']);
});

it('consumes the launcher setting once without giving it to children or other launchers', () => {
  const launcher = { HSQ_ENABLE_DEV_CHANNEL: '1', OTHER: 'value' };
  expect(consumeDevChannel(launcher)).toBe(true);
  const child = { ...launcher };
  expect(child).toEqual({ OTHER: 'value' });
  expect(consumeDevChannel(child)).toBe(false);
  expect(consumeDevChannel(launcher)).toBe(false);
  expect(consumeDevChannel({ hsq_enable_dev_channel: '1' }, true)).toBe(true);
  const ambiguous = { hsq_enable_dev_channel: '0', HSQ_ENABLE_DEV_CHANNEL: '1' };
  expect(consumeDevChannel(ambiguous, true)).toBe(false);
  expect(ambiguous).toEqual({});
});
