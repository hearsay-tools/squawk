const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('yaml');
const { gitRepo, FAILING_CLASSIFIER } = require('./queue-surface.testkit.cjs');

const repoRoot = path.join(__dirname, '..', '..');
const workflowPath = path.join(__dirname, '..', 'workflows', 'ci.yml');

function workflow() {
  return yaml.parse(fs.readFileSync(workflowPath, 'utf8'));
}

function cancelInProgress(ci, eventName) {
  const cancel = ci.concurrency['cancel-in-progress'];
  return typeof cancel === 'boolean' ? cancel : require('node:vm').runInNewContext(cancel.slice(3, -2), {
    github: { event_name: eventName },
  });
}

// The first command of an install step: `npm ci`, or the shared bounded pnpm install body.
const INSTALL_RUN = /^npm ci$|\bpnpm install --frozen-lockfile\b/m;

function stepsText(job) {
  return JSON.stringify(job.steps);
}

test('the classifier and label-gate jobs fetch one commit, and history only for events that read it', () => {
  const { runInNewContext } = require('node:vm');
  const ci = workflow();
  const classify = ci.jobs['classify-pr'];
  const classifyCheckout = classify.steps.find(step => step.name === 'Check out trusted classifier');
  assert.equal(classifyCheckout.with['fetch-depth'], 1, 'a depth of 0 fetches every branch and tag');
  const patchHistory = classify.steps.find(step => step.name === 'Fetch the history the patch check compares');
  const fetchesPatch = (event, valid = '') => runInNewContext(patchHistory.if, { github: { event_name: event }, steps: { 'resolve-dispatch': { outputs: { valid } } } });
  assert.deepEqual(['push', 'merge_group', 'workflow_dispatch', 'pull_request'].map(event => fetchesPatch(event)), [false, false, false, true]);
  assert.equal(classify['timeout-minutes'], 5);
  assert.equal(classifyCheckout.with['persist-credentials'], false);

  const gates = ci.jobs['pr-label-gates'];
  const gatesCheckout = gates.steps.find(step => step.name === 'Check out trusted base');
  assert.equal(gatesCheckout.with['fetch-depth'], 1, 'a depth of 0 fetches every branch and tag');
  const baselineHistory = gates.steps.find(step => step.name === 'Fetch the history the baseline check compares');
  const fetchesBaseline = (event, valid = '') => runInNewContext(baselineHistory.if, { github: { event_name: event }, steps: { 'resolve-dispatch': { outputs: { valid } } } });
  assert.deepEqual(['push', 'merge_group', 'workflow_dispatch', 'pull_request'].map(event => fetchesBaseline(event)), [false, false, false, true]);
  assert.equal(fetchesBaseline('workflow_dispatch', 'true'), true, 'a dispatched release PR runs the baseline check');
  assert.equal(gates['timeout-minutes'], 5);
  assert.equal(gatesCheckout.with['persist-credentials'], false);
});

test('dispatched verification checks out the attributed SHA even after its branch moves', () => {
  const { runInNewContext } = require('node:vm');
  const ci = workflow();
  for (const name of ['typecheck', 'unit-tests', 'build-and-package', 'vitest', 'cockpit-browser']) {
    const checkout = ci.jobs[name].steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    const expression = checkout.with.ref.slice(3, -2).trim().replace(/needs\.([\w-]+)/g, "needs['$1']");
    const ref = runInNewContext(expression, { github: {
      event: { pull_request: {}, merge_group: {} }, ref: 'refs/heads/release/v0.13.6', sha: 'a'.repeat(40),
    }, needs: { 'pr-test-input': { outputs: { sha: '' } } }, inputs: {}, steps: { 'resolve-dispatch': { outputs: {} } } });
    assert.equal(ref, 'a'.repeat(40), `${name} must verify the commit receiving the check`);
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(ci.jobs[name].permissions?.contents ?? ci.permissions.contents, 'read');
  }
});

function runShell(command, env = {}, cwd = repoRoot) {
  return spawnSync('bash', ['-e', '-c', command], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CANCELLED: 'false', PREFLIGHT_RESULT: 'success', QUEUE_ADMISSION_RESULT: 'success', TYPECHECK_RESULT: 'success', UNIT_TESTS_RESULT: 'success', PLUGIN_CHECK_RESULT: 'success', CLASSIFY_RESULT: 'success', LABEL_GATES_RESULT: 'success', SURFACE_RESULT: 'success', CLONE_GATE_RESULT: 'success', COMPLEXITY_GATE_RESULT: 'success', EVENT_NAME: 'pull_request', ...env },
  });
}

