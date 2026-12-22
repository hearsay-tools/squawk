import { describe, expect, it } from 'vitest';
import { createKeyedRegistry, createListRegistry, createSingleRegistry, detachedChecksActive, registryTable, withDetachedChecks } from './registry.ts';

const options = { name: 'test registry', bootHint: 'call bootTestRegistry()' };
const unreadable = /test registry.*bootTestRegistry\(\)/;

describe('keyed registry lifecycle', () => {
  it('fails closed on normal reads and permits passive inspection before sealing', () => {
    const registry = createKeyedRegistry<string, object>(options);
    for (const read of [() => registry.get('a'), () => registry.has('a'), registry.values, registry.keys, registry.entries]) {
      expect(read).toThrow(unreadable);
    }
    expect(registry.isSealed()).toBe(false);
    expect(registry.peekKeys()).toEqual([]);
    expect(registry.peekHas('a')).toBe(false);
    const value = {};
    registry.register('a', value);
    expect(registry.peekKeys()).toEqual(['a']);
    expect(registry.peekHas('a')).toBe(true);
    expect(() => registry.get('a')).toThrow(unreadable);
  });

  it('keeps registration order, seals idempotently, and returns detached snapshots', () => {
    const registry = createKeyedRegistry<string, object>(options);
    const a = {}, b = {};
    registry.register('b', b);
    registry.register('a', a);
    registry.register('b', b);
    registry.seal();
    registry.seal();
    expect(registry.isSealed()).toBe(true);
    registry.register('b', b);
    expect(registry.keys()).toEqual(['b', 'a']);
    expect(registry.values()).toEqual([b, a]);
    expect(registry.entries()).toEqual([['b', b], ['a', a]]);
    expect(registry.get('a')).toBe(a);
    expect(registry.has('missing')).toBe(false);
    expect(registry.get('missing')).toBeUndefined();
    registry.keys().pop();
    registry.values().pop();
    registry.entries().pop();
    registry.peekKeys().pop();
    expect(registry.keys()).toEqual(['b', 'a']);
    expect(() => registry.register('new', {})).toThrow(/sealed/);
  });

  it.each([false, true])('rejects conflicts and reserved keys (sealed=%s)', sealed => {
    const registry = createKeyedRegistry<string, object>({ ...options, reservedKeys: new Set(['legacy']) });
    const value = {};
    registry.register('a', value);
    if (sealed) registry.seal();
    expect(() => registry.register('a', value)).not.toThrow();
    expect(() => registry.register('a', {})).toThrow(/conflicting.*a/);
    expect(() => registry.register('legacy', value)).toThrow(/legacy.*legacy/);
  });
});

describe('list registry lifecycle', () => {
  it('requires sealing, keeps reference order, and refuses new entries after sealing', () => {
    const registry = createListRegistry<object>(options);
    const a = {}, b = {};
    expect(registry.isSealed()).toBe(false);
    expect(registry.values).toThrow(unreadable);
    registry.register(a);
    registry.register(a);
    registry.register(b);
    expect(registry.values).toThrow(unreadable);
    registry.seal();
    registry.seal();
    registry.register(a);
    expect(registry.isSealed()).toBe(true);
    expect(registry.values()).toEqual([a, b]);
    registry.values().pop();
    expect(registry.values()).toEqual([a, b]);
    expect(() => registry.register({})).toThrow(/sealed/);
  });
});

describe('single registry lifecycle', () => {
  it('fails closed before seal and when sealed empty', () => {
    const registry = createSingleRegistry<object>(options);
    expect(registry.isSealed()).toBe(false);
    expect(registry.get).toThrow(unreadable);
    expect(registry.has).toThrow(unreadable);
    registry.seal();
    registry.seal();
    expect(registry.isSealed()).toBe(true);
    expect(registry.has()).toBe(false);
    expect(registry.get).toThrow(unreadable);
    expect(() => registry.register({})).toThrow(/sealed/);
  });

  it.each([false, true])('accepts only the same reference twice (sealed=%s)', sealed => {
    const registry = createSingleRegistry<() => void>(options);
    const factory = () => {};
    registry.register(factory);
    if (sealed) registry.seal();
    registry.register(factory);
    expect(() => registry.register(() => {})).toThrow(/different value/);
    if (!sealed) expect(registry.get).toThrow(unreadable);
    registry.seal();
    expect(registry.has()).toBe(true);
    expect(registry.get()).toBe(factory);
  });
});

