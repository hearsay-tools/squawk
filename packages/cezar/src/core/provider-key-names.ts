import { type Stats, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { bindProviderLookup } from './agent-env.ts';
import type { RunnerEnv } from './runner-definition.ts';
import { parseConfigContent } from './config-content.ts';
import { runnerDefinition, resolveRunnerId } from './runner-registry.ts';

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_BYTES = 1024 * 1024;

type ConfigValue = Record<string, unknown>;
function objectAt(value: unknown, path: readonly string[]): ConfigValue | undefined {
  let current = value;
  for (const segment of path) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as ConfigValue)[segment];
  }
  return current && typeof current === 'object' && !Array.isArray(current) ? current as ConfigValue : undefined;
}
type Declaration = NonNullable<RunnerEnv['providerKeyFiles']>[number];

function unchanged(before: Stats, after: Stats): boolean {
  return after.isFile() && after.nlink === 1 && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function stableContent(path: string): string | undefined {
  const before = lstatSync(path);
  if (!before.isFile() || before.size > MAX_BYTES || before.nlink !== 1 || realpathSync(path) !== path) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!unchanged(before, fstatSync(fd))) return;
    const buffer = Buffer.allocUnsafe(before.size + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    if (count !== before.size || !unchanged(before, fstatSync(fd)) || !unchanged(before, lstatSync(path))) return;
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, count));
  } finally { closeSync(fd); }
}

function read(home: string, file: Declaration): string[] {
  try {
    if (!/^[\w.-]+$/.test(file.path)) return [];
    const content = stableContent(join(home, file.path));
    if (!content) return [];
    const collection = objectAt(parseConfigContent(content, file.format), file.collection);
    if (!collection) return [];
    const matcher = file.pattern === undefined ? undefined : new RegExp(file.pattern);
    const names: string[] = [];
    for (const provider of Object.values(collection)) {
      for (const field of file.fields) {
        const path = field.split('.');
        const key = path.pop()!;
        const value = objectAt(provider, path)?.[key];
        if (typeof value !== 'string') continue;
        const name = matcher ? matcher.exec(value)?.[1] : value;
        if (name && ENV_NAME.test(name)) names.push(name);
      }
    }
    return names;
  } catch { return []; }
}

export function discoverProviderKeyNames(runner: string, accountHome: string): readonly string[] {
  const files = runnerDefinition(resolveRunnerId(runner)).env.providerKeyFiles;
  if (!files || !isAbsolute(accountHome)) return [];
  try {
    if (!lstatSync(accountHome).isDirectory() || realpathSync(accountHome) !== accountHome) return [];
    return [...new Set(files.flatMap(file => read(accountHome, file)))];
  } catch { return []; }
}

/** Only the controller selects a home. Read its current config at final launch, including Continue. */
export function registerTrustedAccountEnv(env: Record<string, string>, backend: string, accountHome: string | undefined): void {
  bindProviderLookup(env, backend, accountHome ? () => discoverProviderKeyNames(backend, accountHome) : undefined);
}
