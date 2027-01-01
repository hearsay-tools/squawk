import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { listBackups } from '../workspace/backups.ts';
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
function laterLoss(home: Home | string, reset: OutsideWrite, current: Buffer | null, removed: Buffer): Buffer | undefined {
  let next = current;
  let loss: Buffer | undefined;
  for (const entry of listBackups('config.json', home)) {
    if (entry.path.endsWith('.bak')) continue; // Live mirror, not a rotation.
    const previous = readFileSync(entry.path);
    if (next && registryCount('config.json', next) === 0 && (registryCount('config.json', previous) ?? 0) > 0) {
      if (digest(previous) === reset.restoreHash && digest(next) === reset.observedHash) return loss;
      if (!loss && !removedLastProject(previous, next, 'rotations')) loss = previous;
    }
    // If pruning dropped the pair, a retained removal record still places later
    // snapshots after the removal. Never replay an unrelated older incident.
    if (loss && recordsRemoval(removed, previous)) return loss;
    next = previous;
  }
  // Re-registering the project removes its removal record. If pruning also
  // erased the pair, that old removal cannot explain an unmarked empty file.
  if (loss && current && registryCount('config.json', current) === 0 && !recordsRemoval(removed, current)) return loss;
}

export function reconcileRemoval(log: VersionLog, bytes: Buffer | null, home: Home | string): void {
  if (log.relativePath !== 'config.json') return;
  const reset = log.reset();
  if (!reset) return;
  const removed = log.removalBase(reset);
  if (!removed) return;
  let lost: Buffer | undefined;
  try { lost = laterLoss(home, reset, bytes, removed); }
  catch { return; } // Leave the warning intact when history cannot be checked.
  log.resolveRemoval(bytes, lost);
}
