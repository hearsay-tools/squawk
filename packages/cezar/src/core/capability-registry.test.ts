import { describe, expect, it, vi } from 'vitest';

async function freshRegistry() {
  vi.resetModules();
  return import('./capability-registry.ts');
}

describe('capability registry (hearsay-tools/squawk#4443)', () => {
  it('registers, seals, and reads in order; fails closed unsealed', async () => {
    const reg = await freshRegistry();
    expect(reg.capabilitiesSealed()).toBe(false);
    expect(() => reg.registeredCapabilities()).toThrow(/unsealed/i);

    const first = { name: 'alpha', evaluate: () => true };
    const second = { name: 'beta', evaluate: () => false };
    reg.registerCapability(first);
    reg.registerCapability(second);
    reg.sealCapabilities();

    expect(reg.capabilitiesSealed()).toBe(true);
    expect(reg.registeredCapabilities().map((c) => c.name)).toEqual(['alpha', 'beta']);
    expect(() => reg.registerCapability({ name: 'gamma', evaluate: () => true })).toThrow(/sealed/i);
  });

  it('rejects duplicate names, reserved core names, prototype keys, and async evaluators', async () => {
    const reg = await freshRegistry();
    reg.registerCapability({ name: 'dup', evaluate: () => true });
    expect(() => reg.checkCapabilityRegistration({ name: 'dup', evaluate: () => false })).toThrow(/conflicting registration/i);
    expect(() => reg.checkCapabilityRegistration({ name: 'localHandoff', evaluate: () => true })).toThrow(/reserved for core/i);
    expect(() => reg.checkCapabilityRegistration({ name: '__proto__', evaluate: () => true })).toThrow(/invalid name/i);
    expect(() => reg.checkCapabilityRegistration({ name: '', evaluate: () => true })).toThrow(/invalid name/i);
    expect(() => reg.checkCapabilityRegistration({
      name: 'async-cap',
      evaluate: (async () => true) as unknown as () => boolean,
    })).toThrow(/synchronous/i);
  });

  it('reserves preview for the bundled preview feature: a host plugin or another feature is refused', async () => {
    const reg = await freshRegistry();
    const preview = { name: 'preview', evaluate: () => true };
    expect(() => reg.checkCapabilityRegistration(preview)).toThrow(/reserved for the bundled preview feature/);
    expect(() => reg.registerCapability(preview, 'automations')).toThrow(/reserved for the bundled preview feature/);
    reg.registerCapability(preview, 'preview');
    expect(() => reg.registerCapability({ name: 'preview', evaluate: () => false }, 'preview')).toThrow(/conflicting registration/i);
    reg.sealCapabilities();
    expect(reg.registeredCapabilities()).toEqual([preview]);
  });

  it("gives every child the reserved feature's effective bit under both prefixes, 0 when absent or failing", async () => {
    const absent = await freshRegistry();
    expect(absent.featureCapabilityEnv({ env: {} })).toEqual({});
    absent.sealCapabilities();
    // Absent feature: an explicit 0, so a default-on child does not turn Preview back on.
    expect(absent.featureCapabilityEnv({ env: { HSQ_PREVIEW: '1' } })).toEqual({ CEZ_PREVIEW: '0', HSQ_PREVIEW: '0' });

    const present = await freshRegistry();
    present.registerCapability({ name: 'preview', evaluate: ({ env }) => env.SERVED === '1' }, 'preview');
    present.sealCapabilities();
    expect(present.featureCapabilityEnv({ env: { SERVED: '1' } })).toEqual({ CEZ_PREVIEW: '1', HSQ_PREVIEW: '1' });
    expect(present.featureCapabilityEnv({ env: {} })).toEqual({ CEZ_PREVIEW: '0', HSQ_PREVIEW: '0' });

    const failing = await freshRegistry();
    failing.registerCapability({ name: 'preview', evaluate: () => { throw new Error('boom'); } }, 'preview');
    failing.sealCapabilities();
    expect(failing.featureCapabilityEnv({ env: {} })).toEqual({ CEZ_PREVIEW: '0', HSQ_PREVIEW: '0' });
  });
});