function runClassification({ apiOutput, fileObjects, changedFiles, apiFails = false, classifierFails = false, eventName = 'pull_request' }) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cezar-ci-workflow-'));
  const outputPath = path.join(tempDir, 'github-output');
  const ghPath = path.join(tempDir, 'gh');
  const apiCallMarker = path.join(tempDir, 'gh-called');
  const classifierPath = path.join(tempDir, '.github', 'scripts', 'change-surface.cjs');
  fs.mkdirSync(path.dirname(classifierPath), { recursive: true });
  fs.writeFileSync(classifierPath, classifierFails
    ? 'process.exit(1);\n'
    : fs.readFileSync(path.join(repoRoot, '.github', 'scripts', 'change-surface.cjs')));
  const fileRecords = Array.isArray(apiOutput) ? apiOutput : [apiOutput ?? '"README.md"'];
  const fileList = fileObjects ?? fileRecords.map((record) => ({ filename: JSON.parse(record) }));
  const filePages = JSON.stringify([fileList]);
  fs.writeFileSync(ghPath, apiFails
    ? '#!/bin/sh\nexit 1\n'
    : `#!/bin/sh\ntouch "$GH_CALL_MARKER"\ncase "$*" in\n  *changed_files*) printf '%s\\n' "$EXPECTED_CHANGED_FILES" ;;\n  *'/files'*) printf '%s\\n' '${filePages}' ;;\nesac\n`);
  fs.chmodSync(ghPath, 0o755);

  try {
    const step = workflow().jobs['change-surface'].steps.find((item) => item.id === 'classify');
    assert.ok(step, 'expected a change-surface classification step');
    const result = runShell(step.run, {
      EVENT_NAME: eventName,
      GITHUB_OUTPUT: outputPath,
      GITHUB_REPOSITORY: 'wjarka/cezar',
      GITHUB_WORKSPACE: tempDir,
      GH_CALL_MARKER: apiCallMarker,
      EXPECTED_CHANGED_FILES: String(changedFiles ?? fileList.length),
      PATH: `${tempDir}:${process.env.PATH}`,
      PR_NUMBER: '42',
    });
    const output = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : '';
    return { result, output, apiCalled: fs.existsSync(apiCallMarker) };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

test('pull request CI runs npm run test:e2e as a Cockpit browser E2E job', () => {
  const job = workflow().jobs['cockpit-browser'];
  assert.ok(job, 'expected a cockpit-browser job');
  assert.equal(job.name, 'Cockpit browser E2E shard ${{ matrix.shard }}/8');
  assert.deepEqual(job.strategy.matrix.shard, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(job.strategy['fail-fast'], false);
  assert.equal(job['runs-on'], 'ubuntu-latest');
  const setup = job.steps.find((step) => step.name === 'Set up Node.js');
  assert.equal(setup.with['node-version-file'], '.node-version', 'the exact Node developers run, not lts/*');
  assert.equal(setup.with['check-latest'], undefined, 'check-latest always reads the manifest through the GitHub API');
  const steps = stepsText(job);
  assert.ok(steps.includes('npm run test:e2e -- --allow-skip --shard=${{ matrix.shard }}/8'));
  assert.match(steps, /require-e2e-passed\.cjs/);
});

test('packaged CLI E2E and cockpit browser E2E stay separate named checks', () => {
  const ci = workflow();
  const packaged = ci.jobs['build-and-package'];
  const cockpit = ci.jobs['cockpit-browser'];
  assert.match(stepsText(packaged), /Run packaged CLI E2E tests/);
  assert.match(cockpit.name, /^Cockpit browser E2E shard/);
  assert.notEqual(packaged.name, cockpit.name);
  assert.notEqual(cockpit.name, 'Run packaged CLI E2E tests');
});

test('the required aggregate depends on the cockpit browser job', () => {
  const verify = workflow().jobs.verify;
  assert.equal(verify.name, 'Unit, build, E2E, and package');
  assert.ok(Array.isArray(verify.needs) && verify.needs.includes('cockpit-browser'));
  const gate = stepsText(verify);
  assert.match(gate, /needs\['cockpit-browser'\]\.result|needs\.cockpit-browser\.result/);
});

test('CI classifies pull request changes from a trusted base checkout', () => {
  const ci = workflow();
  assert.ok(ci.on.pull_request, 'CI must use the pull_request trigger');
  assert.equal(ci.on.pull_request_target, undefined, 'CI must not declare pull_request_target');
  assert.deepEqual(ci.on.pull_request.branches, ['main', 'release/**']);
  const job = ci.jobs['change-surface'];
  assert.ok(job, 'expected a change-surface job');
  assert.deepEqual(job.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.equal(job.outputs.surface, '${{ steps.classify.outputs.surface }}');
  const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.ok(checkout, 'expected a checkout step');
  assert.equal(checkout.if, "github.event_name == 'pull_request' || github.event_name == 'merge_group' || steps['resolve-dispatch'].outputs.valid == 'true'");
  assert.equal(checkout.with.ref, "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || steps['resolve-dispatch'].outputs.base_sha }}");
  assert.equal(checkout.with['persist-credentials'], false);
  const classify = job.steps.find((step) => step.id === 'classify');
  assert.ok(classify, 'expected an output-producing classify step');
  assert.match(classify.run, /gh api --paginate --slurp/);
  assert.match(classify.run, /docs-only\|infra-only\|full-matrix/);
  assert.match(classify.run, /if ! files=/);
});

test('PR jobs use reviewed merge inputs without unsafe PR checkout opt-outs', () => {
  const ci = workflow();
  for (const name of ['typecheck', 'unit-tests', 'build-and-package', 'vitest', 'cockpit-browser', 'vitest-coverage-merge']) {
    const checkout = ci.jobs[name].steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    if (['vitest', 'cockpit-browser'].includes(name)) {
      assert.match(checkout.with.ref, /needs\.pr-test-input\.outputs\.sha/);
    } else if (name === 'vitest-coverage-merge') {
      assert.match(checkout.with.ref, /format\('refs\/pull\/\{0\}\/merge', github\.event\.pull_request\.number\)/);
    } else {
      assert.match(checkout.with.ref, /format\('refs\/pull\/\{0\}\/merge', github\.event\.pull_request\.number \|\| inputs\.pr_number\)/);
    }
    assert.equal(checkout?.with?.['allow-unsafe-pr-checkout'], undefined, `${name} must not opt in to unsafe PR checkout under pull_request`);
    assert.equal(checkout?.with?.['persist-credentials'], false, `${name} must not persist GITHUB_TOKEN into a PR checkout`);
  }
});

test('change-surface fails closed when the API or classifier fails', () => {
  const docsOnly = runClassification({ apiOutput: '"README.md"' });
  assert.equal(docsOnly.result.status, 0, docsOnly.result.stderr);
  assert.equal(docsOnly.output, 'surface=docs-only\n');

  const mixed = runClassification({ apiOutput: ['"README.md"', '"src/app.js"'] });
  assert.equal(mixed.result.status, 0, mixed.result.stderr);
  assert.equal(mixed.output, 'surface=full-matrix\n');

  const infraOnly = runClassification({ apiOutput: '".github/workflows/sweep-ci-failures.yml"' });
  assert.equal(infraOnly.result.status, 0, infraOnly.result.stderr);
  assert.equal(infraOnly.output, 'surface=infra-only\n');

  const releaseRunnerEdit = runClassification({ apiOutput: '".github/workflows/release.yml"' });
  assert.equal(releaseRunnerEdit.result.status, 0, releaseRunnerEdit.result.stderr);
  assert.equal(releaseRunnerEdit.output, 'surface=full-matrix\n', 'release.yml runs npm test and stays full-matrix');

  const infraMixed = runClassification({ apiOutput: ['".github/workflows/release.yml"', '"packages/cezar/src/index.ts"'] });
  assert.equal(infraMixed.result.status, 0, infraMixed.result.stderr);
  assert.equal(infraMixed.output, 'surface=full-matrix\n');

  const apiFailure = runClassification({ apiFails: true });
  assert.equal(apiFailure.result.status, 0, apiFailure.result.stderr);
  assert.equal(apiFailure.output, 'surface=full-matrix\n');

  const classifierFailure = runClassification({ apiOutput: '"README.md"', classifierFails: true });
  assert.equal(classifierFailure.result.status, 0, classifierFailure.result.stderr);
  assert.equal(classifierFailure.output, 'surface=full-matrix\n');

  const incomplete = runClassification({ apiOutput: ['"README.md"'], changedFiles: 2 });
  assert.equal(incomplete.result.status, 0, incomplete.result.stderr);
  assert.equal(incomplete.output, 'surface=full-matrix\n');

  const rename = runClassification({ fileObjects: [{ filename: 'docs/new.md', previous_filename: 'src/old.ts' }] });
  assert.equal(rename.result.status, 0, rename.result.stderr);
  assert.equal(rename.output, 'surface=full-matrix\n');

  const push = runClassification({ apiOutput: ['"README.md"'], eventName: 'push' });
  assert.equal(push.result.status, 0, push.result.stderr);
  assert.equal(push.output, 'surface=full-matrix\n');
  assert.equal(push.apiCalled, false);
});

// The change-surface step in a merge group, run in a repository whose HEAD is
// the group base, as the trusted base checkout leaves it.
function runQueueClassification({ files, classifier, headSha, checkout } = {}) {
  const repo = gitRepo(classifier ? { classifier } : {});
  const output = path.join(repo.dir, '.git', 'github-output');
  try {
    const head = repo.commit(files ?? { 'docs/guide.md': 'x\n' });
    repo.git('checkout', '-q', '--detach', checkout ?? repo.base);
    repo.git('remote', 'add', 'origin', repo.dir);
    const step = workflow().jobs['change-surface'].steps.find((item) => item.id === 'classify');
    const result = runShell(step.run, {
      EVENT_NAME: 'merge_group', GITHUB_OUTPUT: output, GITHUB_WORKSPACE: repo.dir,
      GROUP_BASE_SHA: repo.base, GROUP_HEAD_SHA: headSha ?? head,
    }, repo.dir);
    return { result, output: fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '' };
  } finally {
    repo.cleanup();
  }
}

test('a merge group classifies its own diff and fails closed to the full matrix', () => {
  const cases = [
    [{ files: { 'docs/a b.md': 'x\n', 'README.md': 'docs\n', '.ai/specs/2026-11-03-x.md': 'x\n' } }, 'docs-only'],
    [{ files: { '.github/workflows/sweep-ci-failures.yml': 'x\n' } }, 'infra-only'],
    [{ files: { 'README.md': 'docs\n', 'src/app.ts': 'code\n' } }, 'full-matrix'],
    [{ files: { 'src/old.ts': null, 'docs/old.md': 'old\n' } }, 'full-matrix'],
    [{ files: { '.github/workflows/ci.yml': 'x\n' } }, 'full-matrix'],
    // A docs-only entry whose classifier fails runs the full matrix.
    [{ classifier: FAILING_CLASSIFIER }, 'full-matrix'],
    [{ headSha: 'c'.repeat(40) }, 'full-matrix'],
    [{ headSha: 'not-a-sha' }, 'full-matrix'],
    // The classifier must come from the base, not the queued commit.
    [{ checkout: 'main' }, 'full-matrix'],
  ];
  for (const [input, surface] of cases) {
    const { result, output } = runQueueClassification(input);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(output, `surface=${surface}\n`, JSON.stringify(input));
  }
});

test('a docs-only or infra-only merge group may skip the suites; a bump PR shape may not', () => {
  const { runInNewContext } = require('node:vm');
  const ci = workflow();
  const gate = ci.jobs.verify.steps.find(step => step.name === 'Require every verification job');
  const queue = (env) => runShell(gate.run, { EVENT_NAME: 'merge_group',
    UNIT_TESTS_RESULT: 'success', BUILD_AND_PACKAGE_RESULT: 'success', VITEST_RESULT: 'skipped', COCKPIT_BROWSER_RESULT: 'skipped', BUMP_PR: 'false', ...env });
  for (const surface of ['docs-only', 'infra-only']) {
    assert.equal(queue({ CHANGE_SURFACE: surface }).status, 0, surface);
    for (const name of ['vitest', 'cockpit-browser']) {
      const condition = ci.jobs[name].if.replace(/needs\.([a-z]+-[a-z]+)/g, "needs['$1']");
      assert.equal(runInNewContext(condition, { github: { event_name: 'merge_group', event: {} }, cancelled: () => false, needs: {
        'queue-proof': { result: 'success', outputs: { verified: 'false' } }, preflight: { result: 'success' },
        'change-surface': { outputs: { surface } }, 'classify-pr': { outputs: { bump_pr: 'false' } }, 'pr-test-input': { result: 'skipped' },
      } }), false, `${name} ${surface}`);
    }
  }
  assert.notEqual(queue({ CHANGE_SURFACE: 'full-matrix', BUMP_PR: 'true' }).status, 0, 'bump-PR skip stays off in merge_group');
  assert.notEqual(queue({ CHANGE_SURFACE: 'full-matrix' }).status, 0);
  assert.notEqual(queue({ CHANGE_SURFACE: 'docs-only', BUILD_AND_PACKAGE_RESULT: 'skipped' }).status, 0);
  assert.notEqual(queue({ CHANGE_SURFACE: 'docs-only', VITEST_RESULT: 'failure' }).status, 0);
});

test('docs-only PRs skip both matrices but cannot bypass the required build', () => {
  const { runInNewContext } = require('node:vm');
  const files = ['README.md', 'docs/guide.md', '.ai/specs/2026-09-25-example.md'];
  const classified = runClassification({ apiOutput: files.map(file => JSON.stringify(file)) });
  assert.equal(classified.result.status, 0, classified.result.stderr);
  assert.equal(classified.output, 'surface=docs-only\n');
  const ci = workflow();
  const surface = classified.output.trim().split('=')[1];
  for (const name of ['vitest', 'cockpit-browser']) {
    // Actions permits hyphens in property names; JavaScript requires brackets.
    const condition = ci.jobs[name].if.replace(/needs\.([a-z]+-[a-z]+)/g, "needs['$1']");
    assert.equal(runInNewContext(condition, { github: { event_name: 'pull_request', event: { pull_request: { base: { ref: 'main' } } } }, cancelled: () => false, needs: {
      'queue-proof': { result: 'success', outputs: { verified: 'false' } }, preflight: { result: 'success' },
      'change-surface': { outputs: { surface } }, 'classify-pr': { outputs: { bump_pr: 'false' } },
    } }), false, name);
  }
  const gate = ci.jobs.verify.steps.find(step => step.name === 'Require every verification job');
  for (const buildResult of ['success', 'failure', 'skipped']) {
    const result = runShell(gate.run, {
      BUILD_AND_PACKAGE_RESULT: buildResult, VITEST_RESULT: 'skipped', COCKPIT_BROWSER_RESULT: 'skipped',
      CHANGE_SURFACE: surface, BUMP_PR: 'false',
    });
    assert.equal(result.status === 0, buildResult === 'success');
  }
  const renamed = runClassification({ fileObjects: [{
    filename: 'docs/guide.md', previous_filename: 'packages/cezar/src/index.ts',
  }] });
  assert.equal(renamed.output, 'surface=full-matrix\n');
  assert.ok(ci.jobs['unit-tests'].steps.some(step => step.run === 'npm run test:unit:${{ matrix.suite }}'));
});

test('classification is not a path filter and build-and-package follows queue proof and immutable inputs without surface skips', () => {
  const ci = workflow();
  assert.equal(ci.on.pull_request.paths, undefined);
  assert.equal(ci.on.push.paths, undefined);
  assert.match(ci.jobs['build-and-package'].if, /!cancelled\(\)/);
  assert.deepEqual(ci.jobs['build-and-package'].needs, ['queue-proof', 'pr-test-input']);
});

test('preflight typecheck lints workflows with pinned, hash-verified actionlint and shellcheck (hearsay-tools/cezarion#1130)', () => {
  const { env, steps } = workflow().jobs.typecheck;
  const names = steps.map((step) => step.name);
  const index = names.indexOf('Lint workflows');
  assert.deepEqual(names.slice(index - 2, index + 2), ['Check out repository', 'Restore workflow lint tools', 'Lint workflows', 'Save workflow lint tools'],
    'lint before Node setup so it fails in seconds, and save the tools before checked-out code runs');
  const [major, minor, patch] = String(env.ACTIONLINT_VERSION).split('.').map(Number);
  assert.ok(major * 1e6 + minor * 1e3 + patch >= 1_007_010,
    `actionlint ${env.ACTIONLINT_VERSION}: 1.7.10 is the first release that reads YAML anchors`);
  assert.match(String(env.SHELLCHECK_VERSION), /^\d+\.\d+\.\d+$/);
  assert.match(env.ACTIONLINT_SHA256, /^[0-9a-f]{64}$/);
  assert.match(env.SHELLCHECK_SHA256, /^[0-9a-f]{64}$/);
  assert.equal(env.SHELLCHECK_OPTS, '--severity=warning');
  assert.doesNotMatch(steps[index].run, /\$\{\{/, 'versions and hashes reach the script through env, not interpolation');
  // The cache key changes with either pinned hash, so a new pin never reads an old tarball.
  const [restore, save] = [steps[index - 1], steps[index + 1]];
  assert.equal(restore.with.key, 'workflow-lint-${{ env.ACTIONLINT_SHA256 }}-${{ env.SHELLCHECK_SHA256 }}');
  assert.deepEqual(save.with, restore.with);
  assert.equal(save.if, `steps.${restore.id}.outputs.cache-hit != 'true'`);
});

// hearsay-tools/squawk#3017: one release-download 504 removed three green PRs from the queue.
test('workflow lint uses cached tarballs whose hashes match, and downloads only a missing or wrong one', () => {
  const { env, steps } = workflow().jobs.typecheck;
  const { run } = steps.find((step) => step.name === 'Lint workflows');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-lint-'));
  const [bin, releases, tools] = ['bin', 'releases', 'workflow-lint'].map((dir) => path.join(root, dir));
  for (const dir of [bin, releases, tools]) fs.mkdirSync(dir);
  const tarball = (name, file) => {
    const src = path.join(root, `src-${name}`);
    fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true });
    fs.writeFileSync(path.join(src, file), `#!/bin/sh\necho "${name} $*" >> "${root}/ran"\n`, { mode: 0o755 });
    const out = path.join(releases, `${name}.tar.gz`);
    assert.equal(spawnSync('tar', ['-czf', out, '-C', src, file]).status, 0);
    return { out, sha: require('node:crypto').createHash('sha256').update(fs.readFileSync(out)).digest('hex') };
  };
  const actionlint = tarball('actionlint', 'actionlint');
  const shellcheck = tarball('shellcheck', `shellcheck-v${env.SHELLCHECK_VERSION}/shellcheck`);
  // A download serves the release tarball named by the URL's tool, or fails as a 504 would.
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
# curl -fsSL --retry 3 -o <file> <url>
echo "$6" >> "${root}/downloads"
[ -f "${root}/offline" ] && exit 22
case "$6" in *actionlint*) cp "${actionlint.out}" "$5" ;; *) cp "${shellcheck.out}" "$5" ;; esac
`, { mode: 0o755 });
  const lint = () => {
    for (const file of ['ran', 'downloads']) fs.rmSync(path.join(root, file), { force: true });
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], { encoding: 'utf8',
      env: { ...process.env, ...env, ACTIONLINT_SHA256: actionlint.sha, SHELLCHECK_SHA256: shellcheck.sha,
        RUNNER_TEMP: root, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    const lines = (file) => fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), 'utf8').trim().split('\n') : [];
    return { status: result.status, ran: lines('ran'), downloads: lines('downloads') };
  };
  const pinned = `actionlint -shellcheck=${tools}/shellcheck-v${env.SHELLCHECK_VERSION}/shellcheck -pyflakes=`;
  try {
    assert.deepEqual(lint(), { status: 0, ran: [pinned], downloads: [
      `https://github.com/rhysd/actionlint/releases/download/v${env.ACTIONLINT_VERSION}/actionlint_${env.ACTIONLINT_VERSION}_linux_amd64.tar.gz`,
      `https://github.com/koalaman/shellcheck/releases/download/v${env.SHELLCHECK_VERSION}/shellcheck-v${env.SHELLCHECK_VERSION}.linux.x86_64.tar.gz`,
    ] }, 'an empty cache downloads both pinned tarballs');
    fs.writeFileSync(path.join(root, 'offline'), '');
    assert.deepEqual(lint(), { status: 0, ran: [pinned], downloads: [] }, 'a cache hit needs no release download');
    fs.writeFileSync(path.join(tools, 'actionlint.tar.gz'), 'tampered');
    const tampered = lint();
    assert.deepEqual([tampered.status, tampered.ran, tampered.downloads.length], [22, [], 1],
      'a wrong cached tarball is downloaded again, and a failed download fails the step');
    fs.rmSync(path.join(root, 'offline'));
    fs.writeFileSync(path.join(releases, 'actionlint.tar.gz'), 'a changed release');
    const changed = lint();
    assert.deepEqual([changed.status, changed.ran, changed.downloads.length], [1, [], 1], 'a download that misses its hash is never extracted');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('preflight typecheck fails an added bare issue citation before every merge (hearsay-tools/cezarion#1310)', () => {
  const steps = workflow().jobs.typecheck.steps;
  const checkout = steps.find((step) => step.name === 'Check out repository');
  assert.equal(checkout.with['fetch-depth'], 2, 'the merge result and the base it merged into');
  const index = steps.findIndex((step) => step.name === 'Check issue citations');
  assert.ok(index > 0, 'expected a Check issue citations step');
  assert.equal(steps[index].run, 'node .github/scripts/check-citations.cjs --base HEAD^1');
  // A push reaches main only through a checked PR, and HEAD^1 there is only its last commit.
  assert.equal(steps[index].if, "github.event_name != 'push'", 'PRs of every surface, merge groups and dispatches');
  assert.ok(index > steps.findIndex((step) => step.name === 'Install pnpm dependencies'), '@babel/parser is installed first');
});

