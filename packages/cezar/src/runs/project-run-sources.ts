import { z } from 'zod';
import { taskResultIdSchema } from '@open-mercato/cezar-contract/task-result';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { dataReadDirs, fallbackProjectWriteError, isFallbackProjectPath } from '../project-paths.ts';
import { RunDatabase, type RunWriteFence } from './run-database.ts';

const warned = new Set<string>();
export function warnFallbackRunSource(path: string, error: unknown): void {
  if (warned.has(path)) return;
  warned.add(path);
  console.warn(`[hsq] Cannot read fallback runs from ${path}; fallback runs are unavailable: ${error instanceof Error ? error.message : String(error)}`);
}

/** Copy the family of `id` in with the explicit adoption intent. Returns its member IDs, or none.
 *  The empty fence names the adopter, so a live legacy claim of another process refuses it. */
export function copyFallbackFamily(db: RunDatabase | null, id: string, owner?: RunWriteFence['owner']): string[] {
  const family = db?.familyOf(id);
  if (!db || family === undefined || !db.familyHasFallback(family)) return [];
  db.transaction({ upserts: [], deletes: [], adoptFallback: [family], ...(owner ? { fence: { owner, claims: new Map(), rows: new Map() } } : {}) });
  return [family, ...db.listIdsByParent(family)];
}

/** Adopted snapshots keep their bytes, so they name their `.ai/squawk/` path. Accept only that exact
 *  old path, then answer with the path being read. False for any other recorded path. */
export function bindWorkerResultPath(diff: { state: string; path?: string }, dataDir: string, hasFallback: boolean, parentId: string, path: string): boolean {
  if (diff.state !== 'available' || diff.path === path) return true;
  const fallback = dataReadDirs(dataDir)[1];
  if (!fallback || !hasFallback || diff.path !== join(fallback, 'runs', `${parentId}-worker-results`, basename(path))) return false;
  diff.path = path;
  return true;
}

/** Same fallback path rebinding for task-owned snapshots under `runs/<runId>-results/`. */
export function bindTaskResultPath(diff: { state: string; path?: string | undefined }, dataDir: string, hasFallback: boolean, runId: string, path: string): boolean {
  if (diff.state !== 'available' || diff.path === undefined || diff.path === path) return true;
  const fallback = dataReadDirs(dataDir)[1];
  if (!fallback || !hasFallback || diff.path !== join(fallback, 'runs', `${runId}-results`, basename(path))) return false;
  diff.path = path;
  return true;
}

export function fallbackRunDeleteError(dataDir: string, hasFallback: boolean, worktree?: string): string | undefined {
  const source = hasFallback ? dataReadDirs(dataDir)[1] :
    worktree && isFallbackProjectPath(dirname(dirname(dataDir)), worktree) ? worktree : undefined;
  return source ? fallbackProjectWriteError(source) : undefined;
}

export function workerResultsDirectory(dataDir: string, parentId: string, write: boolean): string {
  z.uuid().parse(parentId);
  const dir = join(dataDir, 'runs', `${parentId}-worker-results`);
  if (write) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== resolve(dir) || !lstatSync(dir).isDirectory()) throw new Error('worker result storage redirected');
  return dir;
}

export function taskResultsDirectory(dataDir: string, runId: string, write: boolean): string {
  taskResultIdSchema.parse(runId);
  const dir = join(dataDir, 'runs', `${runId}-results`);
  if (write) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== resolve(dir) || !lstatSync(dir).isDirectory()) throw new Error('task result storage redirected');
  return dir;
}
