// The test files that read a changed file directly (hearsay-tools/squawk#3940), and the
// near-consumer test files that reach a changed file through a barrel re-export, a 1-hop testkit,
// or a companion consumer module (hearsay-tools/squawk#5711), that guard the repository by scanning
// it, or that run every runner when a runner mock changes (hearsay-tools/squawk#5891). `npm run prepr` waits for direct
// readers and fails without their verdict; it promotes near-consumer tests within its wait bound
// and surfaces any still pending with a copyable Squeal command, while reporting distant transitive
// files as pending for CI.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, matchesGlob, posix } from 'node:path';
import { readInputs } from './test-inputs.mjs';

const CODE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const TESTKIT = /\.testkit\.[^/]+$/;
const TEST_SUFFIX = /\.test\.[^.]+$/;
const FILE_EXT = /\.[^.]+$/;
const GUARD_TEST = /[-.]guard\.test\.[^./]+$/;
/** The kit that registers every built-in runner: a test that loads it runs all of them. */
const EVERY_RUNNER = /(?:^|\/)every-runner\.testkit\.ts$/;
const PARITY_TEST = /(?:^|[-./])parity[^/]*\.test\.[^./]+$/;
const RUNNER_DIR = /^packages\/cezar\/src\/runners\//;
/** A runner's mock data, its mock fixtures, and the mock scripts with the modules they load. */
const RUNNER_MOCK = /^packages\/cezar\/(?:src\/runners\/[^/]+\/(?:mock(?:\.testkit)?\.ts|__fixtures__\/mock-[^/]+)|scripts\/mock-.+)$/;
const MAX_BARREL_DEPTH = 2;
const ALIASES = [
  ['@open-mercato/cezar-api-client', 'packages/api-client/src'],
  ['@open-mercato/cezar-contract', 'packages/contract/src'],
];

const IMPORT_FROM = /\b(?:import|export)\s+(?:type\s+)?(?:(\*)\s*(?:as\s+\w+\s*)?|\{([^}]*)\}|(\w+)(?:\s*,\s*\{([^}]*)\})?)\s*from\s*['"]([^'"]+)['"]/g;
const SIDE_EFFECT_IMPORT = /(?:^|[\n;])\s*import\s+['"]([^'"]+)['"]/g;
const DYNAMIC_LOADS = [
  /(?<!\btypeof\s+)\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimportActual\s*(?:<[^>]*>)?\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bvi\.mock\s*\(\s*['"]([^'"]+)['"]\s*,\s*(?:async\s+)?(?:function\s*)?(?:\(\s*[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*\s*=>)/g,
];
const STAR_EXPORT = /\bexport\s+\*\s+from\s+['"]([^'"]+)['"]/g;
const NS_EXPORT = /\bexport\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"]/g;
const NAMED_EXPORT = /\bexport\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]([^'"]+)['"]/g;
const LOCAL_EXPORT = /\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\b)/g;
const DECL_EXPORT = /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|class|type|interface|enum)\s+(\w+)/g;
const DEFAULT_EXPORT = /\bexport\s+default\b/;

const stripComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');

function aliasBase(from, literal) {
  if (literal.startsWith('@/')) return from.startsWith('packages/web/src/') ? posix.join('packages/web/src', literal.slice(2)) : null;
  for (const [name, dir] of ALIASES) {
    if (literal === name) return `${dir}/index`;
    if (literal.startsWith(`${name}/`)) return posix.join(dir, literal.slice(name.length + 1));
  }
  return null;
}

/** The repository paths a string literal in `from` may name, in resolution order, whether they exist or not. */
export function literalCandidates(from, literal) {
  if (!/^[\w@.~/-]+$/.test(literal) || !/[\w~-]/.test(literal) || literal.startsWith('/')) return [];
  const base = aliasBase(from, literal) ?? posix.join(posix.dirname(from), literal);
  if (base.startsWith('../') || base.split('/').includes('node_modules')) return [];
  const stem = base.replace(/\.(?:m?js|jsx)$/, '');
  return [base, `${stem}.ts`, `${stem}.tsx`, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`];
}

/** String literals in a code file, after its comments are removed. */
export function stringLiterals(text) {
  const code = stripComments(text);
  return [...code.matchAll(/(['"`])((?:(?!\1)[^\\\n$])+)\1/g)].map(match => match[2]);
}

function referencesChanged(file, code, changedSet, holds) {
  const own = `${posix.dirname(file)}/`;
  return stringLiterals(code).some(literal =>
    literalCandidates(file, literal).map(path => path.replace(/\/+$/, '')).some(path =>
      changedSet.has(path) || (path.startsWith(own) && holds(path))));
}

