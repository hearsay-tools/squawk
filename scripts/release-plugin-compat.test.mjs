import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import yaml from 'yaml';
import { PLUGIN_AUTHOR_USAGE } from '../packages/cezar/src/plugin/author-cli.ts';
import { bundledWebhooks, npmIn, rangeProblem, releasedAs, run } from './release-plugin-compat.mjs';

const SQUAWK = '@hearsay-tools/squawk';
const PLUGIN = '@hearsay-tools/squawk-plugin-webhooks';
/** The range of plugin 1.0.0. */
const RANGE = '>=0.19.0-nightly.20261223.122 <0.19.0 || >0.19.0 <0.21.0';
const plugin = (range = RANGE) => ({ version: '1.0.0', range });

test('a release candidate is checked as itself and as the stable version it becomes', () => {
  assert.deepEqual(releasedAs('0.21.0-rc.1'), ['0.21.0-rc.1', '0.21.0']);
  assert.deepEqual(releasedAs('0.20.0-rc.12'), ['0.20.0-rc.12', '0.20.0']);
  // No stable version of that number comes from a nightly or a preview.
  assert.deepEqual(releasedAs('0.19.0-nightly.20261224.123'), ['0.19.0-nightly.20261224.123']);
  assert.deepEqual(releasedAs('0.19.0-pr5793.11929'), ['0.19.0-pr5793.11929']);
  assert.deepEqual(releasedAs('0.20.0'), ['0.20.0']);
});

test('the range check stops a candidate whose stable version the plugin refuses', () => {
  assert.equal(rangeProblem(plugin(), '0.20.0-rc.1'), undefined);
  assert.equal(rangeProblem(plugin(), '0.19.1-rc.2'), undefined);
  // The plugin accepts this candidate, and refuses the stable 0.19.0 that it becomes.
  assert.match(rangeProblem(plugin(), '0.19.0-rc.9'), /refuses Squawk 0\.19\.0 \(candidate 0\.19\.0-rc\.9\)/);
  const message = rangeProblem(plugin(), '0.21.0-rc.1');
  assert.match(message, /squawk-plugin-webhooks 1\.0\.0 refuses Squawk 0\.21\.0-rc\.1 and 0\.21\.0 \(candidate 0\.21\.0-rc\.1\)/);
  assert.ok(message.includes(JSON.stringify(RANGE)));
  assert.match(message, /Release a plugin version that accepts Squawk 0\.21\.0-rc\.1 and 0\.21\.0, then run this job again/);
});

test('a nightly is checked as itself only', () => {
  // Plugin 1.0.0 refuses the stable 0.19.0 and accepts this nightly of the same number.
  assert.equal(rangeProblem(plugin(), '0.19.0-nightly.20261224.123'), undefined);
  assert.match(rangeProblem(plugin(), '0.19.0-nightly.20261222.121'), /refuses Squawk 0\.19\.0-nightly\.20261222\.121 \(/);
});

test('a plugin whose range Squawk cannot read is refused', () => {
  assert.match(rangeProblem({ version: '1.0.0' }, '0.20.0-rc.1'), /engines\.squawk is undefined/);
  assert.match(rangeProblem(plugin('newest'), '0.20.0-rc.1'), /engines\.squawk is "newest"/);
});

const HELP_WITH_TOOLS = `usage: hsq plugins [--json]\n${PLUGIN_AUTHOR_USAGE.synopsis}`;
const HELP_WITHOUT_TOOLS = 'usage: hsq plugins [--json]\n       hsq plugins install <source>';
/** The scripts of a plugin that starts its browser tests with the tools of Squawk. */
const SQUAWK_TOOLS = { 'test:modules': 'vitest run', 'test:built': 'npm run test:modules && playwright test', 'test:compat': 'hsq plugins compat' };
/** The scripts of plugin 1.0.2 and older, which has its own test tools. */
const OWN_TOOLS = { 'test:compat': 'node scripts/compat.mjs' };

/** An installed Squawk that only answers `hsq plugins --help`. */
function fakeSquawk(prefix, folder, hsq) {
  const root = join(prefix, 'node_modules', SQUAWK);
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ bin: { hsq: 'hsq.cjs' } }));
  writeFileSync(join(root, 'hsq.cjs'), hsq);
}
const printsHelp = help => `if (process.argv.slice(2).join(' ') === 'plugins --help') console.log(${JSON.stringify(help)}); else process.exit(2);`;

