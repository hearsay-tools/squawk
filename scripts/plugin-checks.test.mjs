import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import yaml from 'yaml';
import { RELEASE_MANIFEST_DIRS } from '../packages/cezar/src/release/manifests.ts';
import { LIMITS, pack, run } from './plugin-checks.mjs';
import { listedPlugins, readPlugins } from './plugin-list.mjs';

const template = { name: 'template', repository: 'hearsay-tools/squawk-plugin-template', commit: 'a'.repeat(40) };
const other = { name: 'other', repository: 'hearsay-tools/squawk-plugin-other', commit: 'b'.repeat(40) };
const COMPAT = 'exec -- hsq plugins compat --squawk /squawk.tgz';

/** Runs the check with fakes. `fail` maps the start of a call to how often it fails. */
async function check({ plugins = [template], manifest = { devDependencies: { '@playwright/test': '1.0.0' } }, fail = {}, error = { status: 1 } } = {}) {
  const calls = [], limits = [], left = { ...fail };
  let root;
  const act = (folder, call, timeout) => {
    root = dirname(folder);
    calls.push(call);
    limits.push(timeout / 60_000);
    assert.ok(timeout > 0, 'runNpm stops at once without a limit');
    const key = Object.keys(left).find(start => call.startsWith(start) && left[start] > 0);
    if (key) { left[key] -= 1; throw Object.assign(new Error(`Command failed: ${call}`), error); }
  };
  const outcome = await run(plugins, '/squawk.tgz', {
    log: () => {},
    fetch: (folder, { commit }, timeout) => {
      act(folder, `fetch ${commit}`, timeout);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'package.json'), JSON.stringify(manifest));
    },
    npm: async (folder, args, { timeout }) => act(folder, args.join(' '), timeout),
  }).then(passed => ({ passed }), failure => ({ failure: failure.message }));
  assert.equal(existsSync(root), false, 'the work folder is gone');
  return { calls, limits, ...outcome };
}

const DOWNLOADS = [
  `fetch ${template.commit}`, 'ci --no-audit --no-fund',
  'install --no-save --no-audit --no-fund --ignore-scripts /squawk.tgz', 'exec -- playwright install chromium',
];
const CHECKS = [COMPAT, 'run typecheck', 'run check:package'];

test('a plugin is built, tested, type checked and package checked with the given Squawk', async () => {
  const { calls, passed } = await check();
  assert.deepEqual(calls, [...DOWNLOADS, ...CHECKS]);
  assert.match(passed[0], /^The plugin "template" \(hearsay-tools\/squawk-plugin-template@a{9}\) passed in \d+ s\.$/);
});

test('a plugin without Playwright gets no browser, and one with large files its own time for the download', async () => {
  const { calls, limits } = await check({ manifest: { devDependencies: { vitest: '1.0.0' } }, plugins: [{ ...template, fetchMinutes: 2 }] });
  assert.deepEqual(calls, [...DOWNLOADS.slice(0, 3), ...CHECKS]);
  assert.deepEqual(limits.slice(0, 2), [2, LIMITS.install]);
  assert.ok((await check({ manifest: { devDependencies: { playwright: '1.0.0' } } })).calls.includes(DOWNLOADS[3]));
});

for (const [index, call] of DOWNLOADS.entries()) {
  test(`a failed download runs once more, and a second failure does not blame the change: ${call}`, async () => {
    assert.deepEqual((await check({ fail: { [call]: 1 } })).calls, [...DOWNLOADS.slice(0, index + 1), ...DOWNLOADS.slice(index), ...CHECKS]);
    const { calls, failure } = await check({ fail: { [call]: 2 }, error: { timedOut: 60_000 } });
    assert.deepEqual(calls, [...DOWNLOADS.slice(0, index + 1), call], 'no check runs');
    assert.match(failure, /did not finish within 1 min, two times/);
    assert.match(failure, /does not say that your change broke it\. Run this job again\.$/);
    assert.doesNotMatch(failure, /the usual cause is your change/);
  });
}

for (const call of CHECKS) {
  test(`a failed check names the plugin and what to do, and does not run again: ${call}`, async () => {
    const { calls, failure } = await check({ fail: { [call]: 1 } });
    assert.deepEqual(calls, [...DOWNLOADS, ...CHECKS.slice(0, CHECKS.indexOf(call) + 1)]);
    assert.match(failure, /ended with code 1 for the plugin "template" \(hearsay-tools\/squawk-plugin-template@a{9}\)/);
    assert.match(failure, /the usual cause is your change: undo the part that broke the plugin, or make a planned break \(docs\/sdlc\/ci\.md § Plugin check\)/);
    assert.match(failure, /If the output shows a cause outside your change, run this job again\.$/);
  });
}

test('a broken plugin does not hide the result of the next one', async () => {
  const { calls, failure } = await check({ plugins: [template, other], fail: { [COMPAT]: 2 } });
  assert.equal(calls.filter(call => call === COMPAT).length, 2);
  assert.deepEqual(failure.split('\n').map(line => /the plugin "(\w+)"/.exec(line)[1]), ['template', 'other']);
});

test('the commit comes from the repository of the list', async t => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-checks-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'remote', 'squawk-plugin-template.git');
  mkdirSync(source, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: source, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(source, 'package.json'), '{}');
  git('add', '.');
  git('commit', '-qm', 'Start');
  const commit = git('rev-parse', 'HEAD');
  const config = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${join(root, 'remote')}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/hearsay-tools/' };
  const before = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  Object.assign(process.env, config);
  const heads = [];
  await run([{ ...template, commit }], '/squawk.tgz', {
    log: () => {},
    npm: async folder => { heads.push(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim(), existsSync(join(folder, 'package.json'))); },
  });
  assert.deepEqual([...new Set(heads)], [commit, true]);
});

