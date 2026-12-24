const { test } = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('./refresh-test-durations.mjs');
const files = [
  { project: 'e2e', reported: 'a.e2e.ts', file: 'a.e2e.ts' },
  { project: 'e2e', reported: 'b.e2e.ts', file: 'b.e2e.ts' },
];
const sample = (id, durationsMs) => ({ id, headSha: 'abc', jobs: [id * 10], durationsMs });

async function measuredApi(endpoint) {
  if (endpoint.endsWith('/logs')) {
    const id = Number(endpoint.match(/jobs\/(\d+)/)[1]);
    if (id >= 900) return 'Reused exact-SHA proof';
    return id % 100 < 8 ? ` ✓  e2e  a${id % 10}.e2e.ts (1 test) 100ms`
      : ` ✓  web  a${id % 10}.test.ts (1 test) 20ms`;
  }
  const id = Number(endpoint.match(/runs\/(\d+)/)[1]);
  return { jobs: ['browser', 'vitest'].flatMap((kind, k) => Array.from({ length: 8 }, (_, i) => ({
    id: id * 100 + k * 10 + i, conclusion: 'success',
    name: `${kind === 'browser' ? 'Cockpit browser E2E' : 'Vitest'} shard ${i + 1}/8`,
  }))) };
}

function measuredInventory() {
  return Object.fromEntries([['browser', 'e2e', 'e2e'], ['vitest', 'web', 'test']].map(([kind, project, suffix]) =>
    [kind, Array.from({ length: 8 }, (_, i) => ({ project, reported: `a${i}.${suffix}.ts`, file: `a${i}.${suffix}.ts` }))]));
}

test('suite summaries use project-qualified paths, skip annotations and first successful result only', async () => {
  const { parseDurations } = await load();
  const inventory = [...files, { project: 'web', reported: 'src/a.test.ts', file: 'packages/web/src/a.test.ts' }];
  const log = '\u001b[32m ✓  e2e  a.e2e.ts (4 tests | 1 skipped) 1234ms\u001b[0m\n'
    + ' ✓  e2e  a.e2e.ts (4 tests) 99ms\n ✓  e2e  b.e2e.ts (1 test) 500ms\n'
    + ' ✓  web  src/a.test.ts (1 test) 300ms\n ✓  server  src/a.test.ts (1 test) 900ms\n'
    + ' ×  e2e  b.e2e.ts (4 tests) 5000ms\n  ✓ individual test 999ms';
  assert.deepEqual(parseDurations(log, inventory), { 'a.e2e.ts': 1234, 'b.e2e.ts': 500, 'packages/web/src/a.test.ts': 300 });
});

test('refresh uses per-file medians, drops deleted paths and records estimates for new files', async () => {
  const { makeManifest } = await load();
  const samples = [sample(1, { 'a.e2e.ts': 100, removed: 10000 }), sample(2, { 'a.e2e.ts': 400 }), sample(3, { 'a.e2e.ts': 200 })];
  const result = makeManifest(files, samples, 'browser');
  assert.deepEqual(result.durationsMs, { 'a.e2e.ts': 200, 'b.e2e.ts': 200 });
  assert.deepEqual(result._provenance.estimatedFiles, ['b.e2e.ts']);
  assert.deepEqual(result._provenance.runs.map(run => run.id), [1, 2, 3]);
  assert.throws(() => makeManifest(files, samples.slice(0, 2), 'browser'), /three/);
  assert.throws(() => makeManifest(files, [samples[0], samples[0], samples[0]], 'browser'), /distinct/);
});

test('refresh opens a change only for inventory changes or both the relative and absolute drift threshold', async () => {
  const { needsRefresh } = await load();
  const old = { durationsMs: { a: 20000, b: 1000 } };
  assert.equal(needsRefresh(old, { durationsMs: { a: 24999, b: 1300 } }), false);
  assert.equal(needsRefresh(old, { durationsMs: { a: 25000, b: 1000 } }), true);
  assert.equal(needsRefresh(old, { durationsMs: { a: 20000 } }), true);
  assert.equal(needsRefresh(old, { durationsMs: { a: 20000, b: 1000, c: 500 } }), true);
  assert.equal(needsRefresh(old, { durationsMs: { b: 1000, a: 20000 }, _provenance: { runs: [99] } }), false);
});

