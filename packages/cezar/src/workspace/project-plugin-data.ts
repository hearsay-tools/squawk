import type { ServerProjectStoreHandle } from '../core/server-hook-registry.ts';
import { CORE_PROJECT_KEYS, loadWorkspaceConfig, mergeWriteWorkspaceConfig, type WorkspaceProject } from './config.ts';
import { registryEntryFinder } from './registry-entry.ts';

/** The saved values of the named keys, as the file holds them: check them before use. A key that is not saved is absent. */
export type ProjectPluginValues<K extends string> = { [P in K]?: unknown };

export interface ProjectPluginEntry<K extends string> {
  /** The registry id of the project, also when the handle holds the alias `default`. */
  readonly projectId: string;
  readonly values: ProjectPluginValues<K>;
}

export interface ProjectPluginData<K extends string> {
  /** The saved values, or undefined when the project is not registered. */
  read(): Promise<ProjectPluginEntry<K> | undefined>;
  /**
   * Change the values in one write of the file. `change` gets the current values and returns the
   * full new set: **a named key that is absent from the result, or undefined, is deleted**. Return
   * undefined to write nothing. `change` runs under the home config lock, so it must be synchronous.
   * An error it throws rejects the call, and nothing is written.
   *
   * Answers what it saved, or undefined when it wrote nothing: `change` returned undefined, or the
   * project is not registered, in which case `change` does not run.
   */
  update(change: (values: ProjectPluginValues<K>) => ProjectPluginValues<K> | undefined): Promise<ProjectPluginEntry<K> | undefined>;
}

/** Ends the write transaction before anything is written. */
class NothingToWrite extends Error {}

function checkKeys(keys: readonly string[]): void {
  if (keys.length === 0) throw new Error('Project plugin data needs at least one key.');
  for (const key of keys) {
    if (typeof key !== 'string' || key.length === 0 || key === '__proto__') throw new Error(`Invalid project key ${JSON.stringify(key)}.`);
    if (CORE_PROJECT_KEYS.has(key)) throw new Error(`Project key '${key}' belongs to Squawk; a plugin cannot use it.`);
  }
}

function pick<K extends string>(entry: WorkspaceProject, keys: readonly K[]): ProjectPluginEntry<K> {
  const saved = keys.filter(key => Object.hasOwn(entry, key) && entry[key] !== undefined);
  return { projectId: entry.id, values: Object.fromEntries(saved.map(key => [key, entry[key]])) as ProjectPluginValues<K> };
}

function replace(entry: WorkspaceProject, keys: readonly string[], next: Readonly<Record<string, unknown>>): void {
  if (typeof next !== 'object' || next === null) throw new Error('The change of project plugin data must return the new values or undefined.');
  if (typeof next.then === 'function') throw new Error('The change of project plugin data must be synchronous: it runs under the home config lock.');
  const foreign = Object.keys(next).find(key => !keys.includes(key));
  if (foreign !== undefined) throw new Error(`The change of project plugin data returned the key '${foreign}', which the caller did not name.`);
  for (const key of keys) {
    if (Object.hasOwn(next, key) && next[key] !== undefined) entry[key] = next[key];
    else delete entry[key];
  }
}

/**
 * Your plugin's own keys of a saved project, beside Squawk's keys in the user's workspace config.
 * Name every key that belongs together in one call, also an old key that a write replaces. A key
 * that Squawk's own project schema defines throws. No route of Squawk sends these values to a
 * browser, so a value may hold a token; a route of your own decides what it sends.
 */
export function projectPluginData<const K extends string>(
  project: Pick<ServerProjectStoreHandle, 'id' | 'root' | 'home'>,
  namedKeys: readonly K[],
): ProjectPluginData<K> {
  const keys = [...namedKeys]; // The caller can change its own array after the check.
  checkKeys(keys);
  const { id, root, home } = project;
  return {
    async read() {
      const find = await registryEntryFinder(id, root);
      const entry = find((await loadWorkspaceConfig(home.workspaceConfig)).projects);
      return entry && pick(entry, keys);
    },
    async update(change) {
      const find = await registryEntryFinder(id, root);
      let saved: ProjectPluginEntry<K> | undefined;
      try {
        await mergeWriteWorkspaceConfig(config => {
          const entry = find(config.projects);
          const next = entry && change(pick(entry, keys).values);
          if (!entry || next === undefined) throw new NothingToWrite();
          replace(entry, keys, next);
          saved = pick(entry, keys);
        }, home);
      } catch (error) {
        if (error instanceof NothingToWrite) return undefined;
        throw error;
      }
      return saved;
    },
  };
}