/**
 * The paths in `testFiles` that are changed themselves, or whose own string literals (import
 * specifiers, or paths the test resolves against its directory) may name a changed file, or a
 * directory below the test's own directory that holds one. Whether the path still exists does not
 * matter, so a deleted file or directory counts too. A file reached only through a re-export, an
 * `index.ts` or a declared `squeal.config.json` input is not direct.
 */
export function directImporters(root, testFiles, changed) {
  const changedSet = new Set(changed);
  const holds = dir => changed.some(path => path.startsWith(`${dir}/`));
  return testFiles.filter(file => {
    if (changedSet.has(file)) return true;
    if (!CODE.test(file) || !existsSync(join(root, file))) return false;
    return referencesChanged(file, readFileSync(join(root, file), 'utf8'), changedSet, holds);
  });
}

function parseBindings(raw) {
  return raw.split(',').map(part => part.trim().replace(/^type\s+/, '')).filter(Boolean).map(part => {
    const [orig, alias] = part.split(/\s+as\s+/);
    return { orig: orig.trim(), local: (alias ?? orig).trim() };
  });
}

function createGraphContext(root, changed, readBase) {
  const changedSet = new Set(changed);
  const holds = dir => changed.some(path => path.startsWith(`${dir}/`));
  const codeCache = new Map();
  const baseCache = new Map();
  const isFileCache = new Map();
  const exportCache = new Map();
  const barrelCache = new Map();
  const unchangedCache = new Map();
  const consumesCache = new Map();

  const isFile = rel => {
    if (!isFileCache.has(rel)) {
      const abs = join(root, rel);
      isFileCache.set(rel, existsSync(abs) && statSync(abs).isFile());
    }
    return isFileCache.get(rel);
  };

  const readCode = rel => {
    if (!codeCache.has(rel)) {
      codeCache.set(rel, CODE.test(rel) && isFile(rel) ? stripComments(readFileSync(join(root, rel), 'utf8')) : null);
    }
    return codeCache.get(rel);
  };

  const readBaseCode = rel => {
    if (!readBase || !CODE.test(rel)) return null;
    if (!baseCache.has(rel)) {
      const raw = readBase(rel);
      baseCache.set(rel, typeof raw === 'string' && raw.length ? stripComments(raw) : null);
    }
    return baseCache.get(rel);
  };

  const resolve = (from, literal) => {
    for (const candidate of literalCandidates(from, literal)) {
      const clean = candidate.replace(/\/+$/, '');
      if (changedSet.has(clean) || isFile(clean)) return clean;
    }
    return null;
  };

  return { changedSet, holds, isFile, readCode, readBaseCode, resolve, exportCache, barrelCache, unchangedCache, consumesCache };
}

function collectExportNames(code, symbols) {
  for (const m of code.matchAll(DECL_EXPORT)) symbols.add(m[1]);
  for (const m of code.matchAll(NAMED_EXPORT)) for (const b of parseBindings(m[1])) symbols.add(b.local);
  for (const m of code.matchAll(LOCAL_EXPORT)) for (const b of parseBindings(m[1])) symbols.add(b.local);
  for (const m of code.matchAll(NS_EXPORT)) symbols.add(m[1]);
  if (DEFAULT_EXPORT.test(code)) symbols.add('default');
}

function exportedSymbols(file, ctx) {
  if (ctx.exportCache.has(file)) return ctx.exportCache.get(file);
  const code = ctx.readCode(file);
  const baseCode = ctx.changedSet.has(file) ? ctx.readBaseCode(file) : null;
  if (code === null && baseCode === null) {
    const missing = { all: true, symbols: new Set() };
    ctx.exportCache.set(file, missing);
    return missing;
  }
  const symbols = new Set();
  if (code !== null) collectExportNames(code, symbols);
  if (baseCode !== null) collectExportNames(baseCode, symbols);
  const result = { all: false, symbols };
  ctx.exportCache.set(file, result);
  return result;
}

function extractDynamicLoads(file, code, resolve, list) {
  for (const pattern of DYNAMIC_LOADS) {
    for (const m of code.matchAll(pattern)) {
      const target = resolve(file, m[1]);
      if (target) list.push({ target, star: true, names: [] });
    }
  }
}

function extractImports(file, code, resolve) {
  const list = [];
  for (const m of code.matchAll(IMPORT_FROM)) {
    const target = resolve(file, m[5]);
    if (!target) continue;
    const names = [
      ...(m[2] ? parseBindings(m[2]).map(b => b.orig) : []),
      ...(m[4] ? parseBindings(m[4]).map(b => b.orig) : []),
      ...(m[3] ? ['default'] : []),
    ];
    list.push({ target, star: m[1] === '*', names });
  }
  for (const m of code.matchAll(SIDE_EFFECT_IMPORT)) {
    const target = resolve(file, m[1]);
    if (target) list.push({ target, star: true, names: [] });
  }
  extractDynamicLoads(file, code, resolve, list);
  return list;
}

