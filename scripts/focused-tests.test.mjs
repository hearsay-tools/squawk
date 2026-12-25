import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { changedRunnerGuards, FALLBACK_TEST_MS, focusedTests, OPTIONAL_TEST_MS, runVitest, VITEST_BATCH } from './focused-tests.mjs';

const pass = files => ({ code: 0, out: '', err: '', timedOut: false, ran: files, failed: [] });

/** The test runner's boundary: a selection, the readers, and a Vitest that takes `batchMs` for each process. */
function fakeIo({ plan, all = [], guards = [], direct = [], near = [], batchMs = 1000, vitest = pass }) {
  const batches = [];
  let now = 0;
  return {
    batches,
    now: () => now,
    run: async () => ({ code: 0, out: typeof plan === 'string' ? plan : JSON.stringify(plan), err: '' }),
    vitestFiles: () => all,
    changedRunnerGuards: () => guards,
    directImporters: files => files.filter(file => direct.includes(file)),
    nearConsumers: files => near.filter(file => files.includes(file)),
    runVitest: async (files, boundMs) => { batches.push({ files, boundMs }); now += batchMs; return vitest(files); },
  };
}
const full = { mode: 'full', reason: 'packages/cezar/scripts/mock-x.mjs has no import graph' };
const textOf = lines => lines.map(line => line.text).join('\n');
const numbered = (name, count) => Array.from({ length: count }, (_, i) => `${name}${i}.test.ts`);

