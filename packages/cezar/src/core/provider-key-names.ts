import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, win32 } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import { parseConfigContent } from '../agent-config/model-settings/shared.ts';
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
function parse(content: string, format: 'jsonc' | 'toml' | 'yaml'): unknown {
  if (format === 'jsonc') return parseConfigContent(content, 'jsonc');
  if (format === 'toml') return parseToml(content);
  return parseYaml(content);
}
function read(path: string, format: 'jsonc' | 'toml' | 'yaml', collections: readonly string[], fields: readonly string[], pattern: string | undefined): string[] {
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_BYTES) return [];
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const first = fstatSync(fd);
      if (first.dev !== before.dev || first.ino !== before.ino || first.size !== before.size || first.mtimeMs !== before.mtimeMs) return [];
      const buffer = Buffer.allocUnsafe(MAX_BYTES + 1);
      const count = readSync(fd, buffer, 0, buffer.length, 0);
      if (count > MAX_BYTES) return [];
      const content = buffer.subarray(0, count).toString('utf8');
      const second = fstatSync(fd);
      if (first.dev !== second.dev || first.ino !== second.ino || first.size !== second.size || first.mtimeMs !== second.mtimeMs || Buffer.byteLength(content) !== first.size) return [];
      const collection = objectAt(parse(content, format), collections);
    if (!collection) return [];
    const matcher = pattern === undefined ? undefined : new RegExp(pattern);
    return Object.values(collection).flatMap(provider => {
      if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return [];
      return fields.flatMap(field => {
        const value = field.split('.').reduce<unknown>((current, segment) => current && typeof current === 'object' && !Array.isArray(current) ? (current as ConfigValue)[segment] : undefined, provider);
        if (typeof value !== 'string') return [];
        const match = matcher?.exec(value);
        if (matcher && !match) return [];
        const name = match?.[1] ?? value.trim();
        return ENV_NAME.test(name) ? [name] : [];
      });
      });
    } finally { closeSync(fd); }
  } catch { return []; }
}

export function discoverProviderKeyNames(runner: string, accountHome: string): readonly string[] {
  const files = runnerDefinition(resolveRunnerId(runner)).env.providerKeyFiles;
  if (!files || (!isAbsolute(accountHome) && !win32.isAbsolute(accountHome))) return [];
  const homeStat = (() => {
    try {
      const stat = lstatSync(accountHome);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      const real = realpathSync(accountHome);
      return process.platform === 'win32' ? real.toLowerCase() === accountHome.toLowerCase() : real === accountHome;
    } catch { return false; }
  })();
  if (!homeStat) return [];
  return [...new Set(files.flatMap(file => read(join(accountHome, file.path), file.format, file.collection, file.fields, file.pattern)))];
}
