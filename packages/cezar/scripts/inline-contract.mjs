/**
 * Bundle private runtime contract code and declarations into the published service dist, then
 * rewrite emitted root and subpath references. Keep source imports unchanged. Remove this step
 * when private runtime resolution is no longer needed.
 *
 * Every private subpath repoints to one bundle of `packages/contract/src/index.ts`, so it exports only
 * the names that index re-exports. A module the index reaches through a named re-export (`ask.ts`
 * names a few of `ask-schema.ts`'s) keeps only those names in the bundle. The build fails when an
 * emitted import names a contract value the bundle lacks (hearsay-tools/cezarion#1431).
 *
 * The last step marks the declarations of each plugin entry stable or unstable (ADR 0087 § 3), so
 * every script that writes such declarations runs before this one.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { traverse } from '@babel/types';
import { build } from 'esbuild';
import { CONTRACT_ENTRIES, PLUGIN_CONTRACT, PURE_CONTRACT_MODULES } from '../src/plugin/contract-modules.ts';
import { declarationFile, ENTRY_STABILITY, markStability } from '../src/plugin/public-entries.ts';
import { PLUGIN_ENTRY_SUBPATHS } from '../src/plugin/resolve-hook.ts';

const here = dirname(fileURLToPath(import.meta.url));
const dist = process.argv[2] ? resolve(process.argv[2]) : join(here, '..', 'dist');
const runtimeOnly = process.argv[3] === '--runtime-only';
const contractRoot = join(here, '..', '..', 'contract');
const entry = join(contractRoot, 'src', 'index.ts');
const outdir = join(dist, 'contract');
// The bare name and every module subpath (`@open-mercato/cezar-contract/runs`, hearsay-tools/cezarion#1237).
const PRIVATE_SPEC = /(['"])@open-mercato\/cezar-contract(?:\/[^'"]*)?\1/g;
const PRIVATE_CONTRACT = /^@open-mercato\/cezar-contract(?:\/[^'"]*)?$/;

/** Emitted files that name the package — the copy happens only if it is really used. */
const referrers = [];
const scan = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (p !== outdir) scan(p);
    } else if (/\.js(?:\.map)?$/.test(entry.name) || (!runtimeOnly && entry.name.endsWith('.d.ts'))) {
      const text = readFileSync(p, 'utf8');
      if (text.includes('@open-mercato/cezar-contract') || text.includes(PLUGIN_CONTRACT)) referrers.push(p);
    }
  }
};
scan(dist);

// Emitted declarations under dist/ may reference `@hearsay-tools/squawk/plugin*`, which TypeScript
// cannot resolve while the workspace package name is `@wjarka/cezarion`. Repoint `.d.ts` module
// specifiers (`from`, `import(...)`, side-effect `import`) to the sibling `dist/plugin/<stem>.js`
// declaration without touching string-literal type constants; `.js` runtime imports stay on the
// package specifier and resolve through `installPluginResolveHook()`.
const PLUGIN_PACKAGE = '@hearsay-tools/squawk/plugin';
/** The module specifier literals of a declaration file: `from`, side-effect `import` and `import(...)` types. */
function declarationSpecifiers(text, dts = true) {
  const found = [];
  traverse(parse(text, { sourceType: 'module', plugins: [['typescript', { dts }]] }), (node) => {
    if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration'
      || node.type === 'TSImportType' || node.type === 'ImportExpression') && node.source?.type === 'StringLiteral') found.push(node.source);
  });
  return found;
}
const pluginDir = join(dist, 'plugin');
function repointPluginDecls() {
  let count = 0;
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, item.name);
      if (item.isDirectory()) {
        if (p !== outdir) walk(p);
      } else if (item.name.endsWith('.d.ts')) {
        const text = readFileSync(p, 'utf8');
        if (!text.includes(PLUGIN_PACKAGE)) continue;
        const targets = declarationSpecifiers(text).flatMap((literal) => {
          const contract = CONTRACT_ENTRIES.get(literal.value);
          if (contract) return [{ literal, path: join(outdir, `${contract}.js`) }];
          return Object.hasOwn(PLUGIN_ENTRY_SUBPATHS, literal.value)
            ? [{ literal, path: join(pluginDir, `${PLUGIN_ENTRY_SUBPATHS[literal.value]}.js`) }] : [];
        });
        if (targets.length === 0) continue;
        let next = text;
        // Replace from the end, so the offsets of earlier literals stay valid.
        for (const { literal, path } of targets.reverse()) {
          let rel = relative(dirname(p), path).replaceAll('\\', '/');
          if (!rel.startsWith('.')) rel = `./${rel}`;
          next = `${next.slice(0, literal.start)}'${rel}'${next.slice(literal.end)}`;
        }
        writeFileSync(p, next, 'utf8');
        count++;
      }
    }
  };
  walk(dist);
  return count;
}

