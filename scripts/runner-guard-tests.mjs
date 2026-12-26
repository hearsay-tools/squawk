#!/usr/bin/env node
// The tests that a new or changed runner folder `packages/cezar/src/runners/<id>/` must pass: the
// runner's own tests, and the tests that read the runner roster. The roster comes from a folder
// listing, so no import leads from a runner folder to these tests, and an import graph misses them.
//
//   node scripts/runner-guard-tests.mjs <runner id>          run them
//   node scripts/runner-guard-tests.mjs <runner id> --list   print the files and run nothing
//
// It needs no Squeal. `npm run prepr` without Squeal selects the same files, and
// `.ai/scripts/simulate-sixth-runner.mjs` prints them for its simulated runner.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = 'packages/cezar/src';
const RUNNER_PATH = /^packages\/cezar\/src\/runners\/([^/]+)\//;
const ROSTER_MODULES = new Set(['plugin/bundled-runners', 'core/built-in-runner-ids.testkit', 'core/bundled-runners.testkit', 'core/register-all-runners.testkit']);
/** The kit that registers every runner for a session test. Its tests drive the engine and take most of the suite's time, so they are no guards. */
const ENGINE_KIT = 'core/every-runner.testkit';
/** Kits that read the roster only to set a test up (connected logins, registered runners). Their importers test no runner. */
const SETUP_KITS = new Set([ENGINE_KIT, 'server/provider-auth.testkit', 'core/github-login.testkit']);
/** Guards that list the runner folders themselves. */
const LISTING_TESTS = [`${SRC}/runner-class-rule.test.ts`, `${SRC}/core/harness-parity-closure.test.ts`, `${SRC}/vitest-setup-closure.test.ts`];
/** Root node:test files that compare the variables in `.env.example` with docs/configuration.md. A variable missing from both fails lint (`undocumented-env-name`). */
export const RUNNER_NODE_TESTS = ['scripts/product-env-workflows.test.mjs'];

/** The `src`-relative modules, without extension, that the `src`-relative `file` with source `text` imports by a relative path. */
function relativeImports(file, text) {
  return [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.[^'"]+)['"]/g)]
    .map(match => posix.join(posix.dirname(file), match[1]).replace(/\.(ts|js)$/, ''));
}

/**
 * The guard tests of the runners `ids`, repository-relative and sorted: each runner's own tests, the
 * tests that import a roster module, directly or through one testkit, and the listing guards.
 */
export function runnerGuardTests(root, ids) {
  const src = join(root, SRC);
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).map(file => file.replaceAll('\\', '/'));
  const read = file => readFileSync(join(src, file), 'utf8');
  const readsRoster = imports => imports.some(module => ROSTER_MODULES.has(module));
  const kits = new Set(files.filter(file => file.endsWith('.testkit.ts') && readsRoster(relativeImports(file, read(file))))
    .map(file => file.slice(0, -'.ts'.length)).filter(kit => !SETUP_KITS.has(kit)));
  const isGuard = file => {
    if (ids.some(id => file.startsWith(`runners/${id}/`))) return true;
    // Another runner's folder holds that runner's own tests: only a direct reader there spans the roster.
    const imports = relativeImports(file, read(file));
    if (readsRoster(imports)) return true;
    return !file.startsWith('runners/') && !imports.includes(ENGINE_KIT) && imports.some(module => kits.has(module));
  };
  const guards = files.filter(file => file.endsWith('.test.ts') && isGuard(file)).map(file => `${SRC}/${file}`);
  return [...new Set([...guards, ...LISTING_TESTS])].sort();
}

/** The runner ids whose folder holds one of the changed `paths`. */
export function changedRunners(paths) {
  return [...new Set(paths.map(path => RUNNER_PATH.exec(path)?.[1]).filter(Boolean))];
}

/** The arguments for `node` that run Vitest on `files` as `npm test` does, without a shell. */
export function vitestArgs(root, files) {
  const [command, ...args] = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.test.split(' ');
  if (command !== 'vitest') throw new Error('The `test` script in package.json does not start with `vitest`');
  return ['node_modules/vitest/vitest.mjs', ...args, ...files];
}

const USAGE = 'usage: node scripts/runner-guard-tests.mjs <runner id> [--list]';

function main(argv) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const [id, flag, ...rest] = argv;
  if (!id || id.startsWith('-') || rest.length || (flag !== undefined && flag !== '--list')) throw new Error(USAGE);
  if (!/^[\w-]+$/.test(id) || !existsSync(join(root, SRC, 'runners', id))) throw new Error(`${SRC}/runners/${id}/ does not exist`);
  const tests = runnerGuardTests(root, [id]);
  if (flag === '--list') {
    process.stdout.write(`${[...tests, ...RUNNER_NODE_TESTS].join('\n')}\n`);
    return 0;
  }
  const run = args => spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' }).status ?? 1;
  const node = run(['--import', './scripts/test-home-env.mjs', '--test', ...RUNNER_NODE_TESTS]);
  return run(vitestArgs(root, tests)) || node;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`runner-guard-tests: ${error.message}\n`);
    process.exitCode = 2;
  }
}
