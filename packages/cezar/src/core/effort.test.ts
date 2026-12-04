import { describe, expect, it } from 'vitest';
import { EFFORT_LEVELS, parseEffort } from '@open-mercato/cezar-contract/effort';
import { DelegationPolicyError } from './delegation-error.ts';
import { parseDelegationEffort } from './effort.ts';

describe('parseEffort', () => {
  it('accepts every canonical level, including xhigh', () => {
    expect(EFFORT_LEVELS).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    for (const level of EFFORT_LEVELS) {
      expect(parseEffort(level)).toBe(level);
      expect(parseEffort(level.toUpperCase())).toBe(level);
    }
  });

  it('treats empty, auto, and unknown as unset so the harness keeps its default', () => {
    expect(parseEffort(undefined)).toBeUndefined();
    expect(parseEffort(null)).toBeUndefined();
    expect(parseEffort('')).toBeUndefined();
    expect(parseEffort('  ')).toBeUndefined();
    expect(parseEffort('auto')).toBeUndefined();
    expect(parseEffort('foo')).toBeUndefined();
  });
});

describe('parseDelegationEffort', () => {
  it('accepts canonical levels and treats empty or auto as unset', () => {
    for (const level of EFFORT_LEVELS) {
      expect(parseDelegationEffort(level)).toBe(level);
      expect(parseDelegationEffort(` ${level.toUpperCase()} `)).toBe(level);
    }
    expect(parseDelegationEffort(undefined)).toBeUndefined();
    expect(parseDelegationEffort(null)).toBeUndefined();
    expect(parseDelegationEffort('')).toBeUndefined();
    expect(parseDelegationEffort('  ')).toBeUndefined();
    expect(parseDelegationEffort('auto')).toBeUndefined();
    expect(parseDelegationEffort(' AUTO ')).toBeUndefined();
  });

  it('rejects unknown non-empty effort values with DelegationPolicyError', () => {
    expect(() => parseDelegationEffort('turbo')).toThrow(DelegationPolicyError);
    expect(() => parseDelegationEffort('turbo')).toThrow(expect.objectContaining({ code: 'invalid_input', message: 'Invalid effort' }));
  });
});