test('preflight typecheck checks relative Markdown links on every change surface (hearsay-tools/squawk#5067)', () => {
  const step = workflow().jobs.typecheck.steps.find((s) => s.name === 'Check Markdown links');
  assert.ok(step, 'expected a Check Markdown links step');
  assert.equal(step.run, 'node .github/scripts/check-markdown-links.cjs');
  assert.equal(step.if, undefined, 'PRs, merge groups and pushes');
});

test('preflight typecheck runs the repository lint on every change surface (hearsay-tools/cezarion#2416)', () => {
  const ci = workflow();
  const steps = ci.jobs.typecheck.steps;
  const index = steps.findIndex((step) => step.name === 'Lint');
  assert.ok(index > 0, 'expected a Lint step');
  assert.equal(steps[index].run, 'npm run lint');
  assert.equal(steps[index].if, undefined, 'lint runs whatever the event and test selection');
  assert.ok(index > steps.findIndex((step) => step.name === 'Install pnpm dependencies'), 'oxlint is installed first');
  assert.ok(!ci.jobs.typecheck.needs.includes('change-surface'), 'a docs-only or test-less change still runs lint');
  assert.ok(ci.jobs.preflight.needs.includes('typecheck'), 'preflight requires the lint result');
});

test('test jobs require full-matrix classification without losing the bot bump skip', () => {
  const ci = workflow();
  for (const name of ['vitest', 'cockpit-browser']) {
    const job = ci.jobs[name];
    assert.match(job.if, /needs\.change-surface\.outputs\.surface == ['"]full-matrix['"]/);
    assert.match(job.if, /needs\.classify-pr\.outputs\.bump_pr != ['"]true['"]/);
  }
});

test('verify requires the classifier and permits skipped tests only for docs-only, infra-only, or bump PRs', () => {
  const verify = workflow().jobs.verify;
  assert.ok(verify.needs.includes('change-surface'));
  assert.equal(verify.if, 'always()');
  const gate = verify.steps.find((step) => step.name === 'Require every verification job');
  assert.ok(gate);
  assert.match(JSON.stringify(gate.env), /CHANGE_SURFACE/);
  assert.match(JSON.stringify(gate.env), /BUMP_PR/);

  const cases = [
    { name: 'docs-only skipped tests', surface: 'docs-only', bump: 'false', vitest: 'skipped', cockpit: 'skipped', status: 0 },
    { name: 'infra-only skipped tests', surface: 'infra-only', bump: 'false', vitest: 'skipped', cockpit: 'skipped', status: 0 },
    { name: 'infra-only successful tests', surface: 'infra-only', bump: 'false', vitest: 'success', cockpit: 'success', status: 0 },
    { name: 'infra-only failed tests', surface: 'infra-only', bump: 'false', vitest: 'failed', cockpit: 'skipped', status: 1 },
    { name: 'unknown surface skipped tests', surface: 'weird-surface', bump: 'false', vitest: 'skipped', cockpit: 'skipped', status: 1 },
    { name: 'full-matrix PR skipped Vitest', surface: 'full-matrix', bump: 'false', vitest: 'skipped', cockpit: 'skipped', status: 1 },
    { name: 'full-matrix PR skipped browser shards', surface: 'full-matrix', bump: 'false', vitest: 'success', cockpit: 'skipped', status: 1 },
    { name: 'full-matrix PR failed browser shards', surface: 'full-matrix', bump: 'false', vitest: 'success', cockpit: 'failure', status: 1 },
    { name: 'full-matrix merge_group skipped browser shards', event: 'merge_group', surface: 'full-matrix', bump: 'false', vitest: 'success', cockpit: 'skipped', status: 1 },
    { name: 'full-matrix workflow_dispatch skipped browser shards', event: 'workflow_dispatch', surface: 'full-matrix', bump: 'false', vitest: 'success', cockpit: 'skipped', status: 1 },
    { name: 'full-matrix successful tests', surface: 'full-matrix', bump: 'false', vitest: 'success', cockpit: 'success', status: 0 },
    { name: 'release bump skipped tests', surface: 'full-matrix', bump: 'true', vitest: 'skipped', cockpit: 'skipped', status: 0 },
  ];
  for (const scenario of cases) {
    const result = runShell(gate.run, {
      ...(scenario.event ? { EVENT_NAME: scenario.event } : {}),
      UNIT_TESTS_RESULT: 'success', BUILD_AND_PACKAGE_RESULT: 'success',
      CHANGE_SURFACE: scenario.surface,
      BUMP_PR: scenario.bump,
      VITEST_RESULT: scenario.vitest,
      COCKPIT_BROWSER_RESULT: scenario.cockpit,
    });
    assert.equal(result.status, scenario.status, `${scenario.name}: ${result.stderr}`);
  }
});
test('bot-authored release/v* PRs skip Vitest and cockpit E2E via classify-pr file allowlist', () => {
  const ci = workflow();
  const classify = ci.jobs['classify-pr'];
  assert.ok(classify, 'expected classify-pr job');
  assert.deepEqual(classify.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.equal(classify.outputs.bump_pr, '${{ steps.classify.outputs.bump_pr }}');
  const checkout = classify.steps.find((step) => step.name === 'Check out trusted classifier');
  assert.equal(checkout.with.ref, "${{ github.event.pull_request.base.sha || steps['resolve-dispatch'].outputs.base_sha || github.event.merge_group.base_sha || github.sha }}");
  assert.equal(checkout.with['persist-credentials'], false);
  const classifyStep = classify.steps.find((step) => step.id === 'classify');
  assert.match(classifyStep.run, /pulls\/\$\{PR_NUMBER\}\/files/);
  assert.doesNotMatch(classifyStep.run, /\|\| true/);
  assert.equal(classifyStep.env.EVENT_NAME, '${{ github.event_name }}');
  assert.equal(classifyStep.env.PR_AUTHOR, '${{ github.event.pull_request.user.login }}');
  assert.equal(classifyStep.env.EXPECTED_HEAD_SHA, '${{ github.event.pull_request.head.sha || github.sha }}');
  assert.deepEqual(ci.jobs.vitest.needs, ['queue-proof', 'change-surface', 'classify-pr', 'pr-test-input', 'vitest-inventory']);
  assert.deepEqual(ci.jobs['cockpit-browser'].needs, ['queue-proof', 'change-surface', 'classify-pr', 'pr-test-input']);
  assert.ok(ci.jobs.verify.needs.includes('classify-pr'));
  const verifyEnv = ci.jobs.verify.steps.find((step) => step.name === 'Require every verification job').env;
  assert.equal(verifyEnv.BUMP_PR, '${{ needs.classify-pr.outputs.bump_pr }}');
});

test('CI runs on push to main and publishes dev snapshots from main', () => {
  const ci = workflow();
  assert.deepEqual(ci.on.push.branches, ['main']);
  assert.equal(ci.concurrency.group, "ci-${{ github.workflow }}-${{ (github.event.pull_request.number || inputs.pr_number) && 'pr-' || '' }}${{ github.event.pull_request.number || inputs.pr_number || github.ref }}");
  assert.equal(cancelInProgress(ci, 'push'), false, 'a later main push must let running CI finish');
  const publishIf = ci.jobs['publish-snapshot'].if;
  assert.match(publishIf, /github\.ref == 'refs\/heads\/main'/);
});

test('verification bindings keep the final gate in CI and reserve local full browser runs', () => {
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, '.ai/agentic.config.json'), 'utf8'));
  const commands = config.validation.commands;
  assert.ok(commands.includes('npm run test:package'));
  assert.ok(commands.includes('npm run test:e2e'));
  assert.ok(!commands.includes('npm run test:e2e:local'));
  const vitest = workflow().jobs.vitest;
  const shards = vitest.strategy.matrix.shard;
  assert.deepEqual(shards, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(vitest.name, 'Vitest shard ${{ matrix.shard }}/8');
  assert.equal(vitest.strategy['fail-fast'], false);
  const run = vitest.steps.map((step) => step.run).find((cmd) => /^npm test -- --shard=/.test(cmd ?? ''));
  assert.ok(run, 'expected the Vitest job to run sharded npm test');
  assert.ok(run.startsWith('npm test -- --shard=${{ matrix.shard }}/8 --maxWorkers=4'));
  const shardCommands = shards.map((n) => run.replace('${{ matrix.shard }}', String(n)).replace(/ \$\{\{.*?\}\}/g, ''));
  assert.deepEqual(commands.filter((cmd) => cmd.startsWith('npm test')), shardCommands,
    'validation.commands must list exactly the Vitest shards CI runs (hearsay-tools/cezarion#981)');
  const claude = fs.readFileSync(path.join(repoRoot, 'CLAUDE.md'), 'utf8');
  const agents = fs.readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8');
  const row = claude.match(/^\| Verification \|([^|]+)\|/m);
  assert.ok(row, 'expected a Verification bindings row');
  assert.match(row[1], /npm run test:package/);
  assert.match(row[1], /Full gate in CI:.*`npm run test:e2e`/);
  assert.match(row[1], new RegExp(`\`npm test -- --shard=N/${shards.length} --maxWorkers=4\` \\(N=1\\.\\.${shards.length}\\)`));
  assert.match(agents.match(/^\| Verification \|([^|]+)\|/m)?.[1] ?? '', /Full gate in CI:.*`npm run test:e2e`/);
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(typeof manifest.scripts['test:e2e:local'], 'string');
  assert.ok(manifest.scripts['test:e2e:local'].trim(), 'expected a local full browser script');
  const entryPoint = manifest.scripts['test:e2e:local'].match(/(?:^|\s)(\S+\.mjs)(?:\s|$)/)?.[1];
  assert.ok(entryPoint, 'expected the local full browser script to name its .mjs entry point');
  const workflowsDir = path.join(repoRoot, '.github/workflows');
  for (const name of fs.readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name))) {
    const ci = yaml.parse(fs.readFileSync(path.join(workflowsDir, name), 'utf8'));
    for (const job of Object.values(ci.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        assert.doesNotMatch(step.run ?? '', /test:e2e:local/, `${name} must not run the local full browser script`);
        assert.ok(!(step.run ?? '').includes(entryPoint),
          `${name} must not run the local full browser entry point`);
      }
    }
  }
  const ciDocs = fs.readFileSync(path.join(repoRoot, 'docs/sdlc/ci.md'), 'utf8');
  assert.match(ciDocs, /npm run test:e2e:local/);
});

 test('PR snapshot preparation has no publishing credentials and follows verification', () => {
  const ci = workflow();
  const prepare = ci.jobs['prepare-pr-snapshot'];
  assert.ok(prepare, 'same-repository PR snapshots must remain reachable');
  assert.equal(prepare.needs, 'verify');
  assert.deepEqual(prepare.permissions, { contents: 'read' });
  assert.match(prepare.if, /github\.event_name == 'pull_request'/);
  assert.doesNotMatch(prepare.if, /pull_request_target/);
  assert.match(prepare.if, /head.repo.full_name == github.repository/);
  assert.doesNotMatch(JSON.stringify(prepare), /secrets\.|id-token|pull-requests: write/);
  assert.match(stepsText(prepare), /--pack-only/);
  assert.ok(prepare.steps.some(s => s.uses?.startsWith('actions/upload-artifact@')));
});

test('packaged tests stay typechecked after the application build', () => {
  const ci = workflow();
  const job = ci.jobs['build-and-package'];
  assert.doesNotMatch(job.if, /change-surface|bump_pr/);
  const steps = job.steps;
  const build = steps.findIndex(step => step.run === 'npm run build');
  const check = steps.findIndex(step => step.run === 'npm run typecheck:package');
  const tests = steps.findIndex(step => step.run === 'npm run test:package');
  assert.ok(build >= 0 && check > build && tests > check);
  assert.equal(steps[check].if, undefined, 'every build checks packaged test types');
});

test('build and package verifies the engines minimum without a second full unit run', () => {
  const ci = workflow();
  const readManifest = name => JSON.parse(fs.readFileSync(path.join(repoRoot, name), 'utf8'));
  const floor = readManifest('package.json').engines.node;
  assert.equal(floor, '>=24.21.0');
  assert.equal(readManifest('packages/cezar/package.json').engines.node, floor);
  const job = ci.jobs['build-and-package'];
  const setups = job.steps.filter(s => s.uses?.startsWith('actions/setup-node@'));
  for (const setup of setups) assert.equal(setup.with['node-version'], floor.slice(2));
  const runs = Object.entries(ci.jobs).filter(([id]) => ci.jobs.verify.needs.includes(id))
    .flatMap(([id, job]) => (job.steps ?? []).map(step => ({ id, run: step.run })));
  assert.deepEqual(runs.filter(s => s.run === 'npm run typecheck').map(s => s.id), ['typecheck']);
  for (const command of ['npm run test:unit:${{ matrix.suite }}', 'npm run build', 'npm run test:package']) {
    assert.deepEqual(runs.filter(s => s.run === command).map(s => s.id), [command === 'npm run test:unit:${{ matrix.suite }}' ? 'unit-tests' : 'build-and-package'], command);
  }
  assert.deepEqual(runs.filter(s => s.run?.startsWith('npm test --')).map(s => s.id), ['vitest']);
  assert.ok(ci.jobs.verify.needs.includes('build-and-package'));
  const gate = ci.jobs.verify.steps.find(s => s.name === 'Require every verification job');
  for (const key of ['UNIT_TESTS_RESULT', 'BUILD_AND_PACKAGE_RESULT']) for (const result of ['failure', 'skipped']) {
    const surface = 'docs-only';
    const env = { UNIT_TESTS_RESULT: 'success', BUILD_AND_PACKAGE_RESULT: 'success', [key]: result, VITEST_RESULT: 'success', COCKPIT_BROWSER_RESULT: 'success', CHANGE_SURFACE: surface, BUMP_PR: 'false' };
    assert.notEqual(runShell(gate.run, env).status, 0, `${surface}: build/package ${result}`);
  }
});

test('a stalled minimum Node download is bounded and retried inside the job budget (#1214)', () => {
  const { runInNewContext } = require('node:vm');
  const { ATTEMPTS, ATTEMPT_TIMEOUT_MS, RETRY_PAUSES_MS } = require('../actions/node-dist/index.cjs');
  const guard = "hashFiles('.github/actions/node-dist/action.yml') != ''";
  const fallback = "hashFiles('.github/actions/node-dist/action.yml') == ''";
  for (const id of ['typecheck', 'unit-tests', 'build-and-package']) {
    const job = workflow().jobs[id];
    assert.equal(job['timeout-minutes'], 15, id);
    const setups = job.steps.filter(s => s.uses?.startsWith('actions/setup-node@'));
    const firstInstall = job.steps.findIndex(s => INSTALL_RUN.test(s.run || ''));
    // With node-dist in the checked-out tree: its download holds the retry, setup-node downloads nothing.
    const install = job.steps.findIndex(s => s.uses === './.github/actions/node-dist');
    const [primary, primaryRetry, setup, retry] = setups;
    assert.equal(setups.length, 4, `${id}: setup-node and its retry, then the fallback setup and its one retry`);
    assert.equal(primaryRetry.if, `${guard} && steps['node-dist-setup'].outcome != 'success'`, id);
    assert.equal(job.steps[install].if, guard, id);
    assert.equal(primary.if, guard, id);
    assert.ok(install < job.steps.indexOf(primary), `${id}: the download happens before setup-node looks it up`);
    assert.equal(job.steps[install].with['node-version'], primary.with['node-version'], id);
    // A failed setup-node attempt hands over to its retry; a failed retry fails the job.
    assert.equal(primary['continue-on-error'], true, id);
    for (const step of [job.steps[install], primaryRetry]) assert.equal(step['continue-on-error'], undefined, `${id}: a failed download fails the job`);
    assert.equal(ATTEMPTS, 3, 'two retries');
    assert.equal(RETRY_PAUSES_MS.length, ATTEMPTS - 1, 'a pause before each retry');
    // SHASUMS256.txt and the archive each get ATTEMPTS tries of at most ATTEMPT_TIMEOUT_MS,
    // with the pauses between them.
    const perFile = ATTEMPTS * ATTEMPT_TIMEOUT_MS + RETRY_PAUSES_MS.reduce((sum, ms) => sum + ms, 0);
    assert.ok(2 * perFile <= 5 * 60_000, 'a stalled download must not spend the job budget');
    // A checked-out merge ref without node-dist: the previous setup and its bounded retry.
    assert.equal(setup.if, fallback, id);
    for (const step of [setup, retry]) {
      assert.equal(typeof step['timeout-minutes'], 'number', `${id}: ${step.name}`);
      assert.ok(step['timeout-minutes'] < 5, `${id}: ${step.name} must not spend the job budget on a stalled download`);
      assert.equal(step.with['node-version'], primary.with['node-version'], id);
      assert.equal(step.with.token, undefined, `${id}: the previous step, unchanged`);
    }
    assert.equal(setup['continue-on-error'], true, `${id}: a stalled first attempt must hand over to the retry`);
    assert.equal(retry['continue-on-error'], undefined, `${id}: a second failure must fail the job`);
    assert.deepEqual(retry.with, setup.with, id);
    assert.equal(job.steps.indexOf(retry), job.steps.indexOf(setup) + 1, id);
    assert.ok(firstInstall > job.steps.indexOf(retry), `${id}: Node is ready before anything installs`);
    // A step without a status function runs under an implicit success(), so a first
    // attempt skipped after an earlier failure must keep the retry skipped too.
    assert.ok(setup.id, `${id}: the retry reads the first attempt by id`);
    assert.doesNotMatch(retry.if, /\b(?:success|failure|cancelled|always)\(/);
    // continue-on-error reports a failed attempt's conclusion as success; only outcome tells.
    const runs = (actionPresent, outcome, jobOk = true) => runInNewContext(`success() && (${retry.if})`, {
      hashFiles: () => (actionPresent ? 'abc' : ''),
      steps: { [setup.id]: { outcome, conclusion: outcome === 'skipped' ? 'skipped' : 'success' } }, success: () => jobOk,
    });
    assert.equal(runs(true, 'skipped'), false, `${id}: no retry when node-dist runs`);
    assert.equal(runs(false, 'success'), false, id);
    // A timeout fails the first attempt; a cancelled attempt must retry too.
    assert.equal(runs(false, 'failure'), true, id);
    assert.equal(runs(false, 'cancelled'), true, id);
    assert.equal(runs(false, 'skipped', false), false, id);
  }
});

// A transient pnpm or Node setup failure, or a hung install, used to need a manual rerun
// (hearsay-tools/squawk#4735). Each such step is bounded and retried once.
test('pnpm setup, cached Node setup and pnpm install are bounded and retried once', () => {
  const { runInNewContext } = require('node:vm');
  const jobs = Object.entries(workflow().jobs);
  const installs = jobs.flatMap(([id, job]) => (job.steps || []).filter(s => s.name === 'Install pnpm dependencies').map(s => [id, s]));
  assert.equal(installs.length, 10);
  const [[, first]] = installs;
  for (const [id, step] of installs) {
    assert.equal(step.run, first.run, `${id}: one install body`);
    assert.equal(step['timeout-minutes'], 10, `${id}: two 4.5-min attempts and the pause fit`);
  }
  assert.match(first.run, /^ {2}timeout --kill-after=30s 4m pnpm install --frozen-lockfile \|\| status=\$\?$/m);
  const pairs = { 'pnpm/action-setup@': ['setup-pnpm', 'Retry pnpm setup', 2], 'actions/setup-node@': ['node-dist-setup', 'Retry Node.js setup', 3] };
  let checked = 0;
  for (const [id, job] of jobs) {
    const steps = job.steps || [];
    steps.forEach((step, at) => {
      const kind = Object.keys(pairs).find(prefix => step.uses?.startsWith(prefix));
      if (!kind || !step.id || step.id !== pairs[kind][0]) {
        if (kind === 'pnpm/action-setup@') assert.ok(step.name === 'Retry pnpm setup', `${id}: ${step.name} has a retry`);
        if (kind === 'actions/setup-node@' && step.with?.cache !== undefined && !String(step.if).includes("== ''")) {
          assert.ok(step.name === 'Retry Node.js setup', `${id}: ${step.name} restores a cache and has a retry`);
        }
        return;
      }
      const [sid, name, minutes] = pairs[kind];
      const retry = steps[at + 1];
      checked += 1;
      assert.equal(step['continue-on-error'], true, `${id}: a failed first attempt hands over to the retry`);
      assert.equal(step['timeout-minutes'], minutes, id);
      assert.equal(retry.name, name, id);
      assert.equal(retry.uses, step.uses, id);
      assert.deepEqual(retry.with, step.with, id);
      assert.equal(retry['timeout-minutes'], minutes, id);
      assert.equal(retry['continue-on-error'], undefined, `${id}: a second failure fails the job`);
      assert.equal(retry.if, [step.if, `steps['${sid}'].outcome != 'success'`].filter(Boolean).join(' && '), id);
      const runs = (outcome, present = true) => runInNewContext(`success() && (${retry.if})`, {
        hashFiles: () => (present ? 'abc' : ''), success: () => true,
        steps: { [sid]: { outcome, conclusion: outcome === 'skipped' ? 'skipped' : 'success' } },
      });
      assert.equal(runs('success'), false, id);
      assert.equal(runs('failure'), true, id);
      assert.equal(runs('cancelled'), true, `${id}: a timed-out first attempt retries`);
      if (step.if) assert.equal(runs('skipped', false), false, `${id}: no retry when the first attempt's condition is false`);
    });
  }
  assert.equal(checked, 25, 'thirteen pnpm setups and twelve cached Node setups');
});

test('the complexity and clone installs retry bounded ignore-scripts attempts', () => {
  const { jobs } = workflow();
  const installs = ['complexity-gate', 'clone-gate'].map(id => {
    const job = jobs[id];
    const step = job.steps.find(item => item.name === 'Install dependencies without lifecycle scripts');
    assert.equal(job['timeout-minutes'], 10, id);
    assert.equal(step['timeout-minutes'], 5, `${id}: two 135s attempts and a 10s pause leave 20s`);
    assert.equal(step['continue-on-error'], undefined, id);
    return step.run;
  });
  assert.equal(installs[0], installs[1], 'both gates share one install body');
  assert.match(installs[0], /^ {2}timeout --kill-after=15s 2m pnpm install --frozen-lockfile --ignore-scripts \|\| status=\$\?$/m);
  assert.match(installs[0], /then sleep 10; fi$/m);
  checkInstall(installs[0], 'install --frozen-lockfile --ignore-scripts', true);
});

test('full-suite retries only eligible pnpm and cached Node setup attempts', () => {
  const full = yaml.parse(fs.readFileSync(path.join(repoRoot, '.github/workflows/full-suite.yml'), 'utf8'));
  const ci = workflow();
  const guard = "hashFiles('.github/actions/node-dist/action.yml') != ''";
  for (const name of ['typecheck', 'unit-tests', 'build-and-package', 'vitest', 'cockpit-browser']) {
    const { steps } = full.jobs[name];
    for (const [id, condition] of [['setup-pnpm', undefined], ['node-dist-setup', guard]]) {
      const at = steps.findIndex(step => step.id === id);
      assert.ok(at >= 0, `${name}: missing ${id}`);
      const first = steps[at], retry = steps[at + 1];
      const original = ci.jobs[name].steps.find(step => step.id === id);
      assert.equal(first.uses, original.uses, name);
      assert.equal(first.if, condition, name);
      assert.equal(first['continue-on-error'], true, name);
      assert.equal(first['timeout-minutes'], original['timeout-minutes'], name);
      assert.equal(retry['timeout-minutes'], first['timeout-minutes'], name);
      assert.equal(retry['continue-on-error'], undefined, name);
      assert.equal(retry.uses, first.uses, name);
      assert.deepEqual(retry.with, first.with, name);
      assert.deepEqual(first.with, condition ? { ...original.with, cache: 'pnpm', 'cache-dependency-path': 'pnpm-lock.yaml' } : original.with, name);
      // Keep Actions' implicit success() guard for job cancellation; a step timeout can report cancelled.
      assert.equal(retry.if, [condition, `steps['${id}'].outcome != 'success'`].filter(Boolean).join(' && '), name);
    }
    const fallback = steps.filter(s => s.name === 'Set up Node.js without node-dist');
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0].if, "hashFiles('.github/actions/node-dist/action.yml') == ''");
  }
});

