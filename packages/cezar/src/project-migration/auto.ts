import { productIdentity } from '../home/identity.ts';
import type { Home } from '../home/home.ts';
import { projectPaths } from '../project-paths.ts';
import { assertProjectAdmitted, type CockpitOwnership } from '../server/cockpit-ownership.ts';
import type { ArchiveOnMergeDeps } from '../server/archive-on-merge.ts';
import { markFreshProject } from './fresh.ts';
import { recoverProjectMigration } from './recovery.ts';

/** A journal takes precedence over the layout check. Only the pinned offline binary starts a move. */
export async function prepareProject(root: string, options: {
  ownership?: CockpitOwnership | undefined; homes: readonly Home[]; keep?: boolean;
}): Promise<void> {
  await recoverProjectMigration(root, options);
  assertProjectAdmitted(projectPaths(root).write);
  markFreshProject(root);
}

/** Prepare `projects` one after another; a refused project never stops the others. Once
 *  `stopped` answers true (the cockpit is closing), no further project is prepared. */
export async function prepareProjects<T extends { root: string; status?: string }>(projects: T[], options: {
  ownership?: CockpitOwnership | undefined; homes: readonly Home[]; stopped?: () => boolean;
}): Promise<T[]> {
  for (const project of projects) {
    if (options.stopped?.()) break;
    if (project.status === 'missing') continue;
    await prepareProject(project.root, options).catch((error: unknown) => {
      console.warn(`[${productIdentity().command}] ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return projects;
}

/** The archive and completion ticks: each tick's project list is prepared first, before the
 *  tick's admission check and its maintenance store. */
export function prepareBeforeTicks(options: Parameters<typeof prepareProjects>[1], deps: ArchiveOnMergeDeps): ArchiveOnMergeDeps {
  return { ...deps, projects: async () => { return prepareProjects([...await deps.projects()], options); } };
}

/** Whether a cockpit server is closing: set when its `close` is called and by `stop`, before anything closes. */
export function closingSignal(server: { close: (...args: never[]) => unknown }): { stopped: () => boolean; stop: () => void } {
  let closing = false;
  const close = server.close.bind(server);
  server.close = ((...args: never[]) => { closing = true; return close(...args); }) as typeof server.close;
  return { stopped: () => { return closing; }, stop: () => { closing = true; } };
}
