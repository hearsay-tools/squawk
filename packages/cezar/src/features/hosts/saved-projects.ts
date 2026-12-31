/**
 * The last project list read from each saved host (`<state>/host-projects.json`), so a host that is
 * offline when the cockpit starts still names its projects (hearsay-tools/squawk#5912).
 *
 * The file is a copy the next read of a connected host replaces, so losing it costs nothing: every
 * failure here means "no saved list", never an error. An entry belongs to one saved host, by `id`
 * and `addedAt`, so a host removed and added again does not get its old list. `registry.ts` writes
 * it, with the lock of `hosts.json` held.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  hostProjectsFileSchema,
  type HostEntry,
  type HostProjectsFile,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import type { ProjectListEntry } from '@hearsay-tools/squawk/plugin/contract/projects';

export const SAVED_HOST_PROJECTS_FILE = 'host-projects.json';

/** What `git` on the host answers about a project, late when it is slow (`detailsPending`). */
const PROJECT_DETAILS = ['branch', 'forge', 'repoUrl', 'repoIdentity'] as const;

/** The home's `<state>` folder, which holds the file. */
interface StateHome {
  readonly state: string;
}

/** One saved host and the project list a live read of it answered. */
export interface HostProjectsRead {
  entry: HostEntry;
  projects: ProjectListEntry[];
}

export function savedHostProjectsPath(home: StateHome): string {
  return join(home.state, SAVED_HOST_PROJECTS_FILE);
}

function readFile(home: StateHome): HostProjectsFile['hosts'] | undefined {
  try {
    return hostProjectsFileSchema.parse(JSON.parse(readFileSync(savedHostProjectsPath(home), 'utf8'))).hosts;
  } catch {
    return undefined;
  }
}

/** The saved project list of each of `hosts` that has one, by host id. */
export function readSavedHostProjects(home: StateHome, hosts: readonly HostEntry[]): Map<string, ProjectListEntry[]> {
  const saved = readFile(home) ?? {};
  return new Map(hosts.flatMap(({ id, addedAt }) => {
    const entry = saved[id];
    return entry?.addedAt === addedAt ? [[id, entry.projects] as const] : [];
  }));
}

/**
 * `projects` as the file keeps them after `saved`. While `git` on the host has not answered, a
 * project keeps its last known details and is not marked pending, as in the host's own list: so
 * they also last through the next pending answer. A saved project that was no repository has none.
 */
export function withSavedDetails(projects: ProjectListEntry[], saved: readonly ProjectListEntry[] = []): ProjectListEntry[] {
  return projects.map((project) => {
    if (!project.detailsPending) return project;
    const last = saved.find(({ id, root }) => id === project.id && root === project.root);
    if (last?.status !== 'ok' || last.detailsPending) return project;
    const { detailsPending: _pending, ...listed } = project;
    const details = PROJECT_DETAILS.flatMap((key) => (last[key] === undefined ? [] : [[key, last[key]] as const]));
    return { ...Object.fromEntries(details), ...listed };
  });
}

/**
 * The file after `reads`, without the lists of hosts not in `hosts`: `null` when no list is left, and
 * `undefined` when the file already says so.
 */
export function nextSavedHostProjects(
  home: StateHome,
  hosts: readonly HostEntry[],
  reads: readonly HostProjectsRead[],
): HostProjectsFile | null | undefined {
  const lists = readSavedHostProjects(home, hosts);
  for (const { entry, projects } of reads) lists.set(entry.id, withSavedDetails(projects, lists.get(entry.id)));
  const next: HostProjectsFile['hosts'] = {};
  for (const { id, addedAt } of hosts) {
    const projects = lists.get(id);
    if (projects) next[id] = { addedAt, projects };
  }
  if (isDeepStrictEqual(readFile(home), next)) return undefined;
  return Object.keys(next).length > 0 ? { hosts: next } : null;
}