/** State each plugin entry's stability in its declarations. `check:pack` reports a declaration file that is missing. */
function markEntries() {
  const { exports } = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
  let count = 0;
  for (const [key, target] of Object.entries(exports)) {
    const stability = ENTRY_STABILITY.get(key);
    if (stability !== 'stable' && stability !== 'unstable') continue;
    const file = join(dist, relative('dist', declarationFile(target)));
    if (!existsSync(file)) continue;
    writeFileSync(file, markStability(readFileSync(file, 'utf8'), stability), 'utf8');
    count++;
  }
  return count;
}

function finish(summary) {
  if (!runtimeOnly) {
    const repointed = repointPluginDecls();
    const marked = markEntries();
    summary += `, ${repointed} plugin declaration(s) repointed, ${marked} marked`;
  }
  console.log(`inline-contract ok — ${summary}`);
}

if (referrers.length === 0) {
  finish('no contract package references, skipping bundling');
  process.exit(0);
}

// A previous pass may have rewritten every import to point at this bundle. Only clean it before rebuilding.
rmSync(outdir, { recursive: true, force: true });

// `zod` stays external: it is a real dependency of this package, so npm resolves it normally and
// the tarball does not carry a second copy.
const bundled = await build({
  metafile: true,
  entryPoints: [entry],
  outfile: join(outdir, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  external: ['zod'],
});

// A wildcard re-export has no named import for the linker below to validate. Check its
// runtime export set before rewriting it: otherwise a missing module silently becomes the
// root bundle's unrelated exports (hearsay-tools/cezarion#1813).
const rootExports = new Set(Object.values(bundled.metafile.outputs).flatMap((output) => output.exports));
for (const file of referrers.filter((name) => name.endsWith('.js'))) {
  const wildcards = [];
  traverse(parse(readFileSync(file, 'utf8'), { sourceType: 'module' }), (node) => {
    if (node.type === 'ExportAllDeclaration' && node.source.value.startsWith('@open-mercato/cezar-contract/')) wildcards.push(node.source.value);
  });
  for (const specifier of wildcards) {
    const source = join(contractRoot, 'src', `${specifier.slice('@open-mercato/cezar-contract/'.length)}.ts`);
    const original = await build({
      entryPoints: [source], bundle: true, write: false, metafile: true,
      format: 'esm', platform: 'neutral', external: ['zod'],
    });
    const missing = Object.values(original.metafile.outputs).flatMap((output) => output.exports)
      .filter((name) => !rootExports.has(name));
    if (missing.length) {
      console.error(`inline-contract: ${relative(dist, file)} wildcard re-export of "${specifier}" loses root exports: ${missing.join(', ')}`);
      process.exit(1);
    }
  }
}

// Link every emitted importer against the bundle, as Node does when the CLI starts, before
// anything is repointed. Each specifier loads as a module of its own that re-exports the bundle,
// so esbuild's message names the subpath. Every other import stays external: only contract
// names are checked. `import-is-undefined` covers a namespace member the bundle lacks.
const bundle = join(outdir, 'index.js');
const importers = referrers.filter((p) => p.endsWith('.js'));
const gaps = importers.length === 0 ? [] : await build({
  entryPoints: importers,
  absWorkingDir: dist,
  outdir: join(dist, '.inline-contract-check'),
  write: false,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  logLevel: 'silent',
  logOverride: { 'import-is-undefined': 'error' },
  plugins: [{
    name: 'contract-exports',
    setup(check) {
      check.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return undefined;
        if (PRIVATE_CONTRACT.test(args.path) || CONTRACT_ENTRIES.has(args.path)) return { path: args.path, namespace: 'contract' };
        if (args.path.startsWith(`${PLUGIN_CONTRACT}/`)) return { errors: [{ text: `Unknown plugin contract module: ${args.path}` }] };
        if (args.namespace === 'contract') return { path: bundle };
        return { external: true };
      });
      check.onLoad({ filter: /.*/, namespace: 'contract' }, () => ({ contents: `export * from ${JSON.stringify(bundle)};` }));
    },
  }],
}).then(() => [], (error) => {
  if (!Array.isArray(error?.errors)) throw error;
  return error.errors;
});
if (gaps.length > 0) {
  for (const { text, location } of gaps) {
    const where = location ? `${join(basename(dist), location.file)}:${location.line}` : basename(dist);
    // oxlint-disable-next-line cez/regex-module-syntax -- reads esbuild's error message text, not module source.
    const name = /import "([^"]+)"/i.exec(text)?.[1];
    const subpath = /"contract:([^"]+)"/.exec(text)?.[1];
    console.error(name && subpath
      ? `inline-contract: ${where} imports "${name}" from "${subpath}", which dist/contract/index.js does not export`
      : `inline-contract: ${where}: ${text}`);
  }
  console.error('inline-contract: the bundle holds only the names packages/contract/src/index.ts re-exports. '
    + 'Re-export each name there: an `export *` of its module, or the named re-export that reaches it.');
  process.exit(1);
}

