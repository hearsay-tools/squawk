import { realpath } from 'node:fs/promises';
import type { Home } from '../home/home.ts';
import { loadWorkspaceConfig, type WorkspaceProject } from './config.ts';

/**
 * How to find one project in the registry. `id` may be the reserved `default` alias, which
 * resolves to the registry entry holding `root`. The returned lookup is synchronous, so it can run
 * inside a write transaction.
 */
export async function registryEntryFinder(id: string, root: string): Promise<(projects: readonly WorkspaceProject[]) => WorkspaceProject | undefined> {
  if (id !== 'default') return projects => projects.find(project => project.id === id);
  const real = await realpath(root).catch(() => root);
  return projects => projects.find(project => project.root === real || project.root === root);
}

export async function registryEntry(id: string, root: string, home: Home): Promise<WorkspaceProject | undefined> {
  const find = await registryEntryFinder(id, root);
  return find((await loadWorkspaceConfig(home.workspaceConfig)).projects);
}
