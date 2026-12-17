const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflowPath = path.join(__dirname, '..', 'workflows', 'release.yml');

const parsed = async () => (await import('yaml')).parse(fs.readFileSync(workflowPath, 'utf8'));

test('one candidate commit goes plan, suite, build, stage, candidate tests, then promotion', async () => {
  const { jobs } = await parsed();
  assert.equal(jobs.suite.uses, './.github/workflows/full-suite.yml');
  assert.equal(jobs.suite.if, "needs.plan.outputs.needs_suite == 'true'");
  assert.deepEqual(jobs.build.needs, ['plan', 'suite']);
  assert.match(jobs.build.if, /needs\.suite\.result == 'success' \|\| needs\.suite\.result == 'skipped'/);
  assert.deepEqual(jobs.stage.needs, ['plan', 'build']);
  assert.match(jobs.stage.if, /needs\.build\.result == 'success'/);
  assert.equal(jobs.candidate.uses, './.github/workflows/release-candidate-tests.yml');
  assert.deepEqual(jobs.candidate.needs, ['plan', 'stage']);
  assert.equal(jobs.candidate.with.version, '${{ needs.plan.outputs.candidate }}');
  assert.equal(jobs.candidate.with.ref, '${{ needs.plan.outputs.source_sha }}');
  assert.equal(jobs.candidate.with.previous, '${{ needs.plan.outputs.upgrade_from }}', 'a maintenance candidate upgrades from its own line');
  // No stable version is published before the tests of its published candidate pass.
  assert.deepEqual(jobs.release.needs, ['plan', 'build', 'candidate']);
  assert.match(jobs.release.if, /needs\.candidate\.result == 'success'/);
  for (const name of ['build', 'stage', 'release', 'finalize']) {
    const checkout = jobs[name].steps.find(step => step.name === 'Check out the candidate commit');
    assert.equal(checkout.with.ref, '${{ needs.plan.outputs.source_sha }}', `${name} checks out the candidate commit`);
    assert.equal(checkout.with.path, 'source');
  }
});

const runs = step => [step.run, step.with?.script].filter(Boolean).join('\n');
const INSTALL_OR_BUILD = /\b(?:pnpm|npm\s+(?:install|i|ci|run|exec|rebuild)|npx|yarn|release-smoke)\b/;

test('no job that holds the OIDC token installs dependencies or builds', async () => {
  const { jobs } = await parsed();
  const holders = Object.entries(jobs).filter(([, job]) => job.permissions?.['id-token'] === 'write');
  assert.deepEqual(holders.map(([name]) => name).sort(), ['release', 'stage']);
  for (const [name, job] of holders) {
    for (const step of job.steps) {
      assert.doesNotMatch(runs(step), INSTALL_OR_BUILD, `${name}: ${step.name}`);
      assert.ok(!String(step.uses).startsWith('pnpm/action-setup@'), `${name}: ${step.name}`);
      assert.equal(step.with?.cache, undefined, `${name}: ${step.name} restores no dependency cache`);
    }
  }
  // The build job installs and builds both commits, with read-only permissions.
  assert.deepEqual(jobs.build.permissions, { contents: 'read' });
  assert.equal(jobs.build.environment, undefined);
  const candidate = jobs.build.steps.find(step => step.name === 'Build the candidate');
  assert.equal(candidate['working-directory'], 'source');
  assert.match(candidate.run, /pnpm install --frozen-lockfile\s+npm run build/);
  const pack = jobs.build.steps.find(step => step.id === 'pack');
  assert.equal(pack.run, 'node .github/scripts/release-build.cjs pack');
  assert.equal(pack.env.SOURCE_SHA, '${{ needs.plan.outputs.source_sha }}');
  assert.equal(jobs.build.outputs.digest, '${{ steps.pack.outputs.digest }}');
  const upload = jobs.build.steps.at(-1);
  assert.match(upload.uses, /^actions\/upload-artifact@[a-f0-9]{40}/);
  assert.equal(upload.with.path, pack.env.BUILD_DIR);
});