test('remote setup downloads retry all curl errors without changing their bounds', () => {
  const remote = fs.readFileSync(path.join(repoRoot, '.ai', 'scripts', 'squeal-remote-setup.sh'), 'utf8');
  const docker = fs.readFileSync(path.join(repoRoot, '.ai', 'squeal-runner', 'Dockerfile'), 'utf8');
  const checkDownload = (source, target, flags, seconds) => {
    const block = source.split(/^}|^RUN /m).find(body => body.includes(target));
    assert.ok(block, target);
    const commands = block.replace(/\\\n/g, ' ').split(/\n|&&/).filter(line => /^\s*curl\s/.test(line));
    assert.equal(commands.length, 1, target);
    const args = commands[0].trim().split(/\s+/);
    assert.ok(args.includes(flags), target);
    assert.ok(args.includes('--retry-all-errors'), target);
    for (const [option, value] of [['--retry', 3], ['--connect-timeout', 30], ['--max-time', seconds]]) {
      assert.deepEqual(args.flatMap((arg, i) => arg === option ? [args[i + 1]] : []), [String(value)], `${target} ${option}`);
    }
  };
  checkDownload(remote, '/apptension/apptension-sdlc/tar.gz/', '-fL', 180);
  checkDownload(remote, '/agent-browser/releases/download/', '-fL', 300);
  checkDownload(docker, '/agent-browser/releases/download/', '-fsSL', 300);
});

