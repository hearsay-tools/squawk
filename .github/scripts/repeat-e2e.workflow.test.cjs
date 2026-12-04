const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('yaml');

const { LIMITS, plan, main } = require('./repeat-e2e-inputs.cjs');

const root = path.resolve(__dirname, '../..');
const e2eDir = path.join(root, 'packages/web/e2e');
const source = fs.readFileSync(path.join(root, '.github/workflows/repeat-e2e.yml'), 'utf8');
const workflow = yaml.parse(source);
const repeat = workflow.jobs.repeat;
const loop = repeat.steps.find(step => step.id === 'repeat');

test('dispatch only, read-only, inputs reach scripts only through env', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['spec', 'count', 'slots', 'preceding']);
  assert.equal(workflow.on.workflow_dispatch.inputs.spec.required, true);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job['runs-on'], 'ubuntu-latest');
    for (const step of job.steps) {
      assert.doesNotMatch(step.run ?? '', /\$\{\{/, `step "${step.name}" interpolates an expression into its script`);
      if (step.uses?.startsWith('actions/checkout')) assert.equal(step.with['persist-credentials'], false);
    }
  }
  assert.doesNotMatch(source, /secrets\.|id-token|pull_request/);
  assert.equal(repeat.needs, 'plan');
  assert.equal(repeat.strategy['fail-fast'], false);
  assert.equal(repeat.strategy.matrix.slot, '${{ fromJSON(needs.plan.outputs.slots) }}');
  assert.equal(repeat.env.COCKPIT_E2E_ORDER, '${{ needs.plan.outputs.order }}');
  const upload = repeat.steps.at(-1);
  assert.match(upload.uses, /^actions\/upload-artifact@/);
  assert.equal(upload.if, 'always()');
  assert.equal(upload.with.path, 'repeat-results/');
});

test('the input check accepts bounded inputs and names exact spec filters in order', () => {
  const result = plan({ SPEC: 'home-recovery.e2e.ts', COUNT: '3', SLOTS: '2', PRECEDING: 'smoke.e2e.ts, composer.e2e.ts' }, e2eDir);
  assert.deepEqual(result, {
    count: 3,
    slots: [1, 2],
    files: 'smoke.e2e.ts composer.e2e.ts home-recovery.e2e.ts --exclude phone-composer.e2e.ts',
    order: 'smoke.e2e.ts,composer.e2e.ts,home-recovery.e2e.ts',
  });
  assert.equal(plan({ SPEC: 'smoke.e2e.ts', COUNT: '30', SLOTS: '20' }, e2eDir).slots.length, LIMITS.slots.max);
});

// hearsay-tools/squawk#4782: `e2e/<name>` selected no spec, so every run failed with "No test files found".
for (const [spec, preceding] of [
  ['task-header-phone.e2e.ts', ''],
  ['activity.e2e.ts', ''],
  ['home-recovery.e2e.ts', 'smoke.e2e.ts composer.e2e.ts'],
]) {
  test(`Vitest selects exactly the planned specs for ${spec}`, async () => {
    const { createVitest, parseCLI } = await import('vitest/node');
    const { files, order } = plan({ SPEC: spec, COUNT: '1', SLOTS: '1', PRECEDING: preceding }, e2eDir);
    // The command .ai/scripts/e2e.sh runs for `npm run test:e2e -- $FILES`.
    const { filter, options } = parseCLI(['vitest', 'run', '--config', path.join(e2eDir, 'vitest.config.ts'), ...files.split(' ')]);
    const vitest = await createVitest('test', { ...options, watch: false });
    try {
      const specs = await vitest.globTestSpecifications(filter);
      assert.deepEqual(specs.map(s => path.relative(e2eDir, s.moduleId)).sort(), order.split(',').sort());
    } finally {
      await vitest.close();
    }
  });
}