function addTargetSymbols(target, ctx, depth, visited, out) {
  if (ctx.changedSet.has(target)) {
    out.changedStar = true;
    const fromTarget = exportedSymbols(target, ctx);
    if (fromTarget.all) out.all = true;
    for (const sym of fromTarget.symbols) out.symbols.add(sym);
    return;
  }
  const nested = barrelChangedSymbols(target, ctx, depth + 1, visited);
  if (nested.all) out.all = true;
  if (nested.changedStar) out.changedStar = true;
  for (const sym of nested.symbols) out.symbols.add(sym);
}

function collectStarExports(file, code, ctx, depth, visited, out) {
  for (const m of code.matchAll(STAR_EXPORT)) {
    const target = ctx.resolve(file, m[1]);
    if (target) addTargetSymbols(target, ctx, depth, visited, out);
  }
}

function collectNsExports(file, code, ctx, depth, visited, out) {
  for (const m of code.matchAll(NS_EXPORT)) {
    const target = ctx.resolve(file, m[2]);
    if (!target) continue;
    if (ctx.changedSet.has(target) || hasBarrelHit(barrelChangedSymbols(target, ctx, depth + 1, visited))) {
      out.symbols.add(m[1]);
    }
  }
}

function collectNamedExports(file, code, ctx, depth, visited, out) {
  for (const m of code.matchAll(NAMED_EXPORT)) {
    const target = ctx.resolve(file, m[2]);
    if (!target) continue;
    const isChanged = ctx.changedSet.has(target);
    const nested = isChanged ? null : barrelChangedSymbols(target, ctx, depth + 1, visited);
    for (const b of parseBindings(m[1])) {
      if (isChanged || nested.all || nested.symbols.has(b.orig)) out.symbols.add(b.local);
    }
  }
}

function barrelChangedSymbols(file, ctx, depth = 0, visited = new Set()) {
  if (depth === 0 && ctx.barrelCache.has(file)) return ctx.barrelCache.get(file);
  const empty = { all: false, changedStar: false, symbols: new Set() };
  if (depth >= MAX_BARREL_DEPTH || visited.has(file)) return empty;
  const code = ctx.readCode(file);
  if (!code) return empty;
  const nextVisited = new Set(visited);
  nextVisited.add(file);
  const out = { all: false, changedStar: false, symbols: new Set() };
  collectStarExports(file, code, ctx, depth, nextVisited, out);
  collectNsExports(file, code, ctx, depth, nextVisited, out);
  collectNamedExports(file, code, ctx, depth, nextVisited, out);
  if (depth === 0) ctx.barrelCache.set(file, out);
  return out;
}

function addUnchangedStarExports(file, code, ctx, depth, visited, symbols) {
  for (const m of code.matchAll(STAR_EXPORT)) {
    const target = ctx.resolve(file, m[1]);
    if (!target || ctx.changedSet.has(target)) continue;
    for (const sym of knownUnchangedExports(target, ctx, depth + 1, visited)) symbols.add(sym);
  }
}

function knownUnchangedExports(file, ctx, depth = 0, visited = new Set()) {
  if (depth === 0 && ctx.unchangedCache.has(file)) return ctx.unchangedCache.get(file);
  const symbols = new Set();
  if (depth > MAX_BARREL_DEPTH || visited.has(file)) return symbols;
  const code = ctx.readCode(file);
  if (!code) return symbols;
  const nextVisited = new Set(visited);
  nextVisited.add(file);
  collectExportNames(code, symbols);
  addUnchangedStarExports(file, code, ctx, depth, nextVisited, symbols);
  if (depth === 0) ctx.unchangedCache.set(file, symbols);
  return symbols;
}

const hasBarrelHit = info => info.all || info.changedStar || info.symbols.size > 0;

function importMatchesBarrel(imp, info, ctx) {
  if (!hasBarrelHit(info)) return false;
  if (info.all || imp.star || imp.names.some(n => info.symbols.has(n))) return true;
  if (!info.changedStar || !imp.names.length) return false;
  const unchanged = knownUnchangedExports(imp.target, ctx);
  return imp.names.some(n => !unchanged.has(n));
}

