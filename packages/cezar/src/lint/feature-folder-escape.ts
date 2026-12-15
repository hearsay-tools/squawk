import { isBuiltin } from 'node:module';
import { posix } from 'node:path';
import { bundledFeatureFolders } from '../plugin/bundled-features.ts';
import { CONTRACT_ENTRIES, PLUGIN_CONTRACT } from '../plugin/contract-modules.ts';
import { literal, unwrap } from './ast-syntax.ts';
import { child, children, type AstRule, type EsNode } from './ast-rule.ts';
import { classifyInFolder, folderCheck, productionSource, type FolderScope } from './folder-escape.ts';
import { featureDir as dir, isScreenSource } from './screen-source.ts';

const kit = '@hearsay-tools/squawk/cockpit-kit';
const browser = new Set(['react', 'react/jsx-runtime', 'react-router', kit]);
const testOnly = new Set(['vitest', '@testing-library/react', `${kit}/test`]);
const pureContracts = new Set(['zoned-time', 'automation-constants', 'automation-schedule-math', 'reports-constants']
  .map(name => `${PLUGIN_CONTRACT}/${name}`));

function idOf(file: string): string | undefined {
  if (!file.startsWith(dir)) return undefined;
  const end = file.indexOf('/', dir.length);
  return end > dir.length ? file.slice(dir.length, end) : undefined;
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

function screenScope(file: string, folder: string): FolderScope {
  const test = /\.(?:test|testkit)\.tsx?$/.test(file);
  return {
    folder,
    classify(node, spec, mode) {
      if (computedImport(node, spec)) return { kind: 'import', target: 'computed import' };
      if (spec?.startsWith('.') && !/^\.\.?\//.test(spec)) return { kind: 'import', target: spec };
      return classifyInFolder(folder, name => browser.has(name) || pureContracts.has(name)
        || (test && testOnly.has(name)) || (typeOnly(node) && CONTRACT_ENTRIES.has(name)), file, spec, mode);
    },
  };
}

function importsScreen(file: string, spec: string, mode: 'esm' | 'cjs'): boolean {
  if (!spec.startsWith('.')) return false;
  if (mode === 'cjs') return isScreenSource(`${posix.join(posix.dirname(file), spec.replaceAll('\\', '/'))}/`);
  // ESM resolves URL dot segments before decoding file names. CommonJS uses literal names.
  try {
    const path = new URL(spec, `file:///${file}`).pathname.slice(1);
    return isScreenSource(`${decodeURIComponent(path)}/`);
  } catch {
    return true; // An invalid URL or percent escape cannot prove a server-local target.
  }
}

/** Outside Reports, server tests and fixtures retain their exemptions except for the browser boundary. */
function featureScope(file: string, folder: string, allowed: (name: string) => boolean): FolderScope {
  if (isScreenSource(file)) return screenScope(file, `${folder}screen-src/`);
  const full = productionSource(file, idOf(file) === 'reports');
  return {
    folder,
    importsOnly: !full,
    classify(_, spec, mode) {
      if (spec && importsScreen(file, spec, mode)) return { kind: 'import', target: spec };
      if (!full && !(spec && (browser.has(spec) || spec === `${kit}/test`))) return undefined;
      return classifyInFolder(folder, allowed, file, spec, mode);
    },
  };
}

export const featureFolders = folderCheck({
  kind: 'feature', dir, idOf, applies, scope: featureScope, noExceptions: isScreenSource,
  ids: root => bundledFeatureFolders(root).map(folder => folder.id),
  mustBeEmpty: id => id === 'reports',
  allowed: specifier => (specifier.startsWith('node:') && isBuiltin(specifier))
    || CONTRACT_ENTRIES.has(specifier) || specifier === '@hearsay-tools/squawk/plugin' || specifier === '@hearsay-tools/squawk/plugin/feature',
  messageFor: (kind, target, folder) => isScreenSource(folder)
    ? `Screen ${kind} ${target} is outside ${folder}'s browser boundary. Use local screen files, the cockpit kit, React, React Router or browser-safe contracts.`
    : `A feature folder must stay self-contained: ${kind} ${target} leaves ${folder}. Keep server files outside screen-src or use node:* or @hearsay-tools/squawk/plugin and its feature or contract entries (hearsay-tools/squawk#5347).`,
});

export const staleFeatureFolderEscapes = featureFolders.stale;
export const featureFolderEscape: AstRule = {
  name: 'feature-folder-escape',
  description: 'Keep features self-contained and separate server imports from browser screen imports.',
  applies,
  create: (report, { file }) => featureFolders.visitors(report, file),
};
