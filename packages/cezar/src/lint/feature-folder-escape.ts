import { isBuiltin } from 'node:module';
import { bundledFeatureFolders } from '../plugin/bundled-features.ts';
import { CONTRACT_ENTRIES } from '../plugin/contract-modules.ts';
import type { AstRule } from './ast-rule.ts';
import { folderCheck, productionSource } from './folder-escape.ts';

const dir = 'packages/cezar/src/features/';

function idOf(file: string): string | undefined {
  if (!file.startsWith(dir)) return undefined;
  const end = file.indexOf('/', dir.length);
  return end > dir.length ? file.slice(dir.length, end) : undefined;
}

/** Reports must copy out as a whole. Other features start with the runner production scope. */
function applies(file: string): boolean {
  const id = idOf(file);
  return id !== undefined && productionSource(file, id === 'reports');
}

export const featureFolders = folderCheck({
  kind: 'feature', dir, idOf, applies,
  ids: root => bundledFeatureFolders(root).map(folder => folder.id),
  mustBeEmpty: id => id === 'reports',
  allowed: specifier => (specifier.startsWith('node:') && isBuiltin(specifier))
    || CONTRACT_ENTRIES.has(specifier) || specifier === '@hearsay-tools/squawk/plugin' || specifier === '@hearsay-tools/squawk/plugin/feature',
  messageFor: (kind, target, folder) =>
    `A feature folder must stay self-contained: ${kind} ${target} leaves ${folder}. Keep files inside the folder or use node:* or @hearsay-tools/squawk/plugin and its feature or contract entries (hearsay-tools/squawk#5347).`,
});

export const staleFeatureFolderEscapes = featureFolders.stale;
export const featureFolderEscape: AstRule = {
  name: 'feature-folder-escape',
  description: 'Keep features self-contained except for node:* and the public plugin, feature and contract entries (hearsay-tools/squawk#5347).',
  applies,
  create: (report, { file }) => featureFolders.visitors(report, file),
};
