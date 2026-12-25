import { parse } from '@babel/parser';
import { traverse } from '@babel/types';
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readProductIdentity } from '../../web/product-identity.ts';
import { COCKPIT_LIBRARIES } from '../src/plugin/cockpit-modules.ts';

const root = resolve(import.meta.dirname, '..');
const kit = resolve(root, '../web/src/plugin-kit');
const read = file => readFileSync(file, 'utf8');

/** Peers the consumer installs. Every copy of React, the router and the query client stays theirs. */
const PEERS = [...COCKPIT_LIBRARIES, '@testing-library/react'];
const OUTPUTS = ['cockpit-kit.js', 'cockpit-kit-test.js', 'cockpit-kit-shared.js'];

const LOADERS = { '.ts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.jsx': 'jsx' };

// Vite's `?raw` suffix copies a library's text into the cockpit, e.g. Mermaid for HTML reports.
// The test runtime leaves that text out: each load fails, and the report keeps the library blocked.
const RAW = /\?raw$/;
const unavailable = specifier => `Promise.reject(new Error(${JSON.stringify(`${specifier} is not part of the cockpit-kit test runtime`)}))`;

// The first pass lists each lazy `?raw` load; the second rewrites every one, so any it meets is an error.
function rawImports(firstPass) {
  return {
    name: 'raw-imports',
    setup(bundler) {
      bundler.onResolve({ filter: RAW }, ({ path, kind }) => firstPass && kind === 'dynamic-import'
        ? { path, namespace: 'raw' }
        : { errors: [{ text: `${path}: the cockpit-kit test runtime loads no ?raw text` }] });
      bundler.onLoad({ filter: /.*/, namespace: 'raw' }, () => ({ contents: '', loader: 'js' }));
    },
  };
}

const PARSER_PLUGINS = { '.ts': ['typescript'], '.tsx': ['typescript', 'jsx'], '.jsx': ['jsx'] };

function importTarget(node) {
  if (node.type === 'ImportExpression') return node.source;
  return node.type === 'CallExpression' && node.callee.type === 'Import' ? node.arguments[0] : undefined;
}

/** Replace each `import('<specifier>')` of the list with a deferred `require`, or a failed `?raw` load. */
function requireDynamicImports(source, specifiers, extension) {
  const calls = [];
  traverse(parse(source, { sourceType: 'module', plugins: PARSER_PLUGINS[extension] ?? [] }), node => {
    const target = importTarget(node);
    if (target?.type === 'StringLiteral' && specifiers.includes(target.value)) calls.push({ node, specifier: target.value });
  });
  return calls.sort((a, b) => b.node.start - a.node.start).reduce((text, { node, specifier }) =>
    `${text.slice(0, node.start)}${RAW.test(specifier) ? unavailable(specifier) : `Promise.resolve().then(() => require(${JSON.stringify(specifier)}))`}${text.slice(node.end)}`, source);
}

// Each import() starts another chunk. A require() keeps the module in the shared chunk and
// still defers its evaluation to the first call.
function lazyRequire(dynamicImports) {
  return {
    name: 'lazy-require',
    setup(bundler) {
      bundler.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, ({ path }) => {
        const specifiers = dynamicImports.get(path);
        if (!specifiers) return undefined;
        const extension = extname(path);
        return { contents: requireDynamicImports(read(path), specifiers, extension), loader: LOADERS[extension], resolveDir: dirname(path) };
      });
    },
  };
}

const ENTRIES = { 'cockpit-kit': resolve(kit, 'index.ts'), 'cockpit-kit-test': resolve(kit, 'test.tsx') };

// Every constant Vite defines in the cockpit build. A published test runtime is never the e2e build.
const buildConstants = () => ({
  'import.meta.env': JSON.stringify({ DEV: false, PROD: true, MODE: 'production' }),
  __PRODUCT_IDENTITY__: JSON.stringify(readProductIdentity()),
});

const options = (out, entryPoints, define) => ({
  entryPoints, outdir: out, chunkNames: 'cockpit-kit-shared', bundle: true, splitting: true, minify: true, metafile: true, absWorkingDir: root,
  platform: 'browser', format: 'esm', target: 'es2022', jsx: 'automatic', loader: { '.css': 'empty' },
  tsconfig: resolve(root, '../web/tsconfig.json'), external: PEERS, logLevel: 'silent', define,
});

const AMBIENT = /^\s*declare\s+const\s+([A-Za-z_$][\w$]*)/gm;

/** A bundled `declare const` has no value at run time unless the build defines it. */
function undefinedConstants(metafile, define) {
  const names = Object.keys(metafile.inputs).filter(file => /\.tsx?$/.test(file) && !file.includes('node_modules/'))
    .flatMap(file => [...read(resolve(root, file)).matchAll(AMBIENT)].map(match => match[1]));
  return [...new Set(names)].filter(name => !(name in define)).sort();
}

// An external import() needs no chunk and stays as it is: a require() of it would throw in ESM.
async function dynamicImports(out, entryPoints, define) {
  const { metafile } = await build({ ...options(out, entryPoints, define), chunkNames: '[name]-[hash]', write: false, plugins: [rawImports(true)] });
  const found = new Map();
  for (const [file, { imports }] of Object.entries(metafile.inputs)) {
    const specifiers = imports.filter(item => item.kind === 'dynamic-import' && !item.external).map(item => item.original);
    if (specifiers.length) found.set(resolve(root, file), specifiers);
  }
  return found;
}

/**
 * The Node and jsdom runtime of `@hearsay-tools/squawk/cockpit-kit` and its test kit. One
 * code-split build puts every module both entries reach in one shared chunk, so a screen and
 * its test share one ProjectScopeContext and one API transport. The browser keeps Vite's
 * import-mapped build.
 */
export async function buildCockpitKitRuntime(out = resolve(root, 'dist'), entryPoints = ENTRIES) {
  const define = buildConstants();
  const lazy = await dynamicImports(out, entryPoints, define);
  const { metafile } = await build({ ...options(out, entryPoints, define), plugins: [rawImports(false), lazyRequire(lazy)] });
  const missing = undefinedConstants(metafile, define);
  if (missing.length) throw new Error(`The cockpit-kit runtime does not define: ${missing.join(', ')}`);
  const required = Object.values(metafile.outputs).flatMap(({ imports }) => imports.filter(item => item.external && item.kind === 'require-call'));
  if (required.length) throw new Error(`ESM cannot require external modules: ${required.map(item => item.path).join(', ')}`);
  const outputs = Object.keys(metafile.outputs).map(file => resolve(root, file)).sort();
  const expected = OUTPUTS.map(name => resolve(out, name)).sort();
  if (outputs.join('\n') !== expected.join('\n')) throw new Error(`Unexpected cockpit kit outputs: ${outputs.join(', ')}`);
  return outputs;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await buildCockpitKitRuntime(process.argv[2] ? resolve(process.argv[2]) : undefined);
