'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const yaml = require('yaml');
const ci = yaml.parse(fs.readFileSync(path.join(__dirname, '../workflows/ci.yml'), 'utf8'));
const job = ci.jobs['cockpit-browser'];
const diagnostic = job.steps.find(step => step.name === 'Report browser failures missed by narrower inputs');

const features = 'packages/cezar/src/features';
const spec = name => `packages/web/e2e/${name}.e2e.ts`;
const inputs = {
  [spec('*')]: ['packages/cezar/src/**', `!${features}/**`, 'packages/web/e2e/**/*.{ts,mjs}', `!${spec('*')}`],
  [spec('{hooks,integration}')]: [`${features}/webhooks/**`],
  [spec('other')]: [`${features}/other/**`],
  [spec('default')]: [`${features}/**`],
};
const failed = ['core', 'hooks', 'integration', 'other', 'default'].map(spec);

test('PR diagnostic follows the full shard and does not change its result', () => {
  assert.equal(job.strategy['fail-fast'], false);
  const shard = job.steps.find(step => step.id === 'e2e_plain');
  assert.match(shard.run, /npm run test:e2e -- --allow-skip --shard=\$\{\{ matrix.shard \}\}\/8 2>&1/);
  assert.ok(!shard['continue-on-error']);
  assert.ok(job.steps.indexOf(diagnostic) > job.steps.indexOf(shard));
  assert.equal(diagnostic.if, "!cancelled() && github.event_name == 'pull_request' && steps.e2e_plain.outcome == 'failure'");
  assert.equal(diagnostic.env.PR_BASE, '${{ github.event.pull_request.base.sha }}');
  assert.equal(diagnostic['continue-on-error'], true);
});

test('the PR step warns only for failed specs omitted by the generated inputs', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-selection-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd });
  git('init', '-q');
  const before = `${features}/webhooks/old name.ts`;
  const after = `${features}/other/new name.ts`;
  for (const file of [before, after]) fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, before), 'content');
  git('add', before);
  git('commit', '-qm', 'before');
  git('mv', before, after);
  git('commit', '-qm', 'after');
  fs.mkdirSync(path.join(cwd, '.github/scripts'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'vitest-rerun-reset.cjs'), path.join(cwd, '.github/scripts/vitest-rerun-reset.cjs'));
  fs.writeFileSync(path.join(cwd, 'squeal.config.json'), JSON.stringify({ inputs }));
  const cache = path.join(cwd, 'packages/web/e2e/node_modules/.vite/vitest/hash');
  fs.mkdirSync(cache, { recursive: true });
  function warnings(base) {
    const results = failed.map(file => [`e2e:${path.basename(file)}`, { failed: true }]);
    results.push(['e2e:passed.e2e.ts', { failed: false }]);
    fs.writeFileSync(path.join(cache, 'results.json'), JSON.stringify({ results }));
    const output = execFileSync('bash', ['-e', '-c', diagnostic.run], {
      cwd, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: cwd, PR_BASE: base },
    });
    return output.split('\n').filter(line => line.startsWith('::warning')).map(line => line.split(' ').at(-1));
  }
  // The rename touches both plugin sets, but not core.
  assert.deepEqual(warnings('HEAD^'), [spec('core')]);
  fs.appendFileSync(path.join(cwd, after), 'edit');
  git('commit', '-qam', 'other plugin only');
  assert.deepEqual(warnings('HEAD^'), [spec('core'), spec('hooks'), spec('integration')]);
  fs.writeFileSync(path.join(cwd, spec('hooks')), 'test');
  git('add', spec('hooks'));
  git('commit', '-qm', 'spec');
  assert.deepEqual(warnings('HEAD~2'), [spec('core'), spec('integration')]);
  fs.writeFileSync(path.join(cwd, 'packages/web/e2e/setup.ts'), 'setup');
  git('add', 'packages/web/e2e/setup.ts');
  git('commit', '-qm', 'shared');
  assert.deepEqual(warnings('HEAD~3'), []);
});
