import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { NO_VITEST_READER, VITEST_TEST, classify, configurationClosure, existingTests, nodeTestReaders, readInputs, SOURCE_PATHSPECS, testsReaching, undeclaredListers } from './test-inputs.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function fixture(t, files) {
  const cwd = mkdtempSync(join(tmpdir(), 'test-inputs-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  return cwd;
}

const scanner = 'packages/cezar/src/lint/scanner.test.ts';
const declaredReader = 'packages/cezar/src/lint/scanner-inputs.test.ts';
const repo = t => fixture(t, {
  'squeal.config.json': JSON.stringify({ inputs: {
    [declaredReader]: ['tools/rules/**'],
    [scanner]: ['packages/**/*.ts', 'packages/*/src/**/*.json', 'packages/cezar/src/lint/rule.baseline.json'],
    'packages/cezar/src/protocol.test.ts': ['AGENT_PROTOCOL.md'],
    '.github/scripts/*.test.cjs': ['.github/scripts/**'],
    'packages/cezar/test/unit/launcher.test.ts': ['.ai/scripts/test-env-up.sh'],
  } }),
  'vitest.config.ts': "import Sequencer from './.github/scripts/ci-test-sequencer.mjs'\n",
  '.github/scripts/ci-test-sequencer.mjs': "export { a } from '../../scripts/helper.mjs'\n",
  'scripts/helper.mjs': '',
  'packages/cezar/vitest.setup.ts': "import { guard } from './src/guard.testkit.ts'\n",
  'packages/cezar/src/guard.testkit.ts': "import { home } from './home.js'\n",
  'packages/cezar/src/home.ts': '',
});

test('the configuration closure follows static imports from the Vitest configuration and setup files', t => {
  assert.deepEqual([...configurationClosure(repo(t))].sort(), [
    '.github/scripts/ci-test-sequencer.mjs', 'packages/cezar/src/guard.testkit.ts', 'packages/cezar/src/home.ts',
    'packages/cezar/vitest.setup.ts', 'scripts/helper.mjs', 'vitest.config.ts',
  ]);
});

test('a deleted file that the Vitest configuration imports still runs the full suite', t => {
  const cwd = repo(t);
  rmSync(join(cwd, '.github/scripts/ci-test-sequencer.mjs'));
  assert.ok(configurationClosure(cwd).has('.github/scripts/ci-test-sequencer.mjs'));
  assert.deepEqual(classify(['.github/scripts/ci-test-sequencer.mjs'], cwd),
    { full: 'Vitest configuration input: .github/scripts/ci-test-sequencer.mjs' });
});

test('a declared rule input selects its declared readers, not the full suite', t => {
  assert.deepEqual(classify(['tools/rules/no-x.yml'], repo(t)), { sources: [], tests: [declaredReader] });
});

test('source selects the import graph plus every scanner that reads it, deleted source included', t => {
  // packages/cezar/src/gone.ts does not exist: a deletion is classified like any other path.
  const cwd = repo(t);
  execFileSync('git', ['init', '-q'], { cwd });
  assert.deepEqual(classify(['packages/cezar/src/gone.ts', 'packages/cezar/src/home.ts'], cwd),
    { sources: ['packages/cezar/src/gone.ts', 'packages/cezar/src/home.ts'], tests: [scanner] });
});

test('a deleted source selects the unchanged tests that reach it directly, by a mock or through a helper', t => {
  const cwd = fixture(t, {
    'packages/cezar/src/a.test.ts': "import { gone } from './gone.js'\n",
    'packages/web/src/b.test.tsx': "vi.mock('../../cezar/src/gone')\n",
    'packages/cezar/src/store.testkit.ts': "export { gone } from './gone.ts'\n",
    'packages/cezar/src/c.test.ts': "import { store } from './store.testkit.ts'\n",
    'packages/cezar/src/d.test.ts': "import { gonezo } from './gonezo.js'\n",
  });
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['add', '.'], { cwd });
  const reaching = ['packages/cezar/src/a.test.ts', 'packages/cezar/src/c.test.ts', 'packages/web/src/b.test.tsx'];
  assert.deepEqual(testsReaching(cwd, ['packages/cezar/src/gone.ts']), reaching);
  assert.deepEqual(classify(['packages/cezar/src/gone.ts'], cwd), { sources: ['packages/cezar/src/gone.ts'], tests: reaching });
});

