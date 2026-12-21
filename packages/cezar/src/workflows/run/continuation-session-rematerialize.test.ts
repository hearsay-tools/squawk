// real-clock: tests drive real git worktrees and RunManager dry-run continuations without calendar math.
import '../../built-in-run-slots.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import '../../runners/claude/claude-runner.testkit.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Home } from '../../home/home.ts';
import { useTestHome } from '../../home/test-home.testkit.ts';
import { projectPaths } from '../../project-paths.ts';
import { reclaimWorktree } from '../../runs/retention.ts';
import { RunStore, type RunRecord } from '../../runs/store.ts';
import { setHostScope } from '../../task-scope/task-scopes.ts';
import { verifyOwnedWorkspace } from '../../workspaces/workspace.ts';
import { readReceipt, receiptLocation } from '../../workspaces/workspace-record.ts';
import { createFixtureManager, drainFixtureManagers } from '../fixture-claude.testkit.ts';
import { waitForProduct } from '../fixture-manager.testkit.ts';
import type { WorkflowDef } from '../types.ts';

sealTestRunners();

const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];
const TERMINAL_STATUSES = ['done', 'failed', 'cancelled'] as const;
const WORKFLOW: WorkflowDef = {
  name: 'plain-continue-rematerialize',
  source: 'built-in',
  steps: [{ id: 'task', name: 'Task', prompt: '{{task}}' }],
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function branchExists(root: string, branch: string): boolean {
  try {
    execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root });
    return true;
  } catch {
    return false;
  }
}

async function waitUntilSettled(
  manager: ReturnType<typeof createFixtureManager>,
  store: RunStore,
  id: string,
  minSteps: number,
): Promise<RunRecord> {
  let latest: RunRecord | undefined;
  // bound: dry-run sessions settle via store lifecycle + fixtureWork; timeout only guards a hang.
  await waitForProduct(manager, store, () => {
    const candidate = store.getRun(id);
    if (!candidate || manager.isActive(id) || candidate.steps.length < minSteps) return false;
    if (!TERMINAL_STATUSES.includes(candidate.status as typeof TERMINAL_STATUSES[number])) return false;
    latest = candidate;
    return true;
  });
  return latest!;
}