test('the shared pnpm install body retries a failed or hung attempt once', () => {
  const install = workflow().jobs.typecheck.steps.find(s => s.name === 'Install pnpm dependencies');
  checkInstall(install.run, 'install --frozen-lockfile');
});

function checkInstall(body, args, checkCancel = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-pnpm-install-'));
  try {
    const log = path.join(dir, 'calls');
    // `timeout` runs the real command; pnpm fails with each listed exit code in turn.
    fs.writeFileSync(path.join(dir, 'pnpm'), [
      '#!/bin/sh',
      `echo "$*" >> '${log}'`,
      'if [ "$EXITS" = cancel ]; then exit 1; fi',
      `exit "$(echo "$EXITS" | cut -d' ' -f"$(($(wc -l < '${log}')))")"`,
    ].join('\n'), { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'sleep'), '#!/bin/sh\nif [ "$EXITS" = cancel ]; then kill -TERM "$PPID"; fi\n', { mode: 0o755 });
    const run = (exits) => {
      fs.rmSync(log, { force: true });
      const result = spawnSync('bash', ['-e', '-c', body], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, EXITS: exits } });
      return { status: result.status, calls: fs.readFileSync(log, 'utf8').trim().split('\n'), out: result.stdout };
    };
    assert.deepEqual(run('0'), { status: 0, calls: [args], out: '' });
    const recovered = run('124 0');
    assert.equal(recovered.status, 0);
    assert.deepEqual(recovered.calls, [args, args]);
    assert.match(recovered.out, /::warning::pnpm install attempt 1 of 2 failed with exit 124/);
    const failed = run('1 23');
    assert.equal(failed.status, 23, 'the second failure fails the step with its exit code');
    assert.deepEqual(failed.calls, [args, args], 'no third attempt');
    if (checkCancel) assert.deepEqual(run('cancel').calls, [args], 'no retry after cancellation');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('genuine failure and cancellation never green the aggregate', () => {
  const gate = workflow().jobs.verify.steps.find(s => s.name === 'Require every verification job');
  for (const result of ['failure', 'cancelled', 'timed_out']) {
    for (const key of ['UNIT_TESTS_RESULT', 'BUILD_AND_PACKAGE_RESULT', 'VITEST_RESULT', 'COCKPIT_BROWSER_RESULT']) {
      const env = { UNIT_TESTS_RESULT: 'success', BUILD_AND_PACKAGE_RESULT: 'success', VITEST_RESULT: 'success', COCKPIT_BROWSER_RESULT: 'success', CHANGE_SURFACE: 'full-matrix', BUMP_PR: 'false', [key]: result };
      assert.notEqual(runShell(gate.run, env).status, 0, `${key}=${result}`);
    }
  }
});

test('event routing keeps one PR verifier and preserves push/manual publication policy', () => {
  const { runInNewContext } = require('node:vm');
  const ci = workflow();
  for (const base of ['main']) {
    const authoritative = ['pull_request', 'pull_request_target'].filter(event => ci.on[event]?.branches.includes(base));
    assert.deepEqual(authoritative, ['pull_request']);
    assert.ok(ci.on.push.branches.includes(base));
  }
  assert.ok(Object.hasOwn(ci.on, 'workflow_dispatch'));
  for (const [event, ref, fork, prepare, publish] of [
    ['pull_request', 'refs/heads/main', false, true, false],
    ['pull_request', 'refs/heads/main', true, false, false],
    ['push', 'refs/heads/main', false, false, true],
    ['push', 'refs/heads/develop', false, false, false],
    ['workflow_dispatch', 'refs/heads/main', false, false, false],
  ]) {
    const github = { event_name: event, ref, repository: 'o/n', event: { pull_request: { head: { repo: { full_name: fork ? 'fork/n' : 'o/n' } } } } };
    assert.equal(runInNewContext(ci.jobs['prepare-pr-snapshot'].if, { github, cancelled: () => false, needs: { verify: { result: 'success' } } }), prepare);
    assert.equal(runInNewContext(ci.jobs['publish-snapshot'].if, { github, cancelled: () => false, needs: { verify: { result: 'success' } } }), publish);
  }
  const group = (pr, sha) => ci.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => runInNewContext(expression, {
    github: { workflow: 'CI', sha, ref: 'refs/heads/main', event: { pull_request: { number: pr } } }, inputs: {},
  }));
  assert.equal(group(7, 'old'), group(7, 'new'), 'superseded heads must compete');
  assert.notEqual(group(7, 'new'), group(8, 'new'), 'different PRs must not compete');
  assert.equal(cancelInProgress(ci, 'pull_request'), true);
});

test('main pushes keep running CI while other events retain cancellation', () => {
  const { runInNewContext } = require('node:vm');
  const ci = workflow();
  const group = sha => ci.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => runInNewContext(expression, {
    github: { workflow: 'CI', event_name: 'push', sha, ref: 'refs/heads/main', event: { pull_request: {} } }, inputs: {},
  }));
  assert.equal(group('old'), group('new'), 'main pushes retain one group and pending-run coalescing');
  for (const [event, cancels] of [['push', false], ['pull_request', true], ['workflow_dispatch', true], ['merge_group', true]]) {
    assert.equal(cancelInProgress(ci, event), cancels, `${event} cancellation policy`);
  }
});