test('the importer walk follows JavaScript helpers and untracked tests', t => {
  const cwd = fixture(t, {
    'packages/cezar/src/helper.mjs': "export { gone } from './gone.ts'\n",
    'packages/cezar/src/tracked.test.ts': "import { gone } from './helper.mjs'\n",
  });
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['add', '.'], { cwd });
  writeFileSync(join(cwd, 'packages/cezar/src/untracked.test.ts'), "import { gone } from './gone.js'\n");
  assert.deepEqual(testsReaching(cwd, ['packages/cezar/src/gone.ts']), ['packages/cezar/src/tracked.test.ts', 'packages/cezar/src/untracked.test.ts']);
});

test('a deleted source whose importers pass the walk limit runs the full suite', t => {
  const files = { 'packages/cezar/src/hub0.ts': "import { gone } from './gone.js'\n" };
  for (let i = 1; i <= 310; i++) files[`packages/cezar/src/hub${i}.ts`] = `import { x } from './hub${i - 1}.js'\n`;
  const cwd = fixture(t, files);
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['add', '.'], { cwd });
  assert.equal(testsReaching(cwd, ['packages/cezar/src/gone.ts']), null);
  assert.deepEqual(classify(['packages/cezar/src/gone.ts'], cwd),
    { full: 'Deleted source with more than 300 transitive importers: packages/cezar/src/gone.ts' });
});

test('a glob or brace test key selects each test file it matches', t => {
  const cwd = fixture(t, {
    'squeal.config.json': JSON.stringify({ inputs: {
      'packages/cezar/src/{a,b}.test.ts': ['tools/rules/**'],
      'packages/cezar/src/c-*.test.ts': ['tools/rules/**'],
      'packages/cezar/src/{workflows/d,lint/e}.test.ts': ['tools/rules/**'],
      'packages/cezar/src/{core,runners/*}/f.test.ts': ['tools/rules/**'],
    } }),
    'packages/cezar/src/a.test.ts': '', 'packages/cezar/src/b.test.ts': '', 'packages/cezar/src/c-one.test.ts': '',
    'packages/cezar/src/workflows/d.test.ts': '', 'packages/cezar/src/lint/e.test.ts': '',
    'packages/cezar/src/core/f.test.ts': '', 'packages/cezar/src/runners/x/f.test.ts': '',
    'packages/cezar/src/other.test.ts': '',
  });
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['add', '.'], { cwd });
  assert.deepEqual(classify(['tools/rules/no-x.yml'], cwd),
    { sources: [], tests: [
      'packages/cezar/src/a.test.ts', 'packages/cezar/src/b.test.ts', 'packages/cezar/src/c-one.test.ts',
      'packages/cezar/src/core/f.test.ts', 'packages/cezar/src/lint/e.test.ts', 'packages/cezar/src/runners/x/f.test.ts',
      'packages/cezar/src/workflows/d.test.ts',
    ] });
});

test('a snapshot selects its test and a lint baseline selects its declared readers', t => {
  const cwd = repo(t);
  assert.deepEqual(classify(['packages/web/src/__snapshots__/view.test.tsx.snap'], cwd), { sources: [], tests: ['packages/web/src/view.test.tsx'] });
  assert.deepEqual(classify(['packages/cezar/src/lint/rule.baseline.json'], cwd), { sources: [], tests: [scanner] });
  // A wildcard declaration neither names a baseline's reader nor joins an exact one.
  const wide = fixture(t, { 'squeal.config.json': JSON.stringify({ inputs: {
    [scanner]: ['packages/*/src/**/*.json'], 'packages/web/src/test/wait.test.ts': ['packages/web/src/test/wait.baseline.json'],
  } }) });
  assert.deepEqual(classify(['packages/web/src/test/wait.baseline.json'], wide), { sources: [], tests: ['packages/web/src/test/wait.test.ts'] });
  assert.deepEqual(classify(['packages/web/src/test/other.baseline.json'], cwd),
    { full: 'Package input outside the import graph: packages/web/src/test/other.baseline.json' });
});

test('inputs no Vitest test reads select nothing', t => {
  const cwd = repo(t);
  for (const path of ['.github/mutants/run.json', '.github/workflows/ci.yml', '.github/scripts/apply.cjs', '.ai/skills/x/SKILL.md', 'scripts/a.test.mjs']) {
    assert.deepEqual(classify([path], cwd), { sources: [], tests: [] }, path);
  }
});