test('a full selection runs the guards, the direct readers and the near consumers, and names the rest as not run', async () => {
  const io = fakeIo({ plan: full, all: ['far.test.ts', 'near.test.ts', 'direct.test.ts', 'guard.test.ts'], guards: ['guard.test.ts'], direct: ['direct.test.ts'], near: ['near.test.ts'] });
  const lines = await focusedTests('b', ['x'], io);
  assert.deepEqual(io.batches.map(batch => batch.files), [['guard.test.ts', 'direct.test.ts'], ['near.test.ts']]);
  assert.ok(lines.every(line => line.ok));
  assert.equal(lines.at(-1).notRun, '1 of 4 selected Vitest test files did not run');
  assert.match(textOf(lines), /pass: Vitest: 3 test files ran and passed/);
  assert.match(textOf(lines), /NOT RUN: 1 of 4 .*full suite \(packages\/cezar\/scripts\/mock-x\.mjs has no import graph\).*`npm test`.*first pull request waits for a maintainer's approval/);
});

test('a narrow selection runs every selected file and reports nothing as not run', async () => {
  const io = fakeIo({ plan: { mode: 'changed', testFiles: ['far.test.ts', 'direct.test.ts'] }, direct: ['direct.test.ts'] });
  const lines = await focusedTests('b', ['x'], io);
  assert.deepEqual(io.batches.map(batch => batch.files), [['direct.test.ts'], ['far.test.ts']]);
  assert.deepEqual(lines, [{ ok: true, text: '- pass: Vitest: 2 test files ran and passed' }]);
});

test('a failing file is named with its tests and its error, and the later batches still run', async () => {
  const failed = { file: 'direct.test.ts', tests: ['suite one', 'suite two'], error: 'AssertionError: expected 1 to be 2' };
  const io = fakeIo({ plan: full, all: ['direct.test.ts', 'near.test.ts'], direct: ['direct.test.ts'], near: ['near.test.ts'], vitest: files => (files.includes('direct.test.ts') ? { ...pass(files), code: 1, failed: [failed] } : pass(files)) });
  const lines = await focusedTests('b', ['x'], io);
  assert.equal(io.batches.length, 2);
  assert.equal(lines[0].ok, false);
  assert.match(lines[0].text, /1 of 2 test files that ran failed.*`npm test -- direct\.test\.ts`:\n {2}- direct\.test\.ts: suite one; suite two\n {4}AssertionError: expected 1 to be 2/);
  assert.doesNotMatch(textOf(lines), /pass: Vitest/);
});

test('optional files stop at their time limit and are reported as not run', async () => {
  const near = numbered('near', VITEST_BATCH * 3);
  const io = fakeIo({ plan: full, all: [...near, 'direct.test.ts'], direct: ['direct.test.ts'], near, batchMs: OPTIONAL_TEST_MS / 2 });
  const lines = await focusedTests('b', ['x'], io);
  assert.equal(io.batches.length, 2);
  assert.ok(lines.every(line => line.ok));
  assert.equal(lines.at(-1).notRun, `${VITEST_BATCH * 2} of ${VITEST_BATCH * 3 + 1} selected Vitest test files did not run`);
});

test('a guard or a direct reader without a result fails the gate with the command to run it', async () => {
  const direct = ['a.test.ts', 'b.test.ts'];
  const io = fakeIo({ plan: full, all: direct, direct, vitest: () => ({ ...pass([]), code: 1, timedOut: true }) });
  const lines = await focusedTests('b', ['x'], io);
  assert.equal(io.batches[0].boundMs, FALLBACK_TEST_MS);
  assert.equal(lines[0].ok, false);
  assert.match(lines[0].text, /2 test files that guard this change have no result after 10 minutes\. Run `npm test -- a\.test\.ts b\.test\.ts`/);
});

test('a Vitest that fails with no failed file fails the gate with its output', async () => {
  const io = fakeIo({ plan: full, all: ['a.test.ts'], direct: ['a.test.ts'], vitest: files => ({ ...pass(files), code: 1, err: 'Unhandled Rejection' }) });
  const lines = await focusedTests('b', ['x'], io);
  assert.equal(lines[0].ok, false);
  assert.match(lines[0].text, /Vitest failed outside a test file:\nUnhandled Rejection/);
});

test('a selected change for which no test ran is not a pass; a change that selects none is skipped', async () => {
  const none = await focusedTests('b', ['x'], fakeIo({ plan: 'not json', all: ['far.test.ts'] }));
  assert.equal(none[0].ok, false);
  assert.match(textOf(none), /no test file ran\n- NOT RUN: 1 of 1 .*the selection is not readable/);
  assert.deepEqual(await focusedTests('b', ['x'], fakeIo({ plan: { mode: 'skip' } })), [{ ok: true, text: '- skipped: Vitest: the change selects no test' }]);
});

test('runVitest reads the files that ran and the failures from the JSON report', async t => {
  const root = mkdtempSync(join(tmpdir(), 'focused-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run --project server' } }));
  let argv;
  const run = async (_cmd, args) => {
    argv = args;
    writeFileSync(args.at(-1).split('=')[1], JSON.stringify({ testResults: [
      { name: join(root, 'a.test.ts'), status: 'passed', assertionResults: [] },
      { name: join(root, 'b.test.ts'), status: 'failed', assertionResults: [{ status: 'passed', fullName: 'fine' }, { status: 'failed', fullName: 'broken', failureMessages: ['Error: no\n    at x'] }] },
      { name: join(root, 'c.test.ts'), status: 'failed', message: 'Cannot find module', assertionResults: [] },
    ] }));
    return { code: 1, out: '', err: '' };
  };
  const result = await runVitest(root, ['a.test.ts', 'b.test.ts', 'c.test.ts'], 1000, run);
  assert.deepEqual(argv.slice(1, 7), ['run', '--project', 'server', 'a.test.ts', 'b.test.ts', 'c.test.ts']);
  assert.deepEqual(result.ran, ['a.test.ts', 'b.test.ts', 'c.test.ts']);
  assert.deepEqual(result.failed, [{ file: 'b.test.ts', tests: ['broken'], error: 'Error: no' }, { file: 'c.test.ts', tests: [], error: 'Cannot find module' }]);
  const stopped = await runVitest(root, ['a.test.ts'], 1000, async () => ({ code: 1, out: '', err: '', timedOut: true }));
  assert.deepEqual([stopped.ran, stopped.failed], [[], []]);
});

test('a deleted runner folder and a change outside the runners have no guards', t => {
  const root = mkdtempSync(join(tmpdir(), 'focused-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'packages/cezar/src/runners'), { recursive: true });
  assert.deepEqual(changedRunnerGuards(root, ['packages/cezar/src/runners/gone/definition.ts', 'packages/cezar/src/core/x.ts']), []);
});
