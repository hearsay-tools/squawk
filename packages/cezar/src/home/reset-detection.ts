import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { listBackups } from '../workspace/backups.ts';
import type { Home } from './home.ts';
import { digest, type OutsideWrite, type VersionLog } from './version-log.ts';

import { registryCount, removedLastProject } from './registry-content.ts';

export function flagResetOnWrite(log: VersionLog, previous: Buffer | null, next: Buffer | null): void {
  if (previous && (registryCount(log.relativePath, previous) ?? 0) > 0 && registryCount(log.relativePath, next) === 0) {
    log.flagReset(previous, next, true);
  }
}

/** Called on recovery demand, never on a normal hot registry read. */
export function flagResetFromBackup(log: VersionLog, bytes: Buffer | null, home: Home | string = log.root): void {
  if (log.relativePath !== 'config.json' || registryCount(log.relativePath, bytes) !== 0 || log.reset() || log.accepted(bytes)) return;
  // The snapshot loader's recovery contract is separate; listing alone treats .bak as newest.
  const newest = listBackups('config.json', home)[0];
  if (!newest) return;
  const previous = readFileSync(newest.path);
  if ((registryCount(basename(log.relativePath), previous) ?? 0) > 0) log.flagReset(previous, bytes);
}

/** Rotations advance monotonically even when the clock moves back. Prefer the pinned
 * pre-removal version to wall time. Daily pruning may have dropped that version. */
function afterRemoval(home: Home | string, reset: OutsideWrite): Buffer[] {
  const history = listBackups('config.json', home).filter(entry => !entry.path.endsWith('.bak')).reverse();
  const snapshots = history.map(entry => readFileSync(entry.path));
  const anchor = snapshots.findIndex(bytes => digest(bytes) === reset.restoreHash);
  if (anchor !== -1) return snapshots.slice(anchor + 1);
  return snapshots.filter((_, index) => history[index]!.time >= reset.detectedAt);
}

/** Old writers kept the first RESET even across later additions and losses. */
function laterLoss(home: Home | string, reset: OutsideWrite, current: Buffer | null): Buffer | undefined {
  let previous: Buffer | undefined;
  for (const next of [...afterRemoval(home, reset), current]) {
    if (previous && next && registryCount('config.json', next) === 0 && !removedLastProject(previous, next, 'rotations')) return previous;
    previous = next && (registryCount('config.json', next) ?? 0) > 0 ? next : undefined;
  }
}

export function reconcileRemoval(log: VersionLog, bytes: Buffer | null, home: Home | string): void {
  if (log.relativePath !== 'config.json') return;
  const reset = log.reset();
  if (!reset || !log.isProjectRemoval(reset)) return;
  let lost: Buffer | undefined;
  try { lost = laterLoss(home, reset, bytes); }
  catch { return; } // Leave the warning intact when history cannot be checked.
  log.resolveRemoval(bytes, lost);
}