test('PR dispatch and event share concurrency while native suites pin immutable inputs', () => {
  const { runInNewContext } = require('node:vm');
  const HEAD = 'a'.repeat(40);
  const evaluate = (value, context) => runInNewContext(value.slice(3, -2).replace(/needs\.([\w-]+)/g, "needs['$1']"), context);
  const config = workflow();
  assert.equal(config.on.workflow_dispatch.inputs.pr_number.required, false);
  function context(number, input, valid = 'true') {
    return { github: { workflow: 'CI', ref: 'refs/heads/release/v1.2.3', sha: HEAD, event: { pull_request: { number } } },
      needs: { 'pr-test-input': { outputs: { sha: number ? 'pinned-merge-sha' : '' } } },
      inputs: { pr_number: input }, steps: { 'resolve-dispatch': { outputs: { valid: input ? valid : '' } } }, format: (s, n) => s.replace('{0}', n) };
  }
  const group = ctx => config.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => runInNewContext(expression, ctx));
  assert.equal(group(context(42, '')), group(context(undefined, '42')));
  assert.notEqual(group(context(42, '')), group(context(undefined, '43')));
  for (const name of ['typecheck', 'unit-tests', 'build-and-package', 'vitest', 'cockpit-browser']) {
    const ref = config.jobs[name].steps.find(s => s.uses?.startsWith('actions/checkout@')).with.ref;
    assert.equal(evaluate(ref, context(undefined, '42')), 'refs/pull/42/merge');
    assert.equal(evaluate(ref, context(42, '')), ['vitest', 'cockpit-browser'].includes(name) ? 'pinned-merge-sha' : 'refs/pull/42/merge');
    assert.equal(evaluate(ref, context(undefined, '')), HEAD);
    assert.equal(evaluate(ref, context(undefined, '42', '')), HEAD);
  }
});

test('no workflow declares both pull_request and pull_request_target', () => {
  const dir = path.join(repoRoot, '.github/workflows');
  for (const name of fs.readdirSync(dir).filter(n => /\.ya?ml$/.test(n))) {
    const on = yaml.parse(fs.readFileSync(path.join(dir, name), 'utf8')).on;
    const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on || {});
    assert.ok(!(events.includes('pull_request') && events.includes('pull_request_target')), name);
  }
});

// Runs the Reject baseline growth script with stubbed modules. Returns each `git show` object it
// read, and fails unless it then calls the gate it loaded.
async function baselineGateSources(script, eventName) {
  const shown = [];
  let checked = false;
  const modules = {
    'node:fs': { writeFileSync: () => {} },
    'node:path': path,
    'node:child_process': { execFileSync: (command, args) => { shown.push(args.at(-1)); return ''; } },
  };
  const load = name => modules[name] ?? { checkPullRequest: async () => { checked = true; } };
  const run = new (async () => {}).constructor('require', 'context', 'github', 'core', 'process', script);
  await run(load, { eventName, sha: 'workflow-sha', payload: { pull_request: { base: { ref: 'main' } } } }, {}, {}, { env: { RUNNER_TEMP: os.tmpdir() } });
  assert.ok(checked, `${eventName} must call the gate it loaded`);
  return shown;
}

test('baseline growth is required through trusted pr-label-gates with default PR event types', async () => {
  const ci = workflow();
  const job = ci.jobs['pr-label-gates'];
  const checkIndex = job.steps.findIndex(step => step.name === 'Reject baseline growth');
  const checkoutIndex = job.steps.findIndex(step => step.uses?.startsWith('actions/checkout@'));
  assert.ok(checkIndex > checkoutIndex);
  const checkout = job.steps[checkoutIndex];
  assert.match(checkout.with.ref, /pull_request.base.sha/);
  assert.doesNotMatch(checkout.with.ref, /pull_request.head/);
  assert.equal(job.permissions.contents, 'read');
  assert.equal(job.permissions['pull-requests'], 'read');
  const check = job.steps[checkIndex];
  assert.equal(check.if, "github.event_name == 'pull_request' || steps['resolve-dispatch'].outputs.valid == 'true'");
  // The check measures from the merge base of the live base branch tip and the PR head, so only the events
  // that run it fetch history.
  const history = job.steps.findIndex(step => step.name === 'Fetch the history the baseline check compares');
  assert.ok(checkoutIndex < history && history < checkIndex);
  assert.equal(job.steps[history].if, check.if);
  assert.match(job.steps[history].run, /git fetch --no-tags --unshallow origin "\+refs\/heads\/\$\{BASE_REF\}:refs\/remotes\/origin\/\$\{BASE_REF\}"/);
  assert.match(job.steps[history].run, /git fetch --no-tags --unshallow origin "\$GITHUB_SHA"/);
  // The checkout is the event's base.sha, which can predate the gate; the fetched base branch tip cannot.
  // A dispatch runs at the dispatched PR head, so only the checked-out trusted base may supply its gate.
  assert.deepEqual(await baselineGateSources(check.with.script, 'pull_request'), ['refs/remotes/origin/main:.github/scripts/baseline-growth.cjs']);
  assert.deepEqual(await baselineGateSources(check.with.script, 'workflow_dispatch'), ['HEAD:.github/scripts/baseline-growth.cjs']);
  assert.ok(ci.jobs.preflight.needs.includes('pr-label-gates'));
  assert.ok(ci.jobs.verify.needs.includes('pr-label-gates'));
  assert.equal(ci.jobs.vitest.needs.includes('pr-label-gates'), false, 're-running a label gate must not re-run Vitest shards');
  assert.equal(ci.jobs['cockpit-browser'].needs.includes('pr-label-gates'), false);
  assert.equal(ci.on.pull_request.types, undefined, 'label changes must not cancel and restart CI');
});

test('the auto-merge qualification gate runs next to the baseline check from the same trusted commit with a pinned SDLC evaluator', async () => {
  const { runInNewContext } = require('node:vm');
  const ci = workflow();
  const job = ci.jobs['pr-label-gates'];
  const baselineIndex = job.steps.findIndex(step => step.name === 'Reject baseline growth');
  const sdlcCheckout = job.steps[baselineIndex + 1];
  const check = job.steps[baselineIndex + 2];
  assert.equal(sdlcCheckout.name, 'Check out pinned SDLC evaluator');
  assert.equal(check.name, 'Check auto-merge qualification');
  const { PINNED_SDLC_COMMIT, PINNED_SDLC_VERSION } = await import(require('node:url').pathToFileURL(path.join(repoRoot, '.ai/skills/auto-merge/check.mjs')).href);
  assert.equal(PINNED_SDLC_VERSION, '1.1.0');
  assert.equal(PINNED_SDLC_COMMIT, '3a73b279b82d7e3dde399b25b339c11241574fb5');
  const full = yaml.parse(fs.readFileSync(path.join(repoRoot, '.github/workflows/full-suite.yml'), 'utf8'));
  for (const [label, step] of [
    ['full-suite', full.jobs['unit-tests'].steps.find(s => s.name === 'Check out pinned SDLC evaluator')],
    ['pr-label-gates', sdlcCheckout],
    ['queue-admission', ci.jobs['queue-admission'].steps.find(s => s.name === 'Check out pinned SDLC evaluator')],
    ['unit-tests', ci.jobs['unit-tests'].steps.find(s => s.name === 'Check out pinned SDLC evaluator')],
    ['squeal-node-test', ci.jobs['squeal-node-test'].steps.find(s => s.name === 'Check out pinned SDLC evaluator')],
  ]) {
    assert.ok(step, `${label} checks out pinned SDLC evaluator`);
    assert.match(step.uses ?? '', /^actions\/checkout@[a-f0-9]{40}$/, label);
    assert.equal(step.with.repository, 'apptension/apptension-sdlc', label);
    assert.equal(step.with.ref, PINNED_SDLC_COMMIT, label);
    assert.equal(step.with['sparse-checkout'], 'plugins/apptension-sdlc/tools/sdlc-tools', label);
    assert.equal(step.with['persist-credentials'], false, label);
    assert.equal(step.with['fetch-depth'], 1, label);
  }
  for (const label of ['unit-tests', 'squeal-node-test']) {
    const stage = ci.jobs[label].steps.find(s => s.name === 'Stage pinned SDLC evaluator');
    assert.ok(stage, `${label} stages pinned SDLC evaluator`);
    assert.match(stage.run ?? '', /SDLC_TOOLS_DIR=.*sdlc-tools/);
  }
  const evalIf = (expr, event, valid, checkout, history, sdlcTools = 'success', cancelled = false) => runInNewContext(expr, {
    cancelled: () => cancelled,
    github: { event_name: event },
    steps: {
      checkout: { outcome: checkout },
      history: { outcome: history },
      'sdlc-tools': { outcome: sdlcTools },
      'resolve-dispatch': { outputs: { valid } },
    },
  });
  assert.equal(evalIf(check.if, 'pull_request', '', 'success', 'success', 'success'), true);
  assert.equal(evalIf(check.if, 'workflow_dispatch', 'true', 'success', 'success', 'success'), true);
  assert.equal(evalIf(check.if, 'workflow_dispatch', '', 'skipped', 'skipped', 'skipped'), false);
  assert.equal(evalIf(check.if, 'pull_request', '', 'failure', 'skipped', 'skipped'), false);
  assert.equal(evalIf(check.if, 'pull_request', '', 'success', 'failure', 'skipped'), false);
  assert.equal(evalIf(check.if, 'pull_request', '', 'success', 'success', 'failure'), false);
  assert.equal(evalIf(check.if, 'pull_request', '', 'success', 'success', 'success', true), false);

  const runScript = async (eventName, { hasGate = true, validCommit = true, hasOverlay = true } = {}) => {
    const shown = [];
    let checkedWith = null;
    const infos = [];
    const modules = {
      'node:fs': { mkdirSync: () => {}, writeFileSync: () => {} },
      'node:path': path,
      'node:child_process': {
        execFileSync: (_cmd, args) => {
          if (args[0] === 'rev-parse') {
            if (!validCommit) throw new Error('bad commit');
            return '';
          }
          if (args[0] === 'ls-tree') return hasOverlay ? '.ai/sdlc/overlay.yaml\n' : '';
          if (args[0] === 'cat-file') {
            if (!hasGate) throw new Error('missing');
            return '';
          }
          shown.push(args.at(-1));
          return '';
        },
      },
    };
    const load = name => modules[name] ?? { checkPullRequest: async opts => { checkedWith = opts; } };
    const run = new (async () => {}).constructor('require', 'context', 'github', 'core', 'process', check.with.script);
    await run(
      load,
      { eventName, sha: 'workflow-sha', payload: { pull_request: { base: { ref: 'main' } } } },
      {},
      { info: msg => infos.push(msg) },
      { env: { RUNNER_TEMP: os.tmpdir(), GITHUB_WORKSPACE: '/workspace' } },
    );
    return { shown, checkedWith, infos };
  };

  const sources = ['.github/scripts/baseline-growth.cjs', '.github/scripts/auto-merge-check.cjs', '.ai/skills/auto-merge/check.mjs'];
  const embedded = await runScript('pull_request', { hasOverlay: false });
  assert.deepEqual(embedded.shown, sources.map(s => `refs/remotes/origin/main:${s}`));
  sources.push('.ai/sdlc/overlay.yaml');
  const prRun = await runScript('pull_request');
  assert.deepEqual(prRun.shown, sources.map(s => `refs/remotes/origin/main:${s}`));
  assert.ok(prRun.checkedWith.script.endsWith(path.join('.ai', 'skills', 'auto-merge', 'check.mjs')));
  assert.equal(prRun.checkedWith.sdlcTools, path.join('/workspace', '.sdlc-tools-checkout', 'plugins', 'apptension-sdlc', 'tools', 'sdlc-tools'));

  const dispatchRun = await runScript('workflow_dispatch');
  assert.deepEqual(dispatchRun.shown, sources.map(s => `HEAD:${s}`));

  const predating = await runScript('pull_request', { hasGate: false });
  assert.equal(predating.checkedWith, null);
  assert.deepEqual(predating.shown, []);

  await assert.rejects(() => runScript('pull_request', { validCommit: false }), /bad commit/);
});