describe('detached registry checks', () => {
  it('skip live entries and the sealed state, and keep reserved keys', () => {
    const keyed = createKeyedRegistry<string, object>({ ...options, reservedKeys: ['legacy'] });
    const list = createListRegistry<object>(options);
    keyed.register('a', {});
    keyed.seal();
    list.seal();
    const refused = () => {
      expect(() => keyed.check('a', {})).toThrow(/conflicting.*a/);
      expect(() => keyed.check('new', {})).toThrow(/sealed/);
      expect(() => list.check({})).toThrow(/sealed/);
    };
    refused();
    withDetachedChecks(() => {
      keyed.check('a', {});
      keyed.check('new', {});
      list.check({});
      expect(() => keyed.check('legacy', {})).toThrow(/reserved legacy key 'legacy'/);
    });
    refused();
    expect(keyed.keys()).toEqual(['a']);
    expect(list.values()).toEqual([]);
  });

  it('refuse every registration, also of an entry that is already live', () => {
    const value = {};
    const keyed = createKeyedRegistry<string, object>(options);
    const list = createListRegistry<object>(options);
    const single = createSingleRegistry<object>(options);
    const registrations = [() => keyed.register('a', value), () => list.register(value), () => single.register(value)];
    const refuseAll = () => withDetachedChecks(() => {
      for (const register of registrations) expect(register).toThrow(/nothing may register while detached registry checks run/);
    });
    refuseAll();
    expect(keyed.peekKeys()).toEqual([]);
    for (const register of registrations) register();
    refuseAll();
  });

  it('are off after a normal exit and after a throw inside the scope', () => {
    expect(detachedChecksActive()).toBe(false);
    expect(withDetachedChecks(() => detachedChecksActive())).toBe(true);
    expect(detachedChecksActive()).toBe(false);
    expect(() => withDetachedChecks(() => { throw new Error('check failed'); })).toThrow('check failed');
    expect(detachedChecksActive()).toBe(false);
  });

  it('refuse an async callback and are off before it resumes', async () => {
    let resumed: boolean | undefined;
    let settled: Promise<void> | undefined;
    expect(() => withDetachedChecks(() => {
      settled = (async () => { await Promise.resolve(); resumed = detachedChecksActive(); })();
      return settled;
    })).toThrow(/must be synchronous/);
    expect(detachedChecksActive()).toBe(false);
    await settled;
    expect(resumed).toBe(false);
    // The rejection of a refused promise is consumed: an unhandled one fails this test file.
    expect(() => withDetachedChecks(() => Promise.reject(new Error('late')))).toThrow(/must be synchronous/);
    await new Promise(resolve => setImmediate(resolve));
  });

  it('do not nest: the inner call throws and the outer scope stays active', () => {
    withDetachedChecks(() => {
      expect(() => withDetachedChecks(() => undefined)).toThrow(/do not nest/);
      expect(detachedChecksActive()).toBe(true);
    });
    expect(detachedChecksActive()).toBe(false);
  });

  it('compare with what the baseline registered, and leave the live tables alone', () => {
    const keyed = createKeyedRegistry<string, object>(options);
    const live = {}, core = {};
    const owners = new Map([['live', 'plugin']]);
    keyed.register('live', live);
    keyed.seal();
    withDetachedChecks(() => {
      expect(() => keyed.check('core', {})).toThrow("test registry: conflicting registration for 'core'.");
      keyed.check('core', core);
      keyed.check('live', {});
      expect(() => keyed.register('late', {})).toThrow(/nothing may register/);
      expect([...registryTable(owners)]).toEqual([['core', 'core']]);
    }, { baseline: () => { keyed.register('core', core); keyed.register('core', core); registryTable(owners).set('core', 'core'); } });
    expect(keyed.keys()).toEqual(['live']);
    expect([...registryTable(owners)]).toEqual([['live', 'plugin']]);
    // The next scope starts empty.
    withDetachedChecks(() => { keyed.check('core', {}); });
  });

  it('refuse a baseline that writes a list or a single registry', () => {
    const list = createListRegistry<object>(options);
    const single = createSingleRegistry<object>(options);
    for (const baseline of [() => list.register({}), () => single.register({})]) {
      let ran = false;
      expect(() => withDetachedChecks(() => { ran = true; }, { baseline })).toThrow(/nothing may register/);
      expect(ran).toBe(false);
      expect(detachedChecksActive()).toBe(false);
    }
    list.seal();
    single.seal();
    expect(list.values()).toEqual([]);
    expect(single.has()).toBe(false);
  });

  it('are off, with the table gone, after a baseline that throws, returns a promise or conflicts', () => {
    const keyed = createKeyedRegistry<string, object>(options);
    const baselines: Array<[() => void, RegExp]> = [
      [() => { keyed.register('core', {}); throw new Error('baseline failed'); }, /baseline failed/],
      [() => { keyed.register('core', {}); return Promise.reject(new Error('late')); }, /must be synchronous/],
      [() => { keyed.register('core', {}); keyed.register('core', {}); }, /conflicting registration for 'core'/],
    ];
    for (const [baseline, expected] of baselines) {
      let ran = false;
      expect(() => withDetachedChecks(() => { ran = true; }, { baseline })).toThrow(expected);
      expect(ran).toBe(false);
      expect(detachedChecksActive()).toBe(false);
      withDetachedChecks(() => { keyed.check('core', {}); });
      expect(keyed.peekKeys()).toEqual([]);
    }
  });
});