test('each publishing job verifies the build artifact before the release script', async () => {
  const { jobs } = await parsed();
  const pack = jobs.build.steps.find(step => step.id === 'pack');
  // The artifact is package data; the tooling the token-holding jobs run comes from their
  // own checkout of the dispatch commit (release-build.test.cjs checks release.mjs imports).
  assert.equal(pack.env.DISPATCH_SHA, undefined);
  assert.ok(!jobs.finalize.steps.some(step => /download-artifact/.test(String(step.uses))), 'finalize stamps with source tooling, not the artifact');
  for (const name of ['stage', 'release']) {
    const steps = jobs[name].steps;
    assert.ok(jobs[name].needs.includes('build'), name);
    const names = steps.map(step => step.name);
    const download = steps.find(step => step.name === 'Download the release build');
    const check = steps.find(step => step.name === 'Check the release build');
    assert.match(download.uses, /^actions\/download-artifact@[a-f0-9]{40}/);
    assert.equal(download.with.name, jobs.build.steps.at(-1).with.name);
    assert.equal(download.with.path, pack.env.BUILD_DIR);
    assert.equal(names.indexOf('Check the release build'), names.indexOf('Download the release build') + 1, name);
    assert.equal(check.run, 'node .github/scripts/release-build.cjs verify');
    assert.equal(check.env.BUILD_DIGEST, '${{ needs.build.outputs.digest }}', `${name} checks the digest the build job passed`);
    assert.equal(check.env.SOURCE_SHA, '${{ needs.plan.outputs.source_sha }}');
    assert.equal(check.env.BUILD_DIR, pack.env.BUILD_DIR);
    assert.equal(check.if, download.if, `${name} downloads and checks together`);
    const script = names.findIndex((_, index) => /scripts\/release\.mjs/.test(steps[index].run ?? ''));
    assert.ok(names.indexOf('Check the release build') < script, `${name} checks the build before the release script`);
  }
});

test('the candidate stages under its own tag and the promotion publishes the same commit under the stable tag', async () => {
  const { jobs } = await parsed();
  const stage = jobs.stage.steps.find(step => step.id === 'release');
  const stageSteps = jobs.stage.steps.map(step => step.name);
  assert.equal(stageSteps.indexOf('Check the candidate tag'), stageSteps.indexOf('Publish the release candidate') - 1, 'the candidate tag is checked right before staging');
  assert.equal(stage.env.RELEASE_VERSION, '${{ needs.plan.outputs.candidate }}');
  assert.equal(stage.env.RELEASE_DIST_TAG, '${{ needs.plan.outputs.candidate_tag }}');
  const promote = jobs.release.steps.find(step => step.id === 'release');
  assert.equal(promote.name, 'Publish release');
  assert.equal(promote.env.RELEASE_VERSION, '${{ needs.plan.outputs.version }}');
  assert.equal(promote.env.RELEASE_DIST_TAG, '${{ needs.plan.outputs.stable_tag }}');
  for (const step of [stage, promote]) assert.equal(step.env.HSQ_RELEASE_ROOT, '${{ github.workspace }}/source');
  const steps = jobs.release.steps.map(step => step.name);
  assert.equal(steps.indexOf('Check the gates again'), steps.indexOf('Publish release') - 1, 'the gates are checked again right before promotion');
  const gate = jobs.release.steps.find(step => step.name === 'Check the gates again');
  assert.equal(gate.env.VERSION, '${{ needs.plan.outputs.version }}');
  assert.equal(gate.env.STABLE_TAG, '${{ needs.plan.outputs.stable_tag }}');
  assert.deepEqual(jobs.verify.needs, ['plan', 'release']);
  assert.match(jobs.verify.if, /needs\.release\.result == 'success' && needs\.release\.outputs\.published == 'true'/);
  assert.deepEqual(jobs.verify.permissions, { contents: 'read' });
  const smoke = jobs.verify.steps.find(step => step.name === 'Install the scoped package and boot');
  assert.equal(smoke.env.PACKAGE, '${{ needs.release.outputs.root_name }}');
  assert.equal(jobs.release.outputs.root_name, '${{ steps.release.outputs.rootName }}');
  for (const name of ['Create GitHub Release', 'Open version-bump PR (patch/minor/major only)']) {
    const step = jobs.finalize.steps.find(entry => entry.name === name);
    assert.match(step.env.SOURCE_SHA, /needs\.plan\.outputs\.(source_sha|bump_sha)/, `${name} names the candidate, not the dispatch commit`);
  }
});

