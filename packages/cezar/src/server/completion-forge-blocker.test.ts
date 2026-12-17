import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ForgePrMergeStateResult, ForgeProjectClient } from '../core/forge-registry.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { seedRuns } from '../runs/run-store.testkit.ts';
import { CompletionActionCoordinator } from './completion-actions.ts';
import { fakeForge, FAKE_FORGE_REMOTE, openedForge } from './forge-fixture.testkit.ts';

/**
 * Decision 5 of spec 2026-11-28-forge-plugin-seam: Auto-merge PR on a forge without merge methods
 * stays blocked with "forge `<id>` cannot merge pull requests", and the task stays visible.
 */

// real-clock: the creation time is a stored fact; nothing compares it with the clock.
const CREATED_AT = '2026-11-01T00:00:00.000Z';
const URL_7 = 'https://git.example.com/o/r/pulls/7';
const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach(fn => fn()));

function fixture(client: Partial<ForgeProjectClient> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cez-complete-forge-')), dir = join(root, '.ai/squawk');
  const id = randomUUID();
  const record: Partial<RunRecord> = { id, title: 'task', task: 'task', workflow: 'quick-task', steps: [], status: RUN_STATUS.done, tokensUsed: 0,
    createdAt: CREATED_AT, archived: false, archiveWhenDone: true, autoMergePr: true,
    completionAction: { id: randomUUID(), phase: 'pending' }, branch: 'cez/task', worktreePath: join(root, 'worktree'),
    pullRequests: [{ number: 7, url: URL_7, source: 'created' }] };
  seedRuns(dir, [record]);
  const store = RunStore.open(dir, { keepLive: true, maintenance: true });
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const forge = fakeForge({ client });
  const coordinator = new CompletionActionCoordinator({
    projects: async () => [{ id: 'p', root }],
    withStore: async (_project, work) => work(store, () => true),
    forge: async () => openedForge(forge, root, FAKE_FORGE_REMOTE),
    head: async () => 'a'.repeat(40),
  }, 0);
  return { id, store, coordinator };
}

it('blocks Auto-merge PR on a forge without merge methods and keeps the task visible', async () => {
  const f = fixture();

  await f.coordinator.tick();

  expect(f.store.getRun(f.id)).toMatchObject({ archived: false, completionAction: { phase: 'blocked', message: 'forge `fake` cannot merge pull requests' } });
});

it('blocks a draft PR on a forge that can merge but cannot mark a PR ready', async () => {
  const mergeState: ForgePrMergeStateResult = { available: true, mergeState: {
    number: 7, title: 'task', url: URL_7, state: 'open', isDraft: true, headRef: 'cez/task', baseRef: 'main', headSha: 'a'.repeat(40),
    mergeable: 'mergeable', reviewDecision: 'approved', checks: [{ name: 'test', state: 'passing', required: true }],
    methods: ['squash'], defaultMethod: 'squash', eligibility: 'ready', blockers: [], canMerge: true, canOverride: false,
  } };
  const mergePR = vi.fn();
  const f = fixture({ prMergeState: async () => mergeState, mergePR });

  await f.coordinator.tick();

  expect(f.store.getRun(f.id)).toMatchObject({ archived: false, completionAction: { phase: 'blocked', message: 'forge `fake` cannot merge pull requests' } });
  expect(mergePR).not.toHaveBeenCalled();
});
