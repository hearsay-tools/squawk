import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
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

test('runVitest reports the files that ended and their failures, also when the bound stops the process', { timeout: 120_000 }, async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'focused-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, body) => {
    writeFileSync(join(dir, name), `${body}\n`);
    return relative(root, join(dir, name)).replaceAll('\\', '/');
  };
  const passes = write('passes.test.ts', "it('is fine', () => {});");
  const fails = write('fails.test.ts', "describe('sum', () => { it('adds', () => { expect(1).toBe(2); }); });");
  const broken = write('broken.test.ts', "import './missing.ts';");
  const hangs = write('hangs.test.ts', "it('never ends', () => new Promise(() => {}), 0);");
  writeFileSync(join(dir, 'vitest.config.mjs'), 'export default { test: { globals: true, include: ["**/*.test.ts"], maxWorkers: 4 } };\n');
  let results;
  // The run stops when the three other files have a result, as the bound does.
  const stopAfterThree = async (command, args, options) => {
    const own = [args[0], 'run', '--root', dir, ...args.filter(arg => arg.startsWith('--reporter=')), 'passes', 'fails', 'broken', 'hangs'];
    const child = spawn(command, own, { ...options, stdio: 'ignore' });
    const ended = once(child, 'exit');
    results = options.env.PREPR_VITEST_RESULTS;
    const running = () => child.exitCode === null && child.signalCode === null && !t.signal.aborted;
    // bound: the end of the child or the test's own timeout stops this wait.
    while (running() && (!existsSync(results) || readFileSync(results, 'utf8').split('\n').length < 4)) await setTimeout(50);
    child.kill('SIGKILL');
    await ended;
    return { code: 1, out: '', err: '', timedOut: true };
  };
  const r = await runVitest(root, [passes, fails, broken, hangs], 1000, stopAfterThree);
  assert.deepEqual([...r.ran].sort(), [broken, fails, passes]);
  const byFile = Object.fromEntries(r.failed.map(result => [result.file, result]));
  assert.deepEqual(Object.keys(byFile).sort(), [broken, fails]);
  assert.deepEqual(byFile[fails], { file: fails, tests: ['sum > adds'], error: 'AssertionError: expected 1 to be 2 // Object.is equality' });
  assert.deepEqual(byFile[broken].tests, []);
  assert.match(byFile[broken].error, /missing\.ts/);
  assert.equal(existsSync(results), false);
});

test('a failure in a batch that the bound stops still fails the gate', async () => {
  const failed = { file: 'near.test.ts', tests: ['one'], error: 'Error: no' };
  const io = fakeIo({ plan: full, all: ['direct.test.ts', 'near.test.ts', 'slow.test.ts'], direct: ['direct.test.ts'], near: ['near.test.ts', 'slow.test.ts'],
    vitest: files => (files.includes('near.test.ts') ? { ...pass(['near.test.ts']), code: 1, timedOut: true, failed: [failed] } : pass(files)) });
  const lines = await focusedTests('b', ['x'], io);
  assert.equal(lines[0].ok, false);
  assert.match(lines[0].text, /1 of 2 test files that ran failed.*near\.test\.ts: one/s);
  assert.equal(lines.at(-1).notRun, '1 of 3 selected Vitest test files did not run');
});

test('a deleted runner folder and a change outside the runners have no guards', t => {
  const root = mkdtempSync(join(tmpdir(), 'focused-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'packages/cezar/src/runners'), { recursive: true });
  assert.deepEqual(changedRunnerGuards(root, ['packages/cezar/src/runners/gone/definition.ts', 'packages/cezar/src/core/x.ts']), []);
});
