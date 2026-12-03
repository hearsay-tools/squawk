import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { moduleLoads, startupCalls } from './core/module-imports.testkit.ts';
import { bootedEntries, loadsThenSeals, sealsSlots, sharedBoot, type BootedEntry } from './process-entry-boots.testkit.ts';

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

describe('bootedEntries', () => {
  it('selects a new server script that reaches the runner registry, and the guard refuses it until it seals', async () => {
    const root = mkdtempSync(join(tmpdir(), 'booted-entries-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const files: Record<string, string> = {
      'packages/cezar/src/core/runner-registry.ts': `export const sealRunners = () => {};\n`,
      'packages/cezar/src/plugin/loader.ts': `export const loadBundledRunners = async () => {};\n`,
      'packages/web/e2e/new-server.mjs': [
        `const dist = new URL('../../cezar/dist/', import.meta.url);`,
        `const { loadBundledRunners } = await import(new URL('plugin/loader.js', dist));`,
        `const { sealRunners } = await import(new URL('core/runner-registry.js', dist));`,
        `await loadBundledRunners();`,
      ].join('\n'),
    };
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), source);
    }
    const [server] = (await bootedEntries(root)).filter(({ closure }) => closure.has('packages/cezar/src/core/runner-registry.ts'));
    expect(server?.entry.path).toBe('packages/web/e2e/new-server.mjs');
    expect(sharedBoot(server!) ?? loadsThenSeals(server!)).toBe(false);
    writeFileSync(join(root, 'packages/web/e2e/new-server.mjs'), `${files['packages/web/e2e/new-server.mjs']}\nsealRunners();\n`);
    const [sealed] = (await bootedEntries(root)).filter(({ entry }) => entry.path === 'packages/web/e2e/new-server.mjs');
    expect(loadsThenSeals(sealed!)).toBe(true);
  });
});
