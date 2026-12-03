import { describe, expect, it } from 'vitest';
import { moduleLoads, startupCalls } from './core/module-imports.testkit.ts';
import { loadsThenSeals, sealsSlots, sharedBoot, type BootedEntry } from './process-entry-boots.testkit.ts';

/** A script entry read from `source`, with no closure beyond itself. */
function booted(source: string): BootedEntry {
  const path = 'scripts/entry.mjs';
  return { entry: { path, kind: 'script', loads: moduleLoads(source) }, closure: new Set([path]), calls: startupCalls(source) };
}

const RUNNERS = [
  `const { loadBundledRunners } = await load('plugin/loader.js');`,
  `const { sealRunners } = await load('core/runner-registry.js');`,
];

describe('loadsThenSeals', () => {
  it('accepts an awaited load of the bundled runners before the seal', () => {
    expect(loadsThenSeals(booted([...RUNNERS, `await loadBundledRunners();`, `sealRunners();`].join('\n')))).toBe(true);
  });

  it('accepts the pair inside a main() that the module awaits', () => {
    expect(loadsThenSeals(booted([...RUNNERS, `async function main() { await loadBundledRunners(); sealRunners(); }`, `await main();`].join('\n')))).toBe(true);
  });

  it.each([
    ['an unawaited load', `loadBundledRunners();\nsealRunners();`],
    ['a seal before the load', `sealRunners();\nawait loadBundledRunners();`],
    ['a seal in a function nothing starts', `await loadBundledRunners();\nfunction later() { sealRunners(); }`],
  ])('refuses %s', (_case, calls) => {
    expect(loadsThenSeals(booted([...RUNNERS, calls].join('\n')))).toBe(false);
  });

  it('refuses a static import of the loader', () => {
    const source = `import { loadBundledRunners } from '../src/plugin/loader.ts';\nimport { sealRunners } from '../src/core/runner-registry.ts';\nawait loadBundledRunners();\nsealRunners();`;
    expect(loadsThenSeals(booted(source))).toBe(false);
  });
});

describe('sealsSlots', () => {
  const SLOTS = `const { registerBuiltInRunSlots, sealBuiltInRunSlots } = await load('built-in-run-slots.js');`;
  it('accepts a register before the seal', () => {
    expect(sealsSlots(booted(`${SLOTS}\nregisterBuiltInRunSlots();\nsealBuiltInRunSlots();`))).toBe(true);
  });
  it('refuses a seal with no register before it', () => {
    expect(sealsSlots(booted(`${SLOTS}\nsealBuiltInRunSlots();`))).toBe(false);
  });
});

describe('sharedBoot', () => {
  it('accepts an awaited bootRuntime()', () => {
    expect(sharedBoot(booted(`import { bootRuntime } from '../src/boot.ts';\nawait bootRuntime();`))).toBe('boot');
  });

  it.each([
    ['an unawaited bootRuntime()', `import { bootRuntime } from '../src/boot.ts';\nbootRuntime();`],
    ['bootColdCli(), which seals only the command table', `import { bootColdCli } from '../src/boot.ts';\nbootColdCli();`],
    ['a bound bootRuntime that never runs', `import { bootRuntime } from '../src/boot.ts';\nexport const boot = () => bootRuntime();`],
    ['a script that only reaches the CLI dispatch', `import '../src/cli-dispatch.ts';`],
  ])('refuses %s', (_case, source) => {
    const entry = booted(source);
    expect(sharedBoot({ ...entry, closure: new Set([...entry.closure, 'packages/cezar/src/cli-dispatch.ts']) })).toBeUndefined();
  });

  it('accepts a startup call of prepareBenchmarkRuntime() from benchmark-runtime.ts', () => {
    expect(sharedBoot(booted(`import { prepareBenchmarkRuntime } from './benchmark-runtime.ts';\nprepareBenchmarkRuntime();`))).toBe('benchmark');
  });
});