test('a failed candidate or promoted install files the release blocker', async () => {
  const { jobs } = await parsed();
  assert.deepEqual(jobs.blocker.needs, ['plan', 'candidate', 'release', 'verify']);
  assert.match(jobs.blocker.if, /needs\.candidate\.result == 'failure'/);
  assert.match(jobs.blocker.if, /needs\.verify\.result == 'failure'/);
  assert.match(jobs.blocker.if, /needs\.release\.outputs\.dist_tags == 'failure'/, 'a published version whose dist-tag check failed files a blocker');
  assert.match(jobs.blocker.if, /needs\.release\.outputs\.publish == 'failure'/, 'a stable publish that stopped partway files a blocker');
  assert.equal(jobs.release.outputs.publish, '${{ steps.release.outcome }}');
  assert.match(jobs.blocker.steps.at(-1).with.script, /publishedSome/, 'only when some name already carries the version');
  // Every post-publication check gates finalization: the scoped package boot runs only after the
  // release job, and so its dist-tag check, passed, so its success covers both.
  for (const name of ['Create release PR token', 'Stamp the bump commit', 'Give the bump push its credential', 'Open version-bump PR (patch/minor/major only)', 'Create GitHub Release']) {
    assert.match(jobs.finalize.steps.find(step => step.name === name).if, /needs\.verify\.result == 'success'/, name);
  }
  assert.ok(jobs.finalize.needs.includes('verify'));
  const stamp = jobs.finalize.steps.find(step => step.name === 'Stamp the bump commit');
  assert.equal(stamp.env.HSQ_RELEASE_ROOT, '${{ github.workspace }}/${{ needs.plan.outputs.bump_dir }}', 'the bump commit carries the stamped manifests');
  assert.equal(stamp.env.RELEASE_VERSION, '${{ needs.plan.outputs.version }}');
  assert.match(stamp.run, /scripts\/release\.mjs .* --stamp-only$/);
  assert.equal(jobs.release.outputs.dist_tags, '${{ steps.dist_tags.outcome }}');
  assert.deepEqual(jobs.blocker.permissions, { contents: 'read', issues: 'write' });
  for (const name of Object.keys(jobs).filter(name => name !== 'blocker')) {
    assert.notEqual(jobs[name].permissions?.issues, 'write', `${name} must not write issues`);
  }
});

test('OIDC and the production environment stay on the publishing jobs only', async () => {
  const { jobs } = await parsed();
  for (const [name, job] of Object.entries(jobs)) {
    const publishes = name === 'stage' || name === 'release';
    assert.equal(job.environment === 'production', publishes, `${name} production environment`);
    assert.equal(job.permissions?.['id-token'] === 'write', publishes, `${name} OIDC token`);
  }
});

test('snapshots, nightlies, and dist-tag cleanup still pass NPM_TOKEN', () => {
  const workflows = path.join(__dirname, '..', 'workflows');
  for (const file of ['ci.yml', 'nightly.yml', 'npm-preview-cleanup.yml']) {
    const source = fs.readFileSync(path.join(workflows, file), 'utf8');
    assert.ok(
      source.includes('NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}'),
      `${file} must keep the token: OIDC cannot cover dist-tag rm, and one trusted publisher cannot cover three workflows`,
    );
  }
});

// Branch contents and published release metadata are exercised through the actual
// workflow steps in release-finalization.test.cjs.


