'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const { main } = require('./squeal-e2e-coverage.cjs');

function fixture({ specs, exported }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'squeal-e2e-coverage-'));
  fs.mkdirSync(path.join(root, 'packages/web/e2e'), { recursive: true });
  for (const name of [...specs, 'agent-browser.ts', 'vitest.config.ts']) fs.writeFileSync(path.join(root, 'packages/web/e2e', name), '');
  const results = {
    testFiles: [
      ...exported.map((name) => ({ project: 'e2e', path: `packages/web/e2e/${name}` })),
      { project: 'web', path: 'packages/web/e2e/unit-only.e2e.ts' },
    ],
  };
  const resultsPath = path.join(root, 'squeal-results.json.gz');
  fs.writeFileSync(resultsPath, zlib.gzipSync(JSON.stringify(results)));
  return { root, resultsPath, summary: path.join(root, 'summary.md') };
}

function run(f, env) {
  let written = '';
  const code = main([f.resultsPath, f.root], env, { write: (text) => { written += text; } });
  return { code, written };
}

test('names each browser spec the export left out, and passes', (t) => {
  const f = fixture({ specs: ['a.e2e.ts', 'b.e2e.ts', 'c.e2e.ts', 'unit-only.e2e.ts'], exported: ['b.e2e.ts'] });
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const { code, written } = run(f, { GITHUB_STEP_SUMMARY: f.summary });
  assert.equal(code, 0);
  const errors = written.trim().split('\n');
  assert.deepEqual(errors.map((line) => /^::error file=([^,]+),/.exec(line)?.[1]), [
    'packages/web/e2e/a.e2e.ts',
    'packages/web/e2e/c.e2e.ts',
    // Another project's file with the same path does not count as exported.
    'packages/web/e2e/unit-only.e2e.ts',
  ]);
  const summary = fs.readFileSync(f.summary, 'utf8');
  assert.match(summary, /left out 3 of 4 browser specs/);
  assert.match(summary, /- `packages\/web\/e2e\/a\.e2e\.ts`/);
});

test('a complete export writes one summary line and no annotation', (t) => {
  const f = fixture({ specs: ['a.e2e.ts', 'b.e2e.ts'], exported: ['a.e2e.ts', 'b.e2e.ts'] });
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const { code, written } = run(f, { GITHUB_STEP_SUMMARY: f.summary });
  assert.equal(code, 0);
  assert.equal(written, '');
  assert.equal(fs.readFileSync(f.summary, 'utf8'), 'Squeal export: all 2 browser specs are in the shared results.\n');
});

test('an unreadable export warns and still passes, so the publish runs', (t) => {
  const f = fixture({ specs: ['a.e2e.ts'], exported: [] });
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  fs.writeFileSync(f.resultsPath, 'not gzip');
  const { code, written } = run(f, {});
  assert.equal(code, 0);
  assert.match(written, /^::warning title=Squeal browser coverage unknown::/);
});

test('a missing results argument is a usage error', () => {
  assert.equal(main([], {}, { write() {} }), 2);
});
