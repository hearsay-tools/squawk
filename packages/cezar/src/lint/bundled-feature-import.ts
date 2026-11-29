import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parse } from '@babel/parser';
import { child, children, nameOf, stringOf, type AstRule, type EsNode, type Visitors } from './ast-rule.ts';
import { visit } from './babel-walk.ts';
import { IMPORT_NODE_TYPES, importSpecifier, literalSpecifiers } from './layer-import.ts';
import { repoRoot } from './source-rule.ts';

/**
 * A bundled feature folder, `packages/cezar/src/features/<id>/`, registers everything it adds
 * through the plugin API, so nothing outside the folder may import a file inside it (spec
 * 2026-11-26-launch-slot-and-bundled-jobs § 4, hearsay-tools/squawk#4314). Then the product boots
 * and works with the folder absent.
 *
 * Scope: every non-test source file, every shared testkit (`*.testkit.*`), and a feature file
 * that imports another feature's folder. Tests (`*.test.*`), specs (`*.spec.*`), `.d.ts` files
 * and `__fixtures__/` stay out: a test may exercise a feature directly, and a feature-specific
 * testkit lives inside its own `features/<id>/` folder (hearsay-tools/squawk#4501). The rule
 * reads the specifier of each `import` and `export … from` declaration (type-only ones included),
 * a literal `import()`, a literal `import('…')` type, an `import x = require('…')`, and a literal
 * `require('…')` call. A relative specifier resolves against the file; a package specifier
 * (`@hearsay-tools/squawk/…` or the workspace name) counts with or without `src/` or `dist/`. A
 * computed specifier is out of scope.
 *
 * Non-test source files have no baseline: every finding fails lint.
 * `bundled-feature-import.baseline.json` is a shrink-only baseline for pre-existing shared
 * testkits outside `features/<id>/` only; any non-testkit entry is rejected as invalid.
 */
export const bundledFeatureImportBaselineFile = 'packages/cezar/src/lint/bundled-feature-import.baseline.json';
const SRC = 'packages/cezar/src/';
const FEATURES = `${SRC}features/`;
const PACKAGE = /^(?:@hearsay-tools\/squawk|@wjarka\/cezarion)\/(?:(?:src|dist)\/)?(features\/.*)$/;

/** The feature folder that holds `path`, such as `packages/cezar/src/features/jobs/`, or `undefined`. */
export function featureFolder(path: string): string | undefined {
  if (!path.startsWith(FEATURES)) return undefined;
  const [id, ...rest] = path.slice(FEATURES.length).split('/');
  return id && rest.length > 0 ? `${FEATURES}${id}/` : undefined;
}

const TEST_FILE = /\.(?:test|spec|d)\.[cm]?[jt]sx?$/;
const TESTKIT_FILE = /\.testkit\.[cm]?[jt]sx?$/;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

export const isTestkit = (file: string): boolean => TESTKIT_FILE.test(file);

export const applies = (file: string): boolean =>
  SOURCE_FILE.test(file) && !TEST_FILE.test(file) && !/(?:^|\/)__fixtures__\//.test(file);

/** The repository path that `specifier`, written in `file`, names inside a feature folder that does not hold `file`. */
export function featureTarget(file: string, specifier: string | undefined): string | undefined {
  if (!specifier) return undefined;
  const packaged = PACKAGE.exec(specifier)?.[1];
  let target: string;
  if (packaged !== undefined) target = `${SRC}${packaged}`;
  else if (specifier.startsWith('.')) target = posix.join(posix.dirname(file), specifier);
  else return undefined;
  const folder = featureFolder(target.endsWith('/') ? target : `${target}/`);
  if (folder === undefined || file.startsWith(folder)) return undefined;
  return target.replace(/\.js$/, '.ts');
}

const message = (file: string, target: string, folder: string) => isTestkit(file)
  ? `A shared testkit outside a bundled feature folder may not import it: ${target} is inside ${folder}. Move the feature-specific testkit into ${folder} or inject the dependency from the test file (hearsay-tools/squawk#4501).`
  : `Nothing outside a bundled feature folder imports it: ${target} is inside ${folder}. Register what the feature adds through the plugin API in its index.ts instead (hearsay-tools/squawk#4314).`;

