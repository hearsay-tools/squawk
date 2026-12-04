import { describe, expect, it, vi } from 'vitest';
import type { TaskSpawnGateContext } from './task-spawn-registry.ts';

async function fresh() {
  vi.resetModules();
  return import('./task-spawn-registry.ts');
}

const dummyCtx = {} as TaskSpawnGateContext;

describe('task-spawn-registry', () => {
  it('throws on read until sealed and fails closed when sealed with zero gates', async () => {
    const registry = await fresh();
    expect(registry.taskSpawnGatesSealed()).toBe(false);
    expect(() => registry.hasTaskSpawnGate()).toThrow(/Task spawn gates/);
    expect(() => registry.evaluateTaskSpawnGate(dummyCtx)).toThrow(/Task spawn gates/);
    registry.sealTaskSpawnGates();
    expect(registry.taskSpawnGatesSealed()).toBe(true);
    expect(registry.hasTaskSpawnGate()).toBe(false);
    expect(registry.registeredTaskSpawnGates()).toEqual([]);
    expect(registry.evaluateTaskSpawnGate(dummyCtx)).toEqual({
      code: 'denied_scope',
      message: 'Worker scope denied',
    });
  });

  it('evaluates registered gates in order and returns the first refusal', async () => {
    const registry = await fresh();
    const calls: string[] = [];
    registry.registerTaskSpawnGate({
      id: 'first',
      authorize: () => { calls.push('first'); return undefined; },
    });
    registry.registerTaskSpawnGate({
      id: 'second',
      authorize: () => { calls.push('second'); return { code: 'incompatible_state', message: 'blocked by second' }; },
    });
    registry.registerTaskSpawnGate({
      id: 'third',
      authorize: () => { calls.push('third'); return undefined; },
    });
    registry.sealTaskSpawnGates();
    expect(registry.hasTaskSpawnGate()).toBe(true);
    expect(registry.evaluateTaskSpawnGate(dummyCtx)).toEqual({
      code: 'incompatible_state',
      message: 'blocked by second',
    });
    expect(calls).toEqual(['first', 'second']);
  });

  it('rejects malformed, duplicate, or post-seal registrations', async () => {
    const registry = await fresh();
    expect(() => registry.registerTaskSpawnGate({ id: '', authorize: () => undefined })).toThrow(/invalid id/);
    expect(() => registry.registerTaskSpawnGate({ id: 'bad', authorize: null as never })).toThrow(/authorize/);
    const gate = { id: 'workers:spawn', authorize: () => undefined };
    registry.registerTaskSpawnGate(gate);
    // Same object is idempotent.
    registry.registerTaskSpawnGate(gate);
    expect(() => registry.registerTaskSpawnGate({ id: 'workers:spawn', authorize: () => undefined })).toThrow();
    registry.sealTaskSpawnGates();
    expect(() => registry.registerTaskSpawnGate({ id: 'late', authorize: () => undefined })).toThrow();
  });
});