test('the patch check runs trusted workflow code after the history fetch for every PR base', async () => {
  const job = workflow().jobs['classify-pr'];
  const checkIndex = job.steps.findIndex(step => step.name === 'Require GitHub patches for changed text files');
  const historyIndex = job.steps.findIndex(step => step.name === 'Fetch the history the patch check compares');
  assert.ok(historyIndex >= 0 && checkIndex > historyIndex);
  const check = job.steps[checkIndex];
  assert.equal(check.if, "github.event_name == 'pull_request'");
  assert.equal(check.with.retries, 0);
  assert.deepEqual(await baselineGateSources(check.with.script, 'pull_request'), ['refs/remotes/origin/main:.github/scripts/missing-patches.cjs']);
});

test('the complexity gate runs the workflow commit and reads the pull request head as Git data', () => {
  const ci = workflow();
  const job = ci.jobs['complexity-gate'];
  const checkouts = job.steps.filter(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkouts.length, 1);
  // On pull_request github.sha is the synthetic merge commit and base.sha is the tip from when the PR
  // opened (which can lack scripts, hearsay-tools/cezarion#1834), so base.ref checks out the current tip
  // of the base branch. In a merge group github.sha is the combined commit, so the group's base SHA
  // supplies the trusted code there.
  assert.equal(checkouts[0].with.ref, '${{ github.event.merge_group.base_sha || github.event.pull_request.base.ref || github.sha }}');
  const { runInNewContext } = require('node:vm');
  // Actions expressions read a missing property as null, so optional chaining stands in for that.
  const ref = (event) => runInNewContext(checkouts[0].with.ref.replace(/^\$\{\{\s*|\s*\}\}$/g, '').replaceAll('.', '?.'), { github: { sha: 'workflow-sha', event } });
  assert.equal(ref({}), 'workflow-sha');
  assert.equal(ref({ pull_request: { base: { ref: 'main' } } }), 'main');
  assert.equal(ref({ merge_group: { base_sha: 'group-base-sha' } }), 'group-base-sha');
  assert.equal(checkouts[0].with['persist-credentials'], false);
  assert.equal(checkouts[0].with['fetch-depth'], 1);
  assert.doesNotMatch(JSON.stringify(job), /base\.sha|refs\/pull\/\{0\}\/merge|allow-unsafe-pr-checkout/);
  assert.deepEqual(job.permissions, { contents: 'read', 'pull-requests': 'read' });
  const install = job.steps.find(step => INSTALL_RUN.test(step.run ?? ''));
  assert.match(install.run, /--frozen-lockfile/);
  assert.match(install.run, /--ignore-scripts/);
  assert.ok(job.steps.indexOf(install) > job.steps.indexOf(checkouts[0]));
  assert.ok(ci.jobs.verify.needs.includes('complexity-gate'));
});

test('the complexity gate runs on pull requests, merge groups and bare dispatches, and verify never lets either of the first two skip it', () => {
  const { runInNewContext } = require('node:vm');
  const ci = workflow();
  const condition = ci.jobs['complexity-gate'].if.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const runs = (eventName, prNumber = '') => runInNewContext(condition, { github: { event_name: eventName }, inputs: { pr_number: prNumber } });
  assert.deepEqual(['pull_request', 'merge_group', 'push', 'workflow_dispatch'].map(event => runs(event)), [true, true, false, true]);
  assert.equal(runs('workflow_dispatch', '42'), false, 'a dispatched release PR changes manifests only');
  const gate = ci.jobs.verify.steps.find(step => step.name === 'Require every verification job');
  assert.equal(gate.env.COMPLEXITY_GATE_RESULT, "${{ needs['complexity-gate'].result }}");
  const verify = (event, result) => runShell(gate.run, {
    EVENT_NAME: event, COMPLEXITY_GATE_RESULT: result, UNIT_TESTS_RESULT: 'success', BUILD_AND_PACKAGE_RESULT: 'success', VITEST_RESULT: 'success',
    COCKPIT_BROWSER_RESULT: 'success', CHANGE_SURFACE: 'full-matrix', BUMP_PR: 'false',
  }).status;
  assert.equal(verify('pull_request', 'success'), 0);
  for (const result of ['failure', 'cancelled', 'skipped', '']) assert.notEqual(verify('pull_request', result), 0, result);
  for (const result of ['failure', 'cancelled', 'skipped', '']) assert.notEqual(verify('merge_group', result), 0, `merge_group ${result}`);
  assert.equal(verify('merge_group', 'success'), 0);
  assert.equal(verify('workflow_dispatch', 'skipped'), 0);
  assert.equal(verify('workflow_dispatch', 'success'), 0);
  assert.notEqual(verify('workflow_dispatch', 'failure'), 0);
});

// The step's own shell against a fixture: trusted scripts in the checkout, the pull request only as
// a ref, and a fake `gh` that answers with the pull request's live JSON.
function complexityGateFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cezar-complexity-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const over = `export function over(x) {\n${'  if (x) x++;\n'.repeat(20)}  return x;\n}\n`;
  // `shared` sits at complexity 19. Main and a pull request may each add one decision point, at opposite ends.
  const IF = 'if (x) x++;';
  const shared = (top, bottom) => `export function shared(x) {\n  ${top}\n${'  if (x) x++;\n'.repeat(18)}  ${bottom}\n  return x;\n}\n`;
  const small = 'export function small(x) { return x; }\n';
  const write = (file, source) => fs.writeFileSync(path.join(dir, file), source);
  const commit = (message) => { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Gate fixture');
  const scripts = path.join(dir, '.ai/skills/check-code-quality/scripts');
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of ['changed-functions', 'code-metrics', 'complexity-gate']) {
    fs.copyFileSync(path.join(repoRoot, `.ai/skills/check-code-quality/scripts/${name}.mjs`), path.join(scripts, `${name}.mjs`));
  }
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(dir, 'node_modules'));
  write('.gitignore', 'node_modules\n');
  write('a.ts', small + shared('// top', '// bottom'));
  const forkPoint = commit('base');
  git('checkout', '-q', '-b', 'pr');
  write('a.ts', small + shared('// top', '// bottom') + over);
  const head = commit('pull request');
  git('checkout', '-q', 'main');
  write('later.ts', 'export const later = 1;\n');
  write('a.ts', small + shared(IF, '// bottom'));
  const tip = commit('main moved on');
  git('remote', 'add', 'origin', dir);
  git('update-ref', 'refs/pull/7/head', head);
  git('update-ref', 'refs/remotes/origin/main', tip);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cezar-gate-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
if [ -n "$FAKE_PR_AFTER_FETCH" ] && [ -f "$PR_READ_MARKER" ]; then
  printf '%s\\n' "$FAKE_PR_AFTER_FETCH"
else
  touch "$PR_READ_MARKER"
  printf '%s\\n' "$FAKE_PR"
