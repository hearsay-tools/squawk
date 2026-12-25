import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { z, type ModelDiscoveryContext, type ModelOption, productEnv } from '@hearsay-tools/squawk/plugin';
import { effortLevelSchema } from '@hearsay-tools/squawk/plugin/runtime';
import { DevinProbe } from './probe-process.ts';

const optionSchema = z.object({ value: z.string(), name: z.string(), description: z.string().optional() });
const configsSchema = z.array(z.object({
  id: z.string(),
  category: z.string().optional(),
  options: z.array(optionSchema).optional(),
}).passthrough());

export async function devinModelCatalogKey(_options: ModelDiscoveryContext): Promise<string> {
  const executable = productEnv('DEVIN_BIN') || 'devin';
  const file = await stat(executable, { bigint: true }).catch(() => undefined);
  const hash = createHash('sha256').update(process.env.DEVIN_API_KEY || process.env.DEVIN_AUTH_TOKEN || '');
  return JSON.stringify([executable, file ? String(file.ino) : 'path', file ? String(file.mtimeNs) : '0', hash.digest('hex')]);
}

/** Opens a bounded `devin acp --process-model in-process` session, reads `configOptions` from
 *  `session/new` (`model` + `thought_level`), and closes with zero model turns. */
export async function discoverDevinModels(options: { cwd: string } & ModelDiscoveryContext): Promise<ModelOption[]> {
  const probe = new DevinProbe(productEnv('DEVIN_BIN') || undefined, undefined, 20_000);
  try {
    await probe.acp.initialize();
    await probe.acp.open({ cwd: options.cwd });
    const configs = configsSchema.safeParse(probe.configOptions);
    if (!configs.success) return [];
    const modelConfig = configs.data.find(entry => entry.id === 'model' || entry.category === 'model');
    const effortConfig = configs.data.find(entry => entry.category === 'thought_level' || entry.id === 'thought_level');
    const effortLevels = (effortConfig?.options ?? [])
      .map(entry => effortLevelSchema.safeParse(entry.value))
      .filter(parsed => parsed.success)
      .map(parsed => parsed.data);
    return (modelConfig?.options ?? []).map(entry => ({
      id: entry.value,
      label: entry.name,
      description: entry.description ?? '',
      ...(effortLevels.length ? { effortLevels } : {}),
    }));
  } finally {
    await probe.close();
  }
}
