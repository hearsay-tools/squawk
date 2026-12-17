import { z } from 'zod';
import { taskResultIdSchema } from '@open-mercato/cezar-contract/task-result';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fallbackProjectWriteError, isFallbackProjectPath } from '../project-paths.ts';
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

export function fallbackRunDeleteError(dataDir: string, hasFallback: boolean, worktree?: string): string | undefined {
  const source = hasFallback ? join(dirname(dataDir), 'cezar') :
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
