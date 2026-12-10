/** What `HSQ_AGENT_TMPDIR` asks for. `agent-tmpdir.ts` owns the directories. */
import { productEnv } from '../core/product-env.ts';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

/** What `HSQ_AGENT_TMPDIR` selects: `local` (unset or empty) is the default repo-local scratch,
 *  `off` is `0`, `base` is an absolute path that holds the fallback directories, and
 *  `invalid` is any other value, which fails the spawn. */
export type AgentTmpSetting =
  | { mode: 'off' }
  | { mode: 'local' }
  | { mode: 'base'; base: string; value: string }
  | { mode: 'invalid'; value: string };

/** The base normalized with `resolve`, then symlink-resolved: `bind(2)` measures the path the
 *  kernel walks. The first spawn makes a base that does not exist yet, so the nearest existing
 *  ancestor is resolved and the missing names are appended: the path is the same before and
 *  after that spawn. */
export function normalizedBase(value: string): string {
  const path = resolve(value);
  let head = path;
  let tail = '';
  for (;;) {
    try {
      return join(realpathSync(head), tail);
    } catch {
      const parent = dirname(head);
      if (parent === head) return path;
      tail = join(basename(head), tail);
      head = parent;
    }
  }
}

export function agentTmpSetting(env: NodeJS.ProcessEnv = process.env): AgentTmpSetting {
  const value = productEnv('AGENT_TMPDIR', env);
  if (value === undefined || value === '') return { mode: 'local' };
  if (value === '0') return { mode: 'off' };
  return isAbsolute(value) ? { mode: 'base', base: normalizedBase(value), value } : { mode: 'invalid', value };
}

/** Opt-out spelling matches the house style for default-on behaviour
 *  (`CEZ_AUTONAME=0`): only an exact `0` disables. Every other value, an invalid one
 *  included, leaves the mechanism on so the spawn can fail with the setting error. */
export function agentTmpDirEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return agentTmpSetting(env).mode !== 'off';
}
