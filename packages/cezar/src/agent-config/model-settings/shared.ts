import { listConfigFiles } from '../catalog.ts';
import type { ConfigFileDef, ConfigFormat } from '../../core/runner-config-files.ts';
import { readConfigFile } from '../read.ts';
import { parseConfigContent } from '../../core/config-content.ts';

export { parseConfigContent };

export interface NativeSettingsFile {
  def: ConfigFileDef;
  content: string;
}

function valueAtPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, segment) => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    return (current as Record<string, unknown>)[segment];
  }, value);
}

function stringAtPath(content: string, format: ConfigFormat, path: string): string | undefined {
  try {
    const value = valueAtPath(parseConfigContent(content, format), path);
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

export async function readNativeSettingsFiles(
  runner: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<NativeSettingsFile[]> {
  const definitions = listConfigFiles().filter(
    (definition) =>
      definition.kind === 'settings' &&
      definition.runners.includes(runner) &&
      definition.modelKey !== undefined &&
      definition.modelPriority !== undefined,
  ).sort((left, right) => (right.modelPriority ?? 0) - (left.modelPriority ?? 0));
  const files: NativeSettingsFile[] = [];
  for (const definition of definitions) {
    const file = await readConfigFile(definition.id, repoRoot, env);
    if (!file || 'error' in file || !file.exists) continue;
    files.push({ def: definition, content: file.content });
  }
  return files;
}

/** One string-valued key out of a native settings file, or undefined when absent, blank, or unparsable. */
export function configuredString(file: NativeSettingsFile, path: string): string | undefined {
  return stringAtPath(file.content, file.def.format, path);
}

export function firstConfiguredModel(files: readonly NativeSettingsFile[]): string | undefined {
  for (const { def, content } of files) {
    for (const key of def.modelKeys ?? [def.modelKey!]) {
      const model = stringAtPath(content, def.format, key);
      if (model) return model;
    }
  }
  return undefined;
}

export function firstConfiguredProvider(files: readonly NativeSettingsFile[]): string | undefined {
  for (const { def, content } of files) {
    if (!def.modelProviderKey) continue;
    const provider = stringAtPath(content, def.format, def.modelProviderKey);
    if (provider) return provider;
  }
  return undefined;
}
