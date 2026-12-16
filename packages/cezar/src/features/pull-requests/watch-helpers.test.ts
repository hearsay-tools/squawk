import { describe, expect, it } from 'vitest';
import type { ForgeCheck } from '../../core/forge-pr-wait.ts';
import { decidingCancellations, settledChecksOutcome } from './watch-helpers.ts';

/** hearsay-tools/squawk#5425: which cancelled checks may decide a wait or wake. */
const row = (name: string, bucket: ForgeCheck['bucket'], required?: boolean): ForgeCheck =>
  ({ name, state: bucket, link: '', bucket, ...(required !== undefined ? { required } : {}) });

describe('decidingCancellations', () => {
  it('lets only required rows decide once one is marked required, even an optional row of a required name', () => {
    const required = row('ci', 'pass', true);
    const sameNameOptional = row('ci', 'cancel', false);
    expect(decidingCancellations([required, sameNameOptional, row('signal', 'cancel')], ['ci'])).toEqual([required]);
    expect(settledChecksOutcome([required, sameNameOptional], ['ci'])).toBe('passed');
  });

  it('lets only rows of a required name decide before any required row appears', () => {
    const optional = row('signal', 'cancel', false);
    expect(decidingCancellations([optional], ['ci'])).toEqual([]);
    expect(settledChecksOutcome([optional, row('lint', 'pass')], ['ci'])).toBe('passed');
    const named = row('ci', 'cancel', false);
    expect(decidingCancellations([optional, named], ['ci'])).toEqual([named]);
  });

  it('keeps the rule of every check deciding while the required names are unknown or empty', () => {
    const optional = row('signal', 'cancel', false);
    expect(decidingCancellations([optional], undefined)).toEqual([optional]);
    expect(decidingCancellations([optional], [])).toEqual([optional]);
    expect(settledChecksOutcome([optional, row('lint', 'pass')])).toBe('cancelled');
  });
});
