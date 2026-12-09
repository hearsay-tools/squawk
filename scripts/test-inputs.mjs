// Path rules for the changed-test selection in scripts/test-changed.mjs.
// Each changed path is configuration (full suite), source (import graph), a
// snapshot (its test), an input a declared test reads (that test), an input no
// Vitest test reads (nothing), or unmapped (full suite). Declared readers come
// from squeal.config.json `inputs`, the table Squeal's own selection uses.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, matchesGlob, posix } from 'node:path';

// The four unit projects' include patterns (packages/*/vitest.config.ts).
export const VITEST_TEST = 'packages/{api-client,cezar,contract,web}/src/**/*.test.{ts,tsx}';

// Paths that no Vitest test reads and no Vitest run loads. A Vitest test that
// reads one is declared in squeal.config.json `inputs`, and
// scripts/test-inputs.test.mjs fails when an undeclared reader appears. The
// files the Vitest configuration loads are configuration first.
export const NO_VITEST_READER = [
  '.github/mutants/**', '.github/workflows/**', '.github/scripts/**', '.github/cockpit-test-durations.json',
  '.ai/skills/**', 'scripts/*.test.mjs',
];

// Inputs every Vitest run loads: manifests, the lockfile, TypeScript and Vitest
// configuration. The files these configurations import are added by a walk.
const CONFIGURATION = [
  'package.json', 'packages/*/package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.node-version',
  '**/tsconfig*.json', '**/vitest.config.*', '**/vitest.setup.*', '**/vite.config.*',
];
const CONFIGURATION_ROOTS = [
  'vitest.config.ts',
  ...['api-client', 'cezar', 'contract', 'web'].flatMap(name => [`packages/${name}/vitest.config.ts`, `packages/${name}/vitest.setup.ts`]),
];

// Ordinary TS/JS source that Vitest's import graph covers. Fixtures, snapshots,
// test directories and vite/vitest/setup inputs are not graph members.
export function isSource(path) {
  return /^packages\/(?:cezar|web|api-client)\/src\/.+\.(?:ts|tsx|js|jsx|mjs)$/.test(path)
    && !/(?:^|\/)(?:__fixtures__|fixtures|__snapshots__|test)(?:\/|$)/.test(path)
    && !/(?:^|\/)(?:vitest|vite|setup)[^/]*\.[cm]?[jt]s$/.test(path);
}