/** Runs the check with fakes: no network, and the calls in their order. */
async function check(version, { bundled, hsq = printsHelp(HELP_WITH_TOOLS), scripts = SQUAWK_TOOLS, range = RANGE, shown = JSON.stringify({ version: '1.0.0', engines: { squawk: range } }), fail, error = { status: 1 }, name = SQUAWK } = {}) {
  const calls = [], logs = [];
  let root;
  const act = call => {
    calls.push(call);
    if (fail && call.startsWith(fail)) throw Object.assign(new Error(`Command failed: ${call}`), error);
  };
  const outcome = await run({ name, version }, {
    log: line => logs.push(line),
    install: async (prefix, spec) => {
      root = dirname(prefix);
      act(`install ${spec}`);
      fakeSquawk(prefix, bundled ?? 'dist', hsq);
    },
    clone: (tag, folder) => {
      act(`clone ${tag}`);
      mkdirSync(folder);
      writeFileSync(join(folder, 'package.json'), JSON.stringify({ scripts }));
    },
    npm: async (cwd, args, { timeout }) => {
      assert.ok(timeout > 0, 'runNpm stops at once without a limit');
      act(`${cwd === root ? 'root' : 'plugin'}: npm ${args.join(' ')}`);
      return args[0] === 'view' ? shown : undefined;
    },
  }).then(result => ({ result }), failure => ({ failure: failure.message }));
  if (root) assert.equal(existsSync(root), false, 'the work folder is gone');
  return { calls, logs, ...outcome };
}

const EVERY_TEST = [
  'install @hearsay-tools/squawk@0.20.0-rc.1',
  `root: npm view ${PLUGIN}@latest version engines --json --prefer-online`,
  'clone v1.0.0',
  'plugin: npm ci --no-audit --no-fund',
  'plugin: npm exec -- playwright install --with-deps chromium',
  `plugin: npm run test:compat -- --squawk 0.20.0-rc.1 --plugin ${PLUGIN}@1.0.0`,
];
const SHORT_WAY = EVERY_TEST.map(call => call.startsWith('plugin: npm exec') ? 'plugin: npm pkg set scripts.test:built=npm run test:modules' : call);

for (const [what, squawk, scripts] of [
  ['a candidate with the test tools, and a plugin that uses them', HELP_WITH_TOOLS, SQUAWK_TOOLS],
  ['a candidate with the test tools, and a plugin with its own', HELP_WITH_TOOLS, OWN_TOOLS],
  ['a candidate without the test tools, and a plugin with its own', HELP_WITHOUT_TOOLS, OWN_TOOLS],
]) {
  test(`${what}: the released plugin runs all its tests, from its tag`, async () => {
    const { calls, result, failure } = await check('0.20.0-rc.1', { hsq: printsHelp(squawk), scripts });
    assert.equal(failure, undefined);
    assert.equal(result, `The server, screen and browser tests of ${PLUGIN} 1.0.0 passed with Squawk 0.20.0-rc.1.`);
    assert.deepEqual(calls, EVERY_TEST);
  });
}

const OLD_CANDIDATE = { hsq: printsHelp(HELP_WITHOUT_TOOLS) };

test('a candidate without the test tools that the plugin uses runs the server and screen tests, and the result says so', async () => {
  const { calls, result } = await check('0.20.0-rc.1', OLD_CANDIDATE);
  assert.match(result, /^The server and screen tests of \S+ 1\.0\.0 passed with Squawk 0\.20\.0-rc\.1\. No browser test ran: this Squawk has no `hsq plugins compat`/);
  assert.deepEqual(calls, SHORT_WAY);
});

test('a failed server or screen test stops an old candidate too', async () => {
  const { failure } = await check('0.20.0-rc.1', { ...OLD_CANDIDATE, fail: 'plugin: npm run test:compat' });
  assert.match(failure, /test run of \S+ 1\.0\.0 ended with code 1 for Squawk 0\.20\.0-rc\.1\. The failed test is above/);
});

test('a failed test never selects the short way', async () => {
  const { calls, failure } = await check('0.20.0-rc.1', { fail: 'plugin: npm run test:compat' });
  assert.match(failure, /test run of/);
  assert.deepEqual(calls, EVERY_TEST);
});

test('a plugin that uses the test tools and has no script for the short way runs everything on an old candidate', async () => {
  const { 'test:modules': _, ...scripts } = SQUAWK_TOOLS;
  const { calls, failure } = await check('0.20.0-rc.1', { ...OLD_CANDIDATE, scripts, fail: 'plugin: npm run test:compat' });
  assert.match(failure, /test run of/);
  assert.deepEqual(calls, EVERY_TEST);
});

test('a candidate whose help does not run fails before any test', async () => {
  const { calls, logs, failure } = await check('0.20.0-rc.1', { hsq: "console.error('broken build'); process.exit(3);" });
  assert.match(failure, /`hsq plugins --help` of the candidate ended with code 3 for Squawk 0\.20\.0-rc\.1\. Read the output above/);
  assert.match(logs.join('\n'), /broken build/);
  assert.deepEqual(calls, EVERY_TEST.slice(0, 3));
});

