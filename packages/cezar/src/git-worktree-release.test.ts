import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemovalTarget } from './runs/removal-slots.ts';
import { sealTestRunSlots } from './runs/removal-slots.testkit.ts';

const order: string[] = [];
/** Whether the fake removal declines (a dirty tree under `onlyClean`, a protected path). */
let declines = false;
/** Whether git fails after the release ran. */
let fails = false;

vi.mock('./workspaces/workspace-removal.ts', () => ({
  removeOwnedWorkspace: vi.fn(async (repoRoot: string, value: { ownerRunId: string; path: string }, _assert?: unknown, beforeRemove?: () => Promise<void>) => {
    if (declines) return { workerId: value.ownerRunId, state: 'incomplete', remaining: ['worktree', 'branch'] };
    await beforeRemove?.();
    if (fails) throw new Error('git refused');
    order.push(`remove owned ${JSON.stringify([repoRoot, value.path])}`);
    return { workerId: value.ownerRunId, state: 'complete', remaining: [] };
  }),
}));

vi.mock('./git-worktree.ts', () => ({
  removeWorktree: vi.fn(async (repoRoot: string, path: string, branch?: string, opts?: { onlyClean?: boolean; beforeRemove?: () => Promise<void> }) => {
    if (declines) return;
    await opts?.beforeRemove?.();
    if (fails) throw new Error('git refused');
    order.push(`remove ${JSON.stringify([repoRoot, path, branch ?? null, opts?.onlyClean ?? null])}`);
  }),
}));

const { releaseThenRemoveWorktree } = await import('./git-worktree-release.ts');
const { releaseThenRemoveOwnedWorkspace } = await import('./workspaces/owned-workspace-release.ts');

/** The body of the one registered removal release; each test sets it. */
let release: (target: RemovalTarget) => Promise<void | (() => void)> = async () => undefined;
sealTestRunSlots({ releases: [{ name: 'probe', beforeRemove: target => release(target) }] });

/**
 * Worktree removal runs every registered removal release first (#781, spec
 * 2026-10-02-live-preview-v1 "Exit triggers"; Preview registers one): a dev server must not keep
 * running from a directory that is gone, so every removal goes through one helper, and a scan keeps
 * it that way. The release waits for the removal to go ahead: a declined removal keeps the
 * directory, so it keeps the feature's processes too.
 */
describe('releaseThenRemoveWorktree', () => {
  beforeEach(() => {
    order.length = 0;
    declines = false;
    fails = false;
    release = async ({ runId }) => { order.push(`release ${runId}`); };
  });

  it('runs the removal releases before removing the worktree', async () => {
    await releaseThenRemoveWorktree('run-1', '/repo', '/repo/.ai/squawk/worktrees/run-1', 'cez/run-1', { onlyClean: true });
    expect(order).toEqual(['release run-1', `remove ${JSON.stringify(['/repo', '/repo/.ai/squawk/worktrees/run-1', 'cez/run-1', true])}`]);
  });

  it('releases nothing when the removal declines', async () => {
    declines = true;
    await releaseThenRemoveWorktree('run-1', '/repo', '/wt', undefined, { onlyClean: true });
    expect(order).toEqual([]);
  });

  it('still removes the worktree when a release fails', async () => {
    release = async () => { throw new Error('boom'); };
    await releaseThenRemoveWorktree('run-2', '/repo', '/wt2');
    expect(order).toEqual([`remove ${JSON.stringify(['/repo', '/wt2', null, null])}`]);
  });

  it('passes the verified checkout and ends each release after git removed it, or failed to', async () => {
    const targets: RemovalTarget[] = [];
    release = async target => {
      targets.push(target);
      order.push('release');
      return () => { order.push('end'); };
    };
    await releaseThenRemoveWorktree('run-3', '/repo', '/wt3');
    expect(targets).toEqual([{ runId: 'run-3', worktreePath: '/wt3' }]);
    expect(order).toEqual(['release', `remove ${JSON.stringify(['/repo', '/wt3', null, null])}`, 'end']);
    order.length = 0;
    fails = true;
    await expect(releaseThenRemoveWorktree('run-3', '/repo', '/wt3')).rejects.toThrow('git refused');
    expect(order).toEqual(['release', 'end']);
  });
});