fi
`, { mode: 0o755 });
  const step = workflow().jobs['complexity-gate'].steps.find(candidate => candidate.name === 'Reject function complexity growth');
  const run = (env, cwd = dir) => spawnSync('bash', ['-e', '-c', step.run], { cwd, encoding: 'utf8', env: {
    PR_READ_MARKER: path.join(bin, 'pr-read'),
    PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GH_TOKEN: 'unused',
    GITHUB_REPOSITORY: 'owner/repo', PR_NUMBER: '7', EXPECTED_HEAD_SHA: head, EVENT_NAME: 'pull_request',
    GITHUB_SHA: 'synthetic-merge-sha', FAKE_PR: JSON.stringify({ head: { sha: head }, labels: [] }), ...env,
  } });
  // A pull request from the fork point that adds the one bottom decision point, and the merge group
  // that the queue builds from the base tip and that pull request.
  const queued = (number) => {
    git('checkout', '-q', '-b', `pr${number}`, forkPoint);
    write('a.ts', small + shared('// top', IF));
    const prHead = commit('bottom decision point');
    git('update-ref', `refs/pull/${number}/head`, prHead);
    git('checkout', '-q', '-b', `group${number}`, 'main');
    git('merge', '-q', '--no-edit', `pr${number}`);
    const groupHead = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    return { prHead, groupHead };
  };
  const group = (groupHead, number, env = {}, cwd = dir) => run({
    EVENT_NAME: 'merge_group', GROUP_BASE_SHA: tip, GROUP_HEAD_SHA: groupHead, GITHUB_SHA: groupHead,
    GROUP_HEAD_REF: `refs/heads/gh-readonly-queue/main/pr-${number}-${groupHead}`, PR_NUMBER: '', EXPECTED_HEAD_SHA: '', ...env,
  }, cwd);
  return { dir, git, run, head, tip, forkPoint, queued, group };
}

test('the complexity gate step compares the pull request with the merge base of the current base tip, without checking it out', (t) => {
  const f = complexityGateFixture(t);
  const failed = f.run({});
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /over: complexity 21 \(new function; limit 20\)/);
  assert.match(failed.stdout, /For an owner-approved increase, the owner adds the baseline-growth label, then re-runs the failed complexity-gate job\./);
  assert.doesNotMatch(failed.stdout, /later/, 'a change that landed on the base after the fork point is not the pull request\'s');
  assert.equal(f.git('rev-parse', 'HEAD'), f.tip, 'the head is fetched, never checked out');
  assert.equal(f.git('status', '--porcelain'), '');
});

test('the baseline-growth label read live approves the growth, and a stale or moved head fails the step', (t) => {
  const f = complexityGateFixture(t);
  const labelled = f.run({ FAKE_PR: JSON.stringify({ head: { sha: f.head }, labels: [{ name: 'baseline-growth' }] }) });
  assert.equal(labelled.status, 0, labelled.stdout + labelled.stderr);
  assert.match(labelled.stdout, /approved by the baseline-growth label; owner merge required/);
  const stale = f.run({ FAKE_PR: JSON.stringify({ head: { sha: 'a'.repeat(40) }, labels: [] }) });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /changed after this run started/);
  const moved = f.run({ FAKE_PR_AFTER_FETCH: JSON.stringify({ head: { sha: f.forkPoint }, labels: [] }),
    PR_READ_MARKER: path.join(f.dir, '.git', 'moved-pr-read') });
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /changed during the fetch/);
});

test('a merge group is gated against the base tip it lands on, so two pull requests that pass alone cannot add up to growth', (t) => {
  const f = complexityGateFixture(t);
  const { prHead, groupHead } = f.queued(8);
  // Alone, the pull request takes `shared` from 19 to 20, which the limit allows.
  const alone = f.run({ PR_NUMBER: '8', EXPECTED_HEAD_SHA: prHead, FAKE_PR: JSON.stringify({ head: { sha: prHead }, labels: [] }) });
  assert.equal(alone.status, 0, alone.stdout + alone.stderr);
  // Main already took it to 20, so the combined commit has 21.
  const combined = f.group(groupHead, 8);
  assert.equal(combined.status, 1, combined.stdout + combined.stderr);
  assert.match(combined.stdout, /shared: complexity 21 \(was 20 at the merge base; limit 20\)/);
  assert.match(combined.stdout, /For an owner-approved increase, the owner adds the baseline-growth label, then re-runs the failed complexity-gate job\./);
  assert.equal(f.git('rev-parse', 'HEAD'), f.tip, 'the group head is fetched, never checked out');
  assert.equal(f.git('status', '--porcelain'), '');
});

test('a merge group reads the baseline-growth label of the one pull request its ref names, and fails closed on any other ref', (t) => {
  const f = complexityGateFixture(t);
  const { groupHead } = f.queued(8);
  const labelled = { FAKE_PR: JSON.stringify({ head: { sha: groupHead }, labels: [{ name: 'baseline-growth' }] }) };
  const approved = f.group(groupHead, 8, labelled);
  assert.equal(approved.status, 0, approved.stdout + approved.stderr);
  assert.match(approved.stdout, /approved by the baseline-growth label; owner merge required/);
  for (const ref of ['refs/heads/gh-readonly-queue/main/pr-8', `refs/heads/gh-readonly-queue/dev/pr-8-${groupHead}`, `pr-8-${groupHead}`, '']) {
    const refused = f.group(groupHead, 8, { ...labelled, GROUP_HEAD_REF: ref });
    assert.equal(refused.status, 1, `${ref}: ${refused.stdout}${refused.stderr}`);
  }
  const unlabelled = f.group(groupHead, 8);
  assert.equal(unlabelled.status, 1, 'the label is read live, and its absence blocks the group');
  const missing = f.group('0'.repeat(40), 8);
  assert.notEqual(missing.status, 0, 'a group head that cannot be fetched fails the step');
});

test('a bare dispatch gates the dispatched commit against main', (t) => {
  const f = complexityGateFixture(t);
  f.git('checkout', '-q', '--detach', f.head);
  const result = f.run({ EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: f.head, PR_NUMBER: '', EXPECTED_HEAD_SHA: '' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /over: complexity 21 \(new function; limit 20\)/);
});

// The gate job's own checkout of `ref` from the fixture, as actions/checkout fetches it: a depth of 0
// fetches every branch and tag, any other depth fetches that many commits of `ref`. Then the job's
// history step, when its condition holds for `event`.
function gateCheckout(t, f, ref, event) {
  const { runInNewContext } = require('node:vm');
  const steps = workflow().jobs['complexity-gate'].steps;
  const depth = steps.find(step => step.uses?.startsWith('actions/checkout@')).with['fetch-depth'];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cezar-gate-checkout-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: work, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  git('remote', 'add', 'origin', `file://${f.dir}`);
  if (depth === 0) git('fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*');
  else git('fetch', '-q', '--no-tags', `--depth=${depth}`, 'origin', ref);
  git('checkout', '-q', '--detach', ref);
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(work, 'node_modules'));
  const history = steps.find(step => step.name === 'Fetch the history the gate compares');
  if (history && runInNewContext(history.if, { github: { event_name: event } })) {
    const fetched = spawnSync('bash', ['-e', '-c', history.run], { cwd: work, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(fetched.status, 0, fetched.stderr);
  }
  return { work, git };
}

test('every complexity gate event works from a one-commit checkout and never fetches unrelated branches', (t) => {
  const f = complexityGateFixture(t);
  // A branch the gates never compare, like the large unmerged branches on the real remote.
  f.git('checkout', '-q', '-b', 'unrelated', f.forkPoint);
  fs.writeFileSync(path.join(f.dir, 'unrelated.bin'), 'x'.repeat(4096));
  f.git('add', '-A');
  f.git('commit', '-qm', 'unrelated');
  const unrelated = f.git('rev-parse', 'HEAD');
  f.git('checkout', '-q', 'main');
  const { prHead, groupHead } = f.queued(8);
  const lacksUnrelated = ({ git }) => assert.ok(!git('rev-list', '--all').split('\n').includes(unrelated), 'an unrelated branch was fetched');

  const pr = gateCheckout(t, f, f.tip, 'pull_request');
  const failed = f.run({}, pr.work);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /over: complexity 21 \(new function; limit 20\)/);
  assert.doesNotMatch(failed.stdout, /later/, 'the merge base is the fork point, as with full history');
  lacksUnrelated(pr);

  const queue = gateCheckout(t, f, f.tip, 'merge_group');
  const combined = f.group(groupHead, 8, {}, queue.work);
  assert.equal(combined.status, 1, combined.stdout + combined.stderr);
  assert.match(combined.stdout, /shared: complexity 21 \(was 20 at the merge base; limit 20\)/);
  assert.equal(queue.git('rev-parse', '--is-shallow-repository'), 'true', 'a merge group reads no history beyond its base');
  assert.notEqual(queue.git('cat-file', '-t', prHead), '', 'the group head brings the pull request commit');
  lacksUnrelated(queue);

  const dispatch = gateCheckout(t, f, f.head, 'workflow_dispatch');
  const bare = f.run({ EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: f.head, PR_NUMBER: '', EXPECTED_HEAD_SHA: '' }, dispatch.work);
  assert.equal(bare.status, 1, bare.stdout + bare.stderr);
  assert.match(bare.stdout, /over: complexity 21 \(new function; limit 20\)/);
  lacksUnrelated(dispatch);
});

test('clone gate uses trusted tooling and is required for PRs and merge groups', () => {
  const ci = workflow();
  const gate = ci.jobs['clone-gate'];
  const complexity = ci.jobs['complexity-gate'];
  assert.deepEqual(gate.steps.slice(0, 5), complexity.steps.slice(0, 5));
  assert.equal(complexity.steps[1].if, "github.event_name != 'merge_group'");
  assert.equal(gate.if, complexity.if);
  assert.deepEqual(gate.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.ok(ci.jobs.verify.needs.includes('clone-gate'));
  const step = gate.steps.at(-1);
  assert.match(step.run, /git fetch --no-tags origin/);
  assert.match(step.run, /EXPECTED_HEAD_SHA/);
  assert.match(step.run, /base="\$GROUP_BASE_SHA"/);
  assert.match(step.run, /head="\$GROUP_HEAD_SHA"/);
  assert.match(step.run, /node \.github\/scripts\/check-clones.cjs --base "\$base" --head "\$head"/);
  const verify = ci.jobs.verify.steps[0];
  assert.equal(verify.env.CLONE_GATE_RESULT, "${{ needs['clone-gate'].result }}");
  for (const event of ['pull_request', 'merge_group']) {
    for (const status of ['failure', 'cancelled', 'skipped']) {
      assert.notEqual(runShell(verify.run, { EVENT_NAME: event, CLONE_GATE_RESULT: status }).status, 0);
    }
  }
});

// The two source suites and package build share prerequisites, never each other.
test('unit groups and build/package run in parallel without changing suite membership', () => {
  const ci = workflow();
  const unit = ci.jobs['unit-tests'];
  const build = ci.jobs['build-and-package'];
  assert.deepEqual(unit.needs, ['queue-proof', 'pr-test-input']);
  assert.deepEqual(unit.needs, build.needs);
  assert.equal(unit.if, build.if);
  assert.deepEqual(unit.strategy, { 'fail-fast': false, matrix: { suite: ['package', 'scripts'] } });
  assert.ok(ci.jobs.verify.needs.includes('unit-tests'));
  assert.equal(ci.jobs.verify.steps[0].env.UNIT_TESTS_RESULT, "${{ needs['unit-tests'].result }}");
  const scripts = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'))).scripts;
  assert.equal(scripts['test:unit'], `${scripts['test:unit:package']} && ${scripts['test:unit:scripts']}`);
  assert.equal(scripts['test:unit:package'], 'npm run test:unit -w @wjarka/cezarion');
  assert.equal(scripts['test:unit:scripts'], 'node --import ./scripts/test-home-env.mjs --test .github/scripts/*.test.cjs scripts/*.test.mjs .ai/skills/*/scripts/*.test.mjs');
});

test('both gates name a full rerun for an abandoned need and stay silent otherwise', () => {
  const ci = workflow();
  const gates = [
    [ci.jobs.verify.steps.find(step => step.name === 'Require every verification job'), 'PREFLIGHT_RESULT', 'Review preflight'],
    [ci.jobs.preflight.steps.find(step => step.name === 'Require preflight checks'), 'TYPECHECK_RESULT', 'Typecheck'],
  ];
  for (const [gate, variable, job] of gates) {
    const abandoned = runShell(gate.run, { [variable]: 'abandoned', GITHUB_RUN_ID: '42670804913' });
    assert.notEqual(abandoned.status, 0, job);
    assert.equal(abandoned.stdout, `::error::${job} was never created (abandoned). Re-run failed jobs cannot recreate it: run a full rerun (gh run rerun 42670804913) or push a new head.\n`);
    const failed = runShell(gate.run, { [variable]: 'failure', GITHUB_RUN_ID: '42670804913' });
    assert.notEqual(failed.status, 0, job);
    assert.doesNotMatch(failed.stdout, /abandoned/);
  }
});

test('only eligible PRs share one read-only inventory, independent of the advisory shadow', () => {
  const { runInNewContext } = require('node:vm');
  const { jobs } = workflow();
  const plan = jobs['vitest-inventory'];
  assert.deepEqual(plan.needs, ['change-surface', 'classify-pr', 'pr-test-input']);
  assert.deepEqual(plan.permissions, { contents: 'read' });
  const runs = (event, surface = 'full-matrix', bump = 'false', input = 'success') =>
    runInNewContext(plan.if.replace(/needs\.([\w-]+)/g, "needs['$1']"), {
      github: { event_name: event }, cancelled: () => false, needs: {
        'pr-test-input': { result: input }, 'change-surface': { outputs: { surface } }, 'classify-pr': { outputs: { bump_pr: bump } },
      },
    });
  assert.equal(runs('pull_request'), true);
  for (const event of ['push', 'merge_group', 'workflow_dispatch']) assert.equal(runs(event), false);
  for (const surface of ['docs-only', 'infra-only']) assert.equal(runs('pull_request', surface), false);
  assert.equal(runs('pull_request', 'full-matrix', 'true'), false);
  assert.equal(runs('pull_request', 'full-matrix', 'false', 'failure'), false);
  assert.deepEqual(plan.steps[0].with, { ref: '${{ needs.pr-test-input.outputs.sha }}', 'persist-credentials': false, 'fetch-depth': 100 });
  const setupMinutes = plan.steps.reduce((sum, step) => sum + (step['timeout-minutes'] ?? 0), 0);
  assert.ok(plan['timeout-minutes'] >= setupMinutes + 5 + 10, 'room for setup retries, node-dist and inventory');
  const collect = jobs.vitest.steps.find(s => s.id === 'collect_pr');
  assert.deepEqual(plan.steps.slice(1, -1), jobs.vitest.steps.slice(2, jobs.vitest.steps.indexOf(collect)));
  const select = plan.steps.at(-1);
  assert.equal(select.env.PR_BASE, collect.env.PR_BASE);
  assert.equal(select.run, 'node scripts/test-changed.mjs --ci --base="$PR_BASE" --write-inventory');
  assert.equal(plan.outputs.inventory, '${{ steps.select.outputs.inventory }}');
  assert.equal(select.id, 'select');
  assert.match(collect.run, /--read-inventory -- --shard=/);
  const output = (result, inventory) => runInNewContext(collect.env.VITEST_INVENTORY.slice(3, -2).replaceAll('needs.vitest-inventory', 'plan'), {
    plan: { result, outputs: { inventory } },
  });
  assert.equal(output('success', 'shared'), 'shared');
  assert.equal(output('success', 'full'), 'full');
  assert.equal(output('success', ''), '');
  // A failed job can have emitted a partial or full fallback before it failed.
  // No shard may succeed on that output and survive a failed-jobs-only rerun.
  for (const result of ['failure', 'skipped', 'cancelled']) {
    for (const value of ['partial', 'full']) assert.equal(output(result, value), '');
  }
});
