/**
 * Read-only SSH alias discovery from `~/.ssh/config` (spec § Decision 5).
 *
 * This module only reads the config file and never writes or creates it. Wildcards, negations,
 * and tokens that fail `hostSshAliasSchema` are excluded.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hostSshAliasSchema } from '@hearsay-tools/squawk/plugin/contract/hosts';
import { agentUserHome } from '../../paths.ts';

const MAX_SSH_CONFIG_BYTES = 1_048_576;
const HOST_DIRECTIVE_PATTERN = /^host(?:\s*=\s*|\s+)(.+)$/i;
const QUOTED_OR_ESCAPED_PATTERN = /['"\\]/;

/** Extract concrete SSH host aliases from `ssh_config` text, deduplicated in file order. */
export function parseSshConfigAliases(content: string): string[] {
  const aliases: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = HOST_DIRECTIVE_PATTERN.exec(trimmed);
    if (!match) continue;
    const args = match[1]!;
    // Conservative rule: skip any Host line containing quotes or backslashes whole rather than
    // re-implementing OpenSSH's argument splitter; suggestions are a convenience only.
    if (QUOTED_OR_ESCAPED_PATTERN.test(args)) continue;
    for (const token of args.trim().split(/\s+/)) {
      if (!token) continue;
      if (token.startsWith('#')) break;
      if (seen.has(token)) continue;
      if (!hostSshAliasSchema.safeParse(token).success) continue;
      seen.add(token);
      aliases.push(token);
    }
  }

  return aliases;
}

export interface ReadSshConfigOptions {
  env?: NodeJS.ProcessEnv | undefined;
  /** Explicit path override for tests; defaults to `~/.ssh/config`. */
  path?: string | undefined;
}

/** Read concrete `Host` aliases from `~/.ssh/config` without modifying it. Missing/unreadable → `[]`. */
export function readSshConfigAliases(options: ReadSshConfigOptions = {}): string[] {
  const configPath = options.path ?? join(agentUserHome(options.env), '.ssh', 'config');
  try {
    const stat = statSync(configPath);
    if (!stat.isFile() || stat.size > MAX_SSH_CONFIG_BYTES) return [];
    const content = readFileSync(configPath, 'utf8');
    return parseSshConfigAliases(content);
  } catch {
    return [];
  }
}
