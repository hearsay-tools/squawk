import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { RunStore } from '../runs/store.ts';
import type { CompletionObligationContext, CompletionObligationDefinition } from './completion-obligation-registry.ts';

type Registry = typeof import('./completion-obligation-registry.ts');
let registry: Registry;

beforeEach(async () => {
  vi.resetModules();
  registry = await import('./completion-obligation-registry.ts');
});

const run = makeRunRecord({ id: '00000000-0000-4000-8000-000000000001' });
const store = {} as RunStore;

function makeContext(overrides: Partial<CompletionObligationContext> = {}): CompletionObligationContext {
  return {
    runId: run.id,
    run,
    store,
    humanFinish: false,
    incomingRefused: false,
    sentRefused: false,
    ...overrides,
  };
}

describe('CompletionObligationRegistry', () => {
  it('registers, seals, and reads obligations in registration order', () => {
    const first: CompletionObligationDefinition = { id: 'first', evaluate: () => undefined };
    const second: CompletionObligationDefinition = { id: 'second', evaluate: () => undefined };

    expect(registry.completionObligationsSealed()).toBe(false);
    expect(() => registry.registeredCompletionObligations()).toThrow(/unsealed/i);

    registry.registerCompletionObligation(first);
    // Repeated registration of the exact same reference is idempotent.
    registry.registerCompletionObligation(first);
    registry.registerCompletionObligation(second);
    registry.sealCompletionObligations();

    expect(registry.completionObligationsSealed()).toBe(true);
    expect(registry.registeredCompletionObligations().map(o => o.id)).toEqual(['first', 'second']);
  });

  it('refuses duplicate id with a different definition', () => {
    registry.registerCompletionObligation({ id: 'dup', evaluate: () => undefined });
    expect(() => registry.registerCompletionObligation({ id: 'dup', evaluate: () => undefined }))
      .toThrow(/conflicting registration for 'dup'/i);
  });

  it('refuses new registration after seal while allowing idempotent re-registration of the same reference', () => {
    const existing: CompletionObligationDefinition = { id: 'existing', evaluate: () => undefined };
    registry.registerCompletionObligation(existing);
    registry.sealCompletionObligations();

    expect(() => registry.registerCompletionObligation(existing)).not.toThrow();
    expect(() => registry.registerCompletionObligation({ id: 'late', evaluate: () => undefined }))
      .toThrow(/sealed/i);
  });

  it('validates definition shape before writing', () => {
    expect(() => registry.registerCompletionObligation({ id: '', evaluate: () => undefined })).toThrow(/invalid id/i);
    expect(() => registry.registerCompletionObligation({ id: 'bad' } as unknown as CompletionObligationDefinition)).toThrow(/evaluate function/i);
    expect(() => registry.registerCompletionObligation({ id: 'bad-flag', bypassOnHumanFinish: 'yes' as unknown as boolean, evaluate: () => undefined })).toThrow(/boolean/i);
  });

  it.each([NaN, Infinity, -Infinity])('rejects non-finite order %s without registering the obligation', order => {
    const obligation = { id: 'invalid-order', order, evaluate: () => undefined };
    expect(() => registry.registerCompletionObligation(obligation)).toThrow(/order must be a finite number/);
    registry.sealCompletionObligations();
    expect(registry.registeredCompletionObligations()).toEqual([]);
  });

  it('evaluates earlier priorities first even when a feature registers later', () => {
    registry.registerCompletionObligation({
      id: 'later', evaluate: () => ({ code: 'requests_outstanding', message: 'later' }),
    });
    registry.registerCompletionObligation({
      id: 'earlier', order: 10, evaluate: () => ({ code: 'pr_watch_active', message: 'earlier' }),
    });
    registry.sealCompletionObligations();
    expect(registry.evaluateCompletionObligations(makeContext())?.message).toBe('earlier');
  });

  it('evaluates obligations in registration order and stops at the first blocker', () => {
    const calls: string[] = [];
    registry.registerCompletionObligation({
      id: 'pass',
      evaluate: () => { calls.push('pass'); return undefined; },
    });
    registry.registerCompletionObligation({
      id: 'first-blocker',
      evaluate: () => {
        calls.push('first-blocker');
        return { code: 'requests_outstanding', message: 'blocked by first' };
      },
    });
    registry.registerCompletionObligation({
      id: 'second-blocker',
      evaluate: () => {
        calls.push('second-blocker');
        return { code: 'requests_unanswered', message: 'blocked by second' };
      },
    });
    registry.sealCompletionObligations();

    expect(registry.evaluateCompletionObligations(makeContext())).toEqual({
      code: 'requests_outstanding',
      message: 'blocked by first',
    });
    expect(calls).toEqual(['pass', 'first-blocker']);
  });

  it('skips obligations marked bypassOnHumanFinish when humanFinish is true and keeps non-bypassable ones', () => {
    const calls: string[] = [];
    registry.registerCompletionObligation({
      id: 'bypassable',
      bypassOnHumanFinish: true,
      evaluate: () => {
        calls.push('bypassable');
        return { code: 'requests_outstanding', message: 'bypassable blocker' };
      },
    });
    registry.registerCompletionObligation({
      id: 'required',
      evaluate: () => {
        calls.push('required');
        return { code: 'requests_unanswered', message: 'required blocker' };
      },
    });
    registry.sealCompletionObligations();

    expect(registry.evaluateCompletionObligations(makeContext({ humanFinish: false }))).toEqual({
      code: 'requests_outstanding',
      message: 'bypassable blocker',
    });
    expect(calls).toEqual(['bypassable']);

    calls.length = 0;
    expect(registry.evaluateCompletionObligations(makeContext({ humanFinish: true }))).toEqual({
      code: 'requests_unanswered',
      message: 'required blocker',
    });
    expect(calls).toEqual(['required']);
  });

  it('aggregates hasFinishablePending, noWaitNudge, and monitorsLiveObligation across registered obligations', () => {
    registry.registerCompletionObligation({
      id: 'one',
      evaluate: () => undefined,
      hasFinishablePending: () => false,
      noWaitNudge: () => 'nudge one',
      monitorsLiveObligation: () => false,
    });
    registry.registerCompletionObligation({
      id: 'two',
      evaluate: () => ({ code: 'requests_unanswered', message: 'pending incoming' }),
      hasFinishablePending: () => true,
      noWaitNudge: () => 'nudge two',
      monitorsLiveObligation: () => true,
    });
    registry.sealCompletionObligations();

    expect(registry.hasFinishablePendingObligations(store, run.id)).toBe(true);
    expect(registry.hasPendingCompletionObligations(store, run)).toBe(true);
    expect(registry.completionObligationNoWaitNudges({ runId: run.id, run, store })).toEqual(['nudge one', 'nudge two']);
    expect(registry.monitorsAnyLiveObligation(run)).toBe(true);
  });
});
