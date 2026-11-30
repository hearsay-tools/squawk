/**
 * Read-only SSH alias discovery from `~/.ssh/config` (spec § Decision 5).
 *
 * This module only reads the config file and never writes or creates it. Wildcards, negations,
 * and tokens that fail `hostSshAliasSchema` are excluded.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hostSshAliasSchema } from '@open-mercato/cezar-contract/hosts';
import { agentUserHome } from '../../paths.ts';

const MAX_SSH_CONFIG_BYTES = 1_048_576;
const HOST_DIRECTIVE_PATTERN = /^host(?:\s*=\s*|\s+)(.+)$/i;

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

/**
 * Quote-aware tokenization for a `Host` directive's argument list:
 * - `#` starts a comment only at a token boundary (preserving embedded `#` such as `build#blue`).
 * - Quoted arguments remain a single token so whitespace inside quotes fails schema validation as
 *   a whole instead of emitting inner words as suggestions.
 */
function tokenizeHostArgs(value: string): string[] {
  const tokens: string[] = [];
  let i = 0;

  while (i < value.length) {
    while (i < value.length && isWhitespace(value[i])) i++;
    if (i >= value.length || value[i] === '#') break;

    const ch = value[i]!;
    if (ch === '"' || ch === "'") {
      const close = value.indexOf(ch, i + 1);
      if (close < 0) {
        tokens.push(value.slice(i));
        break;
      }
      if (close + 1 === value.length || isWhitespace(value[close + 1])) {
        tokens.push(value.slice(i + 1, close));
        i = close + 1;
        continue;
      }
      const start = i;
      i = close + 1;
      while (i < value.length && !isWhitespace(value[i])) i++;
      tokens.push(value.slice(start, i));
      continue;
    }

    const start = i;
    while (i < value.length && !isWhitespace(value[i])) i++;
    tokens.push(value.slice(start, i));
  }

  return tokens;
}

/** Extract concrete SSH host aliases from `ssh_config` text, deduplicated in file order. */
export function parseSshConfigAliases(content: string): string[] {
  const aliases: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = HOST_DIRECTIVE_PATTERN.exec(trimmed);
    if (!match) continue;
    for (const token of tokenizeHostArgs(match[1]!)) {
      if (!token || seen.has(token)) continue;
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