function fileConsumesChanged(file, ctx) {
  if (ctx.consumesCache.has(file)) return ctx.consumesCache.get(file);
  const code = ctx.readCode(file);
  let hit = false;
  if (code) {
    hit = referencesChanged(file, code, ctx.changedSet, ctx.holds)
      || extractImports(file, code, ctx.resolve).some(imp => importMatchesBarrel(imp, barrelChangedSymbols(imp.target, ctx), ctx));
  }
  ctx.consumesCache.set(file, hit);
  return hit;
}

function isCompanionTest(testFile, modFile) {
  const testStem = testFile.replace(TEST_SUFFIX, '');
  const modStem = modFile.replace(FILE_EXT, '');
  if (testStem === modStem) return true;
  return posix.dirname(testFile) === posix.dirname(modFile) && testStem.startsWith(`${modStem}.`);
}

function isNearConsumerTest(testFile, ctx) {
  const code = ctx.readCode(testFile);
  if (!code) return false;
  const imports = extractImports(testFile, code, ctx.resolve);
  if (imports.some(imp => importMatchesBarrel(imp, barrelChangedSymbols(imp.target, ctx), ctx))) return true;
  const targets = new Set(imports.map(imp => imp.target));
  for (const lit of stringLiterals(code)) {
    if (!lit.includes('/') && !lit.includes('.') && !lit.startsWith('@')) continue;
    const target = ctx.resolve(testFile, lit);
    if (target) targets.add(target);
  }
  for (const target of targets) {
    if (TESTKIT.test(target) && fileConsumesChanged(target, ctx)) return true;
    if (!TEST_SUFFIX.test(target) && !TESTKIT.test(target) && isCompanionTest(testFile, target) && fileConsumesChanged(target, ctx)) {
      return true;
    }
  }
  return false;
}

/** A test for whether a `squeal.config.json` `inputs` row declares that a test file reads a changed path. */
function inputsMatcher(root, changed) {
  const keys = readInputs(root)
    .filter(({ globs }) => changed.some(path => globs.some(glob => matchesGlob(path, glob))))
    .map(({ test }) => test);
  return file => keys.some(key => matchesGlob(file, key));
}

/**
 * Whether a test runs every runner: it loads the every-runner kit, directly or through one testkit,
 * or it is a parity test outside the folder of a single runner.
 */
function isMultiRunnerTest(testFile, ctx) {
  if (PARITY_TEST.test(testFile) && !RUNNER_DIR.test(testFile)) return true;
  const targetsOf = file => extractImports(file, ctx.readCode(file) ?? '', ctx.resolve).map(imp => imp.target);
  return targetsOf(testFile).some(target =>
    EVERY_RUNNER.test(target) || (TESTKIT.test(target) && targetsOf(target).some(nested => EVERY_RUNNER.test(nested))));
}

/** The wait order of a near consumer, lowest first, or null when the test file is not one. */
function consumerRank(file, { ctx, readsInput, mockChanged }) {
  const guard = GUARD_TEST.test(file);
  const declared = readsInput(file);
  if (guard && declared) return 0;
  if (guard || declared) return 1;
  if (mockChanged && isMultiRunnerTest(file, ctx)) return 2;
  return isNearConsumerTest(file, ctx) ? 3 : null;
}

/**
 * The paths in `candidateTestFiles`, which Squeal selected for `changed`, that are near consumers:
 *
 * - a guard test (`*-guard.test.*`, `*.guard.test.*`), or a test whose `squeal.config.json` `inputs`
 *   row matches a changed path: it scans files that no import names (hearsay-tools/squawk#5891);
 * - a test that runs every runner, when a runner mock changed (hearsay-tools/squawk#5891);
 * - a test that reaches a changed file via a symbol-matched barrel re-export (up to 2 hops), a 1-hop
 *   `*.testkit.*` wrapper, or as the companion test of a module that directly consumes a changed
 *   file (hearsay-tools/squawk#5711). Pass `{ readBase }` to union merge-base exports of changed files
 *   so removed or renamed exports stay matched.
 *
 * They come back in that order, so that a wait with a time limit reaches the guards first. A guard
 * that also has a matching `inputs` row is first of all. Each group keeps the order of the candidates.
 */
export function nearConsumers(root, candidateTestFiles, changed, { readBase } = {}) {
  if (!candidateTestFiles.length || !changed.length) return [];
  const rules = {
    ctx: createGraphContext(root, changed, readBase),
    readsInput: inputsMatcher(root, changed),
    mockChanged: changed.some(path => RUNNER_MOCK.test(path)),
  };
  return candidateTestFiles
    .map(file => ({ file, rank: consumerRank(file, rules) }))
    .filter(({ rank }) => rank !== null)
    .sort((a, b) => a.rank - b.rank)
    .map(({ file }) => file);
}
