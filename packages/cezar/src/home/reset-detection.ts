import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { listBackups } from '../workspace/backups.ts';
import type { Home } from './home.ts';
import type { VersionLog } from './version-log.ts';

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

/** Old writers kept the first RESET even across later additions and losses. Replay
 * retained rotations in write order; the .bak mirror is not a historical version. */
function laterLoss(home: Home | string, since: string, current: Buffer | null): Buffer | undefined {
  const history = listBackups('config.json', home).filter(entry => !entry.path.endsWith('.bak') && entry.time >= since);
  let previous: Buffer | undefined;
  for (const entry of [...history.reverse(), null]) {
    const next = entry ? readFileSync(entry.path) : current;
    if (previous && next && registryCount('config.json', next) === 0 && !removedLastProject(previous, next, 'rotations')) return previous;
    previous = next && (registryCount('config.json', next) ?? 0) > 0 ? next : undefined;
  }
}

export function reconcileRemoval(log: VersionLog, bytes: Buffer | null, home: Home | string): void {
  if (log.relativePath !== 'config.json') return;
  const reset = log.reset();
  if (!reset || !log.isProjectRemoval(reset)) return;
  let lost: Buffer | undefined;
  try { lost = laterLoss(home, reset.detectedAt, bytes); }
  catch { return; } // Leave the warning intact when history cannot be checked.
  log.resolveRemoval(bytes, lost);
}
