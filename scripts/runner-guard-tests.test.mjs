import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { changedRunners, runnerGuardTests, RUNNER_NODE_TESTS, vitestArgs } from './runner-guard-tests.mjs';

const SRC = 'packages/cezar/src';
const ROSTER = "import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';\n";

/** The guard tests of runner `new` in a checkout with `files`, relative to `packages/cezar/src`. */
function guardsOf(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'runner-guards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, SRC, path)), { recursive: true });
    writeFileSync(join(root, SRC, path), text);
  }
  return runnerGuardTests(root, ['new']).map(file => file.slice(SRC.length + 1));
}

test('selects the runner\'s own tests, the roster readers and the tests one testkit away', (t) => {
  const tests = guardsOf(t, {
    'runners/new/own.test.ts': '',
    'runners/old/own.test.ts': "import '../../core/cells.testkit.ts';\n",
    'runners/old/span.test.ts': "import '../../core/built-in-runner-ids.testkit.ts';\n",
    'core/direct.test.ts': ROSTER,
    'core/cells.testkit.ts': ROSTER,
    'core/through-kit.test.ts': "import { cells } from './cells.testkit.ts';\n",
    'core/unrelated.test.ts': "import { x } from '../runners/built-in-runner-ids.testkit.ts';\n",
  });
  for (const file of ['runners/new/own.test.ts', 'runners/old/span.test.ts', 'core/direct.test.ts', 'core/through-kit.test.ts', 'runner-class-rule.test.ts']) assert.ok(tests.includes(file), file);
  for (const file of ['runners/old/own.test.ts', 'core/unrelated.test.ts']) assert.ok(!tests.includes(file), file);
});

test('leaves out the tests that take the roster only from a setup kit', (t) => {
  const tests = guardsOf(t, {
    'core/cells.testkit.ts': ROSTER,
    'core/every-runner.testkit.ts': ROSTER,
    'server/provider-auth.testkit.ts': "import { BUILT_IN_RUNNER_IDS } from '../core/built-in-runner-ids.testkit.ts';\n",
    'core/engine.test.ts': "import './every-runner.testkit.ts';\nimport './cells.testkit.ts';\n",
    'server/login.test.ts': "import { connectedProviderAuth } from './provider-auth.testkit.ts';\n",
  });
  assert.ok(!tests.includes('core/engine.test.ts'));
  assert.ok(!tests.includes('server/login.test.ts'));
});

test('changedRunners reads the ids of the changed runner folders', () => {
  assert.deepEqual(changedRunners([`${SRC}/runners/new/a.ts`, `${SRC}/runners/new/b.ts`, `${SRC}/runners/roster.ts`, `${SRC}/core/runners/x/a.ts`]), ['new']);
});

test('vitestArgs runs the projects of `npm test` on the files', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  assert.deepEqual(vitestArgs(root, ['a.test.ts']),
    ['node_modules/vitest/vitest.mjs', 'run', '--project', 'server', '--project', 'contract', '--project', 'api-client', '--project', 'web', 'a.test.ts']);
});

test('the command lists the guard tests of a runner, and exits 2 for an unknown runner or no runner', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const command = (...args) => spawnSync(process.execPath, [join(root, 'scripts/runner-guard-tests.mjs'), ...args], { encoding: 'utf8' });
  const list = command('claude', '--list');
  assert.equal(list.status, 0);
  assert.deepEqual(list.stdout.trim().split('\n'), [...runnerGuardTests(root, ['claude']), ...RUNNER_NODE_TESTS]);
  const unknown = command('no-such-runner');
  assert.deepEqual([unknown.status, unknown.stderr], [2, 'runner-guard-tests: packages/cezar/src/runners/no-such-runner/ does not exist\n']);
  assert.equal(command().status, 2);
});
