import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git, type GitResult } from './git-command.ts';
import { copyGitIndex } from './git-index-copy.ts';
import { fallbackProjectWriteError } from './project-paths.ts';

export type LiveIndexCheck = () => string | undefined;
export type DiffRefusal = { error: string };

export type IndexGit = (args: string[]) => Promise<GitResult>;

/** Entries kept by `realIndexPath`: one per worktree or checkout read. */
const INDEX_PATH_CACHE_MAX = 512;
const indexPathCache = new Map<string, { entry: string; path: Promise<string> }>();

/**
 * What decides where Git keeps the index of `dir`: the text of a `.git` file (a linked worktree's
 * `gitdir:` pointer) or the identity of a `.git` directory. Undefined when `dir` has no `.git` of
 * its own (a subdirectory, not a repository) or it cannot be read: Git is then asked every time.
 */
async function dotGitEntry(dir: string): Promise<string | undefined> {
  const path = join(dir, '.git');
  try {
    const entry = await stat(path, { bigint: true });
    if (entry.isDirectory()) return `dir:${entry.dev}:${entry.ino}`;
    if (entry.isFile()) return `file:${await readFile(path, 'utf8')}`;
  } catch { /* No readable `.git` here. */ }
  return undefined;
}

/**
 * `git rev-parse --git-path index` for `dir`, or '' when Git cannot tell. The answer is kept while
 * the `.git` entry stays the same, so a repeat read starts no process: every turn end reads one
 * (hearsay-tools/squawk#4430). A worktree removed and added again at the same path can get another
 * admin directory, and its `.git` file then names it, so the next read asks Git again.
 */
async function realIndexPath(dir: string): Promise<string> {
  const entry = await dotGitEntry(dir);
  if (entry === undefined) return askIndexPath(dir);
  const cached = indexPathCache.get(dir);
  // A read in flight is shared: a turn end and a settlement diff often start together.
  if (cached?.entry === entry) return cached.path;
  const kept = { entry, path: askIndexPath(dir) };
  indexPathCache.delete(dir);
  if (indexPathCache.size >= INDEX_PATH_CACHE_MAX) indexPathCache.delete(indexPathCache.keys().next().value!);
  indexPathCache.set(dir, kept);
  const path = await kept.path;
  if (!path && indexPathCache.get(dir) === kept) indexPathCache.delete(dir);
  return path;
}

async function askIndexPath(dir: string): Promise<string> {
  const real = await git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  return real.ok ? real.stdout.trim() : '';
}

/**
 * Read through a private index copy. Try OS temp, then the Git directory; if neither is
 * writable, check beforeLiveIndex before the real-index fallback. Always remove scratch state.
 */
export async function withPrivateIndex<T, Refusal = never>(
  worktreePath: string,
  read: (git: IndexGit) => Promise<T>,
  beforeLiveIndex?: () => Refusal | undefined,
): Promise<T | Refusal> {
  const realIndex = await realIndexPath(worktreePath);
  let scratch: string | undefined;
  for (const parent of [tmpdir(), ...(realIndex ? [dirname(realIndex)] : [])]) {
    try {
      scratch = await mkdtemp(join(parent, 'cez-diff-index-'));
      break;
    } catch { /* Not writable: try the next location. */ }
  }
  if (!scratch) {
    const blocked = beforeLiveIndex?.();
    if (blocked !== undefined) return blocked;
    const refusal = fallbackProjectWriteError(worktreePath);
    if (refusal) throw new Error(refusal);
    return read((args) => git(worktreePath, args));
  }
  try {
    const index = join(scratch, 'index');
    const indexed: IndexGit = (args) => git(worktreePath, args, { env: { GIT_INDEX_FILE: index } });
    let seeded = false;
    if (realIndex) {
      try { await copyGitIndex(realIndex, index); seeded = true; } catch { /* No index yet: seed from HEAD. */ }
    }
    if (!seeded) await indexed(['read-tree', 'HEAD']);
    return await read(indexed);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
