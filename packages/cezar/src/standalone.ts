import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CliCommandDefinition } from './core/cli-registry.ts';
import { assertStartupEnv } from './core/product-env.ts';
import { bundledFeatureFolders } from './plugin/bundled-features.ts';

/** Private agent entry. Only a shipped feature can opt in; argv never supplies an import path.
 * Public CLI invocations still discover plugins and seal the complete command registry. */
async function main([id, name, ...args]: string[]): Promise<number> {
  assertStartupEnv(process.env);
  const folder = bundledFeatureFolders().find(feature => feature.id === id);
  const entry = folder && join(folder.path, import.meta.url.endsWith('.ts') ? 'standalone.ts' : 'standalone.js');
  if (!entry || !existsSync(entry)) throw new Error(`No standalone command for feature ${id}`);
  const command: CliCommandDefinition = (await import(pathToFileURL(entry).href)).default;
  if (command.name !== name || command.parseMode !== 'subcommand' || command.homeMode !== 'none' || command.runtimeMode !== 'none') {
    throw new Error(`Not a standalone command: ${name}`);
  }
  const run = await command.load(() => { throw new Error('Standalone commands cannot open a Home'); });
  return run(args, process.env);
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
