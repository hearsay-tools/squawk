import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { nearConsumers } from './direct-importers.mjs';
import { BROWSER_COMMAND_SPECS, browserSpecLines, packagedSpecLines, PACKAGED_TYPECHECK, changedFiles, complexityRun, daemonAlive, DIRECT_WAIT_CHUNK, fallbackLines, gitIo, judgeSqueal, lintFallbackLine, loweredNotes, lintUnfinished, parsePreprArgs, patchLimitLines, PENDING_CONSUMER_COMMAND_CAP, pendingConsumerLine, pendingLine, POLICY_GUARDS, prepr, killTree, run, SQUEAL_WAIT_MS, squealChecks, squealLines } from './prepr.mjs';

const { GITHUB_PATCH_LIMITS, numstatRows } = createRequire(import.meta.url)('../.github/scripts/missing-patches.cjs');

const file = (path, state, verdict) => ({ path, state, ...(verdict ? { verdict } : {}) });
const status = (testFiles, extra = {}) => ({ selection: { testFiles, verdict: { failures: { tests: 0, testFiles: 0 } } }, lint: { failing: 0, linting: { done: 1, total: 1 } }, ...extra });

test('the Squeal wait total limit is 10 minutes', () => assert.equal(SQUEAL_WAIT_MS, 600_000));

test('current passing files and clean lint pass', () => {
  assert.equal(judgeSqueal(0, status([file('a.test.ts', 'current', 'pass')])).state, 'pass');
});

test('a failing current file fails and is named', () => {
  const r = judgeSqueal(1, status([file('a.test.ts', 'current', 'fail')]));
  assert.deepEqual([r.state, r.failed], ['fail', ['a.test.ts']]);
});

test('exit 1 fails even without a named file', () => {
  assert.equal(judgeSqueal(1, status([])).state, 'fail');
});

test('a lint finding fails', () => {
  assert.equal(judgeSqueal(0, status([], { lint: { failing: 2 } })).state, 'fail');
});

test('missing results name the files and are incomplete', () => {
  const r = judgeSqueal(3, status([file('a.test.ts', 'current', 'pass'), file('b.test.ts', 'pending')]));
  assert.deepEqual([r.state, r.missing], ['incomplete', ['b.test.ts']]);
});

test('unfinished lint leaves the tests\' verdict alone and marks lint unfinished', () => {
  const r = judgeSqueal(0, status([], { lint: { failing: 0, pending: 3 } }));
  assert.deepEqual([r.state, lintUnfinished(r.lint)], ['pass', true]);
});

test('only a live daemon counts', () => {
  assert.equal(daemonAlive({ available: true, daemon: { state: 'alive' } }), true);
  assert.equal(daemonAlive({ available: false }), false);
  assert.equal(daemonAlive(undefined), false);
});

test('browser specs without a result do not count as missing', () => {
  const r = judgeSqueal(3, status([file('packages/web/e2e/a.e2e.ts', 'pending'), file('a.test.ts', 'current', 'pass')]));
  assert.equal(r.state, 'pass');
});

test('a skipped current file is not a failure', () => {
  assert.equal(judgeSqueal(0, status([file('a.test.ts', 'current', 'skip')])).state, 'pass');
});

test('an input that selects no test is named as missing', () => {
  const r = judgeSqueal(3, { ...status([]), selection: { testFiles: [], unmatched: ['src/x.ts'] } });
  assert.deepEqual([r.state, r.missing, r.unmatched], ['incomplete', [], ['src/x.ts']]);
  const [line] = squealLines(r, 1000);
  assert.equal(line.ok, false);
  assert.match(line.text, /src\/x\.ts\. Waiting does not change that: add a test .*`inputs`/);
  assert.doesNotMatch(line.text, /squeal status --wait/);
});

test('a setup failure fails the gate', () => {
  const r = judgeSqueal(3, { ...status([]), selection: { testFiles: [], verdict: { failures: { setups: 1 } } } });
  assert.equal(r.state, 'fail');
});

test('absent lint evidence is unfinished lint', () => {
  assert.equal(lintUnfinished(judgeSqueal(0, { selection: { testFiles: [] } }).lint), true);
});

test('lint that is off or failed is unfinished, not clean', () => {
  for (const reason of [{ off: 'no oxlint installed' }, { failed: 'could not key lint inputs' }, { unreadable: 'x' }]) {
    const lint = { files: 0, failing: 0, pending: 0, stale: 0, unknown: 0, linting: { done: 0, total: 0 }, ...reason };
    assert.equal(lintUnfinished(judgeSqueal(0, { selection: { testFiles: [] }, lint }).lint), true);
  }
});

test('lint that has not started is unfinished when a linted file changed', () => {
  const notStarted = { selection: { testFiles: [] }, lint: { failing: 0, linting: { done: 0, total: 0 } } };
  assert.equal(lintUnfinished(judgeSqueal(0, notStarted, () => false, true).lint), true);
  assert.equal(lintUnfinished(judgeSqueal(0, notStarted).lint), false);
});

test('finished lint omits the progress field and is clean', () => {
  const done = { selection: { testFiles: [] }, lint: { files: 2000, failing: 0, pending: 0, stale: 0, unknown: 0 } };
  const r = judgeSqueal(0, done, () => false, true);
  assert.deepEqual([r.state, lintUnfinished(r.lint)], ['pass', false]);
});

const ok = out => ({ code: 0, out, err: '' });
const live = (testFiles, lint) => JSON.stringify({ available: true, daemon: { state: 'alive' }, selection: { testFiles }, lint });
const doneLint = { failing: 0, pending: 0, stale: 0, unknown: 0 };

function fakeIo({ responses = {}, files = 'scripts/x.mjs\0', numstat = '1\t0\tscripts/x.mjs\0', nameStatus = 'M\0scripts/x.mjs\0', patch = 'diff --git a/scripts/x.mjs b/scripts/x.mjs\n+small\n', noBase = false, nodeTests = { argv: [], files: [] }, direct = files => files, consumers = () => [], readFiles = {}, deleted = '', untracked = '', runVitest = async files => ({ ...ok(''), ran: files, failed: [] }) } = {}) {
  const calls = [];
  const bounds = [];
  return {
    calls,
    bounds,
    directImporters: direct,
    nearConsumers: consumers,
    vitestFiles: () => ['src/a.test.ts', 'src/far.test.ts'],
    changedRunnerGuards: () => [],
    runVitest,
    load: () => ({ load: 31.5, cpus: 24 }),
    now: () => 0,
    run: async (cmd, args, options) => {
      calls.push([cmd, ...args]);
      bounds.push(options?.boundMs);
      const key = [cmd, args[0], args[1]].join(' ');
      const r = responses[key] ?? responses[cmd];
      return typeof r === 'function' ? r(args) : r ?? ok('');
    },
    nodeTests: () => nodeTests,
    readFile: p => readFiles[p] ?? '',
    git: (...a) => (a[0] === 'ls-files' && a.includes('packages/web/e2e/*.e2e.ts') ? Object.keys(readFiles).filter(f => f.endsWith('.e2e.ts')).map(f => `${f}\0`).join('') : a[0] === 'ls-files' ? untracked : a[0] === 'merge-base' ? (noBase ? '' : 'base123\n') : a[0] === 'diff' ? (a.includes('--diff-filter=D') ? deleted : files) : a[0] === 'status' ? '' : a[0] === 'rev-parse' ? 'abc1234\n' : ''),
    gitBytes: (...a) => Buffer.from(a.includes('--numstat') ? numstat : a.includes('--name-status') ? nameStatus : patch),
  };
}

// hearsay-tools/squawk#4190: only an absent daemon runs the fallback; a busy one is a result prepr cannot read.
test('squealChecks reports no daemon only when squeal is missing or no daemon runs', async () => {
  const none = out => fakeIo({ responses: { squeal: { code: 3, out: JSON.stringify(out), err: '' } } });
  assert.deepEqual(await squealChecks(['a.ts'], 1000, fakeIo({ responses: { squeal: { code: 127, out: '', err: '' } } })), { daemon: false });
  assert.deepEqual(await squealChecks(['a.ts'], 1000, none({ available: true, daemon: { state: 'down' }, selection: { result: 'none', reason: 'no-daemon' } })), { daemon: false });
  for (const reason of ['no-store', 'not-registered']) {
    assert.deepEqual(await squealChecks(['a.ts'], 1000, none({ available: false, reason })), { daemon: false }, reason);
  }
});

test('a daemon that does not answer is unreadable with its cause and the load, and runs no fallback', async () => {
  const io = fakeIo({ responses: { squeal: { code: 3, out: JSON.stringify({ available: false, reason: 'timeout', message: 'the daemon did not answer' }), err: '' } } });
  const r = await squealChecks(['a.ts'], 1000, io);
  assert.deepEqual([r.daemon, r.state], [true, 'unreadable']);
  const [line] = squealLines(r, 1000);
  assert.equal(line.ok, false);
  assert.match(line.text, /squeal status: timeout: the daemon did not answer[^]*load 31\.5 on 24 cores/);
  const report = await prepr({ io: fakeIo({ responses: { squeal: { code: 3, out: JSON.stringify({ available: false, reason: 'timeout' }), err: '' } } }), waitMs: 1000 });
  assert.equal(report.failed, true);
  assert.doesNotMatch(report.report, /No Squeal daemon/);
});

