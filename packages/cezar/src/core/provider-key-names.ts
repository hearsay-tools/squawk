import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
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
    const first = statSync(path); const content = readFileSync(path, 'utf8'); const second = statSync(path);
    if (first.ino !== second.ino || first.size !== second.size || first.mtimeMs !== second.mtimeMs || Buffer.byteLength(content) !== first.size) return [];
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
