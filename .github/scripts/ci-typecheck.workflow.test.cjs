'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const { spawnSync } = require('node:child_process');
const yaml = require('yaml');

const ci = yaml.parse(fs.readFileSync(path.join(__dirname, '../workflows/ci.yml'), 'utf8'));
const leaf = ci.jobs.typecheck;
const gate = ci.jobs.verify.steps.find(step => step.name === 'Require every verification job');
const evaluate = (expression, context) => runInNewContext(expression.slice(3, -2)
  .replace(/needs\.([\w]+-[\w-]+)/g, "needs['$1']"), context);

test('typecheck runs on GitHub-hosted Ubuntu for every event', () => {
  assert.equal(leaf['runs-on'], 'ubuntu-24.04');
  for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
    for (const verified of ['true', 'false', '']) for (const cancelled of [true, false]) {
      assert.equal(evaluate(leaf.if, { cancelled: () => cancelled,
        needs: { 'queue-proof': { result, outputs: { verified } } } }),
      !cancelled && !(result === 'success' && verified === 'true'));
    }
  }
  assert.equal(leaf.needs, 'queue-proof');
  assert.notEqual(leaf.if, ci.jobs['build-and-package'].if, 'typecheck does not share the heavy-job condition');
  assert.deepEqual(leaf.permissions, { contents: 'read', 'pull-requests': 'read' });
});

test('no workflow job uses a Blacksmith runner', () => {
  const workflowsDir = path.join(__dirname, '../workflows');
  for (const file of fs.readdirSync(workflowsDir).filter(name => /\.ya?ml$/.test(name))) {
    const parsed = yaml.parse(fs.readFileSync(path.join(workflowsDir, file), 'utf8'));
    for (const [id, job] of Object.entries(parsed.jobs ?? {})) {
      assert.doesNotMatch(JSON.stringify(job['runs-on'] ?? ''), /blacksmith/i, `${file} job ${id}`);
    }
  }
});

test('typecheck keeps minimum Node, its bounded download retry and an independent full check', () => {
  const build = ci.jobs['build-and-package'];
  const setups = job => job.steps.filter(step => step.uses?.startsWith('actions/setup-node@') || step.uses === './.github/actions/node-dist');
  assert.equal(setups(leaf).length, 5, 'the node-dist download, setup-node and its retry, and the fallback and its retry for a merge ref without node-dist');
  assert.deepEqual(setups(leaf), setups(build));
  assert.equal(leaf['timeout-minutes'], build['timeout-minutes']);
  const install = build.steps.find(step => step.name === 'Install pnpm dependencies');
  assert.deepEqual(leaf.steps.filter(step => step.run && ['Install dependencies', 'Install pnpm dependencies', 'Typecheck'].includes(step.name)), [
    { name: 'Install dependencies', if: "hashFiles('pnpm-lock.yaml') == ''", run: 'npm ci' },
    { name: 'Install pnpm dependencies', if: "hashFiles('pnpm-lock.yaml') != ''", 'timeout-minutes': 10, run: install.run },
    { name: 'Typecheck', run: 'npm run typecheck' },
  ]);
  assert.match(install.run, /\bpnpm install --frozen-lockfile\b/);
  assert.ok(ci.jobs['unit-tests'].steps.some(step => step.run === 'npm run test:unit:${{ matrix.suite }}'));
  assert.deepEqual(ci.jobs['unit-tests'].needs, build.needs);
  assert.deepEqual(build.needs, ['queue-proof', 'pr-test-input'], 'heavy build starts beside typecheck, preflight and review');
});

test('required typecheck cannot fail or skip behind docs, infra or release-bump exemptions', () => {
  assert.ok(ci.jobs.verify.needs.includes('typecheck'));
  assert.equal(gate.env.TYPECHECK_RESULT, '${{ needs.typecheck.result }}');
  for (const CHANGE_SURFACE of ['full-matrix', 'docs-only', 'infra-only']) {
    for (const BUMP_PR of ['false', 'true']) for (const TYPECHECK_RESULT of ['success', 'failure', 'cancelled', 'skipped', '']) {
      const result = spawnSync('bash', ['-eu', '-c', gate.run], { encoding: 'utf8', env: {
        PATH: process.env.PATH, BASH_ENV: '/dev/null', CANCELLED: 'false', PREFLIGHT_RESULT: 'success', QUEUE_ADMISSION_RESULT: 'success', EVENT_NAME: 'pull_request', CLASSIFY_RESULT: 'success', LABEL_GATES_RESULT: 'success', SURFACE_RESULT: 'success',
        COMPLEXITY_GATE_RESULT: 'success', CLONE_GATE_RESULT: 'success', UNIT_TESTS_RESULT: 'success', BUILD_AND_PACKAGE_RESULT: 'success', PLUGIN_CHECK_RESULT: 'success',
        VITEST_RESULT: 'success', COCKPIT_BROWSER_RESULT: 'success', CHANGE_SURFACE, BUMP_PR, TYPECHECK_RESULT,
        PROOF_RESULT: 'success', PROOF_VERIFIED: 'false',
      } });
      assert.equal(result.status === 0, TYPECHECK_RESULT === 'success', `${CHANGE_SURFACE}/${BUMP_PR}/${TYPECHECK_RESULT}: ${result.stderr}`);
    }
  }
});