// Squeal 0.1.623 answers a busy daemon with a late heartbeat as `down` / `no-daemon`, adding `heartbeatLate`.
test('a daemon down only by a late heartbeat is busy: it gets the wait and never the fallback', async () => {
  const late = JSON.stringify({ available: true, daemon: { state: 'down', since: 1, heartbeatLate: { ageMs: 24_000 } }, selection: { testFiles: [], result: 'none', reason: 'no-daemon' }, lint: doneLint });
  const io = fakeIo({ responses: { 'squeal status --json': ok(late), 'squeal status --wait': ok(live([file('a.test.ts', 'current', 'pass')], doneLint)) } });
  assert.equal((await squealChecks(['a.ts'], 1000, io)).state, 'pass');
  const r = await squealChecks(['a.ts'], 1000, fakeIo({ responses: { squeal: { code: 3, out: late, err: '' } } }));
  assert.deepEqual([r.daemon, r.state], [true, 'unreadable']);
  assert.match(squealLines(r, 1000)[0].text, /the daemon's heartbeat is late \(24 s\), so it may be busy or stopped[^]*load 31\.5 on 24 cores/);
});

test('a daemon that is starting or lapsed gets the wait, and stays unreadable if it never comes alive', async () => {
  const lapsed = JSON.stringify({ available: true, daemon: { state: 'lapsed' }, selection: { testFiles: [] }, lint: doneLint });
  const io = fakeIo({ responses: { 'squeal status --json': ok(lapsed), 'squeal status --wait': ok(live([file('a.test.ts', 'current', 'pass')], doneLint)) } });
  assert.equal((await squealChecks(['a.ts'], 1000, io)).state, 'pass');
  const stuck = fakeIo({ responses: { squeal: ok(lapsed) } });
  const r = await squealChecks(['a.ts'], 1000, stuck);
  assert.deepEqual([r.daemon, r.state], [true, 'unreadable']);
  assert.match(squealLines(r, 1000)[0].text, /the daemon is lapsed[^]*load 31\.5 on 24 cores/);
});

test('an unreadable squeal status is an unknown result that fails, not an absent daemon', async () => {
  const r = await squealChecks(['a.ts'], 1000, fakeIo({ responses: { squeal: { code: 2, out: 'not json', err: 'crashed' } } }));
  assert.deepEqual([r.daemon, r.state, r.exit], [true, 'unreadable', 2]);
  const [line] = squealLines(r, 1000);
  assert.equal(line.ok, false);
  assert.match(line.text, /`squeal status --json` exited 2 without a readable result[^]*crashed/);
});

// hearsay-tools/squawk#4658: a slow first read under load is not stopped at 10 s; it may use the whole wait.
test('the first status read gets the whole wait as its bound, and later reads the time left', async () => {
  let now = 0;
  const io = { ...fakeIo({ responses: { squeal: () => { now += 40_000; return ok(live([file('a.test.ts', 'current', 'pass')], doneLint)); } } }), now: () => now };
  assert.equal((await squealChecks(['a.ts'], 120_000, io)).state, 'pass');
  assert.deepEqual(io.bounds, [120_000, 80_000]);
});

test('a status read prepr stopped names the signal, the seconds and the command for the same paths', async () => {
  const stopped = { code: 1, signal: 'SIGTERM', killed: true, ms: 130_400, out: '', err: '' };
  const r = await squealChecks(['a.ts', 'b c.ts'], 120_000, fakeIo({ responses: { squeal: stopped } }));
  assert.deepEqual([r.state, r.signal, r.killed], ['unreadable', 'SIGTERM', true]);
  const [line] = squealLines(r, 120_000);
  assert.equal(line.ok, false);
  assert.match(line.text, /prepr stopped `squeal status --json` with SIGTERM after 130 s, its bound, at load 31\.5 on 24 cores/);
  assert.match(line.text, /Inspect the same paths: `squeal status --json a\.ts 'b c\.ts'`/);
  assert.doesNotMatch(line.text, /exited/);
});

test('a status read killed by another process names that signal, not prepr and not an exit', async () => {
  const killed = { code: 1, signal: 'SIGKILL', killed: false, ms: 12_000, out: '', err: '' };
  const [line] = squealLines(await squealChecks(['a.ts'], 1000, fakeIo({ responses: { squeal: killed } })), 1000);
  assert.match(line.text, /`squeal status --json` was killed by SIGKILL after 12 s/);
  assert.doesNotMatch(line.text, /prepr stopped|exited/);
});

test('run reports the signal, the elapsed time and its own timeout kill', async () => {
  // bound: the 200 ms timeout is the behaviour under test; `sleep 30` never ends on its own first.
  const r = await run('sleep', ['30'], { timeout: 200 });
  assert.deepEqual([r.code, r.signal, r.killed], [1, 'SIGTERM', true]);
  // libuv timers have millisecond precision and can fire just before 200 ms: check only that a duration was measured.
  assert.ok(Number.isInteger(r.ms) && r.ms > 0, `elapsed ${r.ms} ms`);
  const exit = await run('sh', ['-c', 'exit 3']);
  assert.deepEqual([exit.code, exit.signal, exit.killed], [3, undefined, undefined]);
});

test('squealChecks returns a passing verdict from one wait', async () => {
  const io = fakeIo({ responses: { squeal: ok(live([file('a.test.ts', 'current', 'pass')], doneLint)) } });
  const r = await squealChecks(['a.ts'], 1000, io);
  assert.equal(r.state, 'pass');
  assert.deepEqual(io.calls.map(c => c.slice(0, 4)), [['squeal', 'status', '--json', 'a.ts'], ['squeal', 'status', '--wait', '1000']]);
});

test('squealChecks waits once on the selection and does not poll lint that has not finished', async () => {
  const io = fakeIo({ responses: { squeal: ok(live([], { failing: 0, linting: { done: 0, total: 0 } })) } });
  const r = await squealChecks(['packages/a/src/x.ts'], 10_000, io);
  assert.deepEqual([r.state, lintUnfinished(r.lint), io.calls.filter(c => c.includes('--wait')).length], ['pass', true, 1]);
});

// hearsay-tools/squawk#3940: edited tests and direct readers must pass; the rest is pending under load.
const cpuQueued = path => ({ path, state: 'pending', reason: 'queued, waiting for CPU since 10:00: the host is busy (24 of 24 cores in use; Squeal\'s daemons hold 8 of 8 test slots)' });
const directIo = (testFiles, direct, code = 3) => fakeIo({ direct: () => direct, responses: { squeal: { code, out: live(testFiles, doneLint), err: '' } } });

test('a direct reader of a changed file with no result fails prepr and is named', async () => {
  const io = directIo([cpuQueued('src/a.test.ts'), cpuQueued('src/far.test.ts')], ['src/a.test.ts']);
  const r = await prepr({ io, waitMs: 120_000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /- FAIL: Squeal had no result within 120 s for these edited test files or direct readers of a changed file: src\/a\.test\.ts\./);
  assert.doesNotMatch(r.report, /FAIL[^\n]*far\.test\.ts/);
  assert.match(r.report, /- pending: 1 transitively affected/);
});

test('only transitive files queued for CPU pass prepr with the pending line, its count and the load', async () => {
  const io = directIo([file('src/a.test.ts', 'current', 'pass'), cpuQueued('src/b.test.ts'), cpuQueued('src/c.test.ts'), { path: 'src/d.test.ts', state: 'unknown', reason: 'no result: never run at this key' }], ['src/a.test.ts']);
  const r = await prepr({ io, waitMs: 120_000 });
  assert.equal(r.failed, false, r.report);
  assert.match(r.report, /- pass: Squeal: 1 affected test file\(s\) current and passing/);
  assert.match(r.report, /- pending: 3 transitively affected test file\(s\) have no result \(2 queued waiting for CPU at load 31\.5 on 24 CPUs; 1 no result\); CI decides\. `squeal status --full` gives each cause\./);
});

test('a red direct reader fails prepr as before, with transitive files pending beside it', async () => {
  const io = directIo([file('src/a.test.ts', 'current', 'fail'), cpuQueued('src/b.test.ts')], ['src/a.test.ts'], 1);
  const r = await prepr({ io, waitMs: 120_000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /- FAIL: Squeal: failing test files: src\/a\.test\.ts/);
});

test('squealChecks waits on the direct readers first, then on the selection with the time left', async () => {
  let now = 0;
  const io = directIo([cpuQueued('src/a.test.ts'), cpuQueued('src/b.test.ts')], ['src/a.test.ts']);
  io.now = () => now;
  const run = io.run;
  io.run = async (cmd, args, options) => { if (args.includes('--wait')) now += 70_000; return run(cmd, args, options); };
  await squealChecks(['src/a.ts'], 120_000, io);
  assert.deepEqual(io.calls.map(c => c.slice(1).join(' ')), ['status --json src/a.ts', 'status --wait 120000 --json src/a.test.ts', 'status --wait 50000 --json src/a.ts']);
  now = 0;
  io.calls.length = 0;
  io.run = async (cmd, args, options) => { if (args.includes('--wait')) now += 130_000; return run(cmd, args, options); };
  await squealChecks(['src/a.ts'], 120_000, io);
  assert.equal(io.calls.length, 2, 'no time left: use the last snapshot without starting a subprocess');
});

// hearsay-tools/squawk#5304: wait on edited test files before promoting other direct importers in bounded chunks.
test('squealChecks waits on edited test files before direct importers, and stops promoting when an edited test fails', async () => {
  let now = 0;
  const pending = [cpuQueued('src/imp-a.test.ts'), cpuQueued('src/edited.test.ts'), cpuQueued('src/imp-b.test.ts'), cpuQueued('src/far.test.ts')];
  const direct = ['src/imp-a.test.ts', 'src/edited.test.ts', 'src/imp-b.test.ts'];
  const io = fakeIo({
    direct: () => direct,
    responses: {
      squeal: args => {
        if (args.includes('--wait')) now += 10_000;
        return ok(live(args.includes('--wait') ? [file('src/edited.test.ts', 'current', 'pass'), file('src/imp-a.test.ts', 'current', 'pass'), file('src/imp-b.test.ts', 'current', 'pass')] : pending, doneLint));
      },
    },
  });
  io.now = () => now;
  await squealChecks(['src/a.ts', 'src/edited.test.ts'], 120_000, io);
  assert.deepEqual(io.calls.map(c => c.slice(1).join(' ')), [
    'status --json src/a.ts src/edited.test.ts',
    'status --wait 120000 --json src/edited.test.ts',
    'status --wait 110000 --json src/imp-a.test.ts src/imp-b.test.ts',
    'status --wait 100000 --json src/a.ts src/edited.test.ts',
  ]);

  now = 0;
  const failing = fakeIo({
    direct: () => direct,
    responses: {
      squeal: args => {
        if (args.includes('--wait')) {
          now += 5000;
          return { code: 1, out: live([file('src/edited.test.ts', 'current', 'fail')], doneLint), err: '' };
        }
        return args.includes('src/a.ts') && now > 0
          ? { code: 1, out: live([file('src/edited.test.ts', 'current', 'fail'), cpuQueued('src/imp-a.test.ts')], doneLint), err: '' }
          : { code: 3, out: live(pending, doneLint), err: '' };
      },
    },
  });
  failing.now = () => now;
  const verdict = await squealChecks(['src/a.ts', 'src/edited.test.ts'], 120_000, failing);
  assert.deepEqual([verdict.state, verdict.failed, verdict.stoppedBy], ['fail', ['src/edited.test.ts'], 'failed']);
  assert.deepEqual(failing.calls.map(c => c.slice(1).join(' ')), [
    'status --json src/a.ts src/edited.test.ts',
    'status --wait 120000 --json src/edited.test.ts',
    'status --json src/a.ts src/edited.test.ts',
  ]);
  // hearsay-tools/squawk#4658 + hearsay-tools/squawk#5820: the post-early-stop snapshot can use all remaining time, never an extra grace period.
  assert.deepEqual(failing.bounds, [120_000, 120_000, 115_000]);
  const missingLine = squealLines(verdict, 120_000).find(l => l.text.includes('src/imp-a.test.ts'));
  assert.ok(missingLine, 'names unpromoted direct readers');
  assert.match(missingLine.text, /stopped waiting after a failing batch.*src\/imp-a\.test\.ts\. Check them: `squeal status --wait 60000 src\/imp-a\.test\.ts`/);
  assert.doesNotMatch(missingLine.text, /no result within 120 s/);
});

test('squealChecks promotes direct importers in bounded chunks and stops once the wait bound expires or a chunk stops', async () => {
  assert.equal(DIRECT_WAIT_CHUNK, 16);
  const importers = Array.from({ length: DIRECT_WAIT_CHUNK * 2 + 3 }, (_, i) => `src/imp-${String(i).padStart(2, '0')}.test.ts`);
  const manyEdited = Array.from({ length: DIRECT_WAIT_CHUNK + 2 }, (_, i) => `src/e${String(i).padStart(2, '0')}.test.ts`);
  const allMany = [...importers, ...manyEdited];
  const pendingMany = allMany.map(cpuQueued);

  let now = 0;
  const io = fakeIo({
    direct: () => allMany,
    responses: {
      squeal: args => {
        if (args.includes('--wait')) now += 10_000;
        return ok(live(args.includes('--wait') ? allMany.map(p => file(p, 'current', 'pass')) : pendingMany, doneLint));
      },
    },
  });
  io.now = () => now;
  await squealChecks(['src/a.ts', ...manyEdited], 120_000, io);
  const waits = io.calls.filter(c => c.includes('--wait')).map(c => c.slice(c.indexOf('--json') + 1));
  assert.deepEqual(waits, [
    manyEdited.slice(0, DIRECT_WAIT_CHUNK),
    manyEdited.slice(DIRECT_WAIT_CHUNK),
    importers.slice(0, DIRECT_WAIT_CHUNK),
    importers.slice(DIRECT_WAIT_CHUNK, DIRECT_WAIT_CHUNK * 2),
    importers.slice(DIRECT_WAIT_CHUNK * 2),
    ['src/a.ts', ...manyEdited],
  ]);
  for (const batch of waits.slice(0, -1)) assert.ok(batch.length <= DIRECT_WAIT_CHUNK);

  const edited = ['src/e0.test.ts', 'src/e1.test.ts'];
  const allDirect = [...importers, ...edited];
  const pending = allDirect.map(cpuQueued);

  now = 0;
  const bounded = fakeIo({
    direct: () => allDirect,
    responses: {
      squeal: args => {
        if (args.includes('--wait')) now += args.includes('src/e0.test.ts') ? 5000 : 120_000;
        return { code: 3, out: live(pending, doneLint), err: '' };
      },
    },
  });
  bounded.now = () => now;
  await squealChecks(['src/a.ts', ...edited], 120_000, bounded);
  const boundedWaits = bounded.calls.filter(c => c.includes('--wait')).map(c => c.slice(c.indexOf('--json') + 1));
  assert.deepEqual(boundedWaits, [edited, importers.slice(0, DIRECT_WAIT_CHUNK)], 'stops promoting further chunks once the deadline expires');
  assert.equal(bounded.calls.length, 3, 'no read after expiry');

  for (const outcome of ['timeout', 'on-hold']) {
    const halted = fakeIo({
      direct: () => allDirect,
      responses: {
        squeal: args => {
          if (args.includes('--wait') && args.includes(importers[0])) {
            return { code: 3, out: JSON.stringify({ available: true, daemon: { state: 'alive' }, selection: { outcome, testFiles: pending, verdict: { failures: { tests: 1, testFiles: 1 } } }, lint: doneLint }), err: '' };
          }
          return { code: 3, out: live(pending, doneLint), err: '' };
        },
      },
    });
    const r = await squealChecks(['src/a.ts', ...edited], 120_000, halted);
    assert.equal(r.stoppedBy, outcome === 'on-hold' ? 'on-hold' : undefined, `${outcome} is not reported as a failed batch even with a stored failure`);
    assert.equal(halted.calls.filter(c => c.includes('--wait')).length, 2, `stops promoting after a chunk reports ${outcome}`);
    assert.deepEqual(halted.calls.at(-1).slice(1), ['status', '--json', 'src/a.ts', ...edited]);
    const line = squealLines(r, 120_000).find(l => l.text.includes(importers[0]));
    if (outcome === 'on-hold') {
      assert.match(line.text, /Squeal validation is on hold.*Run `squeal status` to see what holds it, clear the hold, then run prepr again\./);
      assert.doesNotMatch(line.text, /no result within 120 s|stopped waiting after a failing batch/);
    } else {
      assert.match(line.text, /had no result within 120 s.*`squeal status --wait 60000 .*`/);
      assert.doesNotMatch(line.text, /stopped waiting after a failing batch/);
    }
  }

  now = 0;
  const lapsed = JSON.stringify({ available: true, daemon: { state: 'lapsed' }, selection: { testFiles: [] }, lint: doneLint });
  const lapsing = fakeIo({
    direct: () => allDirect,
    responses: {
      squeal: args => {
        if (args.includes('--wait')) {
          now += 20_000;
          return { code: 3, out: lapsed, err: '' };
        }
        return { code: 3, out: live(pending, doneLint), err: '' };
      },
    },
  });
  lapsing.now = () => now;
  const unreadableResult = await squealChecks(['src/a.ts', ...edited], 120_000, lapsing);
  assert.deepEqual([unreadableResult.daemon, unreadableResult.state, unreadableResult.cause], [true, 'unreadable', 'the daemon is lapsed']);
  assert.deepEqual(lapsing.calls.map(c => c.slice(1, 5)), [
    ['status', '--json', 'src/a.ts', ...edited.slice(0, 1)],
    ['status', '--wait', '120000', '--json'],
    ['status', '--wait', '100000', '--json'],
  ]);
  assert.deepEqual(lapsing.calls.at(-1).slice(1), ['status', '--wait', '100000', '--json', 'src/a.ts', ...edited]);

  const stopped = fakeIo({
    direct: () => allDirect,
    responses: {
      squeal: args => (args.includes('--wait') ? { code: 127, out: '', err: '' } : { code: 3, out: live(pending, doneLint), err: '' }),
    },
  });
  assert.deepEqual(await squealChecks(['src/a.ts', ...edited], 120_000, stopped), { daemon: false });
  assert.equal(stopped.calls.length, 2);
});

test('a direct reader that discovery lists only after the first snapshot still fails without a result', async () => {
  const unlisted = JSON.stringify({ available: true, daemon: { state: 'alive' }, selection: { testFiles: [], result: 'none', reason: 'unlisted' }, lint: doneLint });
  const io = fakeIo({ direct: files => files.filter(f => f === 'src/a.test.ts'), responses: {
    'squeal status --json': ok(unlisted),
    'squeal status --wait': { code: 3, out: live([cpuQueued('src/a.test.ts'), cpuQueued('src/b.test.ts')], doneLint), err: '' },
  } });
  const r = await squealChecks(['src/a.ts'], 120_000, io);
  assert.deepEqual([r.state, r.missing, r.pending.map(p => p.path)], ['incomplete', ['src/a.test.ts'], ['src/b.test.ts']]);
});

test('the pending line counts unknown load as unknown', () => {
  assert.match(pendingLine([cpuQueued('a.test.ts')]), /1 queued waiting for CPU at load unknown on unknown CPUs/);
});

// hearsay-tools/squawk#5711: promote near-consumer tests inside the shared wait and surface any still pending.
test('squealChecks promotes near-consumer tests after direct importers and catches a failing consumer test', async () => {
  let now = 0;
  const pending = [cpuQueued('src/edited.test.ts'), cpuQueued('src/direct.test.ts'), cpuQueued('src/consumer.test.tsx'), cpuQueued('src/far.test.ts')];
  const io = fakeIo({
    direct: () => ['src/edited.test.ts', 'src/direct.test.ts'],
    consumers: () => ['src/consumer.test.tsx'],
    responses: {
      squeal: args => {
        if (args.includes('--wait')) now += 10_000;
        if (args.includes('src/consumer.test.tsx') && args.includes('--wait')) {
          return { code: 1, out: live([file('src/consumer.test.tsx', 'current', 'fail')], doneLint), err: '' };
        }
        if (args.includes('--wait')) {
          return ok(live([file('src/edited.test.ts', 'current', 'pass'), file('src/direct.test.ts', 'current', 'pass')], doneLint));
        }
        if (now > 0) {
          return { code: 1, out: live([file('src/edited.test.ts', 'current', 'pass'), file('src/direct.test.ts', 'current', 'pass'), file('src/consumer.test.tsx', 'current', 'fail'), cpuQueued('src/far.test.ts')], doneLint), err: '' };
        }
        return { code: 3, out: live(pending, doneLint), err: '' };
      },
    },
  });
  io.now = () => now;
  const verdict = await squealChecks(['src/a.ts', 'src/edited.test.ts'], 120_000, io);
  assert.deepEqual(io.calls.filter(c => c[1] === 'status').map(c => c.slice(1).join(' ')), [
    'status --json src/a.ts src/edited.test.ts',
    'status --wait 120000 --json src/edited.test.ts',
    'status --wait 110000 --json src/direct.test.ts',
    'status --wait 100000 --json src/consumer.test.tsx',
    'status --json src/a.ts src/edited.test.ts',
  ]);
  assert.deepEqual([verdict.state, verdict.failed, verdict.missing], ['fail', ['src/consumer.test.tsx'], []]);

  // A failing direct batch stops before promoting near-consumer batches.
  let directNow = 0;
  const directFails = fakeIo({
    direct: () => ['src/direct.test.ts'],
    consumers: () => ['src/consumer.test.tsx'],
    responses: {
      squeal: args => {
        if (args.includes('--wait')) {
          directNow += 5000;
          return { code: 1, out: live([file('src/direct.test.ts', 'current', 'fail')], doneLint), err: '' };
        }
        return directNow > 0
          ? { code: 1, out: live([file('src/direct.test.ts', 'current', 'fail'), cpuQueued('src/consumer.test.tsx')], doneLint), err: '' }
          : { code: 3, out: live([cpuQueued('src/direct.test.ts'), cpuQueued('src/consumer.test.tsx')], doneLint), err: '' };
      },
    },
  });
  directFails.now = () => directNow;
  await squealChecks(['src/a.ts'], 120_000, directFails);
  assert.equal(directFails.calls.some(c => c.includes('src/consumer.test.tsx')), false);
});

test('pending near-consumer tests keep prepr passing while surfacing files and a copyable squeal wait command', async () => {
  const io = fakeIo({
    direct: () => ['src/direct.test.ts'],
    consumers: files => files.filter(f => f.includes('consumer')),
    responses: {
      squeal: {
        code: 3,
        out: live([
          file('src/direct.test.ts', 'current', 'pass'),
          cpuQueued('src/consumer-a.test.tsx'),
          cpuQueued('src/consumer b.test.tsx'),
          cpuQueued('src/far.test.ts'),
        ], doneLint),
        err: '',
      },
    },
  });
  const r = await prepr({ io, waitMs: 120_000, mode: 'tests' });
  assert.equal(r.failed, false, r.report);
  assert.match(r.report, /- pass: Squeal: 1 affected test file\(s\) current and passing/);
  assert.match(r.report, /- pending consumers: 2 near-consumer test file\(s\) have no result \(2 queued waiting for CPU at load 31\.5 on 24 CPUs\): src\/consumer-a\.test\.tsx, src\/consumer b\.test\.tsx\. Check them: `squeal status --wait 60000 src\/consumer-a\.test\.tsx 'src\/consumer b\.test\.tsx'`/);
  assert.match(r.report, /- pending: 1 transitively affected test file\(s\) have no result \(1 queued waiting for CPU at load 31\.5 on 24 CPUs\); CI decides\./);
});

// hearsay-tools/squawk#5891: with the real classification, not a stub of it.
test('prepr waits on a guard test first, then on multi-runner tests of a changed mock, and names both while they are pending', async () => {
  const guard = 'packages/cezar/src/runs/ports-guard.test.ts';
  const recovery = 'packages/cezar/src/core/permission-recovery.test.ts';
  const parity = Array.from({ length: DIRECT_WAIT_CHUNK }, (_, i) => `packages/cezar/src/core/a-${i}-parity.test.ts`);
  const far = 'packages/cezar/src/core/far.test.ts';
  const mock = 'packages/cezar/src/runners/claude/mock.ts';
  const io = fakeIo({
    files: `${mock}\0`,
    direct: () => [],
    consumers: (files, changed, options) => nearConsumers(path.join(import.meta.dirname, '..'), files, changed, options),
    responses: { squeal: { code: 3, out: live([...parity, recovery, far, guard].map(cpuQueued), doneLint), err: '' } },
  });
  const r = await prepr({ io, waitMs: 120_000, mode: 'tests' });
  const waits = io.calls.filter(c => c[2] === '--wait').map(c => c.slice(5));
  assert.deepEqual(waits, [[guard, ...parity.slice(0, -1)], [parity.at(-1), recovery], [mock]]);
  assert.equal(r.failed, false, r.report);
  const line = r.report.split('\n').find(l => l.startsWith('- pending consumers: '));
  assert.match(line, new RegExp(`^- pending consumers: ${DIRECT_WAIT_CHUNK + 2} near-consumer test file\\(s\\) have no result \\([^)]*\\): ${guard}, `));
  assert.match(r.report, /- pending: 1 transitively affected/);
});

test('pendingConsumerLine caps the listed names and copyable command at PENDING_CONSUMER_COMMAND_CAP', () => {
  assert.equal(PENDING_CONSUMER_COMMAND_CAP, 10);
  const many = Array.from({ length: 12 }, (_, i) => cpuQueued(`src/c-${String(i).padStart(2, '0')}.test.ts`));
  const line = pendingConsumerLine(many, { load: 12.4, cpus: 8 });
  assert.match(line, /12 near-consumer test file\(s\).*src\/c-09\.test\.ts, and 2 more\./);
  assert.match(line, /`squeal status --wait 60000 src\/c-00\.test\.ts .* src\/c-09\.test\.ts`$/);
  assert.doesNotMatch(line, /c-10\.test\.ts/);
});

test('a near-consumer test discovered only after the first snapshot is still surfaced as a pending consumer', async () => {
  const unlisted = JSON.stringify({ available: true, daemon: { state: 'alive' }, selection: { testFiles: [], result: 'none', reason: 'unlisted' }, lint: doneLint });
  const io = fakeIo({
    direct: files => files.filter(f => f === 'src/direct.test.ts'),
    consumers: files => files.filter(f => f === 'src/consumer.test.tsx'),
    responses: {
      'squeal status --json': ok(unlisted),
      'squeal status --wait': { code: 3, out: live([file('src/direct.test.ts', 'current', 'pass'), cpuQueued('src/consumer.test.tsx'), cpuQueued('src/far.test.ts')], doneLint), err: '' },
    },
  });
  const r = await squealChecks(['src/a.ts'], 120_000, io);
  assert.deepEqual([r.state, r.pendingConsumers.map(p => p.path), r.pending.map(p => p.path)], ['pass', ['src/consumer.test.tsx'], ['src/far.test.ts']]);
});

test('squealChecks passes a merge-base reader to nearConsumers when base is provided', async () => {
  let seenBaseText;
  const io = fakeIo({
    direct: () => [],
    consumers: (files, _changed, options) => {
      seenBaseText = options?.readBase?.('src/changed.ts');
      return files;
    },
    responses: { squeal: { code: 3, out: live([cpuQueued('src/consumer.test.ts')], doneLint), err: '' } },
  });
  const baseGit = io.git;
  io.git = (...a) => (a[0] === 'show' && a[1] === 'base123:src/changed.ts' ? 'export const removed = 1;\n' : baseGit(...a));
  await squealChecks(['src/changed.ts'], 120_000, io, [], { checkLint: false, base: 'origin/main' });
  assert.equal(seenBaseText, 'export const removed = 1;\n');
});

test('a bounded run kills its whole process group at the bound', { skip: process.platform === 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prepr-bound-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'grandchild.pid');
  // bound: the bound starts at spawn, so a slow shell can be killed before it writes the PID file: then the
  // fixture never got ready, and the run repeats with a longer bound (1 s, 4 s, 16 s).
  let r;
  let elapsed;
  for (const boundMs of [1000, 4000, 16_000]) {
    fs.rmSync(pidFile, { force: true });
    const start = Date.now();
    r = await run('sh', ['-c', `sleep 30 & echo $! > ${pidFile}; wait`], { boundMs });
    elapsed = Date.now() - start;
    if (fs.existsSync(pidFile)) break;
  }
  assert.equal(r.timedOut, true);
  // A kill of the shell alone leaves `sleep 30` holding the pipes, and `run` would return only at its natural exit.
  assert.ok(elapsed < 25_000, `run returned after ${elapsed} ms, so the bound did not stop the grandchild`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // bound: init reaps the killed grandchild shortly after the kill; 5 s only guards a hang.
  for (const end = Date.now() + 5000; alive() && Date.now() < end;) await new Promise(r => setTimeout(r, 20));
  assert.equal(alive(), false, 'the grandchild died with the group');
});

test('killTree kills the whole tree: the process group on POSIX, taskkill /T on Windows', () => {
  const calls = [];
  killTree(4242, 'win32', (cmd, args) => calls.push([cmd, ...args]), () => assert.fail('no POSIX kill on Windows'));
  assert.deepEqual(calls, [['taskkill', '/pid', '4242', '/T', '/F']]);
  const kills = [];
  killTree(4242, 'linux', () => assert.fail('no taskkill on POSIX'), (pid, signal) => kills.push([pid, signal]));
  assert.deepEqual(kills, [[-4242, 'SIGKILL']]);
});

// hearsay-tools/squawk#4190: a known failure names its files and the load; a load timeout outside the change gets the retry command.
const failureRow = (testPath, summary) => ({ check: { kind: 'test', testPath }, summary });
test('a failing selection names every failing file, the load and the retry for load timeouts outside the change', async () => {
  const files = [file('src/a.test.ts', 'current', 'pass'), file('src/far.test.ts', 'stale', 'fail'), file('src/near.test.ts', 'current', 'fail'), file('src/own.test.ts', 'current', 'fail'), file('src/other.test.ts', 'stale', 'fail')];
  const failures = JSON.stringify({ available: true, failures: [
    failureRow('src/far.test.ts', 'Test timed out in 5000ms.'), failureRow('src/far.test.ts', 'expected 1 to be 2'),
    failureRow('src/near.test.ts', 'Test timed out in 5000ms.'), failureRow('src/own.test.ts', 'waitFor timed out after 10001ms'),
    failureRow('src/other.test.ts', 'expected 1 to be 2'),
  ] });
  const io = fakeIo({ files: 'src/a.ts\0src/own.test.ts\0', direct: () => ['src/near.test.ts'], responses: { 'squeal failures --json': ok(failures), squeal: { code: 1, out: live(files, doneLint), err: '' } } });
  const r = await prepr({ io, waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /- FAIL: Squeal: failing test files: src\/far\.test\.ts, src\/near\.test\.ts, src\/own\.test\.ts, src\/other\.test\.ts; load 31\.5 on 24 cores/);
  assert.match(r.report, /`squeal retry src\/far\.test\.ts --reason load`/);
  for (const f of ['near', 'own', 'other']) assert.doesNotMatch(r.report, new RegExp(`retry src/${f}\\.test`), f);
  assert.ok(io.calls.some(c => c.join(' ') === 'squeal failures --json src/far.test.ts src/other.test.ts --limit 50'));
});

test('squealLines words each state', () => {
  const lint = { failing: 0, unfinished: 0 };
  assert.match(squealLines({ state: 'fail', failed: ['a.test.ts'], lint }, 1000)[0].text, /failing test files: a.test.ts/);
  assert.match(squealLines({ state: 'fail', failed: [], lint: { failing: 2 } }, 1000)[0].text, /2 lint finding/);
  assert.match(squealLines({ state: 'fail', failed: [], lint }, 1000)[0].text, /known test failures/);
  const missing = Array.from({ length: 12 }, (_, i) => `f${i}.test.ts`);
  const inc = squealLines({ state: 'incomplete', missing, lint: { unfinished: 3 } }, 120_000)[0];
  assert.equal(inc.ok, false);
  assert.match(inc.text, /^- FAIL: Squeal had no result within 120 s for these edited test files or direct readers of a changed file: f0\.test\.ts.*f9\.test\.ts, and 2 more\. /);
  assert.ok(inc.text.includes(`\`squeal status --wait 60000 ${missing.join(' ')}\``));
  const quoted = squealLines({ state: 'incomplete', missing: [...missing, "it's here.test.ts", 'a b.test.ts'] }, 1000)[0];
  assert.ok(quoted.text.includes("f11.test.ts 'it'\\''s here.test.ts' 'a b.test.ts'`"));
  const partial = status([cpuQueued('still-missing.test.ts')]);
  partial.selection.complete = false;
  const line = squealLines(judgeSqueal(3, partial), 120_000)[0];
  assert.match(line.text, /test discovery: .*`squeal status --wait 60000 still-missing.test.ts`/);
  assert.doesNotMatch(inc.text, /run-loop/);
  assert.match(squealLines({ state: 'pass', count: 4, failed: [], missing: [], lint }, 1000)[0].text, /4 affected test file\(s\) current and passing; lint clean$/);
  assert.doesNotMatch(squealLines({ state: 'pass', count: 4, failed: [], missing: [], lint: { unfinished: 2 } }, 1000)[0].text, /lint clean/);
});

test('the lint fallback line names why it ran and carries the lint verdict', () => {
  const finding = lintFallbackLine({ unfinished: 2 }, { code: 1, out: 'packages/a/src/x.ts: no-unused-vars', err: '' });
  assert.equal(finding.ok, false);
  assert.match(finding.text, /^- FAIL: lint: Squeal's lint did not finish for 2 file\(s\), so prepr ran `npm run lint`\npackages\/a\/src\/x\.ts: no-unused-vars/);
  const clean = lintFallbackLine({ unfinished: 1, unavailable: 'no oxlint installed' }, ok(''));
  assert.deepEqual([clean.ok, clean.text], [true, "- pass: lint: Squeal's lint is unavailable (no oxlint installed), so prepr ran `npm run lint`"]);
});

test('a passing lint run keeps the baselines it lowered in the report, so the commit is not missed', () => {
  const out = 'lowered: packages/cezar/src/test-wait-discipline.baseline.json: 1 stale entry lowered or dropped. Commit the baseline\nlint: repository checks passed\n';
  assert.equal(loweredNotes(out), '\n  - lowered: packages/cezar/src/test-wait-discipline.baseline.json: 1 stale entry lowered or dropped. Commit the baseline');
  assert.equal(loweredNotes('lint: repository checks passed\n'), '');
  const clean = lintFallbackLine({ unfinished: 1 }, ok(out));
  assert.match(clean.text, /^- pass: lint: .+`npm run lint`\n  - lowered: packages\/cezar\/src\/test-wait-discipline\.baseline\.json: 1 stale entry/);
});

test('fallbackLines runs focused tests, node:test readers and lint, and reports their failures', async () => {
  const io = fakeIo({ responses: { node: ok('{"mode":"changed","testFiles":["src/a.test.ts"]}'), npm: { code: 1, out: 'bad', err: '' } } });
  const lines = await fallbackLines('b', ['docs/x.md'], io);
  assert.match(lines[0].text, /No Squeal daemon/);
  assert.match(lines[1].text, /pass: Vitest: 1 test files ran and passed/);
  assert.match(lines[2].text, /skipped: node:test readers/);
  assert.equal(lines[3].ok, false);
  assert.match(lines[3].text, /bad/);
});

test('fallbackLines runs the node:test readers that the changed paths select', async () => {
  const selected = { argv: ['--import', './scripts/test-home-env.mjs'], files: ['.github/scripts/a.workflow.test.cjs', '.github/scripts/auto-merge-gates.test.cjs'] };
  const io = fakeIo({ nodeTests: selected, responses: { node: args => (args.includes('--test') ? { code: 1, out: 'not ok 1', err: '' } : ok('{"mode":"skip"}')) } });
  const lines = await fallbackLines('b', ['.github/workflows/ci.yml'], io);
  assert.ok(io.calls.some(c => c.join(' ') === 'node --import ./scripts/test-home-env.mjs --test .github/scripts/a.workflow.test.cjs .github/scripts/auto-merge-gates.test.cjs'));
  assert.equal(lines[2].ok, false);
  assert.match(lines[2].text, /node:test readers of the changed paths \(2 file\(s\)\)\nnot ok 1/);
});

test('prepr passes on a clean change and skips typecheck for docs only', async () => {
  const clean = fakeIo({ responses: { squeal: ok(live([file('a.test.mjs', 'current', 'pass')], doneLint)) } });
  const r = await prepr({ io: clean, waitMs: 1000 });
  assert.equal(r.failed, false);
  assert.match(r.report, /^prepr: PASS/);
  assert.ok(clean.calls.some(c => c.includes('typecheck')));
  const docs = await prepr({ io: fakeIo({ files: 'docs/x.md\0', responses: { squeal: ok(live([], doneLint)) } }), waitMs: 1000 });
  assert.match(docs.report, /skipped: typecheck/);
});

test('prepr fails when a direct check fails, and with no daemon runs the fallback', async () => {
  const bad = fakeIo({ responses: { squeal: ok(live([], doneLint)), node: args => ({ code: args[0].includes('clones') ? 1 : 0, out: 'dup', err: '' }) } });
  const r = await prepr({ io: bad, waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /FAIL: clones\ndup/);
  const none = await prepr({ io: fakeIo({ responses: { squeal: { code: 127, out: '', err: '' }, node: ok('{"mode":"full"}') }, direct: files => files.filter(f => f !== 'src/far.test.ts') }), waitMs: 1000 });
  assert.match(none.report, /No Squeal daemon/);
  assert.equal(none.failed, false);
  assert.match(none.report, /^prepr: PASS, but 1 of 2 selected Vitest test files did not run\n/);
  const empty = await prepr({ io: fakeIo({ files: '' }), waitMs: 1000 });
  assert.match(empty.report, /0 changed file/);
});

test('prepr keeps unusual path names whole and fails on a missing base', async () => {
  const io = fakeIo({ files: 'docs/caf\u00e9\tx.md\0docs/y.md\0', responses: { squeal: ok(live([], doneLint)) } });
  await prepr({ io, waitMs: 1000 });
  assert.ok(io.calls[0].includes('docs/caf\u00e9\tx.md') || io.calls.some(c => c.includes('docs/caf\u00e9\tx.md')));
  await assert.rejects(prepr({ io: fakeIo({ noBase: true }), waitMs: 1000 }), /No merge base/);
});

test('squealChecks passes a process timeout to the wait', async () => {
  const io = fakeIo({ responses: { squeal: ok(live([], doneLint)) } });
  let options;
  const fakeRun = io.run;
  io.run = async (cmd, args, o) => { if (args.includes('--wait')) options ??= o; return fakeRun(cmd, args, o); };
  await squealChecks(['a.ts'], 1000, io);
  assert.equal(options.boundMs, 1000);
  // bound: exercise the runner with exactly the options passed to a status child.
  const child = await run('sleep', ['30'], { ...options, signal: undefined });
  assert.equal(child.timedOut, true);
});

function fixtureRepo(t, write, seed = () => {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'prepr-patch-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const io = gitIo(cwd);
  for (const a of [['init', '-b', 'main'], ['config', 'user.name', 'Test'], ['config', 'user.email', 'test@example.invalid']]) io.git(...a);
  seed(cwd);
  for (const a of [['add', '--all'], ['commit', '--allow-empty', '-m', 'base'], ['switch', '-c', 'topic']]) io.git(...a);
  write(cwd, io);
  io.git('add', '--all');
  io.git('commit', '-m', 'head');
  return io;
}

// hearsay-tools/squawk#5276: git's own status names the deleted paths, renames included, and an untracked file keeps its path judged.
test('changedFiles names committed, staged and unstaged deletions and the old side of a rename as deleted', t => {
  const names = ['committed.ts', 'staged.ts', 'unstaged.ts', 'Old.ts', 'kept.ts', 'edited.ts'];
  const io = fixtureRepo(t, (cwd, git) => {
    git.git('rm', '-q', 'committed.ts');
    git.git('mv', 'Old.ts', 'New.ts');
  }, cwd => { for (const n of names) fs.writeFileSync(path.join(cwd, n), `${n}\n`); });
  const cwd = io.git('rev-parse', '--show-toplevel').trim();
  io.git('rm', '-q', 'staged.ts');
  fs.rmSync(path.join(cwd, 'unstaged.ts'));
  io.git('rm', '-q', '--cached', 'kept.ts');
  fs.appendFileSync(path.join(cwd, 'edited.ts'), 'more\n');
  const { files, deleted } = changedFiles('main', io);
  assert.deepEqual([files.toSorted(), deleted.toSorted()], [
    ['New.ts', 'Old.ts', 'committed.ts', 'edited.ts', 'kept.ts', 'staged.ts', 'unstaged.ts'],
    ['Old.ts', 'committed.ts', 'staged.ts', 'unstaged.ts'],
  ]);
});

const LINE = 'x'.repeat(99) + '\n';

test('patch limits refuse a file diff over the GitHub bound and a NUL byte, naming the file and the limit', async t => {
  const io = fixtureRepo(t, (cwd, git) => {
    // User settings that would make Git treat a large text file as binary and skip it.
    fs.writeFileSync(path.join(cwd, '.git', 'user-attributes'), '*.md binary\n*.txt -diff\n');
    for (const [key, value] of [['core.bigFileThreshold', '100k'], ['core.attributesFile', path.join(cwd, '.git', 'user-attributes')]]) git.git('config', key, value);
    fs.writeFileSync(path.join(cwd, 'large.md'), LINE.repeat(Math.ceil(GITHUB_PATCH_LIMITS.fileBytes / 100) + 10));
    // Git reads only the first 8000 bytes for binary detection, so this file stays text.
    fs.writeFileSync(path.join(cwd, 'nul.txt'), Buffer.concat([Buffer.from(LINE.repeat(100)), Buffer.from([0, 10])]));
    fs.writeFileSync(path.join(cwd, 'small.txt'), 'small\n');
    fs.writeFileSync(path.join(cwd, 'image.bin'), Buffer.alloc(GITHUB_PATCH_LIMITS.fileBytes * 2));
  });
  const lines = patchLimitLines('main', io);
  assert.ok(lines.every(l => !l.ok));
  const text = lines.map(l => l.text).join('\n');
  assert.match(text, new RegExp(`"large\\.md": its diff is \\d+ bytes, over GitHub's ${GITHUB_PATCH_LIMITS.fileBytes}-byte per-file patch limit`));
  assert.match(text, /"nul\.txt": its diff contains a NUL byte/);
  assert.doesNotMatch(text, /small\.txt|image\.bin/);
  assert.match(lines.at(-1).text, /FAIL: patch limits: 2 of 4 file diffs refused; \d+ changed lines \(\+\d+\/-0\) in 4 files/);
});

test('patch limits pass under the bound and print the total changed lines', async t => {
  const io = fixtureRepo(t, cwd => {
    fs.writeFileSync(path.join(cwd, 'a.md'), LINE.repeat(1000));
    fs.writeFileSync(path.join(cwd, 'b.md'), 'b\n');
  });
  const [line, ...rest] = patchLimitLines('main', io);
  assert.deepEqual(rest, []);
  assert.equal(line.ok, true);
  assert.match(line.text, new RegExp(`pass: patch limits: every non-deletion file diff is at most ${GITHUB_PATCH_LIMITS.fileBytes} bytes with no NUL byte; 1001 changed lines \\(\\+1001/-0\\) in 2 files`));
});

test('prepr fails on a patch-limit refusal', async () => {
  const io = fakeIo({ patch: 'diff --git a/scripts/x.mjs b/scripts/x.mjs\n+a\0b\n', responses: { squeal: ok(live([], doneLint)) } });
  const r = await prepr({ io, waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /FAIL: patch limits: "scripts\/x\.mjs": its diff contains a NUL byte/);
});

test('patch limits measure a renamed file by its rename patch, as GitHub does', async t => {
  const large = LINE.repeat(Math.ceil(GITHUB_PATCH_LIMITS.fileBytes / 100) + 10);
  const io = fixtureRepo(t, (cwd, git) => {
    // A user rename limit below the candidates would turn the edited rename into a delete and an add.
    git.git('config', 'diff.renameLimit', '1');
    fs.renameSync(path.join(cwd, 'moved.md'), path.join(cwd, 'dir moved.md'));
    fs.renameSync(path.join(cwd, 'edited.md'), path.join(cwd, 'edited-new.md'));
    fs.appendFileSync(path.join(cwd, 'edited-new.md'), 'one more line\n');
    fs.renameSync(path.join(cwd, 'second.md'), path.join(cwd, 'second-new.md'));
    fs.appendFileSync(path.join(cwd, 'second-new.md'), 'one more line\n');
  }, cwd => {
    fs.writeFileSync(path.join(cwd, 'moved.md'), large);
    fs.writeFileSync(path.join(cwd, 'edited.md'), large + 'edited\n');
    fs.writeFileSync(path.join(cwd, 'second.md'), large + 'second\n');
  });
  const [line, ...rest] = patchLimitLines('main', io);
  assert.deepEqual(rest, []);
  assert.equal(line.ok, true, line.text);
  assert.match(line.text, /2 changed lines \(\+2\/-0\) in 3 files/);
});

test('numstat rows keep tabs in a path and read a rename row as two paths', () => {
  assert.deepEqual(numstatRows('1200\t0\tdocs/large\tfile.md\0' + '3\t1\t\0old\tname.md\0new name.md\0' + '-\t-\tbin\0'), [
    { added: '1200', deleted: '0', paths: ['docs/large\tfile.md'] },
    { added: '3', deleted: '1', paths: ['old\tname.md', 'new name.md'] },
    { added: '-', deleted: '-', paths: ['bin'] },
  ]);
});

test('patch limits measure GitHub\'s patch shape, whatever the user\'s diff settings', async t => {
  const saved = { GIT_DIFF_OPTS: process.env.GIT_DIFF_OPTS, GIT_EXTERNAL_DIFF: process.env.GIT_EXTERNAL_DIFF };
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  process.env.GIT_DIFF_OPTS = '--unified=100000';
  process.env.GIT_EXTERNAL_DIFF = 'false';
  const io = fixtureRepo(t, (cwd, git) => {
    const settings = [['diff.context', '0'], ['diff.interHunkContext', '100000'], ['diff.noprefix', 'true'],
      ['color.diff', 'always'], ['diff.algorithm', 'patience'], ['diff.relative', 'true'], ['diff.suppressBlankEmpty', 'true']];
    for (const [key, value] of settings) git.git('config', key, value);
    const lines = LINE.repeat(Math.ceil(GITHUB_PATCH_LIMITS.fileBytes / 100) + 10).split('\n');
    lines[0] = 'first edited';
    lines[lines.length - 2] = 'last edited';
    fs.writeFileSync(path.join(cwd, 'big.md'), lines.join('\n'));
  }, cwd => fs.writeFileSync(path.join(cwd, 'big.md'), LINE.repeat(Math.ceil(GITHUB_PATCH_LIMITS.fileBytes / 100) + 10)));
  const [line] = patchLimitLines('main', io);
  assert.equal(line.ok, true, line.text);
});

test('patch limits read each path literally, so a glob character selects only its own file', async t => {
  const half = LINE.repeat(Math.ceil(GITHUB_PATCH_LIMITS.fileBytes / 200) + 10);
  const io = fixtureRepo(t, cwd => {
    fs.writeFileSync(path.join(cwd, 'a[1].txt'), half);
    fs.writeFileSync(path.join(cwd, 'a1.txt'), half);
  });
  const [line, ...rest] = patchLimitLines('main', io);
  assert.deepEqual(rest, []);
  assert.equal(line.ok, true, line.text);
});

test('a failed Git read stops prepr instead of reading as no change', async t => {
  const io = fixtureRepo(t, cwd => fs.writeFileSync(path.join(cwd, 'a.txt'), 'a\n'));
  assert.throws(() => io.gitBytes('diff', 'no-such-ref'), /git diff no-such-ref failed \(exit 128\)/);
});

test('patch limits measure a file replaced by a directory as separate patches', async t => {
  // Distinct lines, so Git pairs no two of the three files as a rename.
  const half = tag => Array.from({ length: Math.ceil(GITHUB_PATCH_LIMITS.fileBytes / 200) + 10 }, (_, i) => `${tag} ${i} `.padEnd(99, tag) + '\n').join('');
  const io = fixtureRepo(t, cwd => {
    fs.rmSync(path.join(cwd, 'foo'));
    fs.mkdirSync(path.join(cwd, 'foo'));
    fs.writeFileSync(path.join(cwd, 'foo', 'a.md'), half('a'));
    fs.writeFileSync(path.join(cwd, 'foo', 'b.md'), half('b'));
  }, cwd => fs.writeFileSync(path.join(cwd, 'foo'), half('x')));
  const [line, ...rest] = patchLimitLines('main', io);
  assert.deepEqual(rest, []);
  assert.equal(line.ok, true, line.text);
});

test('patch limits read a type change, which Git writes as two patch blocks for one file', async t => {
  const io = fixtureRepo(t, cwd => {
    fs.rmSync(path.join(cwd, 'link'));
    fs.writeFileSync(path.join(cwd, 'link'), 'now a file\n');
    fs.writeFileSync(path.join(cwd, 'after.md'), 'after\n');
  }, cwd => fs.symlinkSync('target', path.join(cwd, 'link')));
  const [line, ...rest] = patchLimitLines('main', io);
  assert.deepEqual(rest, []);
  assert.equal(line.ok, true, line.text);
  assert.match(line.text, /3 changed lines \(\+2\/-1\) in 2 files/);
});

for (const change of ['removed', 'modified', 'readded', 'renamed', 'deletion-only', 'removed-nul']) {
  test(`patch limits preserve the rule for oversized ${change} files`, t => {
    const large = LINE.repeat(Math.ceil(GITHUB_PATCH_LIMITS.fileBytes / 100) + 10);
    const io = fixtureRepo(t, (cwd, git) => {
      const file = path.join(cwd, 'large.txt');
      if (change === 'removed' || change === 'removed-nul') fs.unlinkSync(file);
      if (change === 'deletion-only') fs.writeFileSync(file, LINE);
      if (change === 'modified') fs.writeFileSync(file, 'changed\n'.repeat(20000));
      if (change === 'readded') {
        fs.unlinkSync(file);
        git.git('add', '--all');
        git.git('commit', '-m', 'delete');
        fs.writeFileSync(file, 'replacement\n'.repeat(20000));
      }
      if (change === 'renamed') {
        fs.renameSync(file, path.join(cwd, 'renamed.txt'));
        fs.appendFileSync(path.join(cwd, 'renamed.txt'), large.repeat(2));
      }
    }, cwd => fs.writeFileSync(path.join(cwd, 'large.txt'),
      change === 'renamed' ? large.repeat(4) : change === 'removed-nul' ? large + '\0\n' : large));
    if (change === 'deletion-only') {
      assert.match(io.git('diff', '--name-status', 'main', 'HEAD'), /^M/m);
      assert.match(io.git('diff', '--numstat', 'main', 'HEAD'), /^0\t/m);
    }
    if (change === 'renamed') assert.match(io.git('diff', '--name-status', '--find-renames', 'main', 'HEAD'), /^R/m);
    const lines = patchLimitLines('main', io);
    assert.equal(lines.every(line => line.ok), change === 'removed', lines.map(line => line.text).join('\n'));
  });
}


test('prepr fails on runner-only lint even when Squeal oxlint is clean', async () => {
  const io = fakeIo({ responses: {
    squeal: ok(live([], doneLint)),
    'node packages/cezar/src/lint/run.ts --repository-only': { code: 1, out: '', err: 'stale baseline entry' },
  } });
  const result = await prepr({ io, waitMs: 1000 });
  assert.equal(result.failed, true);
  assert.match(result.report, /FAIL: repository lint\nstale baseline entry/);
});

test('prepr runs repository lint for docs-only changes too', async () => {
  const io = fakeIo({ files: 'docs/x.md\0', responses: { squeal: ok(live([], doneLint)) } });
  const result = await prepr({ io, waitMs: 1000 });
  assert.equal(result.failed, false);
  assert.ok(io.calls.some(call => call[0] === 'node' && call[1] === 'packages/cezar/src/lint/run.ts' && call[2] === '--repository-only'));
});

// fakeIo passes only the arguments; a fixture repo's `run` gets the command too. `prs` is the open PR
// list gh prints (an object is a one-PR list), or raw text.
const prList = (prs = [], code = 0, err = '') => async (...call) => {
  const [cmd, args, options] = call.length === 1 ? ['gh', call[0], { timeout: 30_000 }] : call;
  assert.deepEqual([cmd, ...args.slice(0, 3), ...args.slice(4, 8)], ['gh', 'pr', 'list', '--head', '--state', 'open', '--repo', 'hearsay-tools/squawk']);
  assert.match(args[3], /^(topic|abc1234|renamed)$/);
  assert.equal(options?.timeout, 30_000, 'the PR read is bounded');
  const list = Array.isArray(prs) ? prs : typeof prs === 'string' ? prs : [prs];
  return { code, out: typeof list === 'string' ? list : JSON.stringify(list), err };
};
const openPr = (body, labels = [], headRefName = 'topic', isCrossRepository = false) => ({ number: 7, headRefName, isCrossRepository, body, labels: labels.map(name => ({ name })) });

test('prepr reads the open PR once for the complexity ratchet', async () => {
  const io = fakeIo({ responses: { squeal: ok(live([], doneLint)), gh: prList(openPr('## Summary\nreason', ['baseline-growth'], 'abc1234')) } });
  const r = await prepr({ io, waitMs: 1000 });
  assert.equal(io.calls.filter(call => call[0] === 'gh').length, 1);
  assert.match(r.report, /complexity \(growth approved by the baseline-growth label\)/);
});

test('prepr fails on a missing test result and names the file', async () => {
  const io = fakeIo({ responses: { squeal: { code: 3, out: live([file('a.test.ts', 'pending')], doneLint), err: '' } } });
  const r = await prepr({ io, waitMs: 120_000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /^prepr: FAIL/);
  assert.match(r.report, /- FAIL: Squeal had no result within 120 s for these edited test files or direct readers of a changed file: a\.test\.ts/);
});

test('prepr runs npm run lint when Squeal lint has not finished, and fails on its finding', async () => {
  const unfinished = { failing: 0, linting: { done: 0, total: 0 } };
  const run = npm => fakeIo({ files: 'packages/a/src/x.ts\0', responses: { squeal: ok(live([], unfinished)), npm: args => (args[2] === 'lint' ? npm : ok('')) } });
  const bad = run({ code: 1, out: 'packages/a/src/x.ts: no-unused-vars', err: '' });
  const r = await prepr({ io: bad, waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.ok(bad.calls.some(c => c.join(' ') === 'npm run --silent lint'));
  assert.match(r.report, /FAIL: lint: Squeal's lint did not finish for 1 file\(s\), so prepr ran `npm run lint`\npackages\/a\/src\/x\.ts: no-unused-vars/);
  const clean = await prepr({ io: run(ok('')), waitMs: 1000 });
  assert.equal(clean.failed, false);
  assert.match(clean.report, /- pass: lint: Squeal's lint did not finish/);
});

test('prepr does not run npm run lint when Squeal lint finished', async () => {
  const io = fakeIo({ responses: { squeal: ok(live([], doneLint)) } });
  await prepr({ io, waitMs: 1000 });
  assert.ok(!io.calls.some(c => c.join(' ') === 'npm run --silent lint'));
});

const GATE = '.ai/skills/check-code-quality/scripts/complexity-gate.mjs';

test('prepr fails on complexity growth with the gate\'s own report', async () => {
  const io = fakeIo({ responses: {
    squeal: ok(live([], doneLint)),
    [`node ${GATE} --base`]: { code: 1, out: 'scripts/x.mjs: grow() complexity 23 (limit 20, was 18)', err: '' },
  } });
  const r = await prepr({ io, waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.ok(io.calls.some(c => c.join(' ') === `node ${GATE} --base origin/main --head HEAD`));
  assert.match(r.report, /- FAIL: complexity\nscripts\/x\.mjs: grow\(\) complexity 23/);
});

test('complexityRun allows growth only when the open PR carries the baseline-growth label', async () => {
  const labels = (...names) => ok(JSON.stringify([{ number: 7, headRefName: 'abc1234', isCrossRepository: false, labels: names.map(name => ({ name })) }]));
  const gate = async gh => {
    const io = fakeIo({ responses: { gh } });
    const r = await complexityRun('origin/main', io);
    return [r.name, io.calls.at(-1).includes('--allow-growth')];
  };
  assert.deepEqual(await gate(labels('baseline-growth')), ['complexity (growth approved by the baseline-growth label)', true]);
  assert.deepEqual(await gate(labels('bug')), ['complexity', false]);
  assert.deepEqual(await gate(ok('[]')), ['complexity', false]);
  assert.deepEqual(await gate(ok(JSON.stringify([{ number: 8, headRefName: 'abc1234', isCrossRepository: true, labels: [{ name: 'baseline-growth' }] }]))), ['complexity', false]);
  assert.deepEqual(await gate({ code: 1, out: '', err: 'HTTP 502' }), ['complexity', false]);
  assert.deepEqual(await gate({ code: 127, out: '', err: 'gh: not found' }), ['complexity', false]);
});

test('prepr fails on a spec without a status line', async () => {
  const io = fakeIo({ responses: {
    squeal: ok(live([], doneLint)),
    node: args => (args[0] === '.github/scripts/check-spec-status.cjs' ? { code: 1, out: '.ai/specs/2026-11-18-x.md: no Status: line', err: '' } : ok('')),
  } });
  const r = await prepr({ io, waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /- FAIL: spec statuses\n\.ai\/specs\/2026-11-18-x\.md: no Status: line/);
});

// Selections as `squeal status --json scripts/prepr.mjs` (0.2.0-beta.264) gave them, without the fields prepr does not read.
const named = (selection) => ({ ...status([]), selection: {
  code: 3, result: 'none', testFiles: [file('a.test.ts', 'current', 'pass')], paths: [{ path: 'src/a.ts', kind: 'source', selects: 1 }],
  ...selection, verdict: { unlisted: false, failures: { tests: 0, testFiles: 0 }, ...selection.verdict },
} });
const discoveryLine = (selection, extra = {}) => {
  const r = judgeSqueal(selection.code ?? 3, { ...named(selection), ...extra });
  assert.equal(r.state, 'incomplete');
  const [line] = squealLines(r, 600_000);
  assert.equal(line.ok, false);
  return line.text;
};

test('an unlisted revision blocks the gate and says that the list is missing', () => {
  const remote = 'stack dormant: starts on first code edit or squeal run';
  // Right after an edit or a start Squeal gives reason `unsynced` too, but the list itself is what is missing.
  for (const selection of [
    { reason: 'unlisted', verdict: { unlisted: true } },
    { reason: undefined, result: undefined, verdict: { unlisted: true } },
    { reason: 'unlisted' },
    { reason: 'unsynced', complete: false, waitsFor: { what: 'listing', running: 0, remote }, verdict: { unlisted: true } },
  ]) {
    const line = discoveryLine(selection);
    assert.match(line, /test discovery: Squeal has not listed the test files of the current revision/);
    assert.match(line, /`squeal status --wait 60000 src\/a\.ts`/);
    assert.equal(line.includes(remote), Boolean(selection.waitsFor));
  }
});

test('an unsynced selection blocks the gate and says what Squeal has not confirmed, not that the list is missing', () => {
  const unsynced = (extra = {}) => discoveryLine({ reason: 'unsynced', ...extra });
  for (const [extra, detail] of [
    [{}, /these results \(unsynced\)\. /],
    [{ complete: false }, /these results \(unsynced\)\. /],
    [{ waitsFor: { what: 'listing', running: 2, remote: 'pool x: waking' } }, /whether that list still holds; its remote: pool x: waking; 2 test file\(s\) running/],
    [{ waitsFor: { what: 'readers', running: 0, paths: ['src/a.ts', 'src/b.ts'] } }, /which test files read src\/a\.ts, src\/b\.ts\. /],
    [{ waitsFor: { what: 'results', running: 0 } }, /the results themselves\. /],
    [{ waitsFor: { what: 'comparison', running: 0 } }, /its comparison with the files on disk\. /],
    [{ waitsFor: { what: 'a later word', running: 0 } }, /a later word\. /],
    [{ unseen: [{ path: 'src/a.ts' }] }, /the edit of src\/a\.ts\. /],
  ]) {
    const line = unsynced(extra);
    assert.match(line, /test discovery: Squeal has a list of the test files, but has not confirmed yet that nothing changed since these results/);
    assert.match(line, detail);
    assert.doesNotMatch(line, /has not listed/);
    assert.match(line, /Another prepr run helps only after that: run `squeal status --wait 60000 src\/a\.ts` once/);
  }
});

test('a partial list blocks the gate also when every listed file passes, and points to the runner', () => {
  // Squeal gives `pass` when one runner is broken and the files that another runner lists are current.
  for (const [selection, word] of [[{ code: 0, result: 'pass', complete: false }, 'complete: false'], [{ reason: 'not-current', complete: false }, 'not-current']]) {
    const line = discoveryLine(selection);
    assert.ok(line.includes(`test discovery: Squeal's list of the affected test files is incomplete, so other test files can be missing (${word})`));
    assert.match(line, /`squeal status` names a runner that cannot list its test files/);
    assert.doesNotMatch(line, /no verdict|has not listed|--wait/);
  }
});

test('a revision that no runner can list gets repair advice, not a wait', () => {
  const unlisted = { complete: false, testFiles: [], paths: [{ path: 'src/a.ts', kind: 'pending-discovery', selects: 0 }], verdict: { unlisted: true } };
  const failed = discoveryLine({ ...unlisted, reason: 'runner-failed' });
  assert.match(failed, /a runner cannot list its test files \(runner-failed\)\. .*`squeal status` names a runner/);
  const install = discoveryLine({ ...unlisted, reason: 'unlisted' }, { awaitingInstall: true });
  assert.match(install, /before this worktree's dependencies are installed \(unlisted\)\. .*install the dependencies/);
  for (const line of [failed, install]) assert.doesNotMatch(line, /--wait|on its own/);
});

test('a discovery gap names the missing test files beside it, in one command', () => {
  const r = judgeSqueal(3, named({ reason: 'unsynced', testFiles: [file('b.test.ts', 'pending')] }));
  const [line] = squealLines(r, 600_000);
  assert.match(line.text, /These edited test files or direct readers of a changed file have no result yet: b\.test\.ts\./);
  assert.match(line.text, /`squeal status --wait 60000 b\.test\.ts src\/a\.ts`/);
});

test('prepr keeps the whole complexity report, so the function headline survives a long point list', async () => {
  const points = Array.from({ length: 30 }, (_, i) => `  line ${i}: if`);
  const report = ['1 changed function is over the complexity limit of 20:', '', 'scripts/x.mjs:3 grow: complexity 23 (was 18)', ...points].join('\n');
  const io = fakeIo({ responses: { squeal: ok(live([], doneLint)), [`node ${GATE} --base`]: { code: 1, out: report, err: '' } } });
  const r = await prepr({ io, waitMs: 1000 });
  assert.match(r.report, /- FAIL: complexity\n1 changed function[^]*scripts\/x\.mjs:3 grow: complexity 23[^]*line 29: if/);
});

// hearsay-tools/squawk#5276: a deleted or renamed-away path selects no test, and no test can be added for it.
const nul = list => list.map(f => `${f}\0`).join('');
const unmatchedIo = (files, unmatched, deleted = [], untracked = []) => fakeIo({
  files: nul(files),
  deleted: nul(deleted),
  untracked: nul(untracked),
  responses: { squeal: ok(JSON.stringify({ available: true, daemon: { state: 'alive' }, selection: { testFiles: [file('a.test.ts', 'current', 'pass')], unmatched }, lint: doneLint })) },
});

test('a pure deletion passes prepr, still goes to Squeal and is named in a note', async () => {
  const io = unmatchedIo(['.github/old.json'], ['.github/old.json'], ['.github/old.json']);
  const r = await prepr({ io, waitMs: 1000 });
  assert.equal(r.failed, false, r.report);
  assert.ok(io.calls.some(c => c[0] === 'squeal' && c.includes('.github/old.json')), 'the deleted path is passed to Squeal');
  assert.match(r.report, /- note: 1 deleted path\(s\) select no test file and are not judged: \.github\/old\.json/);
  assert.doesNotMatch(r.report, /select no test file: /);
});

test('a rename exempts only the absent old path; the new path is judged', async () => {
  const renamed = ['src/old.ts', 'src/new.ts'];
  const r = await prepr({ io: unmatchedIo(renamed, renamed, ['src/old.ts']), waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /- FAIL: these changed paths select no test file: src\/new\.ts\./);
  assert.match(r.report, /- note: 1 deleted path\(s\) select no test file and are not judged: src\/old\.ts/);
  const fine = await prepr({ io: unmatchedIo(renamed, ['src/old.ts'], ['src/old.ts']), waitMs: 1000 });
  assert.equal(fine.failed, false, fine.report);
});

test('an untracked file at a deleted path is judged as a changed file', async () => {
  const r = await prepr({ io: unmatchedIo(['src/x.ts'], ['src/x.ts'], ['src/x.ts'], ['src/x.ts']), waitMs: 1000 });
  assert.match(r.report, /- FAIL: these changed paths select no test file: src\/x\.ts\./);
});

test('an existing path that selects no test still fails prepr', async () => {
  const r = await prepr({ io: unmatchedIo(['src/x.ts'], ['src/x.ts'], []), waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /- FAIL: these changed paths select no test file: src\/x\.ts\./);
  assert.doesNotMatch(r.report, /deleted path/);
});

test('a failing result leaves deleted paths out of the unmatched list', () => {
  const st = status([file('a.test.ts', 'current', 'fail')]);
  st.selection.unmatched = ['src/gone.ts', 'src/x.ts'];
  const r = judgeSqueal(1, st, () => false, false, () => true, p => p === 'src/gone.ts');
  assert.deepEqual([r.state, r.unmatched, r.deleted], ['fail', ['src/x.ts'], ['src/gone.ts']]);
});

test('a failing Squeal result still names the files with no result and the unmatched paths', () => {
  const st = { ...status([file('a.test.ts', 'current', 'fail'), file('b.test.ts', 'pending')]) };
  st.selection.unmatched = ['src/x.ts'];
  const r = judgeSqueal(1, st);
  assert.deepEqual([r.state, r.missing, r.unmatched], ['fail', ['b.test.ts'], ['src/x.ts']]);
  const text = squealLines(r, 1000).map(l => l.text).join('\n');
  assert.match(text, /failing test files: a\.test\.ts[^]*no result within 1 s for these edited test files or direct readers of a changed file: b\.test\.ts[^]*select no test file: src\/x\.ts/);
  const lintFail = judgeSqueal(0, status([file('c.test.ts', 'pending')], { lint: { failing: 2 } }));
  assert.match(squealLines(lintFail, 1000).map(l => l.text).join('\n'), /2 lint finding[^]*changed file: c\.test\.ts/);
});

test('prepr reports an unreadable squeal status and runs npm run lint for the unknown lint result', async () => {
  const io = fakeIo({ responses: { squeal: { code: 2, out: 'not json', err: 'crashed' } } });
  const r = await prepr({ io, waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /- FAIL: Squeal: `squeal status --json` exited 2 without a readable result/);
  assert.match(r.report, /- pass: lint: Squeal's lint is unavailable \(squeal status was unreadable\), so prepr ran `npm run lint`/);
});

// hearsay-tools/squawk#4364: the path-scanning guards run in prepr, so a failure shows before push even when Squeal has no result.
test('prepr runs the policy and anchor guards on every change and fails when one fails', async () => {
  assert.deepEqual(POLICY_GUARDS, ['.github/scripts/auto-merge-gates.test.cjs', 'scripts/test-inputs.test.mjs', 'scripts/readers.test.mjs']);
  const guardCall = call => call[0] === 'node' && call.includes('--test') && POLICY_GUARDS.every(guard => call.includes(guard));
  const docs = fakeIo({ files: 'AGENT_PROTOCOL.md\0', responses: { squeal: ok(live([], doneLint)) } });
  assert.equal((await prepr({ io: docs, waitMs: 1000 })).failed, false);
  assert.ok(docs.calls.some(guardCall));
  const bad = fakeIo({ responses: { squeal: ok(live([], doneLint)), 'node --import ./scripts/test-home-env.mjs': { code: 1, out: 'not ok 1 - every listed runner-id reader still holds its anchor', err: '' } } });
  const r = await prepr({ io: bad, waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /FAIL: policy guards \(auto-merge never-list, squeal\.config\.json inputs, readers\.mjs anchors\)\nnot ok 1 - every listed runner-id reader/);
});

// hearsay-tools/squawk#5275: Squeal selects every browser spec for any web source change, so prepr names the specs that use the changed files' hooks.
function webIo({ head = {}, base = {}, specs = {}, helpers = {} } = {}) {
  const calls = [];
  return {
    calls,
    git: (...a) => {
      calls.push(a);
      if (a[0] === 'merge-base') return 'base123\n';
      if (a[0] === 'ls-files') return Object.keys(specs).map(p => `${p}\0`).join('');
      if (a[0] === 'show') return base[a[1].slice('base123:'.length)] ?? '';
      return '';
    },
    readFile: p => head[p] ?? specs[p] ?? helpers[p] ?? '',
  };
}

test('a changed web component names the browser specs that use its hooks, most first, with a squeal command', () => {
  const io = webIo({
    head: { 'packages/web/src/routes/new-task.tsx': '<div data-slot="mode-plan"><button data-action="run-task" data-testid={"composer-send"} /></div>' },
    specs: {
      'packages/web/e2e/a.e2e.ts': `browser.click('[data-slot="mode-plan"]')`,
      'packages/web/e2e/b.e2e.ts': `click('[data-slot="mode-plan"]'); click('[data-action="run-task"]'); find("composer-send")`,
      'packages/web/e2e/c.e2e.ts': `click('[data-slot="mode-planner"]')`,
    },
  });
  const [line, ...rest] = browserSpecLines(['packages/web/src/routes/new-task.tsx', 'scripts/x.mjs'], 'origin/main', io);
  assert.deepEqual(rest, []);
  assert.equal(line.ok, true);
  assert.match(line.text, /^- note: 2 browser specs use data-slot, data-action or data-testid values of the changed web files/);
  assert.match(line.text, /b\.e2e\.ts \(3\), a\.e2e\.ts \(1\)/);
  assert.match(line.text, /`squeal run browser packages\/web\/e2e\/b\.e2e\.ts packages\/web\/e2e\/a\.e2e\.ts --wait 60000`/);
  assert.doesNotMatch(line.text, /c\.e2e\.ts/);
});

test('a hook the change removes still names the specs that use it', () => {
  const io = webIo({
    base: { 'packages/web/src/components/more-sheet.tsx': '<div data-slot="run-actions-sheet" />' },
    head: { 'packages/web/src/components/more-sheet.tsx': '<div data-slot="bottom-sheet" />' },
    specs: { 'packages/web/e2e/task-actions.e2e.ts': `el.closest('[data-slot="run-actions-sheet"]')` },
  });
  const [line] = browserSpecLines(['packages/web/src/components/more-sheet.tsx'], 'origin/main', io);
  assert.match(line.text, /task-actions\.e2e\.ts \(1\)/);
});

test('the squeal command holds the first ten specs and the note still names every spec', () => {
  const specs = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`packages/web/e2e/s${String(i).padStart(2, '0')}.e2e.ts`, `'[data-slot="x"]'`]));
  const [line] = browserSpecLines(['packages/web/src/x.tsx'], 'origin/main', webIo({ head: { 'packages/web/src/x.tsx': '<i data-slot="x" />' }, specs }));
  assert.equal(BROWSER_COMMAND_SPECS, 10);
  assert.match(line.text, /^- note: 12 browser specs/);
  assert.match(line.text, /s11\.e2e\.ts \(1\)/);
  const command = line.text.match(/`squeal run browser ([^`]*) --wait 60000`/)[1].split(' ');
  assert.equal(command.length, 10);
  assert.match(line.text, /Run the first 10:/);
});

test('no browser note without a changed web component, a hook, or a spec that uses one', () => {
  const spec = { 'packages/web/e2e/a.e2e.ts': `'[data-slot="mode-plan"]'` };
  const notWeb = webIo({ specs: spec });
  assert.deepEqual(browserSpecLines(['scripts/x.mjs', 'packages/web/src/lib/utils.ts', 'packages/web/src/x.test.tsx', 'packages/web/e2e/a.e2e.ts'], 'origin/main', notWeb), []);
  assert.deepEqual(notWeb.calls, []);
  assert.deepEqual(browserSpecLines(['packages/web/src/x.tsx'], 'origin/main', webIo({ head: { 'packages/web/src/x.tsx': '<div className="a" />' }, specs: spec })), []);
  assert.deepEqual(browserSpecLines(['packages/web/src/x.tsx'], 'origin/main', webIo({ head: { 'packages/web/src/x.tsx': '<div data-slot="other" />' }, specs: spec })), []);
});

// Review of hearsay-tools/squawk#5279: a bare word is not a use; a value counts only in a hook attribute or as a whole string.
test('a hook value counts in a data attribute, or as a whole string when it has a hyphen, never as a bare word', () => {
  const io = webIo({
    head: { 'packages/web/src/x.tsx': '<a data-slot="path" /><b data-slot="import" /><c data-action="run-actions" /><i data-slot="input" /><m data-slot="main" /><n data-slot="button" />' },
    specs: {
      'packages/web/e2e/code.e2e.ts': `import fs from 'node:fs'\nconst path = join(a, b) // the path is long`,
      'packages/web/e2e/attr.e2e.ts': `find('[data-slot=path]')`,
      'packages/web/e2e/literal.e2e.ts': `slot('run-actions')`,
      // A one-word value as a string is a tag, role, event or branch name, not a hook use.
      'packages/web/e2e/word.e2e.ts': `createElement('input'); git('init', '-b', 'main'); q('[role="button"]')`,
    },
  });
  const [line] = browserSpecLines(['packages/web/src/x.tsx'], 'origin/main', io);
  assert.match(line.text, /^- note: 2 browser specs/);
  assert.match(line.text, /attr\.e2e\.ts \(1\), literal\.e2e\.ts \(1\)\./);
});

test('a spec uses the hooks of the e2e helpers it imports', () => {
  const io = webIo({
    head: { 'packages/web/src/diff-totals.tsx': '<span data-slot="diff-totals" />' },
    specs: {
      'packages/web/e2e/repo-git.e2e.ts': `import { coverage } from './repo-diff-coverage'`,
      'packages/web/e2e/hosts.e2e.ts': `import { x } from './multi-host.testkit.ts'`,
      'packages/web/e2e/other.e2e.ts': `import { y } from './poll'`,
    },
    helpers: {
      'packages/web/e2e/repo-diff-coverage.ts': `q('[data-slot="diff-totals"]')`,
      'packages/web/e2e/multi-host.testkit.ts': `q('[data-slot="diff-totals"]')`,
      'packages/web/e2e/poll.ts': `poll()`,
    },
  });
  const [line] = browserSpecLines(['packages/web/src/diff-totals.tsx'], 'origin/main', io);
  assert.match(line.text, /^- note: 2 browser specs use .*hosts\.e2e\.ts \(1\), repo-git\.e2e\.ts \(1\)\. Run them: /);
});

test('the hooks of every changed web component count, and a prefix or suffix selector uses the hooks it matches', () => {
  const io = webIo({
    head: { 'packages/web/src/a.tsx': '<i data-slot="model-pill" />', 'packages/web/src/b.tsx': '<i data-slot="attention-dot" />' },
    specs: {
      'packages/web/e2e/suffix.e2e.ts': `q('[data-slot$="pill"]')`,
      'packages/web/e2e/prefix.e2e.ts': `q('[data-slot^="attention-"]')`,
      'packages/web/e2e/template.e2e.ts': 'q(`[data-slot="model-${kind}"]`)',
      'packages/web/e2e/other.e2e.ts': `q('[data-slot$="dot-x"]'); q('[data-slot^="pill"]')`,
    },
  });
  const [line] = browserSpecLines(['packages/web/src/a.tsx', 'packages/web/src/b.tsx'], 'origin/main', io);
  assert.match(line.text, /^- note: 3 browser specs use .*prefix\.e2e\.ts \(1\), suffix\.e2e\.ts \(1\), template\.e2e\.ts \(1\)\./);
});

test('prepr adds the browser note to its report and the note does not fail the gate', async () => {
  const io = fakeIo({
    files: 'packages/web/src/x.tsx\0',
    responses: { squeal: ok(live([], doneLint)) },
    readFiles: { 'packages/web/src/x.tsx': '<i data-slot="mode-plan" />', 'packages/web/e2e/a.e2e.ts': `'[data-slot="mode-plan"]'` },
  });
  const r = await prepr({ io, waitMs: 1000 });
  assert.equal(r.failed, false);
  assert.match(r.report, /\n- note: 1 browser spec uses data-slot, data-action or data-testid values of the changed web files; .*a\.e2e\.ts \(1\)\. Run it: `squeal run browser packages\/web\/e2e\/a\.e2e\.ts --wait 60000`/);
});

test('parsePreprArgs selects full, static, or tests-only mode and rejects invalid arguments', async () => {
  assert.deepEqual(parsePreprArgs([]), { help: false, base: undefined, waitMs: undefined, mode: 'all' });
  assert.deepEqual(parsePreprArgs(['--static', '--base', 'main']), { help: false, base: 'main', waitMs: undefined, mode: 'static' });
  assert.deepEqual(parsePreprArgs(['--tests-only', '--wait-ms', '30000']), { help: false, base: undefined, waitMs: 30_000, mode: 'tests' });
  assert.deepEqual(parsePreprArgs(['--base=origin/main', '--wait-ms=5000']), { help: false, base: 'origin/main', waitMs: 5000, mode: 'all' });
  assert.equal(parsePreprArgs(['--help']).help, true);
  assert.throws(() => parsePreprArgs(['--static', '--tests-only']), /Cannot combine --static and --tests-only/);
  assert.throws(() => parsePreprArgs(['--test-only']), /Unknown argument: --test-only/);
  assert.throws(() => parsePreprArgs(['--base']), /--base requires a value/);
  assert.throws(() => parsePreprArgs(['--base', '--static']), /--base requires a value/);
  assert.throws(() => parsePreprArgs(['--wait-ms', '0']), /--wait-ms must be a positive number/);
  assert.throws(() => parsePreprArgs(['--wait-ms=abc']), /--wait-ms must be a positive number/);
  const cli = await run(process.execPath, ['scripts/prepr.mjs', '--test-only']);
  assert.equal(cli.code, 2);
  assert.match(cli.err, /prepr: Unknown argument: --test-only/);
});

test('prepr static mode runs full lint and static checks without calling Squeal', async () => {
  const lowered = 'lowered: packages/cezar/src/test-wait-discipline.baseline.json: 1 stale entry lowered or dropped. Commit the baseline\n';
  const io = fakeIo({
    files: 'packages/a/src/x.ts\0',
    responses: { npm: args => (args[2] === 'lint' ? ok(lowered) : ok('')) },
  });
  const r = await prepr({ io, mode: 'static', waitMs: 1000 });
  assert.equal(r.failed, false, r.report);
  assert.match(r.report, /^prepr \(--static\): PASS\n\n### Local gate \(`npm run prepr -- --static`\)/);
  assert.match(r.report, /- pass: lint\n  - lowered: packages\/cezar\/src\/test-wait-discipline\.baseline\.json: 1 stale entry/);
  for (const command of [
    'npm run --silent lint',
    'npm run --silent typecheck',
    'node .github/scripts/check-citations.cjs --base origin/main',
    'node .github/scripts/check-clones.cjs --base origin/main --head HEAD',
    'node .github/scripts/check-spec-status.cjs',
    'node .github/scripts/check-markdown-links.cjs',
    `node --import ./scripts/test-home-env.mjs --test ${POLICY_GUARDS.join(' ')}`,
    `node ${GATE} --base origin/main --head HEAD`,
  ]) assert.ok(io.calls.some(c => c.join(' ') === command), `missing ${command}`);
  assert.ok(!io.calls.some(c => c[0] === 'squeal'));
  assert.ok(!io.calls.some(c => c.includes('--repository-only')));
  const docs = fakeIo({ files: 'docs/x.md\0' });
  const docsResult = await prepr({ io: docs, mode: 'static', waitMs: 1000 });
  assert.equal(docsResult.failed, false);
  assert.match(docsResult.report, /skipped: typecheck/);
  assert.ok(docs.calls.some(c => c.join(' ') === 'npm run --silent lint'));
  assert.ok(!docs.calls.some(c => c.join(' ') === 'npm run --silent typecheck'));
});

test('prepr tests-only mode runs only read-only Squeal waits, ignores Squeal lint findings, and never runs npm run lint or static checks', async () => {
  const failingLint = { failing: 2, pending: 0, stale: 0, unknown: 0 };
  const io = fakeIo({
    files: 'packages/a/src/x.ts\0',
    responses: { squeal: { code: 1, out: live([file('packages/a/src/x.test.ts', 'current', 'pass')], failingLint), err: '' } },
  });
  const r = await prepr({ io, mode: 'tests', waitMs: 1000 });
  assert.equal(r.failed, false, r.report);
  assert.match(r.report, /^prepr \(--tests-only\): PASS\n\n### Local gate \(`npm run prepr -- --tests-only`\)/);
  assert.match(r.report, /- pass: Squeal: 1 affected test file\(s\) current and passing$/m);
  assert.doesNotMatch(r.report, /lint clean/);
  assert.ok(io.calls.length > 0);
  assert.ok(io.calls.every(c => c[0] === 'squeal' && c[1] === 'status' && c.includes('--json')), `unexpected calls: ${JSON.stringify(io.calls)}`);
  const empty = await prepr({ io: fakeIo({ files: '' }), mode: 'tests', waitMs: 1000 });
  assert.equal(empty.failed, false);
  assert.doesNotMatch(empty.report, /lint clean/);
  const red = await prepr({ io: fakeIo({ files: 'packages/a/src/x.ts\0', responses: { squeal: { code: 1, out: live([file('packages/a/src/x.test.ts', 'current', 'fail')], failingLint), err: '' } } }), mode: 'tests', waitMs: 1000 });
  assert.equal(red.failed, true);
  assert.match(red.report, /- FAIL: Squeal: failing test files: packages\/a\/src\/x\.test\.ts/);
  const unknownExit = await prepr({ io: fakeIo({ files: 'packages/a/src/x.ts\0', responses: { squeal: { code: 1, out: live([], doneLint), err: '' } } }), mode: 'tests', waitMs: 1000 });
  assert.equal(unknownExit.failed, true);
  assert.match(unknownExit.report, /- FAIL: Squeal: known test failures/);
  const unreadableIo = fakeIo({ files: 'packages/a/src/x.ts\0', responses: { squeal: { code: 2, out: 'not json', err: 'crashed' } } });
  const unreadableRes = await prepr({ io: unreadableIo, mode: 'tests', waitMs: 1000 });
  assert.equal(unreadableRes.failed, true);
  assert.match(unreadableRes.report, /- FAIL: Squeal: `squeal status --json` exited 2 without a readable result/);
  assert.ok(!unreadableIo.calls.some(c => c[0] === 'npm'), `unexpected npm call: ${JSON.stringify(unreadableIo.calls)}`);
});

test('tests-only refuses to certify fallback checks without a daemon', async () => {
  const io = fakeIo({ files: 'packages/a/src/x.ts\0', responses: { squeal: { code: 127, out: '', err: '' } } });
  const r = await prepr({ io, mode: 'tests', waitMs: 1000 });
  assert.equal(r.failed, true);
  assert.match(r.report, /No Squeal daemon.*squeal start/);
  assert.deepEqual(io.calls, [['squeal', 'status', '--json', 'packages/a/src/x.ts']]);
  await assert.rejects(prepr({ io, mode: 'unknown' }), /Unknown prepr mode/);
});

// hearsay-tools/squawk#5483: the packaged CLI E2E specs, which only CI's build job typechecked and ran.
const packagedTypecheck = io => io.calls.some(c => c.join(' ') === 'npm run --silent typecheck:package:source');

test('prepr typechecks the packaged CLI E2E specs against sources when a package surface changed', async () => {
  for (const changed of ['packages/contract/src/wait.ts', 'packages/cezar/src/cli/worker.ts', 'packages/cezar/test/e2e/task-cli.test.ts', 'packages/web/src/plugin-kit/public.d.ts', 'package.json']) {
    const io = fakeIo({ files: `${changed}\0`, responses: { 'npm run --silent': args => (args[2] === 'typecheck:package:source' ? { code: 2, out: "test/e2e/task-cli.test.ts(151,7): error TS2322: Type 'string' is not assignable to type 'number'.", err: '' } : ok('')) } });
    const r = await prepr({ io, mode: 'static' });
    assert.ok(packagedTypecheck(io), changed);
    assert.equal(r.failed, true, changed);
    assert.match(r.report, /- FAIL: packaged CLI E2E typecheck[^\n]*\n[\s\S]*task-cli\.test\.ts\(151,7\)/, changed);
  }
});

test('prepr skips the packaged CLI E2E typecheck outside the package surfaces and for docs', async () => {
  for (const changed of ['scripts/x.mjs', 'packages/web/src/routes/new-task.tsx', 'packages/cezar/docs/x.md', '.github/workflows/ci.yml']) {
    const io = fakeIo({ files: `${changed}\0` });
    const r = await prepr({ io, mode: 'static' });
    assert.equal(packagedTypecheck(io), false, changed);
    assert.match(r.report, /- skipped: packaged CLI E2E typecheck \(no change under /, changed);
  }
  assert.ok(PACKAGED_TYPECHECK.test('packages/cezar/tsconfig.package-source.json'));
});

const packagedIo = specs => ({
  git: (...a) => (a[0] === 'ls-files' ? Object.keys(specs).map(p => `${p}\0`).join('') : ''),
  readFile: p => specs[p] ?? '',
});
const E2E = 'packages/cezar/test/e2e';

test('a packaged spec note names edited specs, readers of a changed helper and readers of a changed dist module', () => {
  const io = packagedIo({
    [`${E2E}/delegation.test.ts`]: "await import('../../dist/workflows/run/tracked-work.js');",
    [`${E2E}/feature-copy-out.test.ts`]: "import { installTarball } from './copy-out.ts';",
    [`${E2E}/task-cli.test.ts`]: "import { stopChild } from './stop-child.js';",
    [`${E2E}/serve-port.test.ts`]: "spawn(cli, ['serve', '--port']);",
  });
  const [line, ...rest] = packagedSpecLines([
    'packages/cezar/src/workflows/run/tracked-work.ts', `${E2E}/copy-out.ts`, `${E2E}/task-cli.test.ts`, 'scripts/x.mjs',
  ], io);
  assert.deepEqual(rest, []);
  assert.equal(line.ok, true);
  assert.match(line.text, /^- note: 3 packaged CLI E2E specs read the changed files; prepr does not run them, CI's `Build and package` job does\./);
  assert.match(line.text, /`npm run test:package -- packages\/cezar\/test\/e2e\/delegation\.test\.ts packages\/cezar\/test\/e2e\/feature-copy-out\.test\.ts packages\/cezar\/test\/e2e\/task-cli\.test\.ts`/);
  assert.doesNotMatch(line.text, /serve-port/);
});

test('no packaged spec note when no spec reads a changed file', () => {
  const io = packagedIo({ [`${E2E}/serve-port.test.ts`]: "join(installed, 'dist', file);" });
  assert.deepEqual(packagedSpecLines(['packages/cezar/src/cli/worker.ts', 'scripts/x.mjs'], io), []);
  assert.deepEqual(packagedSpecLines([`${E2E}/support/README.md`], io), []);
});

// hearsay-tools/squawk#5819: refresh origin/main with an explicit refspec in static/full mode, keeping --tests-only read-only.
const EXPECTED_ORIGIN_MAIN_FETCH = [
  'git', '-c', 'fetch.hideRefs=refs/remotes/pr/',
  'fetch', '--no-tags', '--no-write-fetch-head',
  'origin', '+refs/heads/main:refs/remotes/origin/main',
];

test('prepr refreshes origin/main with an explicit refspec in static and full modes and skips fetch in tests-only or for other bases', async () => {
  for (const [mode, base] of [['static', 'origin/main'], ['all', 'origin/main'], ['static', 'refs/remotes/origin/main']]) {
    let fetchOptions;
    const io = fakeIo({ responses: { squeal: ok(live([], doneLint)) } });
    const baseRun = io.run;
    io.run = async (cmd, args, options) => {
      if (cmd === 'git') fetchOptions = options;
      return baseRun(cmd, args, options);
    };
    const r = await prepr({ io, mode, base, waitMs: 1000 });
    assert.equal(r.failed, false, `${mode}/${base}: ${r.report}`);
    assert.deepEqual(io.calls[0], EXPECTED_ORIGIN_MAIN_FETCH, `${mode}/${base}: fetch runs first with explicit refspec`);
    assert.equal(fetchOptions?.boundMs, 60_000, `${mode}/${base}: fetch is bounded`);
  }

  for (const [mode, base] of [['tests', 'origin/main'], ['tests', 'refs/remotes/origin/main'], ['static', 'main'], ['all', 'de6166452cdfc1e4268ef99e441855c4e0981273']]) {
    const io = fakeIo({ responses: { squeal: ok(live([], doneLint)) } });
    const r = await prepr({ io, mode, base, waitMs: 1000 });
    assert.equal(r.failed, false, `${mode}/${base}: ${r.report}`);
    assert.equal(io.calls.some(c => c[0] === 'git'), false, `${mode}/${base}: must not fetch`);
  }
});

test('prepr refuses to judge a stale origin/main when the explicit refspec fetch fails, times out, or is killed', async () => {
  const cases = [
    [{ code: 1, out: '', err: "fatal: cannot lock ref 'refs/remotes/origin/main': unable to resolve reference\n" }, /Failed to refresh origin\/main .*exited 1[\s\S]*cannot lock ref/],
    [{ code: 1, timedOut: true, signal: 'SIGKILL', out: '', err: '' }, /Failed to refresh origin\/main.*timed out after 60 s/],
    [{ code: 1, signal: 'SIGTERM', out: '', err: '' }, /Failed to refresh origin\/main.*killed by SIGTERM/],
  ];
  for (const mode of ['static', 'all']) {
    for (const [response, pattern] of cases) {
      const io = fakeIo({ responses: { git: response, squeal: ok(live([], doneLint)) } });
      await assert.rejects(prepr({ io, mode, waitMs: 1000 }), pattern);
      assert.deepEqual(io.calls, [EXPECTED_ORIGIN_MAIN_FETCH], `${mode}: stops before running any check against stale origin/main`);
    }
  }
});

test('prepr refreshes origin/main past a broken refs/remotes/pr ref and refuses when the remote cannot be fetched', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prepr-fetch-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  const work = path.join(tmp, 'work');
  const gitIn = (cwd, ...args) => run('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd });

  assert.equal((await gitIn(tmp, 'init', '--bare', '-b', 'main', bare)).code, 0);
  assert.equal((await gitIn(tmp, 'init', '-b', 'main', seed)).code, 0);
  assert.equal((await gitIn(seed, 'config', 'user.name', 'Test')).code, 0);
  assert.equal((await gitIn(seed, 'config', 'user.email', 'test@example.invalid')).code, 0);
  fs.writeFileSync(path.join(seed, 'a.md'), 'v1\n');
  assert.equal((await gitIn(seed, 'add', '--all')).code, 0);
  assert.equal((await gitIn(seed, 'commit', '-m', 'c1')).code, 0);
  assert.equal((await gitIn(seed, 'remote', 'add', 'origin', bare)).code, 0);
  assert.equal((await gitIn(seed, 'push', 'origin', 'main')).code, 0);
  assert.equal((await gitIn(tmp, 'clone', bare, work)).code, 0);

  // Advance remote main while work still has stale origin/main.
  fs.writeFileSync(path.join(seed, 'a.md'), 'v2\n');
  assert.equal((await gitIn(seed, 'add', '--all')).code, 0);
  assert.equal((await gitIn(seed, 'commit', '-m', 'c2')).code, 0);
  assert.equal((await gitIn(seed, 'push', 'origin', 'main')).code, 0);
  const latestMain = (await gitIn(seed, 'rev-parse', 'HEAD')).out.trim();

  // Poison work's shared refs with a dangling refs/remotes/pr/* ref, as in hearsay-tools/squawk#5819.
  fs.mkdirSync(path.join(work, '.git', 'refs', 'remotes', 'pr'), { recursive: true });
  fs.writeFileSync(path.join(work, '.git', 'refs', 'remotes', 'pr', '4054'), '1'.repeat(40) + '\n');
  const plainFetch = await gitIn(work, 'fetch', 'origin', 'main');
  assert.notEqual(plainFetch.code, 0, 'fixture reproduces plain git fetch failure on dangling refs/remotes/pr/*');
  assert.match(plainFetch.err, /bad object refs\/remotes\/pr\/4054/);

  const workGit = gitIo(work);
  const makeIo = () => ({
    ...fakeIo({ responses: { squeal: ok(live([], doneLint)) } }),
    ...workGit,
    run: async (cmd, args, options) => (cmd === 'git' ? run('git', args, { cwd: work, ...options }) : ok('')),
  });

  const refreshed = await prepr({ mode: 'static', io: makeIo() });
  assert.equal(refreshed.failed, false, refreshed.report);
  assert.equal(workGit.git('rev-parse', 'origin/main').trim(), latestMain, 'origin/main refreshed despite broken refs/remotes/pr/4054');

  // Break the origin remote: static mode refuses loudly, while --tests-only and explicit --base keep working offline.
  assert.equal((await gitIn(work, 'remote', 'set-url', 'origin', path.join(tmp, 'missing.git'))).code, 0);
  await assert.rejects(prepr({ mode: 'static', io: makeIo() }), /Failed to refresh origin\/main/);
  assert.equal((await prepr({ mode: 'tests', io: makeIo() })).failed, false);
  assert.equal((await prepr({ mode: 'static', base: 'main', io: makeIo() })).failed, false);
});

// hearsay-tools/squawk#5820: scale subsequent and final squealStatus kill grace with path count, capped at 90 s.
test('even large selections may use the whole budget but never start a read after expiry', async () => {
  const runCase = async (pathCount, directCount = 1) => {
    let now = 0;
    const paths = Array.from({ length: pathCount }, (_, i) => `src/f${String(i).padStart(4, '0')}.ts`);
    const direct = Array.from({ length: directCount }, (_, i) => `src/d${String(i).padStart(2, '0')}.test.ts`);
    const pending = direct.map(cpuQueued);
    const io = fakeIo({
      direct: () => direct,
      responses: {
        squeal: args => {
          if (args.includes('--wait')) now += 120_000;
          return { code: 3, out: live(pending, doneLint), err: '' };
        },
      },
    });
    io.now = () => now;
    await squealChecks(paths, 120_000, io);
    return io.bounds;
  };

  for (const count of [1, 40, 120, 500, 2000]) {
    assert.deepEqual(await runCase(count, DIRECT_WAIT_CHUNK), [120_000, 120_000]);
  }
});

// A named wait holds for its whole batch. Other required results can arrive meanwhile.
function progressIo(events, { unlisted = false, baselineMs = 0 } = {}) {
  let now = 0;
  const required = Array.from({ length: 18 }, (_, i) => `f${i}.test.ts`);
  const io = fakeIo({
    files: 'src/a.ts\0', direct: files => files.filter(p => required.includes(p)),
    responses: { squeal: args => {
      if (args.includes('--wait')) now += Number(args[2]);
      if (!now) now = baselineMs;
      if (unlisted && !now) return ok(JSON.stringify({ ...JSON.parse(live([], doneLint)), selection: { result: 'none', reason: 'unlisted', testFiles: [] } }));
      const current = events(now);
      return ok(live([...required, 'optional.test.ts'].map((p, i) => current.includes(i) ? file(p, 'current', 'pass') : cpuQueued(p)), doneLint));
    } },
  });
  io.now = () => now;
  const run = io.run;
  io.run = async (cmd, args, opts) => {
    if (args.includes('--wait') && opts?.signal) {
      io.waits.push(args.slice(args.indexOf('--json') + 1));
      return new Promise(resolve => opts.signal.addEventListener('abort', () => resolve(ok(''))));
    }
    return run(cmd, args, opts);
  };
  io.waits = [];
  io.delay = async ms => { now += ms; };
  return io;
}

for (const mode of ['all', 'tests']) {
  test(`${mode}: results outside the first batch extend the wait beyond two minutes, also after late discovery`, async () => {
    for (const unlisted of [false, true]) {
      const io = progressIo(now => now >= 160_000 ? Array.from({ length: 18 }, (_, i) => i) : now >= 100_000 ? [17] : [], { unlisted });
      const r = await prepr({ io, mode });
      assert.equal(r.failed, false, r.report);
      assert.equal(io.now(), 165_000, 'the last required result starts one five-second optional wait');
      assert.equal(io.waits.at(-1)[0], 'f0.test.ts', 'promote required files even after discovery');
    }
  });

  test(`${mode}: a blocked consumer shares the optional window and a final whole read catches failures`, async () => {
    const ready = Array.from({ length: 18 }, (_, i) => i);
    for (const fail of [false, true]) {
      const io = progressIo(() => ready);
      io.nearConsumers = () => ['optional.test.ts'];
      const run = io.run;
      io.run = async (cmd, args, opts) => {
        if (cmd === 'squeal' && fail && io.now() === 5000 && args.includes('src/a.ts')) {
          return ok(live([file('other.test.ts', 'current', 'fail')], doneLint));
        }
        return run(cmd, args, opts);
      };
      const r = await prepr({ io, mode });
      assert.deepEqual(io.waits, [['optional.test.ts']]);
      assert.equal(io.now(), 5000);
      assert.equal(r.failed, fail, r.report);
      assert.match(r.report, fail ? /failing test files: other.test.ts/ : /pending consumers: 1/);
    }
  });

  test(`${mode}: a required test pending at the optional deadline restores the required wait`, async () => {
    const ready = Array.from({ length: 18 }, (_, i) => i);
    const io = progressIo(now => now >= 5000 && now < 25_000 ? ready.slice(1) : ready);
    const r = await prepr({ io, mode });
    assert.equal(r.failed, false, r.report);
    assert.equal(io.now(), 30_000);
    assert.match(r.report, /pending: 1 transitively affected/);
  });

  test(`${mode}: incomplete discovery at the optional deadline restores the required wait`, async () => {
    const ready = Array.from({ length: 18 }, (_, i) => i);
    const io = progressIo(() => ready);
    const run = io.run;
    io.run = async (cmd, args, opts) => {
      if (cmd === 'squeal' && io.now() === 5000) {
        return ok(JSON.stringify({ ...JSON.parse(live([], doneLint)), selection: { complete: false, testFiles: [] } }));
      }
      return run(cmd, args, opts);
    };
    const r = await prepr({ io, mode });
    assert.equal(r.failed, false, r.report);
    assert.equal(io.now(), 15_000, 'a complete selection at 10 s starts a new window');
  });

  test(`${mode}: a shorter explicit total still caps the optional window`, async () => {
    const io = progressIo(() => Array.from({ length: 18 }, (_, i) => i));
    const r = await prepr({ io, mode, waitMs: 2000 });
    assert.equal(io.now(), 2000);
    assert.equal(r.failed, false, r.report);
    assert.match(r.report, /pending: 1 transitively affected/);
  });

  test(`${mode}: a late result outside a blocked batch counts before expiry, never after`, async () => {
    for (const arrival of [117_000, 119_999, 120_000]) {
      const io = progressIo(now => now >= arrival ? [17] : []);
      const r = await prepr({ io, mode });
      assert.equal(r.failed, true);
      assert.equal(io.waits.length, 1, 'one promoted wait, with no timeout loop');
      if (arrival < 120_000) {
        assert.ok(io.now() >= arrival + 120_000 && io.now() < 240_000, `ended at ${io.now()}`);
        assert.doesNotMatch(r.report, /--wait 60000 .*f17.test.ts/);
      } else {
        assert.equal(io.now(), 120_000);
        assert.match(r.report, /--wait 60000 .*f17.test.ts/);
      }
    }
  });

  test(`${mode}: baseline, repeated and optional results cannot extend inactivity; a different file can`, async () => {
    const io = progressIo(now => now >= 90_000 ? [1, 18] : now >= 60_000 ? [1] : [0], { baselineMs: 10_000 });
    const r = await prepr({ io, mode });
    assert.equal(r.failed, true);
    assert.equal(io.now(), 180_000);
    assert.match(r.report, /squeal status --wait 60000 f0.test.ts f2.test.ts .* f17.test.ts`/);
    assert.doesNotMatch(r.report, /--wait 60000 .*optional/);
  });

  test(`${mode}: ongoing results stop at ten minutes or an earlier explicit total`, async () => {
    for (const waitMs of [undefined, 175_001, 900_000]) {
      const io = progressIo(now => [Math.floor(now / 90_000)]);
      const r = await prepr({ io, mode, waitMs });
      assert.equal(r.failed, true);
      assert.equal(io.now(), Math.min(waitMs ?? Infinity, 600_000));
    }
  });

  test(`${mode}: holds and failures during a wait stop it and retain the complete command`, async () => {
    for (const reason of ['on-hold', 'failed']) {
      const io = progressIo(() => []);
      const run = io.run;
      io.run = async (cmd, args, opts) => {
        if (cmd !== 'squeal' || !io.now()) return run(cmd, args, opts);
        const result = JSON.parse(live([cpuQueued('f0.test.ts')], doneLint));
        if (reason === 'on-hold') result.selection.reason = reason;
        else result.selection.testFiles.push(file('other.test.ts', 'current', 'fail'));
        return ok(JSON.stringify(result));
      };
      const r = await prepr({ io, mode });
      assert.equal(r.failed, true);
      assert.match(r.report, reason === 'on-hold' ? /clear the hold/ : /failing test files: other.test.ts/);
      if (reason === 'failed') assert.match(r.report, /stopped waiting after a failing batch/);
      assert.match(r.report, /`squeal status --wait 60000 f0.test.ts`/);
      assert.equal(io.now(), 5000);
    }
  });

  test(`${mode}: incomplete named discovery keeps observing without another discovery wait`, async () => {
    const io = progressIo(() => [], { unlisted: true });
    const run = io.run;
    let early = 0;
    io.run = async (cmd, args, opts) => {
      if (cmd === 'squeal' && args.includes('--wait') && args.includes('src/a.ts')) {
        early++;
        return ok(JSON.stringify({ ...JSON.parse(live([], doneLint)), selection: { complete: false, testFiles: [] } }));
      }
      return run(cmd, args, opts);
    };
    const r = await prepr({ io, mode });
    assert.equal(r.failed, true);
    assert.equal(early, 1);
    assert.equal(io.now(), 120_000);
    assert.match(r.report, /--wait 60000 f0.test.ts .*f17.test.ts/);
  });

  test(`${mode}: retain earlier named passes and a failing consumer at the total limit`, async () => {
    let now = 0;
    const a = 'a.test.ts', b = 'b.test.ts';
    const io = fakeIo({ files: 'a.test.ts\0', direct: () => [a], consumers: () => [b], responses: { squeal: args => {
      if (!args.includes('--wait')) return ok(live([cpuQueued(a), cpuQueued(b)], doneLint));
      now += 500;
      return ok(live([args.includes(a) ? file(a, 'current', 'pass') : file(b, 'current', 'fail')], doneLint));
    } } });
    io.now = () => now;
    const r = await prepr({ io, mode, waitMs: 1000 });
    assert.equal(r.failed, true);
    assert.match(r.report, /failing test files: b.test.ts/);
    assert.doesNotMatch(r.report, /no result yet: a.test.ts/);
  });

  // A result just before expiry buys a new idle interval, never a new total.
  test(`${mode}: a batch cannot restart an expired clock`, async () => {
    for (const arrival of [119_999, 120_000]) {
      let now = 0;
      const files = ['a.test.ts', 'b.test.ts'];
      const io = fakeIo({ files: 'a.test.ts\0src/b.ts\0', responses: { squeal: args => {
        if (!args.includes('--wait')) return ok(live(files.map(cpuQueued), doneLint));
        if (!now) {
          now = arrival;
          return ok(live([file(files[0], 'current', 'pass')], doneLint));
        }
        now += 1;
        return ok(live(files.map(p => file(p, 'current', 'pass')), doneLint));
      } } });
      io.now = () => now;
      const result = await prepr({ io, mode });
      assert.equal(result.failed, arrival === 120_000, result.report);
      assert.equal(now, arrival === 120_000 ? arrival : arrival + 2);
    }
  });

  // hearsay-tools/squawk#6339: do not abort monitoredWait early on unsynced/unlisted or non-current failures.
  test(`${mode}: unsynced or unlisted snapshots with prior-revision failures wait until the rerun passes`, async () => {
    for (const { gap, state } of [
      { gap: { result: 'none', reason: 'unsynced' }, state: 'stale' },
      { gap: { result: 'none', reason: 'unsynced' }, state: 'pending' },
      { gap: { result: 'none', reason: 'unsynced' }, state: 'current' },
      { gap: { result: 'none', reason: 'unlisted', verdict: { unlisted: true, failures: { tests: 1, testFiles: 1 } } }, state: 'stale' },
      { gap: {}, state: 'stale' },
      { gap: {}, state: 'pending' },
    ]) {
      let now = 0;
      const io = fakeIo({
        files: 'src/a.ts\0',
        direct: () => ['f0.test.ts'],
        responses: {
          squeal: () => {
            if (now < 15_000) {
              return {
                code: 1,
                out: JSON.stringify({
                  available: true,
                  daemon: { state: 'alive' },
                  selection: {
                    ...gap,
                    testFiles: [file('f0.test.ts', state, 'fail')],
                    verdict: { failures: { tests: 1, testFiles: 1 }, ...gap.verdict },
                  },
                  lint: doneLint,
                }),
                err: '',
              };
            }
            return ok(live([file('f0.test.ts', 'current', 'pass')], doneLint));
          },
        },
      });
      io.now = () => now;
      const run = io.run;
      io.run = async (cmd, args, opts) => {
        if (cmd === 'squeal' && args.includes('--wait') && opts?.signal) {
          return new Promise(resolve => opts.signal.addEventListener('abort', () => resolve(ok(''))));
        }
        return run(cmd, args, opts);
      };
      io.delay = async ms => { now += ms; };
      const r = await prepr({ io, mode });
      assert.equal(r.failed, false, `${JSON.stringify({ gap, state })}:\n${r.report}`);
      assert.equal(io.now(), 20_000, 'waits past the stale/unsynced snapshots and finishes after the optional window');
    }
  });

  test(`${mode}: a current lint failure stops early only when checkLint is true, and never while lint is unfinished`, async () => {
    for (const lint of [{ failing: 2, pending: 0, stale: 0, unknown: 0 }, { failing: 2, pending: 0, stale: 1, unknown: 0 }]) {
      let now = 0;
      const io = fakeIo({
        files: 'packages/a/src/x.ts\0',
        direct: () => ['packages/a/src/x.test.ts'],
        responses: {
          squeal: () => {
            if (now < 15_000) {
              return { code: 1, out: live([cpuQueued('packages/a/src/x.test.ts')], lint), err: '' };
            }
            return ok(live([file('packages/a/src/x.test.ts', 'current', 'pass')], doneLint));
          },
        },
      });
      io.now = () => now;
      const run = io.run;
      io.run = async (cmd, args, opts) => {
        if (cmd === 'squeal' && args.includes('--wait') && opts?.signal) {
          return new Promise(resolve => opts.signal.addEventListener('abort', () => resolve(ok(''))));
        }
        return run(cmd, args, opts);
      };
      io.delay = async ms => { now += ms; };
      const r = await prepr({ io, mode });
      const stopsEarly = mode === 'all' && lint.stale === 0;
      assert.equal(r.failed, stopsEarly, r.report);
      assert.equal(io.now(), stopsEarly ? 5000 : 20_000);
      if (stopsEarly) assert.match(r.report, /stopped waiting after a failing batch/);
    }
  });

  test(`${mode}: a stale stored failure that never finishes rerunning still fails at the deadline`, async () => {
    let now = 0;
    const io = fakeIo({
      files: 'src/a.ts\0',
      direct: () => ['f0.test.ts'],
      responses: {
        squeal: () => ({
          code: 1,
          out: JSON.stringify({
            available: true,
            daemon: { state: 'alive' },
            selection: {
              testFiles: [file('f0.test.ts', 'stale', 'fail')],
              verdict: { failures: { tests: 1, testFiles: 1 } },
            },
            lint: doneLint,
          }),
          err: '',
        }),
      },
    });
    io.now = () => now;
    const run = io.run;
    io.run = async (cmd, args, opts) => {
      if (cmd === 'squeal' && args.includes('--wait') && opts?.signal) {
        return new Promise(resolve => opts.signal.addEventListener('abort', () => resolve(ok(''))));
      }
      return run(cmd, args, opts);
    };
    io.delay = async ms => { now += ms; };
    const r = await prepr({ io, mode });
    assert.equal(r.failed, true, r.report);
    assert.equal(io.now(), 120_000, 'waits out the full inactivity budget before failing');
    assert.match(r.report, /failing test files: f0\.test\.ts/);
    assert.doesNotMatch(r.report, /stopped waiting after a failing batch/);
  });

  test(`${mode}: a synced setup failure stops early while an unsynced setup failure keeps waiting`, async () => {
    for (const unsynced of [false, true]) {
      let now = 0;
      const io = fakeIo({
        files: 'src/a.ts\0',
        direct: () => ['f0.test.ts'],
        responses: {
          squeal: () => {
            if (now < 15_000) {
              return {
                code: 3,
                out: JSON.stringify({
                  available: true,
                  daemon: { state: 'alive' },
                  selection: {
                    ...(unsynced ? { result: 'none', reason: 'unsynced' } : {}),
                    testFiles: [cpuQueued('f0.test.ts')],
                    verdict: { failures: { setups: 1 } },
                  },
                  lint: doneLint,
                }),
                err: '',
              };
            }
            return ok(live([file('f0.test.ts', 'current', 'pass')], doneLint));
          },
        },
      });
      io.now = () => now;
      const run = io.run;
      io.run = async (cmd, args, opts) => {
        if (cmd === 'squeal' && args.includes('--wait') && opts?.signal) {
          return new Promise(resolve => opts.signal.addEventListener('abort', () => resolve(ok(''))));
        }
        return run(cmd, args, opts);
      };
      io.delay = async ms => { now += ms; };
      const r = await prepr({ io, mode });
      assert.equal(r.failed, !unsynced, r.report);
      assert.equal(io.now(), unsynced ? 20_000 : 5000);
      if (!unsynced) assert.match(r.report, /stopped waiting after a failing batch/);
    }
  });
}
