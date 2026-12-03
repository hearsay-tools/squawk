import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { traverse, VISITOR_KEYS, type Expression, type Node } from '@babel/types';
import { build } from 'esbuild';

function unreadable(file: string): never {
  throw new Error(`${file}: a module load whose target is not a literal import specifier`);
}

function staticImport(node: Node): string | undefined {
  if (node.type === 'ImportDeclaration') {
    const typeOnly = node.importKind === 'type' ||
      (node.specifiers.length > 0 && node.specifiers.every(spec => spec.type === 'ImportSpecifier' && spec.importKind === 'type'));
    return typeOnly ? undefined : node.source.value;
  }
  if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source) {
    return node.exportKind === 'type' ? undefined : node.source.value;
  }
  if (node.type === 'TSImportEqualsDeclaration' && node.moduleReference.type === 'TSExternalModuleReference') {
    return node.importKind === 'type' ? undefined : node.moduleReference.expression.value;
  }
  return undefined;
}

function dynamicLoad(node: Node, file: string): string | undefined {
  if (node.type === 'ImportExpression') return node.source.type === 'StringLiteral' ? node.source.value : unreadable(file);
  if (node.type !== 'CallExpression') return undefined;
  if (node.callee.type === 'Identifier' && node.callee.name === 'require') return unreadable(file);
  if (node.callee.type !== 'Import') return undefined;
  const [target] = node.arguments;
  return target?.type === 'StringLiteral' ? target.value : unreadable(file);
}

/** Every module a TypeScript source loads at run time: static imports (side-effect ones too),
 *  `export ... from` and `import()` with a literal specifier. Type-only imports and exports are
 *  left out. A form whose target cannot be read, such as `import(name)` or `require`, throws, so
 *  a guard built on this list fails closed (hearsay-tools/cezarion#3242). */
export function runtimeImports(source: string, file = 'source'): string[] {
  const tree = parse(source, { sourceType: 'module', plugins: ['typescript'] });
  const found: string[] = [];
  traverse(tree, (node) => {
    const specifier = staticImport(node) ?? dynamicLoad(node, file);
    if (specifier !== undefined) found.push(specifier);
  });
  return found;
}

const ANY_EXTENSION = /\.[^./]+$/;

/** The modules in `dir` that `file` loads and whose name `name` matches, as file names. Each
 *  relative specifier is resolved against `file` first, so `././x.ts` and `../dir/x.ts` name the
 *  same module as `./x.ts`. A relative load with a query or a hash, or one that names a matching
 *  module by any other extension or by none (the resolver tries extensions), throws: the guard
 *  cannot tell what it loads. */
export function moduleImports(file: URL, dir: URL, name: RegExp): string[] {
  const path = fileURLToPath(file);
  const dirPath = fileURLToPath(dir).replace(/[/\\]+$/, '');
  const found: string[] = [];
  for (const specifier of runtimeImports(readFileSync(path, 'utf8'), basename(path))) {
    if (!specifier.startsWith('.')) continue;
    const target = new URL(specifier, file);
    if (target.search || target.hash) throw new Error(`${basename(path)}: ${specifier} carries a query or a hash`);
    const targetPath = fileURLToPath(target);
    if (dirname(targetPath) !== dirPath) continue;
    const module = basename(targetPath);
    if (name.test(module)) found.push(module);
    else if (name.test(`${module}.ts`) || name.test(module.replace(ANY_EXTENSION, '.ts'))) {
      throw new Error(`${basename(path)}: ${specifier} names a module by another extension or none`);
    }
  }
  return found;
}

/** The modules in the file's own directory that the file loads and whose name `name` matches, as
 *  file names. Same resolution and throws as `moduleImports`. */
export function siblingImports(file: URL, name: RegExp): string[] {
  return moduleImports(file, new URL('.', file), name);
}

/** How a source binds names from a module. `static`: an import declaration. `import`: `await import('x')`.
 *  `import-url`: `await import(new URL('x', base))`. `load`: `await load('x')`, a local helper that imports
 *  a built module by its path. */
export type ModuleLoadForm = 'static' | 'import' | 'import-url' | 'load';

export interface ModuleLoad {
  form: ModuleLoadForm;
  specifier: string;
  /** The bound names, in source order: imported names, or the destructured keys. */
  names: string[];
}

const literal = (node: Node | undefined): string | undefined => node?.type === 'StringLiteral' ? node.value : undefined;

