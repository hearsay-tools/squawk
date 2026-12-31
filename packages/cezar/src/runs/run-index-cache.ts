import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ColdRunIndex } from './run-index.ts';
import type { RepoHandle } from './store.ts';
import { repoScopeKey } from './task-refs.ts';

type Options = { handle?: RepoHandle | null | undefined; archivedWindow?: number; roots?: boolean };
/** Files whose timestamps a later write could repeat, and the digest of what they held. */
type Recent = { files: string[]; digest: string };
type Entry = { fingerprint: string; index: ColdRunIndex; recent?: Recent | undefined };
type Fingerprint = { all: string; content: string; recent: string[]; recentBytes: bigint };
const entries = new Map<string, Entry>();
const MAX_ENTRIES = 64;
/** Above the coarsest timestamps in use: two seconds on FAT. */
const TIMESTAMP_WINDOW_MS = 3_000;
/** A default write-ahead log fits. Larger recent files are not cached until they are older. */
const MAX_DIGEST_BYTES = 4n * 1024n * 1024n;

/** Include file replacement, same-size rewrites and uncheckpointed commits.
 * A stat failure disables caching; it must never turn a transient read error into cached history. */
function fingerprint(dataDir: string): Fingerprint | undefined {
  try {
    const dir = resolve(dataDir);
    const settledBefore = BigInt(Date.now() - TIMESTAMP_WINDOW_MS) * 1_000_000n;
    const stats = ['', 'runs.db', 'runs.db-wal', 'runs.json', 'runs.db-shm'].map(file => {
      const path = join(dir, file);
      return { path, stat: statSync(path, { bigint: true, throwIfNoEntry: false }) };
    });
    const files = stats.map(({ stat }) =>
      stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].map(String) : null);
    const content = stats.slice(1, 4);
    const recent = content.filter(({ stat }) =>
      stat && (stat.mtimeNs > settledBefore || stat.ctimeNs > settledBefore));
    return {
      all: JSON.stringify(files),
      content: JSON.stringify(files.slice(1, 4)),
      recent: recent.map(({ path }) => path),
      recentBytes: recent.reduce((total, { stat }) => total + (stat?.size ?? 0n), 0n),
    };
  } catch { return undefined; }
}

function digest(files: string[]): string | undefined {
  try {
    const hash = createHash('sha1');
    for (const file of files) hash.update(readFileSync(file));
    return hash.digest('hex');
  } catch { return undefined; }
}

/** Undefined when the recent files cannot be told apart from a later write. */
function recentContent({ recent, recentBytes }: Fingerprint): Recent | undefined {
  if (recentBytes > MAX_DIGEST_BYTES) return undefined;
  const value = digest(recent);
  return value === undefined ? undefined : { files: recent, digest: value };
}

function isCurrent(entry: Entry, now: Fingerprint): boolean {
  if (entry.fingerprint !== now.all) return false;
  if (!entry.recent) return true;
  if (digest(entry.recent.files) !== entry.recent.digest) return false;
  // No later write can repeat these timestamps, so the fingerprint alone is enough from here on.
  if (now.recent.length === 0) entry.recent = undefined;
  return true;
}

/** Keep detached values: callers may change arrays or nested summary fields after a read. */
export function cachedRunIndex(dataDir: string, options: Options, read: (failed: () => void) => ColdRunIndex): ColdRunIndex {
  const key = JSON.stringify([resolve(dataDir), options.archivedWindow, options.roots ?? false,
    options.handle ? repoScopeKey(options.handle) : null]);
  const before = fingerprint(dataDir);
  const cached = entries.get(key);
  if (before && cached && isCurrent(cached, before)) {
    entries.delete(key);
    entries.set(key, cached);
    return structuredClone(cached.index);
  }
  entries.delete(key);
  // Taken before the read: a write during the read then fails the next comparison.
  const recent = before && recentContent(before);
  let failed = false;
  const index = read(() => { failed = true; });
  const after = fingerprint(dataDir);
  // A read-only open itself touches SHM. Keep its post-read stamp, but reject any change
  // to persistent content during the read. Later SHM or directory changes still invalidate.
  if (!failed && before && recent && after && before.content === after.content) {
    entries.set(key, { fingerprint: after.all, index: structuredClone(index),
      recent: recent.files.length > 0 ? recent : undefined });
    if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
  }
  return index;
}
