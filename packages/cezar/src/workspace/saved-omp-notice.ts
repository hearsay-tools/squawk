import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parse as parseYaml } from 'yaml';
import { OMP_PLUGIN_PACKAGE, savedOmpNotice } from '@open-mercato/cezar-contract/saved-omp-notice';
import { savedRunnerRegistration } from '../core/runner-registry.ts';
import type { Home } from '../home/home.ts';
import { projectConfigFile, projectPaths } from '../project-paths.ts';
import { readPluginsManifest } from '../plugin/trust-store.ts';
import { guardedJsonSql } from '../runs/guarded-json-sql.ts';
import { loadWorkspaceConfig, type WorkspaceConfig } from './config.ts';

/** The runner that Squawk bundled until ADR 0094. Saved data holds this id. */
const OMP = 'omp';
/** The runner that every version of the OMP plugin registers. */
const OMP_PLUGIN_RUNNER = 'omp-sdk';

/** What the notice says: how many projects use OMP, and the plugin to update when one is installed. */
export interface SavedOmp {
  projects: number;
  updatePlugin?: string | undefined;
}

/** What `read` gives, or undefined for a file that is absent, unreadable or damaged: it proves no use. */
function readable<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function defaultsToOmp(root: string, machineRunner: string | undefined): boolean {
  const config = readable(() => JSON.parse(readFileSync(projectConfigFile(root), 'utf8')) as { defaultRunner?: unknown } | null);
  return (config?.defaultRunner ?? machineRunner) === OMP;
}

function workflowUsesOmp(path: string): boolean {
  const text = readFileSync(path, 'utf8');
  if (!text.includes(OMP)) return false;
  const steps = (parseYaml(text) as { steps?: unknown } | null)?.steps;
  return Array.isArray(steps) && steps.some(step => (step as { runner?: unknown } | null)?.runner === OMP);
}

function hasOmpWorkflow(directory: string): boolean {
  const files = readable(() => readdirSync(join(directory, 'workflows'))) ?? [];
  return files.some(file => /\.ya?ml$/i.test(file) && readable(() => workflowUsesOmp(join(directory, 'workflows', file))) === true);
}

/** A task that is not archived and that ran, or waits to run, on OMP, in all of its steps or in one. */
function hasOmpTask(directory: string): boolean {
  const path = join(directory, 'runs.db');
  if (!existsSync(path)) return false;
  return readable(() => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      // `archived` has an index, so the payloads of archived tasks are not read. `instr` leaves out the
      // records that cannot name OMP, so only the others are parsed step by step.
      const used = guardedJsonSql(`:omp IN (json_extract(summary, '$.runner'), json_extract(summary, '$.removedRunner'))
        OR EXISTS (SELECT 1 FROM (SELECT type, value FROM json_each(data, '$.steps') UNION ALL SELECT type, value FROM json_each(data, '$.workflowDef.steps'))
          WHERE CASE WHEN type = 'object' THEN :omp IN (json_extract(value, '$.backend'), json_extract(value, '$.removedBackend'), json_extract(value, '$.runner')) END)`, 0, ['summary', 'data']);
      return db.prepare(`SELECT 1 FROM runs WHERE archived = 0 AND instr(data, :quoted) AND ${used} LIMIT 1`).get({ omp: OMP, quoted: `"${OMP}"` }) !== undefined;
    } finally {
      db.close();
    }
  }) ?? false;
}

function usesOmp(root: string, machineRunner: string | undefined): boolean {
  return defaultsToOmp(root, machineRunner) || projectPaths(root).reads.some(directory => hasOmpWorkflow(directory) || hasOmpTask(directory));
}

/**
 * The notice is not due while a runner has the id `omp`, or while the OMP plugin is installed and did
 * not load, because a skipped plugin has its own message. An OMP plugin that loaded without `omp` is
 * too old, and its id is the answer.
 */
function pluginState(home: Pick<Home, 'pluginsManifest'>): { due: boolean; updatePlugin?: string } {
  // Undefined means that this process has not registered its runners yet: it cannot know.
  if (savedRunnerRegistration(OMP) !== false) return { due: false };
  const read = readPluginsManifest(home);
  if (read.kind !== 'ok') return { due: read.kind !== 'corrupt' };
  const installed = Object.values(read.manifest.plugins).find(({ packageName }) => packageName === OMP_PLUGIN_PACKAGE);
  if (!installed) return { due: true };
  return savedRunnerRegistration(OMP_PLUGIN_RUNNER) ? { due: true, updatePlugin: installed.id } : { due: false };
}

/**
 * A reader of the notice for one process. It looks at each project once: the files and the database
 * of a project are too much to read for each health answer, and the plugin needs a restart anyway.
 */
export function createSavedOmpReader(home: Pick<Home, 'pluginsManifest'>): (config: Pick<WorkspaceConfig, 'projects' | 'agentDefaults'>) => SavedOmp | undefined {
  const seen = new Map<string, boolean>();
  return ({ projects, agentDefaults }) => {
    const { due, updatePlugin } = pluginState(home);
    if (!due) return undefined;
    const count = projects.filter(({ root }) => {
      const known = seen.get(root) ?? usesOmp(root, agentDefaults.runner);
      seen.set(root, known);
      return known;
    }).length;
    return count === 0 ? undefined : { projects: count, ...(updatePlugin === undefined ? {} : { updatePlugin }) };
  };
}

/** The notice for a terminal, or undefined when none is due. Reads only. */
export async function terminalOmpNotice(home: Pick<Home, 'pluginsManifest' | 'workspaceConfig'>): Promise<string | undefined> {
  const saved = createSavedOmpReader(home)(await loadWorkspaceConfig(home.workspaceConfig));
  return saved && savedOmpNotice(saved.projects, saved.updatePlugin);
}
