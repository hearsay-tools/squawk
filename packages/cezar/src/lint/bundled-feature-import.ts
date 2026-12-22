import { posix } from 'node:path';
import { child, children, nameOf, stringOf, type AstRule, type EsNode, type Visitors } from './ast-rule.ts';
import { IMPORT_NODE_TYPES, importSpecifier } from './layer-import.ts';
import { featurePath } from './screen-source.ts';

/**
 * A bundled feature folder, `packages/cezar/src/features/<id>/` or the package `plugins/<id>/`, registers everything it adds
 * through the plugin API, so nothing outside the folder may import a file inside it (spec
 * 2026-11-26-launch-slot-and-bundled-jobs § 4, hearsay-tools/squawk#4314). Then the product boots
 * and works with the folder absent.
 *
 * Scope: every non-test source file, every shared testkit (`*.testkit.*`), and a feature file
 * that imports another feature's folder. Tests (`*.test.*`, `*.e2e.*` inside an `e2e/` folder), specs (`*.spec.*`), `.d.ts` files
 * and `__fixtures__/` stay out: a test may exercise a feature directly, and a feature-specific
 * testkit lives inside its own `features/<id>/` folder (hearsay-tools/squawk#4501). The rule
 * reads the specifier of each `import` and `export … from` declaration (type-only ones included),
 * a literal `import()`, a literal `import('…')` type, an `import x = require('…')`, and a literal
 * `require('…')` call. A relative specifier resolves against the file; a package specifier
 * (`@hearsay-tools/squawk/…` or the workspace name) counts with or without `src/` or `dist/`. A
 * computed specifier is out of scope.
 *
 * The rule has no baseline: every finding fails lint (hearsay-tools/squawk#4505).
 */
const SRC = 'packages/cezar/src/';
const FEATURES = `${SRC}features/`;
const PLUGIN_PACKAGE = /^@hearsay-tools\/squawk-plugin-([^/]+)(?:\/|$)/;
const PACKAGE = /^(?:@hearsay-tools\/squawk|@wjarka\/cezarion)\/(?:(?:src|dist)\/)?(features\/.*)$/;

/** The feature folder that holds `path`, such as `packages/cezar/src/features/jobs/` or `plugins/reports/`, or `undefined`. */
export function featureFolder(path: string): string | undefined {
  if (featurePath(path) !== path) return path.split('/', 2).join('/') + '/';
  if (!path.startsWith(FEATURES)) return undefined;
  const [id, ...rest] = path.slice(FEATURES.length).split('/');
  return id && rest.length > 0 ? `${FEATURES}${id}/` : undefined;
}

const TEST_FILE = /\.(?:test|spec|d)\.[cm]?[jt]sx?$/;
/** A browser test: an `*.e2e.*` file inside an `e2e/` folder. Helpers there stay in scope. */
const E2E_TEST_FILE = /(?:^|\/)e2e\/(?:[^/]+\/)*[^/]+\.e2e\.[cm]?[jt]sx?$/;
const TESTKIT_FILE = /\.testkit\.[cm]?[jt]sx?$/;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

export const isTestkit = (file: string): boolean => TESTKIT_FILE.test(file);

export const applies = (file: string): boolean =>
  SOURCE_FILE.test(file) && !TEST_FILE.test(file) && !E2E_TEST_FILE.test(file) && !/(?:^|\/)__fixtures__\//.test(file);

/** The repository path that `specifier`, written in `file`, names inside a feature folder that does not hold `file`. */
export function featureTarget(file: string, specifier: string | undefined): string | undefined {
  if (!specifier) return undefined;
  const packaged = PACKAGE.exec(specifier)?.[1];
  const plugin = PLUGIN_PACKAGE.exec(specifier)?.[1];
  let target: string;
  if (plugin !== undefined) target = `plugins/${plugin}/src/index.ts`;
  else if (packaged !== undefined) target = `${SRC}${packaged}`;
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

export function bundledFeatureImportVisitors(report: (node: EsNode, message: string) => void, file: string): Visitors {
  const check = (node: EsNode, specifier: string | undefined) => {
    const target = featureTarget(file, specifier);
    if (target === undefined) return;
    report(node, message(file, target, featureFolder(target.endsWith('/') ? target : `${target}/`)!));
  };
  return {
    ...Object.fromEntries(IMPORT_NODE_TYPES.map(type => [type, (node: EsNode) => check(node, importSpecifier(node))])),
    CallExpression: node => check(node, requireSpecifier(node)),
  };
}

export const bundledFeatureImport: AstRule = {
  name: 'bundled-feature-import',
  description: 'Nothing outside packages/cezar/src/features/<id>/ or plugins/<id>/ (non-test sources or *.testkit.* files) imports a file inside it (hearsay-tools/squawk#4314, hearsay-tools/squawk#4501).',
  applies,
  create: (report, { file, path = file }) => bundledFeatureImportVisitors(report, path),
};