test('only complete successful eight-shard attempts are eligible; proof reuse and partial jobs are rejected', async () => {
  const { shardJobs, trustedRun } = await load();
  const jobs = Array.from({ length: 8 }, (_, i) => ({ id: i, name: `Cockpit browser E2E shard ${i + 1}/8`, conclusion: 'success' }));
  assert.equal(shardJobs(jobs, 'browser').length, 8);
  assert.deepEqual(shardJobs(jobs.slice(1), 'browser'), []);
  assert.deepEqual(shardJobs([...jobs, jobs[0]], 'browser'), []);
  assert.deepEqual(shardJobs(jobs.map(job => ({ ...job, conclusion: 'skipped' })), 'browser'), []);
  assert.equal(trustedRun({ event: 'push', head_branch: 'main' }), true);
  assert.equal(trustedRun({ event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-1-sha' }), true);
  assert.equal(trustedRun({ event: 'pull_request_target', head_branch: 'main' }), false);
  assert.equal(trustedRun({ event: 'workflow_dispatch', head_branch: 'feature' }), false);
  assert.equal(trustedRun({ event: 'merge_group', head_branch: 'gh-readonly-queue/release/pr-1' }), false);
});

test('collection skips reused runs and refreshes both suites from three real runs', async () => {
  const { collectSamples } = await load();
  const runs = [9, 8, 7, 6].map(id => ({ id, head_sha: 'abc', run_attempt: 1 }));
  const result = await collectSamples(runs, measuredInventory(), measuredApi);
  assert.deepEqual(result.browser.map(run => run.id), [8, 7, 6]);
  assert.deepEqual(result.vitest.map(run => run.id), [8, 7, 6]);
});

test('sufficient evidence writes changed manifests and an identical next refresh writes nothing', async () => {
  const { refresh } = await load();
  const stored = new Map();
  const options = {
    api: measuredApi, inventories: measuredInventory(),
    runs: [8, 7, 6].map(id => ({ id, run_attempt: 1, head_sha: 'abc' })),
    baselineCommit: 'a'.repeat(40),
    read: file => stored.get(file) ?? '{"durationsMs":{"deleted":100}}',
    write: (file, content) => stored.set(file, content),
  };
  const result = await refresh(options);
  assert.deepEqual(result.changes, ['.github/cockpit-test-durations.json', '.github/test-durations.json']);
  const browser = JSON.parse(stored.get(result.changes[0]));
  assert.equal(browser.durationsMs['a0.e2e.ts'], 100);
  assert.deepEqual(browser._provenance.estimatedFiles, []);
  assert.deepEqual((await refresh(options)).changes, []);
});

test('changedFiles sorts duration drift by largest absolute delta descending with deterministic tie-breaking ahead of inventory', async () => {
  const { changedFiles } = await load();
  const previous = {
    durationsMs: {
      'a-small-drift.test.ts': 10000,
      'b-tied-drop.test.ts': 30000,
      'c-tied-rise.test.ts': 10000,
      'd-invalid.test.ts': 0,
      'e-removed.test.ts': 100,
      'z-huge-drop.test.ts': 212000,
      'm-unchanged.test.ts': 10000,
    },
  };
  const next = {
    durationsMs: {
      'a-small-drift.test.ts': 16000, // +6,000ms
      'b-tied-drop.test.ts': 10000, // -20,000ms
      'c-tied-rise.test.ts': 30000, // +20,000ms
      'd-invalid.test.ts': 500, // invalid old weight
      'a-added.test.ts': 100,
      'z-huge-drop.test.ts': 40, // -211,960ms
      'm-unchanged.test.ts': 11000, // below threshold
    },
  };
  assert.deepEqual(changedFiles(previous, next), [
    'd-invalid.test.ts',
    'z-huge-drop.test.ts',
    'b-tied-drop.test.ts',
    'c-tied-rise.test.ts',
    'a-small-drift.test.ts',
    'a-added.test.ts',
    'e-removed.test.ts',
  ]);
});

test('bounded updates prioritize duration drift ahead of small inventory, preserve other weights and trace each batch to its baseline', async () => {
  const { boundedManifest } = await load();
  const previous = { durationsMs: { retained: 20000, removed: 50 }, _provenance: { estimatedFiles: ['removed'] } };
  const durationsMs = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`new-${i}`, 100]));
  const next = { durationsMs: { ...durationsMs, retained: 30000 }, _provenance: { runs: [1, 2, 3], estimatedFiles: ['new-0'] } };
  const first = boundedManifest(previous, next, 'a'.repeat(40));
  assert.equal(first._provenance.updatedFiles.length, 100);
  assert.equal(first._provenance.baselineCommit, 'a'.repeat(40));
  assert.equal(first.durationsMs.retained, 30000, 'large duration drift updates ahead of small inventory');
  assert.equal(first.durationsMs.removed, 50, 'deferred removal waits for a later batch');
  assert.equal(first._provenance.remainingChanges, 52);
  assert.deepEqual(first._provenance.runs, [1, 2, 3]);
  const second = boundedManifest(first, next, 'b'.repeat(40));
  assert.equal(second._provenance.remainingChanges, 0);
  assert.equal(second.durationsMs.retained, 30000);
  assert.equal(second.durationsMs.removed, undefined);
  assert.deepEqual(second._provenance.estimatedFiles, ['new-0']);
  assert.deepEqual(second.durationsMs, next.durationsMs);
});