// The folders of the nightlies before hearsay-tools/squawk#5793, and of 0.19.0 and older.
for (const folder of ['dist/features/webhooks', 'dist/webhooks']) {
  test(`a rollback candidate with its own ${folder} passes, and the result says that no plugin test ran`, async () => {
    // The newest plugin refuses this version: a rollback must pass all the same.
    const { calls, result } = await check('0.21.1-rc.1', { bundled: folder });
    assert.ok(result.includes(`Squawk 0.21.1-rc.1 has its own Webhooks (\`${folder}\`)`), result);
    assert.match(result, /No plugin test ran/);
    assert.deepEqual(calls, ['install @hearsay-tools/squawk@0.21.1-rc.1']);
  });
}

test('only the two folders count as an own copy', () => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-plugin-compat-test-'));
  try {
    const dist = join(prefix, 'node_modules', SQUAWK, 'dist');
    mkdirSync(join(dist, 'features/reports'), { recursive: true });
    mkdirSync(join(dist, 'workspace'));
    writeFileSync(join(dist, 'workspace/saved-webhooks-notice.js'), '');
    assert.equal(bundledWebhooks(prefix), undefined);
    mkdirSync(join(dist, 'webhooks'));
    assert.equal(bundledWebhooks(prefix), 'dist/webhooks');
  } finally { rmSync(prefix, { recursive: true, force: true }); }
});

test('an excluded candidate fails before any plugin code is downloaded', async () => {
  const { calls, failure } = await check('0.21.0-rc.1');
  assert.match(failure, /refuses Squawk 0\.21\.0-rc\.1 and 0\.21\.0/);
  assert.deepEqual(calls.map(call => call.split(' ').slice(0, 3).join(' ')), ['install @hearsay-tools/squawk@0.21.0-rc.1', 'root: npm view']);
});

test('every other failure stops the job, names both versions and says what to do', async () => {
  const cases = {
    'plugin: npm run test:compat': /test run of .*undo it, or first release a plugin version that works with the old and the new Squawk/,
    'plugin: npm exec': /browser install .*run this job again/,
    'plugin: npm ci': /install of the test tools .*run this job again/,
    'clone v1.0.0': /download of the tag v1\.0\.0 .*run this job again/,
  };
  for (const [fail, expected] of Object.entries(cases)) {
    const { failure } = await check('0.20.0-rc.1', { fail });
    assert.match(failure, expected);
    assert.match(failure, /1\.0\.0 ended with code 1 for Squawk 0\.20\.0-rc\.1\. |v1\.0\.0 of \S+ ended with code 1 for Squawk 0\.20\.0-rc\.1\. /);
  }
  const lookup = await check('0.20.0-rc.1', { fail: 'root: npm view', error: { status: 1, stderr: 'npm error code E500' } });
  assert.match(lookup.failure, /@latest ended with code 1 for Squawk 0\.20\.0-rc\.1/);
  assert.deepEqual(lookup.logs, ['npm error code E500'], 'the lookup is quiet, so its error output is logged here');
  assert.match((await check('0.20.0-rc.1', { shown: '' })).failure, /@latest did not complete \(.*JSON.*\) for Squawk/);
  assert.match((await check('0.20.0-rc.1', { fail: 'install' })).failure, /^Command failed: install/, 'the wait for the candidate has its own message');
  assert.match((await check('0.20.0-rc.1', { fail: 'plugin: npm ci', error: { timedOut: 300_000, status: null } })).failure, /did not finish within 5 min/);
  assert.match((await check('0.20.0-rc.1', { fail: 'clone', error: { code: 'ETIMEDOUT', status: null } })).failure, /did not complete \(ETIMEDOUT\)/);
  assert.match((await check('0.20.0-rc.1', { name: 'other' })).failure, /need @hearsay-tools\/squawk, not other/);
});

test('npm runs in the folder of the plugin', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'release-plugin-compat-test-')));
  try {
    writeFileSync(join(folder, 'package.json'), '{}');
    assert.equal((await npmIn(folder, ['prefix'], { quiet: true, timeout: 60_000 })).trim(), folder);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('the release candidate result needs the plugin job, which has read access and no secret', () => {
  const { jobs } = yaml.parse(readFileSync(join(import.meta.dirname, '../.github/workflows/release-candidate-tests.yml'), 'utf8'));
  assert.deepEqual(jobs.result.needs, ['install', 'browser', 'plugin']);
  assert.equal(jobs.result.if, 'always()');
  const job = jobs.plugin;
  assert.equal(job.if, undefined);
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|github\.token/);
  const [checkout] = job.steps;
  assert.deepEqual(checkout.with, { 'persist-credentials': false }, 'the calling workflow commit, with no token');
  assert.ok(job.steps.every(step => !step['continue-on-error'] && !step.if));
  const last = job.steps.at(-1);
  assert.equal(last.run, 'node scripts/release-plugin-compat.mjs --package "$PACKAGE" --version "$VERSION"');
  assert.deepEqual(last.env, { PACKAGE: '${{ inputs.package }}', VERSION: '${{ inputs.version }}' });
});