describe('ContinuationSession rematerialize after merged-branch sweep (hearsay-tools/squawk#5011)', { timeout: 60_000 }, () => {
  let root: string;
  let homeDir: string;
  let home: Home;
  let store: RunStore;
  const savedDryRun = process.env.HSQ_DRY_RUN;
  const savedReviewGate = process.env.HSQ_REVIEW_GATE;
  const savedAutoname = process.env.HSQ_AUTONAME;
  const savedHome = process.env.HSQ_HOME;

  beforeEach(() => {
    setHostScope({ backend: 'groups', reason: 'continuation-rematerialize-test' });
    process.env.HSQ_DRY_RUN = '1';
    process.env.HSQ_REVIEW_GATE = '0';
    process.env.HSQ_AUTONAME = '0';
    homeDir = mkdtempSync(join(tmpdir(), 'cez-cont-remat-home-'));
    home = Home.sandbox(homeDir);
    useTestHome(home);
    root = mkdtempSync(join(tmpdir(), 'cez-cont-remat-repo-'));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'gc.auto', '0');
    git(root, 'config', 'maintenance.auto', 'false');
    writeFileSync(join(root, 'base.txt'), 'base\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    mkdirSync(projectPaths(root).write, { recursive: true });
    store = RunStore.open(projectPaths(root).write, { keepLive: true });
  });

  afterEach(async () => {
    await drainFixtureManagers(root);
    store.close();
    setHostScope(undefined);
    for (const [key, value] of [
      ['HSQ_DRY_RUN', savedDryRun],
      ['HSQ_REVIEW_GATE', savedReviewGate],
      ['HSQ_AUTONAME', savedAutoname],
      ['HSQ_HOME', savedHome],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  it('recreates cez/<id8> at the current base with a fresh receipt when Continue runs after reclaim and branch sweep', async () => {
    const manager = createFixtureManager(store, root);
    const started = manager.startRun(WORKFLOW, { task: 'mock:cezar-done initial work' });
    const first = await waitUntilSettled(manager, store, started.id, 1);
    expect(first.status).toBe('done');
    const owned = await verifyOwnedWorkspace(root, first);
    const loc = await receiptLocation(root, owned);

    // 1. Retention reclaims the worktree directory and stamps reclaimedAt.
    expect(await reclaimWorktree(root, store, store.getRun(first.id)!, { home })).toEqual(expect.any(String));
    expect(existsSync(owned.path)).toBe(false);
    expect(branchExists(root, owned.branch)).toBe(true);
    const reclaimedReceipt = (await readReceipt(loc))!;
    expect(reclaimedReceipt.reclaimedAt).toEqual(expect.any(String));

    // 2. Main advances (merged PR) and the merged-branch sweep deletes cez/<id8>.
    writeFileSync(join(root, 'merged-pr.txt'), 'merged work\n');
    git(root, 'add', 'merged-pr.txt');
    git(root, 'commit', '-q', '-m', 'merge pr');
    const mergedSha = git(root, 'rev-parse', 'main');
    git(root, 'branch', '-D', owned.branch);
    expect(branchExists(root, owned.branch)).toBe(false);

    // 3. Continue recreates cez/<id8> at main with a fresh receipt and succeeds.
    expect(manager.continueRun(first.id, { text: 'mock:cezar-done follow-up after sweep' })).toMatchObject({ ok: true });
    const continued = await waitUntilSettled(manager, store, first.id, 2);
    expect(continued.status).toBe('done');
    expect(continued.error).toBeUndefined();
    expect(continued.worktreeReclaimedAt).toBeUndefined();
    expect(existsSync(owned.path)).toBe(true);
    expect(git(owned.path, 'symbolic-ref', '--short', 'HEAD')).toBe(owned.branch);
    expect(git(owned.path, 'merge-base', 'main', 'HEAD')).toBe(mergedSha);
    expect(readFileSync(join(owned.path, 'merged-pr.txt'), 'utf8')).toBe('merged work\n');
    expect(continued.workspace).toEqual({
      kind: 'owned',
      resourceId: owned.resourceId,
      path: owned.path,
      branch: owned.branch,
      baselineSha: mergedSha,
    });
    expect(await verifyOwnedWorkspace(root, continued)).toEqual({ ...owned, baselineSha: mergedSha });
    const freshReceipt = (await readReceipt(loc))!;
    expect(freshReceipt.reclaimedAt).toBeUndefined();
    expect(freshReceipt.rematerializing).toBeUndefined();
    expect(freshReceipt.branchIdentity).not.toEqual(reclaimedReceipt.branchIdentity);

    // 4. A second reclaim -> sweep -> Continue cycle works on the fresh receipt too.
    expect(await reclaimWorktree(root, store, store.getRun(first.id)!, { home })).toEqual(expect.any(String));
    writeFileSync(join(root, 'merged-pr-2.txt'), 'second merge\n');
    git(root, 'add', 'merged-pr-2.txt');
    git(root, 'commit', '-q', '-m', 'second merge');
    const secondMergedSha = git(root, 'rev-parse', 'main');
    git(root, 'branch', '-D', owned.branch);

    expect(manager.continueRun(first.id, { text: 'mock:cezar-done second follow-up' })).toMatchObject({ ok: true });
    const continuedTwice = await waitUntilSettled(manager, store, first.id, 3);
    expect(continuedTwice.status).toBe('done');
    expect(git(owned.path, 'merge-base', 'main', 'HEAD')).toBe(secondMergedSha);
    expect(await verifyOwnedWorkspace(root, continuedTwice)).toEqual({ ...owned, baselineSha: secondMergedSha });
  });

  it('reports the real rematerialize failure reason in the run failure line and preserves fail-closed guards', async () => {
    const manager = createFixtureManager(store, root);
    const started = manager.startRun(WORKFLOW, { task: 'mock:cezar-done guard checks' });
    const first = await waitUntilSettled(manager, store, started.id, 1);
    const owned = await verifyOwnedWorkspace(root, first);

    expect(await reclaimWorktree(root, store, store.getRun(first.id)!, { home })).toEqual(expect.any(String));
    git(root, 'branch', '-D', owned.branch);

    // 1. Foreign checkout at workspace.path fails closed with the real rematerialize error, not "marked reclaimed".
    mkdirSync(owned.path, { recursive: true });
    writeFileSync(join(owned.path, 'foreign.txt'), 'do not touch\n');
    expect(manager.continueRun(first.id, { text: 'mock:cezar-done foreign path' })).toMatchObject({ ok: true });
    const foreignFailed = await waitUntilSettled(manager, store, first.id, 2);
    expect(foreignFailed.status).toBe('failed');
    expect(foreignFailed.error).toBe('owned workspace unavailable: Owned workspace path already exists');
    expect(foreignFailed.error).not.toContain('marked reclaimed');
    expect(foreignFailed.steps.at(-1)?.error).toBe('owned workspace unavailable: Owned workspace path already exists');
    expect(store.eventLog.readEvents(first.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'lifecycle', message: 'owned workspace unavailable: Owned workspace path already exists' }),
    ]));
    expect(readFileSync(join(owned.path, 'foreign.txt'), 'utf8')).toBe('do not touch\n');
    expect(branchExists(root, owned.branch)).toBe(false);
    rmSync(owned.path, { recursive: true, force: true });

    // 2. Branch replaced with foreign identity reports "Branch ownership changed", not "marked reclaimed".
    git(root, 'branch', owned.branch, 'main');
    expect(manager.continueRun(first.id, { text: 'mock:cezar-done foreign branch' })).toMatchObject({ ok: true });
    const identityFailed = await waitUntilSettled(manager, store, first.id, 3);
    expect(identityFailed.status).toBe('failed');
    expect(identityFailed.error).toBe('owned workspace unavailable: Branch ownership changed');
    expect(identityFailed.error).not.toContain('marked reclaimed');
    expect(existsSync(owned.path)).toBe(false);
    git(root, 'branch', '-D', owned.branch);

    // 3. Removal in progress fails closed without recreating the branch or directory.
    store.updateRun(first.id, { workspaceRemoval: { mode: 'remove', requestedAt: '2026-12-06T09:15:00.000Z' } });
    expect(manager.continueRun(first.id, { text: 'mock:cezar-done removal in progress' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('remove has begun'),
    });
    expect(existsSync(owned.path)).toBe(false);
    expect(branchExists(root, owned.branch)).toBe(false);
  });
});
