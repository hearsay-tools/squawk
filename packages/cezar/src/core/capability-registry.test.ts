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

  it.each(['preview', 'activity'])('reserves %s for its bundled feature: a host plugin or another feature is refused', async (name) => {
    const reg = await freshRegistry();
    const capability = { name, evaluate: () => true };
    const reserved = new RegExp(`reserved for the bundled ${name} feature`);
    expect(() => reg.checkCapabilityRegistration(capability)).toThrow(reserved);
    expect(() => reg.registerCapability(capability, 'automations')).toThrow(reserved);
    reg.registerCapability(capability, name);
    expect(() => reg.registerCapability({ name, evaluate: () => false }, name)).toThrow(/conflicting registration/i);
    reg.sealCapabilities();
    expect(reg.registeredCapabilities()).toEqual([capability]);
  });

  it('carries no Activity bit to agent children', async () => {
    const reg = await freshRegistry();
    reg.registerCapability({ name: 'activity', evaluate: () => true }, 'activity');
    reg.sealCapabilities();
    expect(Object.keys(reg.featureCapabilityEnv({ env: {} })).some((key) => key.includes('ACTIVITY'))).toBe(false);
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
