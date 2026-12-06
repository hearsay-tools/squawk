import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { processEntries, startupCalls } from './core/module-imports.testkit.ts';
import { repoRoot } from './lint/source-rule.ts';
import { BENCHMARK_RUNTIME, bootedEntries, loadsThenSeals, sharedBoot } from './process-entry-boots.testkit.ts';

// Each process entry that reaches the runner registry loads the bundled runners and seals them when it
// starts, before it reads config or runs a task (spec 2026-11-18-runner-definitions). The inventory is
// the shared `processEntries()`, so a new script is checked without a list to update. The scripts start
// real CLIs or many processes, so this reads their source.
const RUNNERS = 'packages/cezar/src/core/runner-registry.ts';
// Entries that reach the registry but never read it: a read before the seal throws (core/registry.ts),
// and each of these runs to the end unsealed. A new entry is never added here without that proof.
const NEVER_READ: Record<string, string> = {
  'packages/cezar/scripts/benchmark-automation-lookups.ts': 'seeds and queries a run store; `--runs 20 --passes 1` runs unsealed',
  'packages/cezar/scripts/benchmark-conversation-lookup.ts': 'seeds and queries a run store; `--roots 10 --passes 1` runs unsealed',
  'packages/cezar/scripts/benchmark-worktree-retention.ts': 'seals the removal slots only; `--workers 14 --passes 1` runs unsealed',
  'packages/cezar/scripts/benchmark-project-probes.mjs': 'loads the bundled features, not the runners; `--repeats 1` runs unsealed',
  'packages/cezar/scripts/mock-wire-tools.mjs': 'serves evidence-only MCP tool schemas with empty env; `npm run mock:wire` runs unsealed',
  'packages/cezar/scripts/parity-rows.ts': 'prints the parity rows from the parity testkits; runs unsealed',
  'packages/cezar/scripts/seed-archive-profile.ts': 'seeds runs into a scratch repository; runs unsealed',
  'packages/web/scripts/benchmark-tabs.ts': 'drives a browser; tab-fixture-server.mjs, its child process, boots the runners',
  'packages/web/scripts/benchmark-task-lists.ts': 'drives a browser; tab-fixture-server.mjs, its child process, boots the runners',
};


describe('runner registry boot in process entries', async () => {
  const reaching = (await bootedEntries()).filter(booted => booted.closure.has(RUNNERS));

  it.each(reaching.filter(({ entry }) => !(entry.path in NEVER_READ)).map(booted => ({ path: booted.entry.path, booted })))(
    '$path loads the bundled runners, then seals them, at startup', ({ booted }) => {
      expect(sharedBoot(booted) !== undefined || loadsThenSeals(booted),
        'loads plugin/loader and core/runner-registry through import(), then awaits loadBundledRunners() before sealRunners(); or boots through await bootRuntime(), the CLI or prepareBenchmarkRuntime()').toBe(true);
    });

  it('keeps an exemption only for an entry that still reaches the registry without a boot', () => {
    const exempt = reaching.filter(({ entry }) => entry.path in NEVER_READ);
    expect(exempt.map(({ entry }) => entry.path).sort()).toEqual(Object.keys(NEVER_READ).sort());
    expect(exempt.filter(booted => sharedBoot(booted) !== undefined || loadsThenSeals(booted)).map(({ entry }) => entry.path)).toEqual([]);
  });

  it('boots the benchmarks through prepareBenchmarkRuntime(), which loads the runners before it seals them', () => {
    const entry = processEntries(repoRoot).find(({ path }) => path === BENCHMARK_RUNTIME)!;
    const calls = startupCalls(readFileSync(join(repoRoot, entry.path), 'utf8'), ['prepareBenchmarkRuntime']);
    expect(sharedBoot({ entry, closure: new Set(), calls }) === 'boot' || loadsThenSeals({ entry, calls })).toBe(true);
  });
});
