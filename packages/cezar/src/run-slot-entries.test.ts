import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { moduleLoads, processEntries, startupCalls } from './core/module-imports.testkit.ts';
import { repoRoot } from './lint/source-rule.ts';
import { BENCHMARK_RUNTIME, bootedEntries, sealsSlots, sharedBoot } from './process-entry-boots.testkit.ts';

// Each process entry that opens a run store and reaches the removal slots, so it can delete, reclaim or
// archive a run, seals the built-in removal slots when it starts (spec
// 2026-11-21-run-lifecycle-and-store-ports, "Removal slots"). The inventory is the shared
// `processEntries()`. The scripts start real CLIs or many processes, so this reads their source.
const STORE = 'packages/cezar/src/runs/store.ts';
const SLOTS = 'packages/cezar/src/runs/removal-slots.ts';
// Entries that reach the slots but never read them: a read before the seal throws (core/registry.ts),
// and each of these runs to the end unsealed. A new entry is never added here without that proof.
const NEVER_READ: Record<string, string> = {
  'packages/cezar/scripts/benchmark-automation-lookups.ts': 'seeds and queries a run store; `--runs 20 --passes 1` runs unsealed',
  'packages/cezar/scripts/benchmark-conversation-lookup.ts': 'seeds and queries a run store; `--roots 10 --passes 1` runs unsealed',
  'packages/cezar/scripts/seed-archive-profile.ts': 'seeds runs into a scratch repository; runs unsealed',
};

describe('removal slot boot in process entries', async () => {
  const reaching = (await bootedEntries()).filter(({ closure }) => closure.has(STORE) && closure.has(SLOTS));

  it.each(reaching.filter(({ entry }) => !(entry.path in NEVER_READ)).map(booted => ({ path: booted.entry.path, booted })))(
    '$path seals the built-in removal slots at its startup', ({ booted }) => {
      expect(sharedBoot(booted) !== undefined || sealsSlots(booted),
        'binds registerBuiltInRunSlots and sealBuiltInRunSlots from built-in-run-slots and calls them in that order at startup; or boots through await bootRuntime(), the CLI or prepareBenchmarkRuntime()').toBe(true);
    });

  it('keeps an exemption only for an entry that still reaches the slots without a boot', () => {
    const exempt = reaching.filter(({ entry }) => entry.path in NEVER_READ);
    expect(exempt.map(({ entry }) => entry.path).sort()).toEqual(Object.keys(NEVER_READ).sort());
    expect(exempt.filter(booted => sharedBoot(booted) !== undefined || sealsSlots(booted)).map(({ entry }) => entry.path)).toEqual([]);
  });

  it('boots the benchmarks through prepareBenchmarkRuntime(), which registers and seals the slots', () => {
    const entry = processEntries(repoRoot).find(({ path }) => path === BENCHMARK_RUNTIME)!;
    const calls = startupCalls(readFileSync(join(repoRoot, entry.path), 'utf8'), ['prepareBenchmarkRuntime']);
    expect(sharedBoot({ entry, closure: new Set(), calls }) === 'boot' || sealsSlots({ entry, calls })).toBe(true);
  });
});

// The packaged delegation test admits workers in its own process from the installed tarball. It is a
// test, not a process entry, so the inventory does not hold it.
it('the packaged delegation test seals the built-in removal slots before it admits workers', () => {
  const source = readFileSync(join(repoRoot, 'packages/cezar/test/e2e/delegation.test.ts'), 'utf8');
  const boots = moduleLoads(source).some(
    ({ form, specifier, names }) => (form === 'import-url' || form === 'load') && specifier === 'boot.js' && names.includes('bootRuntime'),
  ) && /^ {4}await bootRuntime\(\);$/m.test(source);
  const slots = moduleLoads(source).some(
    ({ form, specifier, names }) => (form === 'import-url' || form === 'load') && specifier === 'built-in-run-slots.js'
      && names.join() === 'registerBuiltInRunSlots,sealBuiltInRunSlots',
  ) && /^ {4}registerBuiltInRunSlots\(\);\n {4}sealBuiltInRunSlots\(\);$/m.test(source);
  expect(boots || slots).toBe(true);
});