function requireSpecifier(node: EsNode): string | undefined {
  return nameOf(child(node, 'callee')) === 'require' ? stringOf(children(node, 'arguments')[0]) : undefined;
}

/** Shared-testkit feature imports the shrink-only baseline lets pass `count` times. */
export interface BundledFeatureImportException { file: string; target: string; count: number }

export function readBundledFeatureImportExceptions(path = join(repoRoot, bundledFeatureImportBaselineFile)): BundledFeatureImportException[] {
  return (JSON.parse(readFileSync(path, 'utf8')) as { entries: BundledFeatureImportException[] }).entries;
}

let listed: BundledFeatureImportException[] | undefined;

const allowance = (exceptions: readonly BundledFeatureImportException[], file: string, target: string) =>
  isTestkit(file) ? (exceptions.find(entry => entry.file === file && entry.target === target)?.count ?? 0) : 0;

function requireSpecifiers(file: string, source: string): string[] {
  if (!source.includes('require')) return [];
  const ast = parse(source, { sourceType: 'module', plugins: file.endsWith('x') ? ['typescript', 'jsx'] : ['typescript'] });
  const found: string[] = [];
  visit(ast.program, (node) => {
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
      const first = node.arguments[0];
      if (first?.type === 'StringLiteral') found.push(first.value);
      else if (first?.type === 'TemplateLiteral' && first.expressions.length === 0) {
        const cooked = first.quasis[0]?.value.cooked;
        if (typeof cooked === 'string') found.push(cooked);
      }
    }
  });
  return found;
}

/** The bundled-feature targets imported by `file`, one per import/require. */
export function bundledFeatureImports(file: string, source: string): string[] {
  if (!applies(file)) return [];
  if (!source.includes('features/') && !file.startsWith(FEATURES)) return [];
  const specifiers = [...literalSpecifiers(source).map(({ specifier }) => specifier), ...requireSpecifiers(file, source)];
  return specifiers.flatMap(specifier => featureTarget(file, specifier) ?? []);
}

/** Baseline entries whose count differs from the file's imports, that repeat another entry, or that name a non-testkit file. */
export function staleBundledFeatureImports(root = repoRoot): string[] {
  const seen = new Set<string>();
  return readBundledFeatureImportExceptions(join(root, bundledFeatureImportBaselineFile)).flatMap((entry) => {
    const path = join(root, entry.file);
    const actual = existsSync(path) ? bundledFeatureImports(entry.file, readFileSync(path, 'utf8')).filter(target => target === entry.target).length : 0;
    const key = `${entry.file}\n${entry.target}`;
    const valid = applies(entry.file) && isTestkit(entry.file) && Number.isInteger(entry.count) && entry.count > 0 && !seen.has(key);
    seen.add(key);
    return valid && actual === entry.count ? [] : [
      `${bundledFeatureImportBaselineFile} cez/bundled-feature-import: stale or invalid entry ${entry.file} → ${entry.target} (lists ${entry.count}, the file has ${actual}); lower the count or remove the entry`,
    ];
  });
}

export function bundledFeatureImportVisitors(
  report: (node: EsNode, message: string) => void,
  file: string,
  exceptions = (listed ??= readBundledFeatureImportExceptions()),
): Visitors {
  const seen = new Map<string, number>();
  const check = (node: EsNode, specifier: string | undefined) => {
    const target = featureTarget(file, specifier);
    if (target === undefined) return;
    const count = (seen.get(target) ?? 0) + 1;
    seen.set(target, count);
    if (count <= allowance(exceptions, file, target)) return;
    report(node, message(file, target, featureFolder(target.endsWith('/') ? target : `${target}/`)!));
  };
  return {
    ...Object.fromEntries(IMPORT_NODE_TYPES.map(type => [type, (node: EsNode) => check(node, importSpecifier(node))])),
    CallExpression: node => check(node, requireSpecifier(node)),
  };
}

export const bundledFeatureImport: AstRule = {
  name: 'bundled-feature-import',
  description: 'Nothing outside packages/cezar/src/features/<id>/ (non-test sources or *.testkit.* files) imports a file inside it (hearsay-tools/squawk#4314, hearsay-tools/squawk#4501).',
  applies,
  create: (report, { file }) => bundledFeatureImportVisitors(report, file),
};
