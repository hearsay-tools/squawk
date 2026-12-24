import { isBuiltin } from 'node:module';
import { posix } from 'node:path';
import { bundledFeatureFolders } from '../plugin/bundled-features.ts';
import { COCKPIT_MODULES } from '../plugin/cockpit-modules.ts';
import { PURE_CONTRACT_MODULES, CONTRACT_ENTRIES, PLUGIN_CONTRACT } from '../plugin/contract-modules.ts';
import { literal, unwrap } from './ast-syntax.ts';
import { child, children, type AstRule, type EsNode } from './ast-rule.ts';
import { classifyInFolder, folderCheck, productionSource, type FolderScope } from './folder-escape.ts';
import { featureDir as dir, featurePath, isScreenSource } from './screen-source.ts';

const kit = '@hearsay-tools/squawk/cockpit-kit';
const browser = new Set(COCKPIT_MODULES);
const testOnly = new Set(['vitest', '@testing-library/react', `${kit}/test`]);
const pureContracts = new Set(PURE_CONTRACT_MODULES
  .map(name => `${PLUGIN_CONTRACT}/${name}`));

function idOf(path: string): string | undefined {
  const file = featurePath(path);
  if (!file.startsWith(dir)) return undefined;
  const end = file.indexOf('/', dir.length);
  return end > dir.length ? file.slice(dir.length, end) : undefined;
}

/** A feature in its own package: the package folder, and whether the file is one of its tests. */
function pluginPackage(file: string): { root: string; test: boolean } | undefined {
  const [, root, folder] = /^(plugins\/[^/]+\/)(src|test)\//.exec(file) ?? [];
  return root === undefined ? undefined : { root, test: folder === 'test' };
}

/** A plugin's tests also run outside this repository, against the package its author installs. */
function pluginTestPackage(file: string, name: string): boolean {
  const own = pluginPackage(file);
  if (!own?.test) return false;
  const self = `@hearsay-tools/squawk-plugin-${idOf(file)}`;
  return isScreenSource(file) ? name === `${self}/screen` : name === self || name === 'vitest' || name === '@hearsay-tools/squawk/plugin/test';
}

function applies(file: string): boolean {
  return idOf(file) !== undefined && productionSource(file, true);
}

function typeOnly(node: EsNode): boolean {
  return node.importKind === 'type' || node.exportKind === 'type' || node.type === 'TSImportType';
}

/** The shared scanner approximates dynamic segments with '*'. A screen needs a proven local target. */
function staticText(node: EsNode | undefined): boolean {
  const expr = unwrap(node);
  if (expr?.type !== 'BinaryExpression' || expr.operator !== '+') return literal(expr) !== undefined;
  return staticText(child(expr, 'left')) && staticText(child(expr, 'right'));
}

function computedImport(node: EsNode, spec: string | undefined): boolean {
  if (node.type === 'ImportExpression') return spec === undefined || !staticText(child(node, 'source'));
  return node.type === 'CallExpression' && (spec === undefined || !staticText(children(node, 'arguments')[0]));
}