test('each full-suite rule names its reason and the first path', t => {
  const cwd = repo(t);
  const cases = {
    'package.json': 'Vitest configuration input: package.json',
    'pnpm-lock.yaml': 'Vitest configuration input: pnpm-lock.yaml',
    '.github/scripts/ci-test-sequencer.mjs': 'Vitest configuration input: .github/scripts/ci-test-sequencer.mjs',
    'scripts/helper.mjs': 'Vitest configuration input: scripts/helper.mjs',
    'packages/contract/src/runs.ts': 'Package input outside the import graph: packages/contract/src/runs.ts',
    'packages/cezar/src/fixtures/data.json': 'Package input outside the import graph: packages/cezar/src/fixtures/data.json',
    '.ai/scripts/test-env-up.sh': 'Unmapped input: .ai/scripts/test-env-up.sh',
    'packages/web/src/ü.ts': 'Unusual path: packages/web/src/ü.ts',
  };
  for (const [path, reason] of Object.entries(cases)) assert.deepEqual(classify([path], cwd), { full: reason }, path);
  assert.deepEqual(classify(['tools/rules/a.yml', 'tools/a.sh', 'tools/b.sh'], cwd), { full: 'Unmapped input: tools/a.sh (+1 more)' });
});

test('a plugin package is source with its tests, and its other files need the full suite', t => {
  const cwd = fixture(t, {
    'vitest.config.ts': '', 'plugins/one/test/a.test.ts': "import { gone } from '../src/gone.ts'\n", 'plugins/one/test/b.test.tsx': '',
  });
  execFileSync('git', ['init', '-q'], { cwd });
  assert.deepEqual(classify(['plugins/one/src/gone.ts', 'plugins/one/test/b.test.tsx'], cwd),
    { sources: ['plugins/one/src/gone.ts', 'plugins/one/test/b.test.tsx'], tests: ['plugins/one/test/a.test.ts'] });
  for (const path of ['plugins/one/package.json', 'plugins/one/build.mjs', 'plugins/one/src/screen/style.css']) {
    assert.deepEqual(classify([path], cwd), { full: `Unmapped input: ${path}` });
  }
});

test('a missing squeal.config.json declares no reader', t => {
  const cwd = fixture(t, { 'vitest.config.ts': '' });
  assert.deepEqual(readInputs(cwd), []);
  assert.deepEqual(classify(['AGENT_PROTOCOL.md'], cwd), { full: 'Unmapped input: AGENT_PROTOCOL.md' });
});

test('a declared test that no longer exists selects nothing', t => {
  const cwd = fixture(t, { 'packages/web/src/a.test.ts': '' });
  assert.deepEqual(existingTests(cwd, ['packages/web/src/a.test.ts', 'packages/web/src/gone.test.ts']), ['packages/web/src/a.test.ts']);
});

test('VITEST_TEST matches the include pattern of every unit project', () => {
  for (const name of ['api-client', 'cezar', 'contract', 'web']) {
    const config = readFileSync(join(repoRoot, 'packages', name, 'vitest.config.ts'), 'utf8');
    const include = /include:\s*\[([^\]]+)\]/.exec(config)?.[1];
    assert.ok(include, name);
    for (const [, pattern] of include.matchAll(/'([^']+)'/g)) {
      const example = posix.join('packages', name, pattern.replace('**/', 'a/').replace('*', 'x').replace('{ts,tsx}', 'tsx'));
      assert.ok(matchesGlob(example, VITEST_TEST), example);
    }
  }
});

