import { describe, expect, it, vi } from 'vitest';
import type { ServerHookDefinition } from './server-hook-registry.ts';

async function freshRegistry() {
  vi.resetModules();
  return import('./server-hook-registry.ts');
}

describe('server hook registry', () => {
  it('registers hooks in order, treats same reference as idempotent, and seals', async () => {
    const registry = await freshRegistry();
    expect(registry.serverHooksSealed()).toBe(false);
    expect(() => registry.registeredServerHooks()).toThrow(/Server hooks/);

    const a: ServerHookDefinition = { id: 'alpha', onAppCreated: () => {} };
    const b: ServerHookDefinition = { id: 'beta', onServerStart: async () => {} };
    registry.registerServerHook(a);
    registry.registerServerHook(b);
    registry.registerServerHook(a);

    registry.sealServerHooks();
    expect(registry.serverHooksSealed()).toBe(true);
    expect(registry.registeredServerHooks()).toEqual([a, b]);
  });

  it('rejects duplicate ids, malformed shapes, and async synchronous hooks', async () => {
    const registry = await freshRegistry();
    registry.registerServerHook({ id: 'one' });
    expect(() => registry.registerServerHook({ id: 'one' })).toThrow(/conflicting registration for 'one'/);
    expect(() => registry.registerServerHook({ id: '' })).toThrow(/invalid id/);
    expect(() => registry.registerServerHook({ id: 'bad-cb', onAppCreated: 123 } as never)).toThrow(/must be a function/);
    expect(() => registry.registerServerHook({ id: 'async-cb', onProjectContextBuilt: async () => {} } as never)).toThrow(/must be synchronous/);
    expect(() => registry.registerServerHook({ id: 'async-open', onProjectStoreOpened: async () => {} } as never)).toThrow(/must be synchronous/);
    expect(() => registry.registerServerHook({ id: 'async-labels', runSearchLabels: async () => new Map() } as never)).toThrow(/must be synchronous/);
  });

  it('creates isolated keyed per-project plugin state maps', async () => {
    const { createProjectPluginState } = await freshRegistry();
    const state = createProjectPluginState({ seeded: 1 });
    expect(state.get('seeded')).toBe(1);
    state.set('custom', { ok: true });
    expect(state.get<{ ok: boolean }>('custom')).toEqual({ ok: true });
    expect(state.delete('custom')).toBe(true);
    expect(state.get('custom')).toBeUndefined();
  });
});