/** `root` holds the two files that a screen shares with its server: `constants.ts`, and the types of `contract.ts`. */
function screenScope(file: string, folder: string, root: string): FolderScope {
  const own = pluginPackage(file);
  const test = own?.test ?? /\.(?:test|testkit)\.tsx?$/.test(file);
  return {
    folder,
    classify(node, spec, mode) {
      if (computedImport(node, spec)) return { kind: 'import', target: 'computed import' };
      if (spec?.startsWith('.') && !/^\.\.?\//.test(spec)) return { kind: 'import', target: spec };
      const escape = classifyInFolder(own?.root ?? root, name => browser.has(name) || pureContracts.has(name)
        || (test && testOnly.has(name)) || pluginTestPackage(file, name) || (typeOnly(node) && CONTRACT_ENTRIES.has(name)), file, spec, mode);
      if (escape || !spec?.startsWith('.')) return escape;
      const target = resolved(file, spec, mode);
      const shared = target === `${root}constants.ts` || (typeOnly(node) && target === `${root}contract.ts`);
      return shared || (target !== undefined && isScreenSource(target)) ? undefined : { kind: 'import', target: spec };
    },
  };
}

/** The real path a relative specifier names, or `undefined` for an invalid URL or percent escape. */
function resolved(file: string, spec: string, mode: 'esm' | 'cjs'): string | undefined {
  if (mode === 'cjs') return posix.join(posix.dirname(file), spec.replaceAll('\\', '/'));
  // ESM resolves URL dot segments before decoding file names. CommonJS uses literal names.
  try {
    return decodeURIComponent(new URL(spec, `file:///${file}`).pathname.slice(1));
  } catch {
    return undefined;
  }
}

function importsScreen(file: string, spec: string, mode: 'esm' | 'cjs'): boolean {
  if (!spec.startsWith('.')) return false;
  const target = resolved(file, spec, mode);
  return target === undefined || isScreenSource(`${target}/`); // An unknown target is not proved server-local.
}

/** A feature's screen and server share `constants.ts`, so it may bring nothing into the browser bundle. */
function constantsScope(folder: string): FolderScope {
  return { folder, classify: (node, spec) => spec !== undefined || computedImport(node, spec) ? { kind: 'import', target: spec ?? 'computed import' } : undefined };
}

function featureScope(file: string, featureFolder: string, allowed: (name: string) => boolean): FolderScope {
  const own = pluginPackage(file);
  const root = own ? `${own.root}src/` : featureFolder;
  if (file === `${root}constants.ts`) return constantsScope(file);
  if (isScreenSource(file)) return screenScope(file, own ? `${own.root}${own.test ? 'test/' : 'src/screen/'}` : `${featureFolder}screen-src/`, root);
  const folder = own ? `${own.root}${own.test ? '' : 'src/'}` : featureFolder;
  // Server tests and fixtures beside a bundled feature retain their exemptions except for the browser boundary.
  const full = productionSource(file, own !== undefined);
  return {
    folder,
    importsOnly: !full,
    classify(_, spec, mode) {
      if (spec && importsScreen(file, spec, mode)) return { kind: 'import', target: spec };
      if (!full && !(spec && (browser.has(spec) || spec === `${kit}/test`))) return undefined;
      return classifyInFolder(folder, name => allowed(name) || pluginTestPackage(file, name), file, spec, mode);
    },
  };
}

export const featureFolders = folderCheck({
  kind: 'feature', dir, idOf, applies, scope: featureScope, noExceptions: isScreenSource,
  ids: root => bundledFeatureFolders(root).map(folder => folder.id),
  mustBeEmpty: id => id === 'reports',
  allowed: specifier => (specifier.startsWith('node:') && isBuiltin(specifier))
    || CONTRACT_ENTRIES.has(specifier) || specifier === '@hearsay-tools/squawk/plugin' || specifier === '@hearsay-tools/squawk/plugin/feature'
    || specifier === '@hearsay-tools/squawk/plugin/cli',
  messageFor: (kind, target, folder) => isScreenSource(folder)
    ? `Screen ${kind} ${target} is outside ${folder}'s browser boundary. Use local screen files, constants.ts, the types of contract.ts, the cockpit kit, React, React Router or browser-safe contracts.`
    : `A feature folder must stay self-contained: ${kind} ${target} leaves ${folder}. Keep server files outside screen-src or use node:* or @hearsay-tools/squawk/plugin and its feature, cli or contract entries (hearsay-tools/squawk#5347).`,
});

export const staleFeatureFolderEscapes = featureFolders.stale;
export const featureFolderEscape: AstRule = {
  name: 'feature-folder-escape',
  description: 'Keep features self-contained and separate server imports from browser screen imports.',
  applies,
  create: (report, { file, path = file }) => featureFolders.visitors(report, path),
};