test('the packed folder holds the plugin list and Squawk under its public name, and the checkout does not change', async t => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-checks-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of Object.values(RELEASE_MANIFEST_DIRS)) {
    mkdirSync(join(root, dir), { recursive: true });
    copyFileSync(join(import.meta.dirname, '..', dir, 'package.json'), join(root, dir, 'package.json'));
  }
  mkdirSync(join(root, '.github'));
  writeFileSync(join(root, '.github/plugin-checks.json'), JSON.stringify([template]));
  const manifest = join(root, RELEASE_MANIFEST_DIRS.cezar, 'package.json');
  const source = readFileSync(manifest, 'utf8');
  await pack(join(root, 'out'), root);
  assert.deepEqual(readPlugins(readFileSync(join(root, 'out/plugin-checks.json'), 'utf8')), [template]);
  const packed = JSON.parse(execFileSync('tar', ['-xzOf', join(root, 'out/squawk.tgz'), 'package/package.json'], { encoding: 'utf8' }));
  assert.deepEqual([packed.name, packed.version], ['@hearsay-tools/squawk', `${JSON.parse(source).version}-pr0.1`]);
  assert.equal(readFileSync(manifest, 'utf8'), source);
});

const { jobs } = yaml.parse(readFileSync(join(import.meta.dirname, '../.github/workflows/ci.yml'), 'utf8'));
const job = jobs['plugin-check'];

test('the CI job gives the code of a plugin no write access, no secret and no Git credential', () => {
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.equal(job.steps.find(step => step.uses?.startsWith('actions/checkout@')).with['persist-credentials'], false);
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|github\.token|GITHUB_TOKEN/);
});

test('the CI job tests the package that build-and-package built, also when only this job runs again', () => {
  assert.ok(job.needs.includes('build-and-package'));
  const { outputs, steps: build } = jobs['build-and-package'];
  // A dispatched release pull request builds its merge commit, not the commit of the run.
  assert.equal(outputs.commit, '${{ steps.checkout.outputs.commit }}');
  assert.ok(build.find(step => step.id === 'checkout').uses.startsWith('actions/checkout@'));
  assert.equal(job.steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref, '${{ needs.build-and-package.outputs.commit }}');
  const upload = build.find(step => step.with?.name === 'plugin-check-squawk');
  const download = job.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with.name, upload.with.name);
  assert.equal(upload.with.overwrite, true);
  const at = command => build.findIndex(step => step.run === command);
  assert.ok(at('npm run build') >= 0 && at('npm run build') < at('node scripts/plugin-checks.mjs --pack "$RUNNER_TEMP/plugin-check"'));
  for (const step of [upload, download]) assert.equal(step.with.path, '${{ runner.temp }}/plugin-check');
  assert.equal(job.steps.at(-1).run, 'node scripts/plugin-checks.mjs --packed "$RUNNER_TEMP/plugin-check" --plugin "$PLUGIN"');
  assert.deepEqual(job.steps.at(-1).env, { PLUGIN: '${{ matrix.plugin }}' });
});

test('each plugin of the list has its own CI job, from the list of the commit that was built', () => {
  assert.deepEqual(job.strategy, { 'fail-fast': false, matrix: { plugin: '${{ fromJSON(needs.build-and-package.outputs.plugins) }}' } });
  const { outputs, steps } = jobs['build-and-package'];
  assert.equal(outputs.plugins, '${{ steps.plugins.outputs.names }}');
  assert.match(steps.find(step => step.id === 'plugins').run, /^names="\$\(node scripts\/plugin-list\.mjs\)"\necho "names=\$names" >> "\$GITHUB_OUTPUT"\n$/);
});

test('the CI job runs for each change that runs the full tests, a release bump included', () => {
  const runs = ({ surface = 'full-matrix', build = 'success', cancelled = false }) => runInNewContext(
    job.if.replace(/^\$\{\{|\}\}$/g, '').replace(/needs\.([\w-]+)/g, "needs['$1']"),
    { cancelled: () => cancelled, needs: { 'build-and-package': { result: build }, 'change-surface': { outputs: { surface } } } });
  assert.equal(runs({}), true);
  for (const surface of ['docs-only', 'infra-only', '']) assert.equal(runs({ surface }), false, surface);
  for (const build of ['failure', 'skipped', 'cancelled']) assert.equal(runs({ build }), false, build);
  assert.equal(runs({ cancelled: true }), false);
});

test('the limits of the script end before the limit of the CI job', () => {
  const { fetch, install, squawk, browser, ...checks } = LIMITS;
  for (const { name, fetchMinutes = fetch } of listedPlugins()) {
    const minutes = 2 * (fetchMinutes + install + squawk + browser) + Object.values(checks).reduce((sum, limit) => sum + limit, 0);
    assert.ok(minutes + 5 <= job['timeout-minutes'], `${name} needs ${minutes} min, and 5 min for the setup`);
  }
});

test('the build and plugin job budgets together fit inside the merge queue timeout', () => {
  const admission = readFileSync(join(import.meta.dirname, '../.github/scripts/merge-queue-admission.cjs'), 'utf8');
  const queueMinutes = Number(admission.match(/check_response_timeout_minutes !== (\d+)/)[1]);
  const minutes = jobs['build-and-package']['timeout-minutes'] + job['timeout-minutes'];
  assert.ok(minutes < queueMinutes, `build and plugins need ${minutes} min, queue allows ${queueMinutes}`);
});
