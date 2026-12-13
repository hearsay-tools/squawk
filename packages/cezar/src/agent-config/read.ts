import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { agentHomePaths } from '../paths.ts';
import { findConfigFile } from './catalog.ts';
import type { ConfigFileDef } from '../core/runner-config-files.ts';

/** sha256 of the exact file bytes. mtime is coarse and lies across filesystems. */
export function hashBytes(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export interface ReadResult {
  id: string;
  path: string;
  exists: boolean;
  content: string;
  /** sha256 of the bytes, or null when the file does not exist. */
  version: string | null;
}

export function resolvePath(def: ConfigFileDef, repoRoot: string, env: NodeJS.ProcessEnv): string {
  return def.resolve(repoRoot, agentHomePaths(env));
}

/** Read a config file by id. Unknown id → null; absent file → exists:false; unreadable → thrown-free error string via `error`. */
export async function readConfigFile(
  id: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReadResult | { error: string } | null> {
  const def = findConfigFile(id);
  if (!def) return null;
  const path = resolvePath(def, repoRoot, env);
  try {
    const content = await readFile(path, 'utf8');
    return { id, path, exists: true, content, version: hashBytes(content) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return { id, path, exists: false, content: '', version: null };
    return { error: e.message };
  }
}
