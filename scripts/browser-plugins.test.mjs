import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { declarations, resolvePlugins, selection, verifyPlugins } from '../.ai/scripts/browser-plugins.mjs';

import { browserInputs, currentRules } from './browser-inputs.mjs';
import { buildScreens, installSets, selectedFeatures } from '../.ai/scripts/browser-plugins-build.mjs';
import * as screens from '../packages/cezar/scripts/build-plugin-screens.mjs';

const specs = readdirSync('packages/web/e2e').filter(f => f.endsWith('.e2e.ts')).sort();
test('every browser spec declares one installation including direct plugin imports', () => {
  assert.deepEqual(Object.keys(declarations).sort(), specs);
  for (const spec of specs) {
    const plugins = resolvePlugins(spec);
    if (!plugins) continue;
    const source = readFileSync(`packages/web/e2e/${spec}`, 'utf8');
    for (const [, id] of source.matchAll(/cezar\/src\/features\/([\w-]+)\//g)) {
      assert.ok(plugins.includes(id), `${spec} imports undeclared ${id}`);
    }
    assert.doesNotMatch(source, /readTestEnv|servedRoot\(|openGitHub\(|\.ai\/qa\/build\//, spec);
  }
});

test('core, dependent, mixed and uncertain selections use distinct installations', () => {
  assert.deepEqual(resolvePlugins('reports-webhooks-absent.e2e.ts'), []);
  assert.deepEqual(resolvePlugins('task-handoff.e2e.ts'), ['webhooks']);
  assert.deepEqual(resolvePlugins('automations-github.e2e.ts'), ['automations', 'github']);
  assert.deepEqual(resolvePlugins('task-status-groups.e2e.ts'), ['automations', 'hosts']);
  assert.equal(selection(['unknown.e2e.ts']), 'default');
  assert.equal(selection([]), 'default');
  assert.equal(selection(['smoke.e2e.ts', 'reports.e2e.ts']), 'default');
  assert.equal(selection(['reports.e2e.ts', 'task-handoff.e2e.ts']), 'reports,webhooks');
});

test('isolated health rejects undeclared, missing and failed plugins', () => {
  const loaded = [{ name: 'reports', source: 'bundled' }];
  verifyPlugins(['reports'], { loaded, failed: [] }, []);
  assert.throws(() => verifyPlugins([], { loaded, failed: [] }, []));
  assert.throws(() => verifyPlugins(['reports'], { loaded: [], failed: [] }, []));
  assert.throws(() => verifyPlugins(['reports'], { loaded, failed: [{}] }, []));
  assert.throws(() => verifyPlugins(['reports'], { loaded: [{ name: 'reports', source: 'host' }], failed: [] }, []));
});

test('Squeal inputs match the resolved installations; regenerate with node scripts/browser-inputs.mjs', () => {
  const { inputs } = JSON.parse(readFileSync('squeal.config.json', 'utf8'));
  assert.deepEqual(currentRules(inputs), browserInputs());
  const shared = inputs['packages/web/e2e/*.e2e.ts'];
  for (const path of ['packages/cezar/src/**', '!packages/cezar/src/features/**', 'packages/web/src/**',
    'packages/contract/src/**', 'packages/web/e2e/**/*.{ts,mts,mjs}', '.ai/scripts/browser-plugins*.mjs']) {
    assert.ok(shared.includes(path), path);
  }
  const features = [...readdirSync('packages/cezar/src/features'), ...readdirSync('plugins')];
  for (const spec of specs) for (const id of resolvePlugins(spec) ?? []) assert.ok(features.includes(id), id);
});

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'browser-plugins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a broken unrelated screen fails the default build but not an isolated one', async t => {
  const features = scratch(t);
  mkdirSync(join(features, 'reports/screen-src'), { recursive: true });
  mkdirSync(join(features, 'webhooks/screen-src'), { recursive: true });
  writeFileSync(join(features, 'reports/screen-src/index.ts'), 'export const ok = true;');
  writeFileSync(join(features, 'webhooks/screen-src/index.ts'), 'invalid syntax');
  const build = (out, key) => buildScreens(out, selectedFeatures(key, features), screens, features);
  const out = scratch(t);
  await build(out, 'reports');
  assert.ok(existsSync(join(out, 'dist/features/reports/screen.mjs')));
  assert.ok(!existsSync(join(out, 'dist/features/webhooks')));
  await assert.rejects(build(scratch(t), 'default'), /Build failed/);
  assert.throws(() => selectedFeatures('missing', features), /Unknown/);
});

test('private servers cannot discover a sibling set or reuse leftover feature output', t => {
  const out = scratch(t);
  for (const id of ['reports', 'webhooks']) {
    mkdirSync(join(out, 'dist/features', id), { recursive: true });
    writeFileSync(join(out, 'dist/features', id, 'index.js'), '');
  }
  writeFileSync(join(out, 'dist/index.js'), '');
  assert.throws(() => installSets(out, 'reports', ['reports']), /emitted/);
  installSets(out, 'reports,webhooks', ['reports', 'webhooks']);
  assert.deepEqual(readdirSync(join(out, 'sets/reports/dist/features')), ['reports']);
  assert.deepEqual(readdirSync(join(out, 'sets/webhooks/dist/features')), ['webhooks']);
  assert.deepEqual(readdirSync(join(out, 'sets/core/dist')), ['index.js']);
  assert.ok(!existsSync(join(out, 'dist/features')));
});
