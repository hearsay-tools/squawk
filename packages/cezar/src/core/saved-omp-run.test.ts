// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { readPersistedRuns, seedRuns } from '../runs/run-store.testkit.ts';

// Squawk shipped the `omp` runner until the plugin hearsay-tools/squawk-plugin-omp took its id. Runs that
// it saved stay readable without the plugin, and continue their own session with it.

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'cez-saved-omp-')); });
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

/** The store of a new process: the bundled runners, and the plugin's `omp` runner when installed. */
async function openStore(ompPlugin: boolean) {
  vi.resetModules();
  const registry = await import('./runner-registry.ts');
  const bundled = await import('./bundled-runners.testkit.ts');
  const { RunStore } = await import('../runs/store.ts');
  await bundled.registerBundledRunners();
  if (ompPlugin) registry.registerRunner({ ...(await bundled.bundledRunnerDefinitions())[0]!, id: 'omp' });
  registry.sealRunners();
  return RunStore.open(dataDir);
}

it('a saved omp run opens as a removed-runner run, and gets its runner and session back with the plugin', async () => {
  seedRuns(dataDir, [{
    id: 'omp-run', title: 'work on omp', workflow: 'quick-task', task: 'work', status: RUN_STATUS.done,
    createdAt: '2026-01-01T00:00:00.000Z', tokensUsed: 0, archived: false, runner: 'omp',
    steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, backend: 'omp', sessionId: 'omp-sess' }],
  }]);

  const without = await openStore(false);
  const removed = without.getRun('omp-run');
  expect(removed?.removedRunner).toBe('omp');
  expect(removed?.runner).toBeUndefined();
  expect(removed?.steps[0]?.removedBackend).toBe('omp');
  expect(removed?.steps[0]).not.toHaveProperty('sessionId');
  without.updateRun('omp-run', { titleSummary: 'renamed' });
  without.close();
  expect(readPersistedRuns(dataDir)[0]).toMatchObject({ runner: 'omp', steps: [{ backend: 'omp', sessionId: 'omp-sess' }] });

  const withPlugin = await openStore(true);
  const run = withPlugin.getRun('omp-run');
  expect(run).toMatchObject({ titleSummary: 'renamed', runner: 'omp', steps: [{ backend: 'omp', sessionId: 'omp-sess' }] });
  expect(run?.removedRunner).toBeUndefined();
  withPlugin.close();
});
