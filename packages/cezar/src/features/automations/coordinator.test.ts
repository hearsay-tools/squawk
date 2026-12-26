import { markFreshProject } from '../../project-migration/fresh.ts';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { AutomationStore } from './store.ts';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutomationCoordinator } from './coordinator.ts';

const dirs: string[] = [];
async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cezar-coordinator-'));
  dirs.push(root);
  return root;
}
afterEach(async () => Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))));

describe('AutomationCoordinator', () => {
  it('discovers only projects carrying the optional definitions file', async () => {
    const first = await project();
    const second = await project();
    await mkdir(join(first, '.ai/squawk'), { recursive: true });
    await writeFile(join(first, '.ai/squawk/automations.json'), '{"version":1,"automations":[]}');
    const coordinator = new AutomationCoordinator({
      listProjects: async () => [
        { id: 'first', root: first, status: 'ok' },
        { id: 'second', root: second, status: 'ok' },
      ],
    });
    await coordinator.refresh();
    expect(coordinator.ids()).toEqual(['first']);
    await expect(import('node:fs/promises').then(({ stat }) => stat(join(second, '.ai')))).rejects.toThrow();
  });

  it('hasProjects counts a registered project without a definitions file and not a missing one', async () => {
    const root = await project();
    let status: 'ok' | 'missing' = 'ok';
    const coordinator = new AutomationCoordinator({ listProjects: async () => [{ id: 'one', root, status }] });
    expect(coordinator.hasProjects()).toBe(false);
    await coordinator.refresh();
    expect(coordinator.ids()).toEqual([]);
    expect(coordinator.hasProjects()).toBe(true);
    status = 'missing';
    await coordinator.refresh();
    expect(coordinator.hasProjects()).toBe(false);
  });

  it('hasSeenProject stays true after a later refresh lists no project', async () => {
    const root = await project();
    let projects: { id: string; root: string; status: 'ok' }[] = [];
    const coordinator = new AutomationCoordinator({ listProjects: async () => projects });
    await coordinator.refresh();
    expect(coordinator.hasSeenProject()).toBe(false);
    projects = [{ id: 'one', root, status: 'ok' }];
    await coordinator.refresh();
    expect(coordinator.hasSeenProject()).toBe(true);
    projects = [];
    await coordinator.refresh();
    expect(coordinator.hasProjects()).toBe(true);
    projects = [{ id: 'one', root, status: 'missing' as never }];
    await coordinator.refresh();
    expect(coordinator.hasProjects()).toBe(false);
    expect(coordinator.hasSeenProject()).toBe(true);
  });

  it('does not rebaseline a project when its registered root changes', async () => {
    const first = await project();
    const moved = await project();
    for (const root of [first, moved]) {
      await mkdir(join(root, '.ai/squawk'), { recursive: true });
      await writeFile(join(root, '.ai/squawk/automations.json'), '{"version":1,"automations":[]}');
    }
    let projects = [{ id: 'one', root: first, status: 'ok' as const }];
    const prepare = vi.fn(async (_id: string, _root: string, _store: AutomationStore, _firstDiscovery?: boolean) => undefined);
    const coordinator = new AutomationCoordinator({ listProjects: async () => projects, prepare });

    await coordinator.refresh();
    projects = [{ id: 'one', root: moved, status: 'ok' as const }];
    await coordinator.refresh();

    expect(prepare.mock.calls.map(([, , , firstDiscovery]) => firstDiscovery)).toEqual([true, false]);
  });

  it('drops removed and gone projects without failing other handles', async () => {
    const root = await project();
    await mkdir(join(root, '.ai/squawk'), { recursive: true });
    await writeFile(join(root, '.ai/squawk/automations.json'), '{"version":1,"automations":[]}');
    let status: 'ok' | 'missing' = 'ok';
    const coordinator = new AutomationCoordinator({
      listProjects: async () => [{ id: 'one', root, status }],
    });
    await coordinator.refresh();
    expect(coordinator.ids()).toEqual(['one']);
    status = 'missing';
    await coordinator.refresh();
    expect(coordinator.ids()).toEqual([]);
  });

  it('degrades registry and corrupt definition failures to warnings', async () => {
    const warn = vi.fn();
    const coordinator = new AutomationCoordinator({ listProjects: async () => { throw new Error('offline'); }, warn });
    await expect(coordinator.refresh()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('offline'));
  });
});

it('drops moved handles even if the new root is busy and admits a dead owner alongside a foreign project', async () => {
  const original = await project();
  const second = await project();
  for (const root of [original, second]) {
    const dir = join(root, '.ai/squawk');
    await mkdir(dir, { recursive: true });
    AutomationStore.open(dir).create({ name: 'Daily', enabled: true, kind: 'schedule', schedule: { type: 'daily', hour: 4 }, task: { prompt: 'Check' } }, 'daily');
  }
  const lock = join(second, '.ai/squawk/cockpit.lock');
  await writeFile(lock, JSON.stringify({ pid: process.ppid, token: randomUUID() }));
  const projects = [{ id: 'moved', root: original, status: 'ok' as const }, { id: 'busy', root: second, status: 'ok' as const }];
  const coordinator = new AutomationCoordinator({ listProjects: async () => projects });
  await coordinator.refresh();
  expect(coordinator.enabledProjectIds()).toEqual(['moved']);
  const old = coordinator.store('moved');
  projects.pop();
  projects[0]!.root = second;
  await coordinator.refresh();
  expect(coordinator.enabledProjectIds()).toEqual([]);
  expect(coordinator.hasProjects()).toBe(true);
  const child = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 });
  expect(child.status).toBe(0);
  await writeFile(lock, JSON.stringify({ pid: child.pid, token: randomUUID() }));
  await coordinator.refresh();
  expect(coordinator.enabledProjectIds()).toEqual(['moved']);
  expect(coordinator.store('moved')).not.toBe(old);
  expect(coordinator.store('moved')?.dataDir).toBe(join(second, '.ai/squawk'));
});

it('honours the live owner of the fallback directory', async () => {
  const root = await project();
  await mkdir(join(root, '.git'));
  markFreshProject(root);
  const dir = join(root, '.ai/squawk');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'automations.json'), '{"version":1,"automations":[]}');
  const fallback = join(root, '.ai/cezar');
  await mkdir(fallback, { recursive: true });
  const lock = join(fallback, 'cockpit.lock');
  await writeFile(lock, JSON.stringify({ pid: process.ppid, token: randomUUID() }));
  const coordinator = new AutomationCoordinator({ listProjects: async () => [{ id: 'one', root, status: 'ok' }] });
  await coordinator.refresh();
  expect(coordinator.ids()).toEqual([]);
  await rm(lock);
  await coordinator.refresh();
  expect(coordinator.ids()).toEqual(['one']);
});