test('budget overflow writes largest late-alphabet drift first and lands added and removed files across subsequent refreshes', async () => {
  const { boundedManifest, changedFiles, manifestPatchBytes } = await load();
  const prevDurations = {};
  const nextDurations = {};
  const pad = 'segment-'.repeat(18);

  // 80 early-alphabet small drifts (6s delta each) plus interleaved stable anchors
  // so git diff hunks do not coalesce and exceed the 40,000-byte patch budget.
  for (let i = 0; i < 80; i += 1) {
    const key = `packages/aaa/${pad}${String(i).padStart(3, '0')}.test.ts`;
    prevDurations[key] = 10000;
    nextDurations[key] = 16000;
    const anchor = `packages/aaa/${pad}${String(i).padStart(3, '0')}-stable.test.ts`;
    prevDurations[anchor] = 500;
    nextDurations[anchor] = 500;
  }

  // 20 large late-alphabet drifts (100s..119s delta) that previously waited behind early paths and inventory.
  const largeLatePaths = [];
  for (let i = 0; i < 20; i += 1) {
    const key = `packages/zzz/workflows/${pad}${String(i).padStart(3, '0')}.test.ts`;
    largeLatePaths.push(key);
    prevDurations[key] = 120000 + i * 1000;
    nextDurations[key] = 50;
    const anchor = `packages/zzz/workflows/${pad}${String(i).padStart(3, '0')}-stable.test.ts`;
    prevDurations[anchor] = 500;
    nextDurations[anchor] = 500;
  }

  // Small added and removed inventory entries that must not displace large drift, yet must still land.
  const addedPaths = Array.from({ length: 15 }, (_, i) => `packages/aaa/new-${pad}${String(i).padStart(2, '0')}.test.ts`);
  const removedPaths = Array.from({ length: 15 }, (_, i) => `packages/aaa/old-${pad}${String(i).padStart(2, '0')}.test.ts`);
  for (const key of addedPaths) nextDurations[key] = 100;
  for (const key of removedPaths) prevDurations[key] = 100;

  const sortKeys = entries => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const previous = { durationsMs: sortKeys(prevDurations), _provenance: { estimatedFiles: [removedPaths[0]] } };
  const next = { durationsMs: sortKeys(nextDurations), _provenance: { runs: [1, 2, 3], estimatedFiles: [addedPaths[0]] } };

  assert.ok(manifestPatchBytes(previous, next) > 40000, 'full diff must overflow the 40,000-byte patch budget');

  const first = boundedManifest(previous, next, 'a'.repeat(40));
  assert.ok(first, 'first bounded refresh should fit');
  assert.ok(first._provenance.updatedFiles.length < 100, '40,000-byte patch budget should shrink batch below 100');
  assert.ok(manifestPatchBytes(previous, first) <= 40000, 'first refresh must stay within 40,000 bytes');
  assert.ok(first._provenance.remainingChanges > 0, 'overflow should leave changes for later refreshes');
  for (const key of largeLatePaths) {
    assert.equal(first.durationsMs[key], 50, `largest late-alphabet drift ${key} must land in first refresh`);
  }
  assert.equal(first._provenance.updatedFiles[0], largeLatePaths[largeLatePaths.length - 1], 'largest delta comes first');
  for (const key of addedPaths) {
    assert.equal(Object.hasOwn(first.durationsMs, key), false, `small added file ${key} must not displace large drift`);
  }
  for (const key of removedPaths) {
    assert.equal(Object.hasOwn(first.durationsMs, key), true, `small removed file ${key} must not displace large drift`);
  }

  // Subsequent bounded refreshes must enforce the 40,000-byte limit and converge all additions and removals.
  let current = first;
  let rounds = 1;
  while (changedFiles(current, next).length > 0 && rounds < 20) {
    const updated = boundedManifest(current, next, String(rounds).padStart(40, '0'));
    assert.ok(updated, `round ${rounds + 1} should fit within budget`);
    assert.ok(manifestPatchBytes(current, updated) <= 40000, `round ${rounds + 1} must stay within 40,000 bytes`);
    current = updated;
    rounds += 1;
  }
  assert.equal(changedFiles(current, next).length, 0, 'subsequent bounded refreshes should converge completely');
  assert.ok(rounds > 1, 'overflow fixture should require multiple bounded refreshes');
  for (const key of addedPaths) assert.equal(current.durationsMs[key], 100);
  for (const key of removedPaths) assert.equal(Object.hasOwn(current.durationsMs, key), false);
  assert.deepEqual(current._provenance.estimatedFiles, [addedPaths[0]]);
  assert.deepEqual(current.durationsMs, next.durationsMs);
});

