'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { compareShadow, discoveredFiles, renderSummary, testChangedFiles, main } = require('./squeal-select-shadow.cjs');

const root = '/repo';
const plan = (projects, extra = {}) => ({ format: 'squeal-select/1', full: false, reasons: [],
  exports: [{ commit: 'a'.repeat(40), squealVersion: '0.1.788', distance: 2 }], projects, ...extra });
const project = (name, selected, kept, extra = {}) => ({ project: name, runner: 'vitest', full: false,
  selected: selected.map((file) => ({ path: file, reason: 'closure', estimatedMs: 1500 })), kept, ...extra });
const vitest = (rows) => rows.map(([projectName, file]) => ({ projectName, file: path.join(root, file) }));
const discovered = (rows, nodeTest = new Map()) => discoveredFiles(vitest(rows), nodeTest, root);
const changed = (files) => ({ mode: 'changed', reason: 'Vitest import graph plus declared readers',
  args: ['test', '--', ...files, '--passWithNoTests=true'] });

const SERVER = [['server', 'packages/cezar/src/a.test.ts'], ['server', 'packages/cezar/src/b.test.ts']];

test('a file test-changed selects and the plan does not is listed for examination', () => {
  const result = compareShadow({
    plan: plan([project('server', ['packages/cezar/src/a.test.ts'], ['packages/cezar/src/b.test.ts'])]),
    testChanged: changed(['packages/cezar/src/b.test.ts']), discovered: discovered(SERVER),
  });
  assert.deepEqual(result.unit.onlyTestChanged, ['packages/cezar/src/b.test.ts']);
  assert.deepEqual(result.unit.onlyPlan, ['packages/cezar/src/a.test.ts']);
  assert.equal(result.unit.emptyPlan, false);
  assert.deepEqual(result.discovery, { unknown: [], vanished: [], newProjects: [] });
  const summary = renderSummary(result);
  assert.match(summary, /test-changed runs, the plan does not select \(1\): examine each\n- `packages\/cezar\/src\/b\.test\.ts`/);
  assert.match(summary, /\| server \| vitest \| selective \| 1 \| 1 \| 2 \| 2 \|/);
});

test('a full test-changed runs every discovered unit file; a skip runs none', () => {
  const found = discovered([...SERVER, ['e2e', 'packages/web/e2e/x.e2e.ts']]);
  assert.deepEqual([...testChangedFiles({ mode: 'full' }, found)], SERVER.map(([, file]) => file));
  assert.deepEqual([...testChangedFiles({ mode: 'skip' }, found)], []);
  const result = compareShadow({ plan: plan([project('server', [], SERVER.map(([, file]) => file)), project('e2e', [], ['packages/web/e2e/x.e2e.ts'])]),
    testChanged: { mode: 'full', reason: 'Unmapped input' }, discovered: found });
  assert.equal(result.unit.emptyPlan, true);
  const summary = renderSummary(result);
  assert.match(summary, /test-changed runs every unit file; the plan does not select 2/);
  assert.match(summary, /The plan selects no unit file where test-changed selects some/);
});

test('new files, vanished files and new projects are named against the runners\' discovery', () => {
  const nodeTest = new Map([['root:test:unit', ['scripts/new.test.mjs']]]);
  const result = compareShadow({
    plan: plan([project('server', ['packages/cezar/src/a.test.ts'], ['packages/cezar/src/gone.test.ts'])]),
    testChanged: { mode: 'skip', reason: 'Documentation-only changes' }, discovered: discovered(SERVER, nodeTest),
  });
  assert.deepEqual(result.discovery, {
    unknown: ['root:test:unit: scripts/new.test.mjs', 'server: packages/cezar/src/b.test.ts'],
    vanished: ['server: packages/cezar/src/gone.test.ts'],
    newProjects: ['root:test:unit'],
  });
  assert.match(renderSummary(result), /Discovered files the plan neither selects nor keeps \(2\): examine each/);
});

test('a full plan reports its reason; a full project lists its files as selected', () => {
  const result = compareShadow({
    plan: plan([project('server', SERVER.map(([, file]) => file), [], { full: true, reasons: ['global-trigger: pnpm-lock.yaml'] })],
      { full: true, reasons: ['global-trigger: pnpm-lock.yaml'] }),
    testChanged: changed(['packages/cezar/src/a.test.ts']), discovered: discovered(SERVER),
  });
  assert.equal(result.unit.plan, 2);
  assert.deepEqual(result.unit.onlyTestChanged, []);
  assert.match(renderSummary(result), /Plan: \*\*full\*\* \(global-trigger: pnpm-lock\.yaml\)/);
});

test('a fallback plan (full, no project list) counts the discovered files as one full run', () => {
  const found = discovered([...SERVER, ['e2e', 'packages/web/e2e/x.e2e.ts']]);
  const result = compareShadow({
    plan: { format: 'squeal-select/1', full: true, reasons: ['squeal-crashed'], exports: [], projects: [] },
    testChanged: changed(['packages/cezar/src/a.test.ts']), discovered: found,
  });
  assert.equal(result.plan.fallback, true);
  assert.deepEqual([result.unit.plan, result.unit.both, result.unit.emptyPlan], [2, 1, false]);
  assert.deepEqual(result.unit.onlyTestChanged, []);
  assert.deepEqual(result.discovery, { unknown: [], vanished: [], newProjects: [] });
  const summary = renderSummary(result);
  assert.match(summary, /Plan: \*\*full run\*\* \(squeal-crashed\): Squeal made no plan/);
  assert.match(summary, /\| server \| unknown \| full: squeal-crashed \| 2 \| 0 \| 2 \| n\/a \|/);
  assert.doesNotMatch(summary, /selects no unit file|neither selects nor keeps/);
});

test('one full project runs all its discovered files; the other projects keep their selective selection', () => {
  const WEB = [['web', 'packages/web/src/c.test.ts'], ['web', 'packages/web/src/d.test.ts'], ['web', 'packages/web/src/e.test.ts']];
  const result = compareShadow({
    plan: plan([project('server', ['packages/cezar/src/a.test.ts'], [], { full: true, reasons: ['missing-test-patterns'] }),
      project('web', ['packages/web/src/c.test.ts'], ['packages/web/src/d.test.ts'])], { full: true, reasons: [] }),
    testChanged: changed(['packages/cezar/src/b.test.ts']), discovered: discovered([...SERVER, ...WEB]),
  });
  assert.equal(result.plan.fallback, false);
  assert.deepEqual(result.projects.map((p) => [p.project, p.full, p.selected, p.kept]), [['server', true, 2, 0], ['web', false, 1, 1]]);
  assert.deepEqual(result.unit.onlyTestChanged, []);
  assert.deepEqual(result.unit.onlyPlan, ['packages/cezar/src/a.test.ts', 'packages/web/src/c.test.ts']);
  assert.deepEqual(result.discovery.unknown, ['web: packages/web/src/e.test.ts']);
});

test('the command writes the comparison and never fails on a missing input', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squeal-shadow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = [];
  t.mock.method(process.stdout, 'write', (text) => output.push(text));
  assert.equal(main([path.join(dir, 'plan.json'), path.join(dir, 'tc.json'), path.join(dir, 'list.json'), path.join(dir, 'out.json')]), 0);
  assert.match(output.join(''), /No comparison: .*plan\.json/);
  assert.equal(fs.existsSync(path.join(dir, 'out.json')), false);
  t.mock.method(console, 'error', () => {});
  assert.equal(main([]), 2);
});