// Printable ASCII without quotes or backslashes: avoids Git's quoted-filename ambiguity.
const isPlain = path => /^[\x21-\x7e]+$/.test(path) && !/["\\]/.test(path);

const snapshotTest = path => /^(packages\/.+)\/__snapshots__\/([^/]+\.test\.tsx?)\.snap$/.exec(path)?.slice(1).join('/');

export function readInputs(cwd) {
  const file = join(cwd, 'squeal.config.json');
  if (!existsSync(file)) return [];
  return inputRows(JSON.parse(readFileSync(file, 'utf8')).inputs);
}

const inputRows = (inputs = {}) => Object.entries(inputs).map(([test, globs]) => ({ test, globs }));

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;

function resolveImport(cwd, from, specifier) {
  let target;
  if (specifier.startsWith('.')) target = posix.join(posix.dirname(from), specifier);
  else if (specifier.startsWith('@/') && from.startsWith('packages/web/')) target = `packages/web/src/${specifier.slice(2)}`;
  else return null;
  const stem = target.replace(/\.(?:js|mjs|cjs)$/, '');
  const candidates = [target, `${stem}.ts`, `${stem}.tsx`, `${target}.ts`, `${target}.tsx`, `${target}.mjs`, `${target}.js`, `${target}/index.ts`];
  return { file: candidates.find(candidate => existsSync(join(cwd, candidate))), candidates };
}

// The local files the Vitest configuration and setup files import, transitively.
export function configurationClosure(cwd) {
  const seen = new Set();
  const queue = CONFIGURATION_ROOTS.filter(path => existsSync(join(cwd, path)));
  while (queue.length) {
    const path = queue.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    for (const [, specifier] of readFileSync(join(cwd, path), 'utf8').matchAll(IMPORT)) {
      const target = resolveImport(cwd, path, specifier);
      if (target?.file) { if (!seen.has(target.file)) queue.push(target.file); }
      // A deleted import is still configuration: every path it could have been stays in the set.
      else if (target) for (const candidate of target.candidates) seen.add(candidate);
    }
  }
  return seen;
}

const describeFull = list => `${list[0][0]}: ${list[0][1]}${list.length > 1 ? ` (+${list.length - 1} more)` : ''}`;

// One path's rule: `full` names why it needs the full suite; otherwise
// `source` marks an import-graph member and `tests` lists the tests it selects.
function classifyPath(path, { inputs, configuration, expand }) {
  if (!isPlain(path)) return { full: 'Unusual path' };
  const vitest = inputs.filter(({ test }) => matchesGlob(test, VITEST_TEST));
  const readers = vitest.filter(({ globs }) => globs.some(glob => matchesGlob(path, glob))).flatMap(({ test }) => expand(test));
  // Source a setup file imports keeps its import-graph selection, as before.
  if (isSource(path)) return { source: true, tests: readers };
  if (configuration.has(path) || CONFIGURATION.some(glob => matchesGlob(path, glob))) return { full: 'Vitest configuration input' };
  const snapshot = snapshotTest(path);
  if (snapshot && matchesGlob(snapshot, VITEST_TEST)) return { tests: [snapshot, ...readers] };
  // A baseline selects its readers only when a test declares the baseline by its exact
  // path: a wildcard such as packages/*/src/**/*.json also matches baselines that test never reads.
  if (path.endsWith('.baseline.json')) {
    const declared = vitest.filter(({ globs }) => globs.includes(path)).flatMap(({ test }) => expand(test));
    if (declared.length) return { tests: declared };
  }
  if (path.startsWith('packages/')) return { full: 'Package input outside the import graph' };
  if (readers.length || NO_VITEST_READER.some(glob => matchesGlob(path, glob))) return { tests: readers };
  return { full: 'Unmapped input' };
}

// Every TS/JS file under packages/*/src; Git's `*` crosses directories.
export const SOURCE_PATHSPECS = ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts'].map(extension => `packages/*/src/*.${extension}`);

// Package files that name one of `paths` as `/<name>.`, `/<name>'` or `/<name>"`: an
// import, re-export or vi.mock path. A text match, so a shared name over-selects.
function namers(cwd, paths) {
  const patterns = paths.flatMap(path => {
    const name = posix.basename(path).replace(/\.[^.]+$/, '');
    return ['.', "'", '"'].flatMap(end => ['-e', `/${name}${end}`]);
  });
  try {
    return execFileSync('git', ['grep', '-l', '--untracked', '-F', ...patterns, '--', ...SOURCE_PATHSPECS],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 }).split('\n').filter(Boolean);
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
}

// A walk this wide selects most of the suite anyway: the caller runs it all.
export const IMPORTER_WALK_LIMIT = 300;

// The Vitest tests that reach one of `modules` through a chain of files that name the
// next one, directly or through helpers. Returns null when the walk passes
// IMPORTER_WALK_LIMIT modules. Vitest's import graph has no node for a deleted file,
// so its unchanged importers would otherwise drop out of the selection.
export function testsReaching(cwd, modules) {
  const tests = new Set();
  const seen = new Set(modules);
  let frontier = modules;
  while (frontier.length) {
    const next = [];
    for (const file of namers(cwd, frontier)) {
      if (matchesGlob(file, VITEST_TEST)) tests.add(file);
      else if (!seen.has(file)) { seen.add(file); next.push(file); }
    }
    if (seen.size > IMPORTER_WALK_LIMIT) return null;
    frontier = next;
  }
  return [...tests].sort();
}

// An `inputs` key names one test file or a glob of them: a glob key selects each test file it matches.
function testKeyExpander(cwd) {
  let tests;
  return key => {
    if (!/[*?[{]/.test(key)) return [key];
    tests ??= execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_PATHSPECS],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(path => matchesGlob(path, VITEST_TEST));
    return tests.filter(path => matchesGlob(path, key));
  };
}

// Classifies changed, non-docs paths. A path may be deleted: deleted source
// selects its changed importers through the import graph and its unchanged ones,
// direct or through helpers, through testsReaching.
export function classify(paths, cwd) {
  const context = { inputs: readInputs(cwd), configuration: configurationClosure(cwd), expand: testKeyExpander(cwd) };
  const sources = [];
  const tests = new Set();
  const full = [];
  for (const path of paths) {
    const rule = classifyPath(path, context);
    if (rule.full) full.push([rule.full, path]);
    if (rule.source) sources.push(path);
    for (const test of rule.tests ?? []) tests.add(test);
  }
  if (full.length) return { full: describeFull(full) };
  const deleted = sources.filter(path => !existsSync(join(cwd, path)));
  const reaching = deleted.length ? testsReaching(cwd, deleted) : [];
  if (!reaching) return { full: `Deleted source with more than ${IMPORTER_WALK_LIMIT} transitive importers: ${deleted[0]}` };
  for (const test of reaching) tests.add(test);
  return { sources, tests: [...tests].sort() };
}

// Keeps declared tests that exist, so a stale declaration selects nothing.
export const existingTests = (cwd, tests) => tests.filter(test => existsSync(join(cwd, test)));

/**
 * The root node:test files that `paths` select, as Squeal selects them: a changed test file
 * itself, and each test whose squeal.config.json `inputs` row (a file or a glob of files) has a
 * glob matching a changed path. `argv` is the root node:test project's Node arguments; a config
 * without a root project selects nothing.
 */
export function nodeTestReaders(paths, cwd) {
  const file = join(cwd, 'squeal.config.json');
  const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const project = (config.nodeTest ?? []).find(entry => !entry.cwd);
  if (!project) return { argv: [], files: [] };
  const listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 }).split('\0');
  const tests = listed.filter(path => project.include.some(glob => matchesGlob(path, glob)) && existsSync(join(cwd, path)));
  // One read of the configuration: the project and the input rows come from the same snapshot.
  const rows = inputRows(config.inputs).filter(({ globs }) => paths.some(path => globs.some(glob => matchesGlob(path, glob))));
  const files = tests.filter(test => paths.includes(test) || rows.some(row => matchesGlob(test, row.test)));
  return { argv: project.argv ?? [], files: [...new Set(files)].sort() };
}