// Tripwire for NO_VITEST_READER. A Vitest file that reads a path on that list
// near a read call must declare it in squeal.config.json `inputs`, or PR
// selection skips the test when the path changes. A text scan, like
// .github/scripts/change-surface-readers.test.cjs: it misses paths built from
// separate segments, and the merge queue's full run still catches those.
const TOKEN = /['"`]((?:\.\.\/)*(?:\.github|\.ai|scripts)(?:\/[\w.@*-]+)*)['"`/]/g;
const READ_CALL = /\b(?:readFile|readFileSync|readdirSync|existsSync|createReadStream|require|import)\s*\(|new URL\(/;
const READ_WINDOW_LINES = 5;

function undeclaredReaders(root) {
  const inputs = readInputs(root).filter(({ test }) => matchesGlob(test, VITEST_TEST));
  // A test file must declare what it reads itself; a helper's read may be declared by any test.
  const declaredBy = (test, path) => inputs.some(({ test: key, globs }) => matchesGlob(test, key) && globs.some(glob => matchesGlob(path, glob)));
  // A test declares what it reads; every test that reaches a reading helper declares the helper's reads.
  // A reader no test reaches is a setup file or its helper, which every test loads: that
  // path is configuration, and an empty list must not pass `every`.
  const setup = configurationClosure(root);
  const declares = (file, path) => {
    // A setup file or a helper it imports runs for every test, whichever tests also import it.
    if (setup.has(file)) return false;
    const tests = matchesGlob(file, VITEST_TEST) ? [file] : testsReaching(root, [file]);
    return tests !== null && tests.length > 0 && tests.every(test => declaredBy(test, path));
  };
  const files = execFileSync('git', ['ls-files', '-z', '--others', '--cached', '--exclude-standard', '--', ...SOURCE_PATHSPECS, 'packages/*/vitest.setup.ts'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0')
    // An unstaged deletion stays in the index: skip what is gone from the tree.
    .filter(file => file && existsSync(join(root, file)));
  const undeclared = [];
  for (const file of files) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return;
      for (const [, raw] of line.matchAll(TOKEN)) {
        const path = raw.replace(/^(?:\.\.\/)+/, '');
        if (!NO_VITEST_READER.some(glob => matchesGlob(path, glob) || matchesGlob(`${path}/x`, glob))) continue;
        if (!lines.slice(Math.max(0, index - READ_WINDOW_LINES), index + READ_WINDOW_LINES + 1).some(near => READ_CALL.test(near))) continue;
        if (!declares(file, path)) undeclared.push(`${file}:${index + 1} reads ${path}`);
      }
    });
  }
  return undeclared;
}

test('every Vitest reader of a path no Vitest test reads is declared', () => {
  assert.deepEqual(undeclaredReaders(repoRoot), [], 'declare each reader in squeal.config.json inputs');
});

test('the tripwire checks each reading test file against its own declaration', t => {
  const read = "const x = readFileSync('../../.github/scripts/growth.cjs')\n";
  const root = fixture(t, {
    'squeal.config.json': JSON.stringify({ inputs: {
      'packages/cezar/src/first.test.ts': ['.github/scripts/growth.cjs'],
      'packages/cezar/src/declares-shared.test.ts': ['.github/scripts/shared.json'],
    } }),
    'packages/cezar/src/first.test.ts': read,
    'packages/cezar/src/second.test.ts': read,
    'packages/cezar/src/helper.testkit.ts': read,
    'packages/cezar/src/third.test.ts': "import { x } from './helper.testkit.ts'\n",
    'packages/cezar/src/gone.testkit.ts': read,
    'packages/cezar/vitest.setup.ts': "const y = readFileSync('../../.github/scripts/setup-data.json')\nimport { s } from './src/shared.testkit.ts'\n",
    'packages/cezar/src/shared.testkit.ts': "const z = readFileSync('../../../.github/scripts/shared.json')\n",
    'packages/cezar/src/declares-shared.test.ts': "import { s } from './shared.testkit.ts'\n",
    'packages/cezar/src/reader.mjs': "const w = readFileSync('../../../.github/scripts/js-data.json')\n",
    'packages/cezar/src/js-reader.test.ts': "import { w } from './reader.mjs'\n",
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  // An unstaged deletion stays in the index; the scan skips it.
  rmSync(join(root, 'packages/cezar/src/gone.testkit.ts'));
  assert.deepEqual(undeclaredReaders(root), [
    'packages/cezar/src/helper.testkit.ts:1 reads .github/scripts/growth.cjs',
    'packages/cezar/src/reader.mjs:1 reads .github/scripts/js-data.json',
    'packages/cezar/src/second.test.ts:1 reads .github/scripts/growth.cjs',
    'packages/cezar/src/shared.testkit.ts:1 reads .github/scripts/shared.json',
    'packages/cezar/vitest.setup.ts:1 reads .github/scripts/setup-data.json',
  ]);
});

// hearsay-tools/squawk#5194: Squeal records a recursive copy as one read of its source directory, and its
// per-path selection leaves out a test that lists the directory a new file joins.
test('every Vitest lister or copier of a repo directory is declared', () => {
  assert.deepEqual(undeclaredListers(repoRoot), [], 'declare the listed or copied files in squeal.config.json inputs');
});

test('the lister tripwire flags repo-rooted listings and copies with no covering row, and skips temporary directories', t => {
  const root = fixture(t, {
    'squeal.config.json': JSON.stringify({ inputs: {
      'packages/cezar/src/plugin/declared.test.ts': ['packages/cezar/src/plugin/__fixtures__/declared/**'],
      'packages/cezar/src/plugin/elsewhere.test.ts': ['docs/**'],
      'packages/cezar/src/scan-declared.test.ts': ['docs/**'],
    } }),
    'packages/cezar/src/plugin/__fixtures__/declared/index.mjs': '',
    'packages/cezar/src/plugin/__fixtures__/bare/index.mjs': '',
    'packages/cezar/src/plugin/__fixtures__/elsewhere/index.mjs': '',
    'packages/cezar/src/plugin/declared.test.ts': "const fixture = fileURLToPath(new URL('./__fixtures__/declared', import.meta.url));\ncpSync(fixture, plugin, { recursive: true });\n",
    'packages/cezar/src/plugin/bare.test.ts': "const fixture = fileURLToPath(new URL('./__fixtures__/bare', import.meta.url));\ncpSync(fixture, plugin, { recursive: true });\n",
    'packages/cezar/src/plugin/elsewhere.test.ts': "const fixture = fileURLToPath(new URL('./__fixtures__/elsewhere', import.meta.url));\ncpSync(fixture, plugin, { recursive: true });\n",
    'packages/cezar/src/scan.test.ts': "const ROOT = fileURLToPath(new URL('../../..', import.meta.url));\nfunction files(path) {\n  const absolute = join(ROOT, path);\n  return readdirSync(absolute, { recursive: true });\n}\n",
    'packages/cezar/src/scan-declared.test.ts': "const ROOT = fileURLToPath(new URL('../../..', import.meta.url));\nconst absolute = join(ROOT, path);\nreaddirSync(absolute, { recursive: true });\n",
    'packages/cezar/src/src-list.testkit.ts': "const src = join(import.meta.dirname, '..');\nexport const list = () => readdirSync(src);\n",
    'packages/cezar/src/src-list.test.ts': "import { list } from './src-list.testkit.ts'\n",
    'packages/cezar/src/temp.test.ts': "const root = mkdtempSync(join(tmpdir(), 'x-'));\nconst dir = join(root, 'a');\nreaddirSync(dir);\ncpSync(dir, other, { recursive: true });\nconst child = fileURLToPath(new URL('.', import.meta.url));\nfs.cp(...args);\n",
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  assert.deepEqual(undeclaredListers(root), [
    'packages/cezar/src/plugin/bare.test.ts:2 copies packages/cezar/src/plugin/__fixtures__/bare',
    'packages/cezar/src/plugin/elsewhere.test.ts:2 copies packages/cezar/src/plugin/__fixtures__/elsewhere',
    'packages/cezar/src/scan.test.ts:4 lists absolute',
    'packages/cezar/src/src-list.testkit.ts:2 lists packages/cezar (no row in packages/cezar/src/src-list.test.ts)',
  ]);
});

test('the lister tripwire follows path.join, glob cwd, imports, helper parameters and their defaults', t => {
  const root = fixture(t, {
    'squeal.config.json': JSON.stringify({ inputs: {
      'packages/cezar/src/declared-helper.test.ts': ['packages/cezar/src/runs/*.ts'],
      'packages/cezar/src/here.test.ts': ['docs/**'], 'packages/cezar/src/uses-root.test.ts': ['docs/**'],
    } }),
    'packages/cezar/src/runs/a.ts': '', 'packages/web/e2e/a.e2e.ts': '', 'docs/a.md': '', 'packages/cezar/src/__fixtures__/seed/a.txt': '',
    'packages/cezar/src/here.test.ts': "const HERE = dirname(fileURLToPath(import.meta.url));\nreaddirSync(join(HERE, 'runs'));\nreaddirSync(join(dirname(import.meta.filename), 'runs'));\n",
    // A temporary definition does not hide a repo one.
    'packages/cezar/src/mixed.test.ts': "let target = mkdtempSync(join(tmpdir(), 'x-'));\ntarget = new URL('./runs', import.meta.url);\nreaddirSync(target);\n",
    // An imported `repoRoot` is followed before the name is taken as the repository root.
    'packages/cezar/src/seed.testkit.ts': "export const repoRoot = join(import.meta.dirname, '__fixtures__/seed');\n",
    'packages/cezar/src/uses-root.test.ts': "import { repoRoot } from './seed.testkit.ts';\nreaddirSync(repoRoot);\n",
    // A typed value on the next line.
    'packages/cezar/src/path-join.test.ts': "const ROOT: string =\n  fileURLToPath(new URL('../../..', import.meta.url));\nreaddirSync(path.resolve(ROOT, 'packages/cezar/src/runs'));\n",
    'packages/cezar/src/glob-cwd.test.ts': "const sources = globSync('**/*.ts', { cwd: new URL('./runs', import.meta.url) });\n",
    'packages/cezar/src/shadow.test.ts': "const repoRoot = mkdtempSync(join(tmpdir(), 'x-'));\nreaddirSync(repoRoot);\nreaddirSync(REPO_ROOT);\n",
    'packages/web/src/test/scan.ts': "export const e2eDir = resolve(import.meta.dirname, '../../e2e')\nexport function scanSuite(\n  dir = e2eDir,\n) {\n  return readdirSync(dir)\n}\n",
    'packages/web/src/test/imported.test.ts': "import { e2eDir, scanSuite } from './scan.ts'\nreaddirSync(e2eDir)\nscanSuite()\nscanSuite(mkdtempSync(join(tmpdir(), 'y-')))\nscanSuite(undefined)\n",
    'packages/cezar/src/sources.testkit.ts': "export function sourceFiles(dir: string): string[] {\n  return readdirSync(dir).flatMap(entry => sourceFiles(join(dir, entry)));\n}\n",
    'packages/cezar/src/declared-helper.test.ts': "import { sourceFiles } from './sources.testkit.ts';\nconst files = [...sourceFiles(join(import.meta.dirname, 'runs'))];\n",
    'packages/cezar/src/bare-helper.test.ts': "import { sourceFiles } from './sources.testkit.ts';\nconst files = [...sourceFiles(join(import.meta.dirname, 'runs'))];\nobject.sourceFiles(join(import.meta.dirname, 'runs'));\nsourceFiles(\n  join(import.meta.dirname, 'runs'),\n);\n// sourceFiles(join(import.meta.dirname, 'runs'));\n",
    'packages/cezar/src/comment-only.test.ts': "// scan.ts lists packages/web/src/test/scan.ts and /scan.\n",
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  assert.deepEqual(undeclaredListers(root), [
    'packages/cezar/src/bare-helper.test.ts:2 lists packages/cezar/src/runs',
    'packages/cezar/src/bare-helper.test.ts:4 lists packages/cezar/src/runs',
    'packages/cezar/src/glob-cwd.test.ts:1 lists packages/cezar/src/runs',
    'packages/cezar/src/here.test.ts:2 lists packages/cezar/src/runs',
    'packages/cezar/src/here.test.ts:3 lists packages/cezar/src/runs',
    'packages/cezar/src/mixed.test.ts:3 lists packages/cezar/src/runs',
    'packages/cezar/src/path-join.test.ts:3 lists packages/cezar/src/runs',
    'packages/cezar/src/shadow.test.ts:3 lists .',
    'packages/cezar/src/uses-root.test.ts:2 lists packages/cezar/src/__fixtures__/seed',
    'packages/web/src/test/imported.test.ts:2 lists packages/web/e2e',
    'packages/web/src/test/imported.test.ts:3 lists packages/web/e2e',
    'packages/web/src/test/imported.test.ts:5 lists packages/web/e2e',
  ]);
});

test('the lister tripwire walks imports to every reaching test and skips what Squeal records or no test reads', t => {
  const root = fixture(t, {
    'squeal.config.json': JSON.stringify({ inputs: {
      'packages/cezar/src/far.test.ts': ['packages/cezar/src/runs/*.ts'],
      'packages/cezar/src/declares-two.test.ts': ['packages/cezar/src/runs/*.ts'],
    } }),
    'packages/cezar/src/runs/a.ts': '',
    // Every reaching test declares, not some: the one without a row is named.
    'packages/cezar/src/two.testkit.ts': "export const two = () => readdirSync(new URL('./runs', import.meta.url));\n",
    'packages/cezar/src/declares-two.test.ts': "import { two } from './two.testkit.ts';\n",
    'packages/cezar/src/lacks-two.test.ts': "import { two } from './two.testkit.ts';\n",
    'packages/cezar/src/__fixtures__/lister.mjs': "export const lister = () => readdirSync(new URL('../runs', import.meta.url));\n",
    'packages/cezar/src/fixture-user.test.ts': "import { lister } from './__fixtures__/lister.mjs';\n",
    // Two definitions name two directories: the scan cannot read which, and any row would do.
    'packages/cezar/src/double.test.ts': "let target = new URL('./runs', import.meta.url);\ntarget = new URL('./other', import.meta.url);\nreaddirSync(target);\n",
    'packages/cezar/src/multi.test.ts': "readdirSync(\n  new URL('./runs', import.meta.url),\n);\n",
    // Two imports away: the tests at the end of the chain declare the helper's listing, or are named.
    'packages/cezar/src/list.testkit.ts': "const runs = new URL('./runs', import.meta.url);\nexport const list = () => readdirSync(runs);\n",
    'packages/cezar/src/middle.testkit.ts': "export { list } from './list.testkit.ts';\n",
    'packages/cezar/src/shared.testkit.ts': "export const shared = () => readdirSync(new URL('./runs', import.meta.url));\n",
    'packages/cezar/src/far.test.ts': "import { list } from './middle.testkit.ts';\nimport { shared } from './shared.testkit.ts';\n",
    'packages/cezar/src/far-bare.test.ts': "import { list } from './middle.testkit.ts';\n",
    'packages/cezar/src/skips.test.ts': [
      "const scratch = mkdtempSync(join(import.meta.dirname, 'tmp-'));",
      'readdirSync(scratch);',
      "cpSync(new URL('./runs/a.ts', import.meta.url), out);",
      "// readdirSync(new URL('./runs', import.meta.url));",
      "globSync('**/*.ts');",
      "const groups = (readdirSync(new URL('./runs', import.meta.url))).length;",
      "readdirSync(new URL('../../../..', import.meta.url));",
      "done(); // readdirSync(new URL('./runs', import.meta.url))",
      '/* Lists the runs:',
      "   readdirSync(new URL('./runs', import.meta.url))",
      '*/',
      // A directory with no tracked file, such as a build output, is no input.
      "cpSync(new URL('../dist', import.meta.url), out, { recursive: true });",
      '',
    ].join('\n'),
    // A setup file and the helpers it imports run for every test: a declaring test does not cover them.
    'packages/cezar/vitest.setup.ts': "import { shared } from './src/shared.testkit.ts';\nreaddirSync(realpathSync(new URL('./src/runs', import.meta.url)));\n",
    'packages/cezar/src/glob.test.ts': "globSync('**/*.ts');\nglobSync(join(import.meta.dirname, 'runs/*.ts'));\nconst cwd = new URL('./runs', import.meta.url);\nglobSync('*.ts', { cwd });\n",
    // A parenthesized value is no function head: `dir` stays the parameter of `names`.
    'packages/cezar/src/names.testkit.ts': 'export function names(dir) {\n  const all = (readdirSync(dir)).length;\n  return all;\n}\n',
    'packages/cezar/src/names.test.ts': "import { names } from './names.testkit.ts';\nnames(new URL('./runs', import.meta.url));\n",
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  assert.deepEqual(undeclaredListers(root), [
    'packages/cezar/src/__fixtures__/lister.mjs:1 lists packages/cezar/src/runs (no row in packages/cezar/src/fixture-user.test.ts)',
    'packages/cezar/src/double.test.ts:3 lists target',
    'packages/cezar/src/glob.test.ts:2 lists packages/cezar/src/runs',
    'packages/cezar/src/glob.test.ts:4 lists packages/cezar/src/runs',
    'packages/cezar/src/list.testkit.ts:2 lists packages/cezar/src/runs (no row in packages/cezar/src/far-bare.test.ts)',
    'packages/cezar/src/multi.test.ts:1 lists packages/cezar/src/runs',
    'packages/cezar/src/names.test.ts:2 lists packages/cezar/src/runs',
    'packages/cezar/src/shared.testkit.ts:1 lists packages/cezar/src/runs (setup code)',
    'packages/cezar/src/skips.test.ts:6 lists packages/cezar/src/runs',
    'packages/cezar/src/two.testkit.ts:1 lists packages/cezar/src/runs (no row in packages/cezar/src/lacks-two.test.ts)',
    'packages/cezar/vitest.setup.ts:2 lists packages/cezar/src/runs (setup code)',
  ]);
});

test('the tripwire finds the declared reader of .github/scripts/baseline-growth.cjs', () => {
  const source = readFileSync(join(repoRoot, 'packages/cezar/src/lint/home-boundary.test.ts'), 'utf8');
  assert.ok([...source.matchAll(TOKEN)].some(([, raw]) => raw.endsWith('.github/scripts/baseline-growth.cjs')));
});

test('node:test readers: a changed path selects the root tests whose inputs row matches it, and a changed test selects itself', t => {
  const cwd = fixture(t, {
    'squeal.config.json': JSON.stringify({
      nodeTest: [
        { name: 'package', cwd: 'packages/cezar', include: ['test/unit/*.test.ts'] },
        { name: 'root', argv: ['--import', './scripts/test-home-env.mjs'], include: ['.github/scripts/*.test.cjs', 'scripts/*.test.mjs'] },
      ],
      inputs: { '.github/scripts/*.test.cjs': ['.github/workflows/**'], 'scripts/b.test.mjs': ['docs/b.md'] },
    }),
    '.github/scripts/a.workflow.test.cjs': '',
    '.github/scripts/gates.test.cjs': '',
    'scripts/b.test.mjs': '',
    'scripts/c.test.mjs': '',
  });
  execFileSync('git', ['init', '-q'], { cwd });
  const select = paths => nodeTestReaders(paths, cwd).files;
  assert.deepEqual(nodeTestReaders(['.github/workflows/ci.yml'], cwd), {
    argv: ['--import', './scripts/test-home-env.mjs'],
    files: ['.github/scripts/a.workflow.test.cjs', '.github/scripts/gates.test.cjs'],
  });
  assert.deepEqual(select(['docs/b.md', 'scripts/c.test.mjs']), ['scripts/b.test.mjs', 'scripts/c.test.mjs']);
  assert.deepEqual(select(['packages/cezar/src/x.ts']), []);
});

test('node:test readers: a config without a root node:test project selects nothing', t => {
  const cwd = fixture(t, { 'squeal.config.json': JSON.stringify({ inputs: { 'scripts/a.test.mjs': ['**'] } }), 'scripts/a.test.mjs': '' });
  execFileSync('git', ['init', '-q'], { cwd });
  assert.deepEqual(nodeTestReaders(['scripts/a.test.mjs'], cwd), { argv: [], files: [] });
});

test('a workflow change selects the workflow registry tests in this repository', () => {
  const { files } = nodeTestReaders(['.github/workflows/ci.yml'], repoRoot);
  assert.ok(files.includes('.github/scripts/auto-merge-gates.test.cjs'));
  assert.ok(files.includes('.github/scripts/ci-squeal-results.workflow.test.cjs'));
  assert.ok(files.filter(file => file.endsWith('.workflow.test.cjs')).length > 1);
});

// hearsay-tools/squawk#4364: the path-scanning guards read files no import reaches, so their inputs rows select them.
test('the policy and anchor guards are selected by every path they scan in this repository', async () => {
  const { RUNNER_ID_READERS } = await import('./readers.mjs');
  const gates = ['package.json', 'packages/cezar/package.json', 'scripts/new-tool.mjs', '.github/scripts/new-check.cjs', '.github/workflows/ci.yml',
    '.ai/skills/auto-merge/check.mjs', 'packages/cezar/scripts/new-script.mjs', 'packages/cezar/src/lint/new-rule.ts', '.oxlintrc.json',
    'squeal.config.json', 'packages/web/tsconfig.json', 'packages/web/vitest.config.ts', 'packages/cezar/vitest.setup.ts', 'packages/web/vite.config.ts'];
  for (const path of gates) assert.ok(nodeTestReaders([path], repoRoot).files.includes('.github/scripts/auto-merge-gates.test.cjs'), path);
  const anchored = ['AGENT_PROTOCOL.md', 'scripts/readers.mjs', ...RUNNER_ID_READERS.map(entry => entry.file)];
  for (const path of anchored) assert.ok(nodeTestReaders([path], repoRoot).files.includes('scripts/readers.test.mjs'), path);
});
