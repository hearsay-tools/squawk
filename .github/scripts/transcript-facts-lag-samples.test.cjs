const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
const load = () => import(pathToFileURL(path.join(root, 'packages/cezar/scripts/run-transcript-facts-lag-samples.mjs')).href);
const pass = maxBlockingMs => ({ exitCode: 0, signal: null, result: { maxBlockingMs, histories: 700 }, stderr: '' });
const over = maxBlockingMs => ({ ...pass(maxBlockingMs), exitCode: 2, stderr: `max interval blocking ${maxBlockingMs}ms must be <20ms\n` });

// Drive main() with scripted samples; capture what it prints and how many probes it started.
async function gate(scripted) {
  const { main } = await load();
  const out = [];
  const err = [];
  let started = 0;
  const exitCode = main({ sample: () => scripted[started++], out: line => out.push(line), err: line => err.push(line) });
  return { exitCode, started, aggregate: JSON.parse(out.join('\n')), err: err.join('\n') };
}

test('three samples under budget pass with no warning and keep every sample', async () => {
  const run = await gate([pass(9), pass(12), pass(11)]);
  assert.equal(run.exitCode, 0);
  assert.equal(run.started, 3);
  assert.equal(run.aggregate.medianMaxBlockingMs, 11);
  assert.equal(run.aggregate.overBudget, 0);
  assert.deepEqual(run.aggregate.samples.map(sample => sample.result.maxBlockingMs), [9, 12, 11]);
  assert.doesNotMatch(run.err, /::warning/);
});

test('one sample over budget passes on the median and leaves a warning annotation', async () => {
  const run = await gate([over(21.5), pass(9.9), pass(10.4)]);
  assert.equal(run.exitCode, 0);
  assert.equal(run.aggregate.overBudget, 1);
  assert.match(run.err, /^::warning title=Strict cold-history timing::1 of 3 lag samples over the 20ms budget \(max 21\.500ms\)/m);
  assert.match(run.err, /max interval blocking 21\.5ms must be <20ms/, 'the sample stderr stays in the log');
});

test('a persistent regression fails: two of three samples over budget', async () => {
  for (const samples of [[over(21), pass(9), over(20)], [over(25), over(30), over(22)]]) {
    const run = await gate(samples);
    assert.equal(run.exitCode, 2);
    assert.match(run.err, /^::error title=Strict cold-history timing::median max interval blocking \d+\.\d{3}ms must be <20ms \(\d of 3 samples over\)$/m);
    assert.doesNotMatch(run.err, /::warning/);
  }
});

test('a broken invariant or crash fails at once without more samples', async () => {
  for (const broken of [
    { exitCode: 1, signal: null, result: { maxBlockingMs: 5 }, stderr: 'AssertionError: 699 !== 700\n' },
    { exitCode: null, signal: 'SIGKILL', result: null, stderr: '' },
    { exitCode: 0, signal: null, result: null, stderr: '' },
    { exitCode: 0, signal: null, result: { histories: 700 }, stderr: '' },
  ]) {
    const run = await gate([pass(9), broken, pass(9)]);
    assert.equal(run.exitCode, 1);
    assert.equal(run.started, 2);
    assert.equal(run.aggregate.medianMaxBlockingMs, null);
    assert.match(run.err, /^::error title=Strict cold-history timing::lag sample 2 failed an invariant or crashed/m);
  }
});

test('runSample starts the probe with GC and tsx, and reads its last JSON line', async () => {
  const { runSample } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cez-lag-samples-'));
  try {
    const probe = path.join(dir, 'probe.mjs');
    fs.writeFileSync(probe, [
      "console.log('setup noise');",
      'console.log(JSON.stringify({ gc: typeof global.gc, maxBlockingMs: 20.5 }));',
      "console.error('raw diagnostic');",
      'process.exitCode = 2;',
    ].join('\n'));
    const sample = runSample(probe);
    assert.deepEqual(sample.result, { gc: 'function', maxBlockingMs: 20.5 });
    assert.equal(sample.exitCode, 2);
    assert.equal(sample.stderr, 'raw diagnostic\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