describe('releaseThenRemoveOwnedWorkspace (#781 final review: a destroyed worker)', () => {
  beforeEach(() => {
    order.length = 0;
    declines = false;
    fails = false;
    release = async ({ runId }) => { order.push(`release ${runId}`); };
  });
  const workspace = { ownerRunId: 'worker-1', path: '/repo/.ai/squawk/worktrees/worker-1' } as Parameters<typeof releaseThenRemoveOwnedWorkspace>[1];

  it("releases the worker's processes before git removes its checkout", async () => {
    expect(await releaseThenRemoveOwnedWorkspace('/repo', workspace)).toMatchObject({ state: 'complete' });
    expect(order).toEqual(['release worker-1', `remove owned ${JSON.stringify(['/repo', workspace.path])}`]);
  });

  it('releases nothing when the cleanup declines, and a failed release never blocks the removal', async () => {
    declines = true;
    await releaseThenRemoveOwnedWorkspace('/repo', workspace);
    expect(order).toEqual([]);
    declines = false;
    release = async () => { throw new Error('boom'); };
    await releaseThenRemoveOwnedWorkspace('/repo', workspace);
    expect(order).toEqual([`remove owned ${JSON.stringify(['/repo', workspace.path])}`]);
  });

  it("fences the worker's own checkout and ends the fence after the removal, failed or not", async () => {
    release = async target => {
      order.push(`release ${target.runId} ${target.worktreePath}`);
      return () => { order.push('end'); };
    };
    await releaseThenRemoveOwnedWorkspace('/repo', workspace);
    expect(order).toEqual([`release worker-1 ${workspace.path}`, `remove owned ${JSON.stringify(['/repo', workspace.path])}`, 'end']);
    order.length = 0;
    fails = true;
    await expect(releaseThenRemoveOwnedWorkspace('/repo', workspace)).rejects.toThrow('git refused');
    expect(order).toEqual([`release worker-1 ${workspace.path}`, 'end']);
  });
});

describe('removeWorktree call sites', () => {
  const SRC = import.meta.dirname;
  const ALLOWED = new Set(['git-worktree.ts', 'git-worktree-release.ts', join('workspaces', 'owned-workspace-release.ts')]);
  /** Where git removes a worktree itself: the two removals the helpers wrap. */
  const RAW_REMOVAL = new Set(['git-worktree.ts', join('workspaces', 'workspace-removal.ts')]);

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === '__fixtures__' ? [] : sources(path);
      return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
    });
  }

  it('no source outside the helper calls removeWorktree directly', () => {
    const offenders = sources(SRC)
      .filter(path => !ALLOWED.has(relative(SRC, path)))
      .filter(path => /\bremoveWorktree\(/.test(readFileSync(path, 'utf8')))
      .map(path => relative(SRC, path));
    expect(offenders).toEqual([]);
  });

  it('no source outside the helper calls removeOwnedWorkspace directly', () => {
    const offenders = sources(SRC)
      .filter(path => !ALLOWED.has(relative(SRC, path)) && !RAW_REMOVAL.has(relative(SRC, path)))
      .filter(path => /\bremoveOwnedWorkspace\(/.test(readFileSync(path, 'utf8')))
      .map(path => relative(SRC, path));
    expect(offenders).toEqual([]);
  });

  it("no source outside the two wrapped removals runs git's worktree remove", () => {
    const offenders = sources(SRC)
      .filter(path => !RAW_REMOVAL.has(relative(SRC, path)))
      .filter(path => /\[\s*'worktree'\s*,\s*'remove'/.test(readFileSync(path, 'utf8')))
      .map(path => relative(SRC, path));
    expect(offenders).toEqual([]);
  });
});
