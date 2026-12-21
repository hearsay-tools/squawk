import { parse } from '@babel/parser';
import { traverse } from '@babel/types';
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const kit = resolve(root, '../web/src/plugin-kit');
const read = file => readFileSync(file, 'utf8');

/** Peers the consumer installs. Every copy of React, the router and the query client stays theirs. */
const PEERS = ['react', 'react-dom', 'react-router', '@testing-library/react', '@tanstack/react-query'];
const OUTPUTS = ['cockpit-kit.js', 'cockpit-kit-test.js', 'cockpit-kit-shared.js'];

const LOADERS = { '.ts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.jsx': 'jsx' };

// Vite's `?raw` suffix: the file's text as the default export.
const rawText = {
  name: 'raw-text',
  setup(bundler) {
    bundler.onResolve({ filter: /\?raw$/ }, async ({ path, resolveDir, kind }) => {
      const target = await bundler.resolve(path.slice(0, -'?raw'.length), { resolveDir, kind });
      return target.errors.length ? { errors: target.errors } : { path: target.path, namespace: 'raw' };
    });
    bundler.onLoad({ filter: /.*/, namespace: 'raw' }, ({ path }) => ({ contents: `export default ${JSON.stringify(read(path))}`, loader: 'js' }));
  },
};

const PARSER_PLUGINS = { '.ts': ['typescript'], '.tsx': ['typescript', 'jsx'], '.jsx': ['jsx'] };

function importTarget(node) {
  if (node.type === 'ImportExpression') return node.source;
  return node.type === 'CallExpression' && node.callee.type === 'Import' ? node.arguments[0] : undefined;
}

/** Replace each `import('<specifier>')` of the list with a deferred `require`. */
function requireDynamicImports(source, specifiers, extension) {
  const calls = [];
  traverse(parse(source, { sourceType: 'module', plugins: PARSER_PLUGINS[extension] ?? [] }), node => {
    const target = importTarget(node);
    if (target?.type === 'StringLiteral' && specifiers.includes(target.value)) calls.push({ node, specifier: target.value });
  });
  return calls.sort((a, b) => b.node.start - a.node.start).reduce((text, { node, specifier }) =>
    `${text.slice(0, node.start)}Promise.resolve().then(() => require(${JSON.stringify(specifier)}))${text.slice(node.end)}`, source);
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

const options = out => ({
  entryPoints: { 'cockpit-kit': resolve(kit, 'index.ts'), 'cockpit-kit-test': resolve(kit, 'test.tsx') },
  outdir: out, chunkNames: 'cockpit-kit-shared', bundle: true, splitting: true, metafile: true, absWorkingDir: root,
  platform: 'browser', format: 'esm', target: 'es2022', jsx: 'automatic', loader: { '.css': 'empty' },
  tsconfig: resolve(root, '../web/tsconfig.json'), external: PEERS, logLevel: 'silent',
  // Vite replaces these in the cockpit. A published test runtime is never the e2e build.
  define: { 'import.meta.env': JSON.stringify({ DEV: false, PROD: true, MODE: 'production' }) },
});

async function dynamicImports(out) {
  const { metafile } = await build({ ...options(out), chunkNames: '[name]-[hash]', write: false, plugins: [rawText] });
  const found = new Map();
  for (const [file, { imports }] of Object.entries(metafile.inputs)) {
    const specifiers = imports.filter(item => item.kind === 'dynamic-import').map(item => item.original);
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
export async function buildCockpitKitRuntime(out = resolve(root, 'dist')) {
  const lazy = await dynamicImports(out);
  const { metafile } = await build({ ...options(out), plugins: [rawText, lazyRequire(lazy)] });
  const outputs = Object.keys(metafile.outputs).map(file => resolve(root, file)).sort();
  const expected = OUTPUTS.map(name => resolve(out, name)).sort();
  if (outputs.join('\n') !== expected.join('\n')) throw new Error(`Unexpected cockpit kit outputs: ${outputs.join(', ')}`);
  return outputs;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await buildCockpitKitRuntime(process.argv[2] ? resolve(process.argv[2]) : undefined);