test('the actual Git patch byte budget shrinks a batch and refuses an entry that cannot fit', async () => {
  const { boundedManifest, manifestPatchBytes } = await load();
  const previous = { durationsMs: {} };
  const durationsMs = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`packages/${'long-'.repeat(40)}${i}.test.ts`, 200]));
  const next = { durationsMs, _provenance: { estimatedFiles: [], runs: [1, 2, 3] } };
  const bounded = boundedManifest(previous, next, 'a'.repeat(40));
  assert.ok(bounded._provenance.updatedFiles.length > 0 && bounded._provenance.updatedFiles.length < 100);
  assert.ok(manifestPatchBytes(previous, bounded) <= 40000);
  assert.equal(boundedManifest(previous, next, 'a'.repeat(40), () => 40001), null);
});

test('insufficient evidence keeps both manifests unchanged', async () => {
  const { refresh } = await load();
  const result = await refresh({
    api: async () => { throw new Error('No runs should need an API request'); },
    inventories: { browser: files, vitest: [] }, runs: [],
    read: () => { throw new Error('Must not read a replacement baseline'); },
    write: () => { throw new Error('Must not replace a manifest'); },
  });
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.skipped, ['browser: only 0 complete runs; need three', 'vitest: only 0 complete runs; need three']);
});

test('live Vitest discovery can generate complete positive browser and unit manifests', async () => {
  const { discoverInventory, makeManifest } = await load();
  const inventory = await discoverInventory();
  const { readFileSync } = require('node:fs');
  for (const [kind, file] of [['browser', 'cockpit-test-durations.json'], ['vitest', 'test-durations.json']]) {
    const manifest = JSON.parse(readFileSync(require('node:path').join(__dirname, '..', file), 'utf8'));
    const samples = [1, 2, 3].map(id => ({ id, jobs: [], headSha: 'abc', durationsMs: manifest.durationsMs }));
    const generated = makeManifest(inventory[kind], samples, kind);
    assert.deepEqual(Object.keys(generated.durationsMs).sort(), inventory[kind].map(entry => entry.file).sort());
    assert.equal(Object.values(generated.durationsMs).every(value => value > 0 && Number.isFinite(value)), true);
  }
});

// A PR that changes only these manifests skips Vitest and browser E2E
// (change-surface.cjs), so this unconditional check is what rejects a broken one.
test('the committed manifests give every listed file a positive finite weight', () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  for (const file of ['.github/test-durations.json', '.github/cockpit-test-durations.json']) {
    const { durationsMs } = JSON.parse(readFileSync(join(__dirname, '../..', file), 'utf8'));
    assert.equal(Object.prototype.toString.call(durationsMs), '[object Object]', file);
    const entries = Object.entries(durationsMs);
    assert.ok(entries.length > 0, file);
    for (const [key, value] of entries) {
      assert.ok(key.length > 0 && !key.startsWith('/') && !key.split('/').includes('..'), `${file}: ${key}`);
      assert.ok(Number.isFinite(value) && value > 0, `${file}: ${key}`);
    }
  }
});