test('release App setup is checked before publish and token only reaches PR creation', async () => {
  const { parse } = await import('yaml');
  const w = parse(fs.readFileSync(workflowPath, 'utf8'));
  const steps = w.jobs.release.steps;
  const check = steps.find(s => s.id === 'release_app_check');
  assert.ok(check, 'release mints the App token before publishing, to prove the App works');
  assert.ok(steps.indexOf(check) < steps.findIndex(s => s.name === 'Publish release'));
  const validate = steps.find(s => s.id === 'validate_release_app');
  assert.ok(validate && steps.indexOf(validate) < steps.indexOf(check));
  assert.match(validate.if, /needs.plan.outputs.record_bump == 'true'/);
  assert.ok(!JSON.stringify(steps).includes('outputs.token'), 'the release job uses no App token');
  const finalize = w.jobs.finalize.steps;
  for (const app of [check, finalize.find(s => s.id === 'release_app')]) {
    assert.match(app.uses, /^actions\/create-github-app-token@[a-f0-9]{40}$/);
    assert.equal(app.with['client-id'], '${{ vars.RELEASE_APP_CLIENT_ID }}');
    assert.equal(app.with['permission-pull-requests'], 'write');
    assert.equal(app.with.repositories, '${{ github.event.repository.name }}');
  }
  const consumers = finalize.filter(s => JSON.stringify(s).includes('steps.release_app.outputs.token'));
  assert.equal(consumers.length, 1);
  assert.equal(consumers[0].id, 'bump_pr');
  assert.match(consumers[0].with.script, /prGithub/);
  assert.match(consumers[0].with.script, /nativeCi: true/);
});