// Host plugins are not among the emitted importers. Bundle all public modules as separate
// entry points in one pass so esbuild resolves aliases, stars and erased types as in the bundle.
const publicModules = await build({
  entryPoints: Array.from(CONTRACT_ENTRIES.values(), name => join(contractRoot, 'src', `${name}.ts`)),
  outdir, write: false, metafile: true, bundle: true, splitting: true,
  format: 'esm', platform: 'neutral', external: ['zod'],
});
for (const output of Object.values(publicModules.metafile.outputs)) {
  if (!output.entryPoint) continue;
  const missing = output.exports.filter(name => !rootExports.has(name));
  if (missing.length) {
    console.error(`inline-contract: ${output.entryPoint} exports values missing from dist/contract/index.js: ${missing.join(', ')}`);
    process.exit(1);
  }
}

// A browser import must not pull in the schema barrel, even through a local re-export.
// Check the input graph before tree shaking and the emitted module edges after it.
const pureDir = join(outdir, 'pure');
const pureSources = PURE_CONTRACT_MODULES.map(name => join(contractRoot, 'src', `${name}.ts`));
const pure = await build({
  entryPoints: pureSources, outdir: pureDir, bundle: true, metafile: true,
  format: 'esm', platform: 'browser', target: 'es2022', packages: 'external',
});
for (const [file, input] of Object.entries(pure.metafile.inputs)) {
  if (!pureSources.includes(resolve(file)) || input.imports.some(edge => edge.external)) {
    throw new Error(`Unexpected dependency in pure contract: ${file} (${input.imports.map(edge => edge.path).join(', ')})`);
  }
}

// `tsc` is located through the module graph rather than a guessed `node_modules` path, because
// `typescript` is a devDependency of THIS package and may sit here or be hoisted to the workspace
// root. Via the manifest's own `bin` entry: TypeScript 7's `exports` map does not publish
// `./bin/tsc`, so resolving that subpath directly is ERR_PACKAGE_PATH_NOT_EXPORTED.
const require_ = createRequire(import.meta.url);
const tsManifest = require_.resolve('typescript/package.json');
const tscBin = join(dirname(tsManifest), require_(tsManifest).bin.tsc);

// Keep the contract's own semantic check in the browser build. Only packages need
// declarations beside the bundle and copies beside the pure browser modules.
const project = [tscBin, '--project', join(contractRoot, 'tsconfig.json')];
if (runtimeOnly) {
  execFileSync(process.execPath, [...project, '--noEmit'], { stdio: 'inherit' });
} else {
  execFileSync(process.execPath, [
    ...project, '--emitDeclarationOnly', '--declarationMap', 'false', '--sourceMap', 'false', '--outDir', outdir,
  ], { stdio: 'inherit' });
  for (const name of CONTRACT_ENTRIES.values()) {
    if (existsSync(join(outdir, `${name}.d.ts`))) continue;
    console.error(`inline-contract: tsc emitted no ${name}.d.ts — the bundled contract would ship untyped`);
    process.exit(1);
  }

  for (const name of PURE_CONTRACT_MODULES) {
    const decl = `${name}.d.ts`;
    writeFileSync(join(pureDir, decl), readFileSync(join(outdir, decl)));
  }
}
for (const file of readdirSync(pureDir)) {
  const text = readFileSync(join(pureDir, file), 'utf8');
  for (const { value } of declarationSpecifiers(text, file.endsWith('.d.ts'))) {
    if (!PURE_CONTRACT_MODULES.some(name => value === `./${name}.js`)) {
      throw new Error(`Unexpected import in pure contract ${file}: ${value}`);
    }
  }
}

for (const p of referrers) {
  let rel = relative(dirname(p), join(outdir, 'index.js')).replaceAll('\\', '/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  writeFileSync(p, readFileSync(p, 'utf8').replace(PRIVATE_SPEC, `'${rel}'`), 'utf8');
}
finish(`contract bundled${runtimeOnly ? '' : ' with declarations'}, ${referrers.length} file(s) repointed`);