// Tripwire for directory listings and copies (hearsay-tools/squawk#5194). Squeal records a recursive copy as
// one read of its source directory, and its per-path selection leaves out a test whose only record of a new
// file is a listing. So a Vitest file that lists or copies a repo directory declares that directory's files
// in squeal.config.json `inputs`. A text scan: it follows same-file `const` and assignment chains from the
// call's first argument to `import.meta` or `repoRoot`; a path built any other way is missed.
const LIST_CALL = /(?<![\w$])(?:[\w$]+\.)*(readdirSync|readdir|opendirSync|opendir|cpSync|cp|globSync|glob)\(/g;
const DEFINITION = /^\s*(?:(?:export\s+)?(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(.+?);?\s*$/;
const RESOLVE_DEPTH = 6;

// The text between `(` at `open` and its closing parenthesis, split at top-level commas.
function callArguments(text, open) {
  const args = [];
  let depth = 0, start = open + 1, quote = null;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote && text[i - 1] !== '\\') quote = null; continue; }
    if (`'"\``.includes(c)) quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && depth-- === 0) { args.push(text.slice(start, i).trim()); return args; }
    else if (c === ',' && depth === 0) { args.push(text.slice(start, i).trim()); start = i + 1; }
  }
  return [...args, text.slice(start).trim()];
}

const repoPath = path => {
  const normal = posix.normalize(path).replace(/\/$/, '');
  return normal === '.' ? '' : normal;
};