for (const [name, env, message] of [
  ['an unknown spec', { SPEC: 'nope.e2e.ts', COUNT: '1', SLOTS: '1' }, /does not exist/],
  ['a path instead of a name', { SPEC: '../e2e/smoke.e2e.ts', COUNT: '1', SLOTS: '1' }, /not a spec file name/],
  ['shell text', { SPEC: 'smoke.e2e.ts;id', COUNT: '1', SLOTS: '1' }, /not a spec file name/],
  ['count above the bound', { SPEC: 'smoke.e2e.ts', COUNT: '31', SLOTS: '1' }, /count must be a whole number from 1 to 30/],
  ['count zero', { SPEC: 'smoke.e2e.ts', COUNT: '0', SLOTS: '1' }, /count/],
  ['slots above the bound', { SPEC: 'smoke.e2e.ts', COUNT: '1', SLOTS: '21' }, /slots must be a whole number from 1 to 20/],
  ['a fractional slot count', { SPEC: 'smoke.e2e.ts', COUNT: '1', SLOTS: '1.5' }, /slots/],
  ['too many preceding specs', { SPEC: 'smoke.e2e.ts', COUNT: '1', SLOTS: '1', PRECEDING: Array(9).fill('composer.e2e.ts').join(' ') }, /at most 8/],
  ['the spec among the preceding', { SPEC: 'smoke.e2e.ts', COUNT: '1', SLOTS: '1', PRECEDING: 'smoke.e2e.ts' }, /must not repeat/],
]) {
  test(`the input check refuses ${name}`, () => {
    assert.throws(() => plan(env, e2eDir), message);
    let err = '';
    assert.equal(main(env, { write() {} }, { write: text => { err += text; } }), 1);
    assert.match(err, /^::error::repeat-e2e: /);
  });
}

test('the loop keeps going after a failed run, keeps each run\'s bundles and fails the job', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repeat-e2e-workflow-'));
  try {
    fs.mkdirSync(path.join(dir, '.github/scripts'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'require-e2e-passed.cjs'), path.join(dir, '.github/scripts/require-e2e-passed.cjs'));
    // A stand-in npm: run 2 fails and writes a bundle; runs 1 and 3 pass.
    fs.writeFileSync(path.join(dir, 'npm'), [
      '#!/bin/sh',
      'n=$(( $(cat count 2>/dev/null || echo 0) + 1 )); echo $n > count',
      'printf "%s\\n" "$*" >> args.txt',
      'if [ $n -eq 2 ]; then mkdir -p .ai/qa/failures/spec/test-1; echo bundle > .ai/qa/failures/spec/test-1/probe.json; echo TEST_E2E_STATUS=failed; exit 1; fi',
      'echo TEST_E2E_STATUS=passed',
    ].join('\n'), { mode: 0o755 });
    const summary = path.join(dir, 'summary.md');
    const result = spawnSync('bash', ['-e', '-c', loop.run], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, COUNT: '3', SLOT: '4', FILES: 'e2e/a.e2e.ts e2e/b.e2e.ts', GITHUB_STEP_SUMMARY: summary },
      timeout: 10_000, // bound: three stand-in runs take milliseconds.
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(fs.readFileSync(path.join(dir, 'count'), 'utf8').trim(), '3');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'args.txt'), 'utf8').trim().split('\n'),
      Array(3).fill('run test:e2e -- e2e/a.e2e.ts e2e/b.e2e.ts'));
    assert.equal(fs.readFileSync(path.join(dir, 'repeat-results/run-2/spec/test-1/probe.json'), 'utf8').trim(), 'bundle');
    for (const run of [1, 2, 3]) assert.ok(fs.existsSync(path.join(dir, `repeat-results/run-${run}.log`)));
    assert.ok(!fs.existsSync(path.join(dir, 'repeat-results/run-1')));
    assert.match(result.stdout, /::error::Slot 4, run 2\/3 failed/);
    assert.equal(fs.readFileSync(summary, 'utf8').trim(), 'Slot 4: 1 of 3 runs failed (e2e/a.e2e.ts e2e/b.e2e.ts)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
