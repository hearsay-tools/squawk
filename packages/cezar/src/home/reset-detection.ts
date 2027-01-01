import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { listBackups, RECENT_ROTATIONS } from '../workspace/backups.ts';
import type { Home } from './home.ts';
import { digest, type OutsideWrite, type VersionLog } from './version-log.ts';

import { recordsRemoval, registryCount, removedLastProject } from './registry-content.ts';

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

/** Older writers kept a removal warning even across later additions and losses.
 * Walk newest first: rotations stay ordered across clock changes, and a restore
 * can repeat identical bytes. Stop at the removal pair, not an earlier copy. */
function laterLoss(home: Home | string, reset: OutsideWrite, current: Buffer | null, removed: Buffer): Buffer | null | undefined {
  const rotations = listBackups('config.json', home).filter(entry => !entry.path.endsWith('.bak'));
  let next = current;
  for (const [index, entry] of rotations.entries()) {
    const daily = index >= RECENT_ROTATIONS;
    // Rotation names advance monotonically even across clock rollback. A daily
    // sample before the removal day can belong to an already accepted loss.
    if (daily && entry.time.slice(0, 10) < reset.detectedAt.slice(0, 10)) break;
    const previous = readFileSync(entry.path);
    if (next && registryCount('config.json', next) === 0 && (registryCount('config.json', previous) ?? 0) > 0) {
      if (!daily && digest(previous) === reset.restoreHash && digest(next) === reset.observedHash) return;
      // Daily samples can contradict a deliberate removal but cannot prove
      // which bytes to restore across a gap. Keep the existing warning and pin.
      if (!removedLastProject(previous, next, 'rotations')) return daily ? null : previous;
    }
    next = previous;
  }
  // Re-registration clears the removal record. If pruning also erased the
  // later project, keep the original pin rather than guessing from a daily sample.
  if (current && registryCount('config.json', current) === 0 && !recordsRemoval(removed, current)) return null;
}

export function reconcileRemoval(log: VersionLog, bytes: Buffer | null, home: Home | string): void {
  if (log.relativePath !== 'config.json') return;
  const reset = log.reset();
  if (!reset || reset.ambiguous) return;
  const removed = log.removalBase(reset);
  if (!removed) return;
  let lost: Buffer | null | undefined;
  try { lost = laterLoss(home, reset, bytes, removed); }
  catch { lost = null; } // Unreadable history cannot establish a safe target.
  if (lost === null) log.setRecord('RESET', { ...reset, ambiguous: true });
  else log.resolveRemoval(bytes, lost);
}