// `{ dir }` for a repo directory the expression names (null when it cannot be read statically), or null
// when the expression is no repo path: a temporary directory, an argument, or nothing anchored.
function repoDirectory(expr, file, definitions, depth = 0) {
  if (depth > RESOLVE_DEPTH || /tmpdir|mkdtemp|^\.\.\./.test(expr)) return null;
  const url = /^(?:fileURLToPath\()?new URL\(\s*['"`]([^'"`]*)['"`]\s*,\s*import\.meta\.url\s*\)\)?$/.exec(expr);
  if (url) return { dir: url[1].includes('${') ? null : repoPath(posix.join(posix.dirname(file), url[1])) };
  if (expr === 'import.meta.dirname') return { dir: posix.dirname(file) };
  if (/^(?:repoRoot|REPO_ROOT)$/.test(expr)) return { dir: '' };
  const wrapped = /^(?:fileURLToPath|realpathSync|String)\(([\s\S]*)\)$/.exec(expr);
  if (wrapped) return repoDirectory(wrapped[1].trim(), file, definitions, depth + 1);
  const joined = /^(?:posix\.)?(?:join|resolve)\(/.exec(expr);
  if (joined) {
    const [base, ...rest] = callArguments(expr, joined[0].length - 1);
    const found = repoDirectory(base, file, definitions, depth + 1);
    if (!found) return null;
    const literals = rest.map(arg => /^['"`]([^'"`$]*)['"`]$/.exec(arg)?.[1]);
    return { dir: found.dir !== null && literals.every(part => part !== undefined) ? repoPath(posix.join(found.dir || '.', ...literals)) : null };
  }
  if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
    const found = (definitions.get(expr) ?? []).map(value => repoDirectory(value, file, definitions, depth + 1));
    if (!found.length || found.some(entry => !entry)) return null;
    const dirs = new Set(found.map(entry => entry.dir));
    return { dir: dirs.size === 1 ? [...dirs][0] : null };
  }
  return /import\.meta\.(?:url|dirname)/.test(expr) ? { dir: null } : null;
}

// A copy of one tracked file is a read Squeal records; a path outside the repository is no input.
const isRepoDirectory = (dir, tracked) => dir === null || (!dir.startsWith('..') && !tracked.has(dir));

// `file:line lists|copies <dir>` for each Vitest file that lists or copies a repo directory that every test
// reaching it does not declare. A test declares a directory with an `inputs` glob that matches a tracked file
// under it; a directory the scan cannot read needs only some row for the test.
export function undeclaredListers(root) {
  const inputs = readInputs(root).filter(({ test }) => matchesGlob(test, VITEST_TEST));
  const tracked = execFileSync('git', ['ls-files', '-z', '--others', '--cached', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const trackedSet = new Set(tracked);
  const setup = configurationClosure(root);
  const covers = (test, dir) => {
    const globs = inputs.filter(({ test: key }) => matchesGlob(test, key)).flatMap(({ globs }) => globs);
    const under = dir === null ? [] : tracked.filter(path => dir === '' || path.startsWith(`${dir}/`));
    return under.length ? under.some(path => globs.some(glob => matchesGlob(path, glob))) : globs.length > 0;
  };
  const declares = (file, dir) => {
    if (setup.has(file)) return false;
    // Past the walk limit, the tests that name the helper directly declare its listing.
    const tests = matchesGlob(file, VITEST_TEST) ? [file] : testsReaching(root, [file]) ?? namers(root, [file]).filter(path => matchesGlob(path, VITEST_TEST));
    return tests.length > 0 && tests.every(test => covers(test, dir));
  };
  const files = tracked.filter(file => (SOURCE_PATHSPECS.some(spec => matchesGlob(file, spec.replace('/*.', '/**/*.'))) || matchesGlob(file, 'packages/*/vitest.setup.ts'))
    && existsSync(join(root, file)));
  const undeclared = [];
  for (const file of files) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    const definitions = new Map();
    for (const line of lines) {
      const [, name, value] = DEFINITION.exec(line) ?? [];
      if (name) definitions.set(name, [...(definitions.get(name) ?? []), value]);
    }
    lines.forEach((line, index) => {
      if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return;
      for (const call of line.matchAll(LIST_CALL)) {
        const [first] = callArguments(line, call.index + call[0].length - 1);
        const found = first ? repoDirectory(first, file, definitions) : null;
        if (!found || !isRepoDirectory(found.dir, trackedSet) || declares(file, found.dir)) continue;
        undeclared.push(`${file}:${index + 1} ${call[1].startsWith('cp') ? 'copies' : 'lists'} ${found.dir ?? first}`);
      }
    });
  }
  return undeclared.sort();
}