function unwrap(expression: Expression): Node {
  let node: Node = expression;
  for (;;) {
    if (node.type === 'AwaitExpression') node = node.argument;
    else if (node.type === 'TSAsExpression' || node.type === 'ParenthesizedExpression') node = node.expression;
    else return node;
  }
}

function boundLoad(init: Expression): Omit<ModuleLoad, 'names'> | undefined {
  const call = unwrap(init);
  if (call.type === 'ImportExpression') {
    const direct = literal(call.source);
    if (direct !== undefined) return { form: 'import', specifier: direct };
    const url = call.source.type === 'NewExpression' && call.source.callee.type === 'Identifier' && call.source.callee.name === 'URL'
      ? literal(call.source.arguments[0]) : undefined;
    return url === undefined ? undefined : { form: 'import-url', specifier: url };
  }
  if (call.type !== 'CallExpression' || call.callee.type !== 'Identifier' || call.callee.name !== 'load') return undefined;
  const path = literal(call.arguments[0]);
  return path === undefined ? undefined : { form: 'load', specifier: path };
}

const keyName = (key: Node): string | undefined => key.type === 'Identifier' ? key.name : literal(key);

/** Every import declaration and every `const { a, b } = await <load>` in a JavaScript or TypeScript
 *  source, read from its syntax tree, with the names each binds. Unlike `runtimeImports`, it lists
 *  only the forms it can read and skips the rest: a guard that must see every load a file makes
 *  uses `runtimeImports`, which fails closed. */
export function moduleLoads(source: string): ModuleLoad[] {
  const tree = parse(source, { sourceType: 'module', plugins: ['typescript'] });
  const found: ModuleLoad[] = [];
  traverse(tree, (node) => {
    if (node.type === 'ImportDeclaration') {
      const names = node.specifiers.flatMap((spec) => spec.type === 'ImportSpecifier' ? [keyName(spec.imported) ?? ''] : [spec.local.name]);
      found.push({ form: 'static', specifier: node.source.value, names });
      return;
    }
    if (node.type !== 'VariableDeclarator' || node.id.type !== 'ObjectPattern' || !node.init) return;
    const load = boundLoad(node.init);
    if (!load) return;
    const names = node.id.properties.map((property) => property.type === 'ObjectProperty' ? keyName(property.key) ?? '' : '...');
    found.push({ ...load, names });
  });
  return found;
}

/** What makes a file a standalone Node process entry. `bin`: a package `bin`, mapped from `dist/` to its
 *  source. `main-guard`: a module with a shebang or a top-level `process.argv[1]` and `import.meta` guard.
 *  `script`: any non-test module in a scripts folder. `fixture-server`: a browser e2e fixture server. */
export type ProcessEntryKind = 'bin' | 'main-guard' | 'script' | 'fixture-server';

export interface ProcessEntryRoot {
  kind: ProcessEntryKind;
  /** A repo-relative glob. */
  glob: string;
}

/** Where process entries live. Squeal's `inputs` for the entry guards cover each glob, so an edit there
 *  reruns them; `module-imports.testkit.test.ts` keeps the two in step. Main-guard modules are read in
 *  `packages/cezar/src` only: `packages/contract` and `packages/api-client` are Node-free and
 *  `packages/web/src` is the browser cockpit, so no Node process starts there, and a wider glob would
 *  rerun the guards on every cockpit edit. Every workspace's `scripts/` folder is read. */
export const PROCESS_ENTRY_ROOTS: readonly ProcessEntryRoot[] = [
  { kind: 'bin', glob: 'packages/*/package.json' },
  { kind: 'main-guard', glob: 'packages/cezar/src/**/*.{ts,tsx,mjs,js}' },
  { kind: 'main-guard', glob: 'packages/cezar/test/e2e/support/*.{ts,mjs,js}' },
  { kind: 'script', glob: 'packages/*/scripts/*.{ts,mjs,js}' },
  { kind: 'script', glob: 'scripts/*.{ts,mjs,js}' },
  { kind: 'script', glob: '.ai/scripts/**/*.{ts,mjs,js}' },
  { kind: 'fixture-server', glob: 'packages/web/e2e/*-server.{ts,mjs,js}' },
];

export interface ProcessEntry {
  /** Repo-relative, with forward slashes on every host. */
  path: string;
  kind: ProcessEntryKind;
  /** The loads `moduleLoads` reads from the entry's own source. */
  loads: ModuleLoad[];
}

const isTestModule = (file: string) => /\.test\.|\.testkit\.|\.e2e\.|\.d\.[cm]?ts$/.test(file);
const slashes = (path: string) => path.split(sep).join('/');