test('release App preflight rejects missing setup and mismatched identity before publishing', async () => {
  const { parse } = await import('yaml');
  const { spawnSync } = require('node:child_process');
  const steps = parse(fs.readFileSync(workflowPath, 'utf8')).jobs.release.steps;
  const validate = steps.find(s => s.id === 'validate_release_app');
  const valid = { RELEASE_APP_CLIENT_ID: 'Iv23ct5zcAQpntZQdSfo', RELEASE_APP_BOT_LOGIN: 'cezar-release[bot]', HAS_PRIVATE_KEY: 'true' };
  const run = (step, env) => spawnSync('bash', ['-e', '-c', step.run], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(run(validate, valid).status, 0);
  for (const change of [{RELEASE_APP_CLIENT_ID:''}, {RELEASE_APP_CLIENT_ID:'12345'}, {HAS_PRIVATE_KEY:'false'}, {RELEASE_APP_BOT_LOGIN:'human'}]) {
    const result = run(validate, { ...valid, ...change });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /docs\/publishing.md#release-app-setup/);
  }
  const identity = steps.find(s => s.name === 'Check release App identity');
  assert.ok(steps.indexOf(identity) < steps.findIndex(s => s.name === 'Publish release'));
  assert.equal(identity.env.APP_SLUG, '${{ steps.release_app_check.outputs.app-slug }}');
  assert.equal(run(identity, { APP_SLUG: 'cezar-release', EXPECTED_LOGIN: valid.RELEASE_APP_BOT_LOGIN }).status, 0);
  assert.equal(run(identity, { APP_SLUG: 'another', EXPECTED_LOGIN: valid.RELEASE_APP_BOT_LOGIN }).status, 1);
});

test('no build step holds a token; only the bump push gets one', async () => {
  const { jobs } = await parsed();
  for (const name of ['build', 'stage', 'release', 'verify', 'finalize']) {
    for (const step of jobs[name].steps.filter(entry => String(entry.uses).startsWith('actions/checkout@'))) {
      assert.equal(step.with['persist-credentials'], false, `${name}: ${step.name}`);
    }
  }
  const names = jobs.finalize.steps.map(step => step.name);
  const credential = names.indexOf('Give the bump push its credential');
  assert.equal(credential, names.indexOf('Open version-bump PR (patch/minor/major only)') - 1);
  assert.ok(credential > names.indexOf('Stamp the bump commit'));
  const step = jobs.finalize.steps[credential];
  assert.equal(step['working-directory'], '${{ needs.plan.outputs.bump_dir }}');
  assert.match(step.run, /core\.hooksPath \/dev\/null/);
});

test('the promotion checks each stable dist-tag and the candidate tests install only the service', async () => {
  const { jobs } = await parsed();
  const names = jobs.release.steps.map(step => step.name);
  assert.equal(names.indexOf('Check the dist-tags'), names.indexOf('Publish release') + 1);
  assert.equal(names.at(-1), 'Check the dist-tags', 'the scoped package boot runs in verify, after the release job passed');
  const check = jobs.release.steps.find(step => step.name === 'Check the dist-tags');
  assert.equal(check.env.TAG, '${{ needs.plan.outputs.stable_tag }}');
  assert.equal('alias' in jobs.candidate.with, false);
  assert.equal(jobs.candidate.with.package, '${{ needs.plan.outputs.package }}');
  const tests = (await import('yaml')).parse(fs.readFileSync(path.join(__dirname, '..', 'workflows', 'release-candidate-tests.yml'), 'utf8'));
  assert.equal('alias' in tests.on.workflow_call.inputs, false);
  const checks = tests.jobs.install.steps.filter(entry => /release-smoke/.test(entry.run ?? ''));
  assert.equal(checks.length, 2);
  for (const step of checks) {
    assert.equal(step.env.PACKAGE, '${{ inputs.package }}', step.name);
    assert.match(step.run, /--package "\$PACKAGE"/);
  }
});

// The step's own shell, run against a fake `npm` that answers each call from a list, so the
// test sees what the promotion sees right after `npm publish`: the registry CDN may serve
// the old dist-tag for minutes (hearsay-tools/squawk#4413).
async function runDistTagCheck(answers, { wait = '60' } = {}) {
  const { jobs } = await parsed();
  const check = jobs.release.steps.find(step => step.name === 'Check the dist-tags');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dist-tag-check-'));
  try {
    fs.writeFileSync(path.join(dir, 'answers'), answers.join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'npm'), [
      '#!/usr/bin/env bash',
      'echo "$*" >> "$FAKE_DIR/calls"',
      'answer=$(head -n1 "$FAKE_DIR/answers"); sed -i 1d "$FAKE_DIR/answers"',
      'if [ "$answer" = FAIL ]; then echo "npm error network" >&2; exit 1; fi',
      'echo "$answer"',
    ].join('\n'), { mode: 0o755 });
    const result = require('node:child_process').spawnSync('bash', ['-e', '-c', check.run], {
      encoding: 'utf8',
      env: { ...process.env, ...check.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir,
        NAMES: '@hearsay-tools/squawk', VERSION: '0.19.0', TAG: 'latest', WAIT_SECONDS: wait, POLL_SECONDS: '0' },
    });
    const calls = fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n') : [];
    return { ...result, calls };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the dist-tag check waits out a stale registry cache and a failed npm call', async () => {
  const { jobs } = await parsed();
  const check = jobs.release.steps.find(step => step.name === 'Check the dist-tags');
  assert.ok(Number(check.env.WAIT_SECONDS) >= 300, 'the registry CDN keeps a metadata document for up to 300 s');
  assert.ok(Number(check.env.POLL_SECONDS) > 0);
  assert.ok(jobs.release['timeout-minutes'] * 60 >= Number(check.env.WAIT_SECONDS) + 300, 'the publish steps keep room before the job times out');
  const result = await runDistTagCheck(['0.18.0', 'FAIL', '0.19.0']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.calls.length, 3);
  for (const call of result.calls) assert.match(call, /^view \S+ dist-tags\.latest --prefer-online$/);
});

test('the dist-tag check fails when the tag is still wrong at the deadline', async () => {
  const result = await runDistTagCheck(['0.18.0'], { wait: '0' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error::@hearsay-tools\/squawk@latest is 0\.18\.0, expected 0\.19\.0\./);
  assert.equal(result.calls.length, 1);
});