/** Whether a top-level statement reads both `process.argv[1]` and `import.meta`: the main guard. */
function hasMainGuard(file: string, source: string): boolean {
  const tree = parse(source, { sourceType: 'module', plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'] });
  return tree.program.body.some(statement => {
    let argv = false;
    let meta = false;
    traverse(statement, node => {
      if (node.type === 'MetaProperty' && node.meta.name === 'import' && node.property.name === 'meta') meta = true;
      if (node.type === 'MemberExpression' && node.computed && node.property.type === 'NumericLiteral' && node.property.value === 1
        && node.object.type === 'MemberExpression' && node.object.object.type === 'Identifier' && node.object.object.name === 'process'
        && node.object.property.type === 'Identifier' && node.object.property.name === 'argv') argv = true;
    });
    return argv && meta;
  });
}

function binEntries(root: string, manifest: string): string[] {
  const { bin } = JSON.parse(readFileSync(join(root, manifest), 'utf8')) as { bin?: string | Record<string, string> };
  const bins = typeof bin === 'string' ? [bin] : Object.values(bin ?? {});
  return bins.map(path => slashes(join(dirname(manifest), path.replace(/^(?:\.\/)?dist\//, 'src/').replace(/\.js$/, '.ts'))));
}

function isMainGuarded(root: string, file: string): boolean {
  const source = readFileSync(join(root, file), 'utf8');
  // Plain-text pre-filter: only a file that names process.argv can hold the main guard.
  return source.startsWith('#!') || (source.includes('process.argv') && hasMainGuard(file, source));
}

/** Every standalone Node process entry in the repository under `root`, sorted by path. Each file
 *  matches the first root in `PROCESS_ENTRY_ROOTS` that holds it. Tests, testkits and type
 *  declarations are never entries. */
export function processEntries(root: string): ProcessEntry[] {
  const kinds = new Map<string, ProcessEntryKind>();
  for (const { kind, glob } of PROCESS_ENTRY_ROOTS) {
    const files = globSync(glob, { cwd: root }).map(slashes).sort();
    const found = kind === 'bin' ? files.flatMap(manifest => binEntries(root, manifest))
      : files.filter(file => !isTestModule(file) && (kind !== 'main-guard' || isMainGuarded(root, file)));
    for (const file of found) if (!kinds.has(file)) kinds.set(file, kind);
  }
  return [...kinds].sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([path, kind]) => ({ path, kind, loads: moduleLoads(readFileSync(join(root, path), 'utf8')) }));
}

/** The files under `root` that start a Node process but sit outside `PROCESS_ENTRY_ROOTS`: a module
 *  with a shebang or a top-level `argv[1]` guard among the files Git tracks or would track. A guard
 *  checks that none reaches this source tree, so an entry cannot hide outside the inventory. */
export function strayProcessEntries(root: string): ProcessEntry[] {
  const known = new Set(processEntries(root).map(({ path }) => path));
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(file => /\.(?:[cm]?[jt]s|tsx)$/.test(file) && !isTestModule(file) && !known.has(file)
      && existsSync(join(root, file)) && isMainGuarded(root, file))
    .sort().map(path => ({ path, kind: 'main-guard' as const, loads: moduleLoads(readFileSync(join(root, path), 'utf8')) }));
}

/** The `packages/cezar/src` module a load of the built package names, repo-relative, or undefined.
 *  A `load('x.js')` or `import(new URL('x.js', distUrl))` names a module by its path under `dist/`;
 *  a literal `.../dist/x.js` specifier names it by a path that passes through `dist/`. */
export function builtModuleSource(load: ModuleLoad): string | undefined {
  const underDist = load.form === 'load' || load.form === 'import-url'
    ? load.specifier.replace(/^(?:\.\.?\/)*(?:packages\/cezar\/)?dist\//, '')
    : /(?:^|\/)dist\/(.+)$/.exec(load.specifier)?.[1];
  if (underDist === undefined || underDist.startsWith('.') || !underDist.endsWith('.js')) return undefined;
  return `packages/cezar/src/${underDist.replace(/\.js$/, '.ts')}`;
}

/** Each file's source closure: the file and every repo-relative module it reaches through static and
 *  literal dynamic imports. A built `dist/` module is the installed program, not this source tree, so it
 *  is never bundled. */
export async function sourceClosures(root: string, files: readonly string[]): Promise<Map<string, Set<string>>> {
  const result = await build({
    entryPoints: files.map(file => join(root, file)), absWorkingDir: root, bundle: true, write: false, metafile: true,
    platform: 'node', format: 'esm', packages: 'external', outdir: join(root, '.closure'), logLevel: 'silent',
    plugins: [{ name: 'dist', setup: build => build.onResolve({ filter: /(?:^|\/)dist\// }, args => ({ path: args.path, external: true })) }],
  });
  const fromRoot = (path: string) => slashes(relative(root, join(root, path)));
  const byFile = new Map<string, Set<string>>();
  for (const output of Object.values(result.metafile.outputs)) {
    if (output.entryPoint) byFile.set(fromRoot(output.entryPoint), new Set(Object.keys(output.inputs).map(fromRoot)));
  }
  return byFile;
}

/** Each entry's source closure (`sourceClosures`), plus the closure of each built module it loads (see
 *  `builtModuleSource`), unless `followBuilt` is false. */
export async function entryClosures(root: string, entries: readonly ProcessEntry[], followBuilt = true): Promise<Map<string, Set<string>>> {
  const built = new Map(entries.map(entry => [entry.path, (followBuilt ? entry.loads : []).map(builtModuleSource)
    .filter((source): source is string => source !== undefined && existsSync(join(root, source)))]));
  const byFile = await sourceClosures(root, [...new Set([...entries.map(entry => entry.path), ...[...built.values()].flat()])]);
  return new Map(entries.map(entry => [entry.path,
    new Set([entry.path, ...[entry.path, ...built.get(entry.path)!].flatMap(file => [...byFile.get(file) ?? []])])]));
}

/** The scripts another entry's closure reaches: shared helpers such as `benchmark-runtime.ts`. A guard
 *  checks the entries that start them, not the helpers. */
export function helperScripts(entries: readonly ProcessEntry[], closures: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  return new Set(entries.filter(entry => entry.kind === 'script'
    && entries.some(other => other.path !== entry.path && closures.get(other.path)?.has(entry.path))).map(entry => entry.path));
}

/** Whether the entry binds `name` from a module whose specifier `module` matches, in any load form, or
 *  only through `import()` and built-module loads when `dynamicOnly` is set. */
export function bindsFrom(entry: ProcessEntry, name: string, module: RegExp, dynamicOnly = false): boolean {
  return entry.loads.some(load => (!dynamicOnly || load.form !== 'static') && load.names.includes(name) && module.test(load.specifier));
}

const FUNCTION = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod', 'ClassMethod', 'ClassPrivateMethod']);

function calleeName(callee: Node): string | undefined {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') return callee.property.name;
  return undefined;
}

/** One call a module makes when it starts: the callee name (`x.f()` counts as `f`), and whether the
 *  module awaits its result (`await f()`). */
export interface StartupCall {
  name: string;
  awaited: boolean;
}

/** The functions a module calls when it starts, in source order.
 *  A call counts when a top-level statement makes it outside any function body, or when it sits in a
 *  top-level function declaration that a counted call reaches, expanded where that call stands. `started`
 *  names exported functions a caller runs at its own startup; their calls follow the top-level ones. */
export function startupCalls(source: string, started: readonly string[] = []): StartupCall[] {
  const tree = parse(source, { sourceType: 'module', plugins: ['typescript'] });
  const declared = new Map<string, Node>();
  const topLevel: Node[] = [];
  for (const statement of tree.program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type === 'FunctionDeclaration' && declaration.id) declared.set(declaration.id.name, declaration.body);
    else topLevel.push(statement);
  }
  const calls: StartupCall[] = [];
  const expanded = new Set<string>();
  const call = (name: string, awaited: boolean): void => {
    calls.push({ name, awaited });
    const body = declared.get(name);
    if (!body || expanded.has(name)) return;
    expanded.add(name);
    walk(body);
  };
  const walk = (node: Node, awaited = false): void => {
    if (FUNCTION.has(node.type)) return;
    if (node.type === 'AwaitExpression') return walk(node.argument, true);
    for (const key of VISITOR_KEYS[node.type] ?? []) {
      const value = (node as unknown as Record<string, unknown>)[key];
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child === 'object' && typeof (child as Node).type === 'string') walk(child as Node);
      }
    }
    const name = node.type === 'CallExpression' ? calleeName(node.callee) : undefined;
    if (name !== undefined) call(name, awaited);
  };
  for (const statement of topLevel) walk(statement);
  for (const name of started) call(name, false);
  return calls;
}
