#!/usr/bin/env node
// Test a published Squawk with the newest release of one plugin of .github/plugin-checks.json: the plugin's
// own tests, from the source of that release. The plugins and Squawk release apart, so this finds a Squawk
// change that breaks a plugin before users get it.
// Used by .github/workflows/release-candidate-tests.yml, and with --ranges by the first job of release.yml
// (docs/publishing.md § The plugins).
//
//   node scripts/release-plugin-compat.mjs --package @hearsay-tools/squawk --version <version> --plugin <name>
//   node scripts/release-plugin-compat.mjs --ranges --version <version>   only: do the plugins accept it?
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { satisfiesRange } from '../packages/cezar/src/plugin/semver.ts';
import { listedPlugins, namedPlugin, releasedPlugins } from './plugin-list.mjs';
import { binary, registryInstall, removeRoot, runNpm, VIEW_ATTEMPT_MS } from './release-smoke.mjs';

const SQUAWK = '@hearsay-tools/squawk';
const WEBHOOKS = '@hearsay-tools/squawk-plugin-webhooks';
// 0.19.0 and older stable versions have the second folder.
const BUNDLED = ['dist/features/webhooks', 'dist/webhooks'];
/** The plugin's script for its server and screen tests alone. A plugin that has it takes its browser start from Squawk. */
const MODULE_TESTS = 'test:modules';
const MINUTE_MS = 60_000;
const NEXT_STEP = 'docs/publishing.md § The plugins';
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The versions that users get from this candidate: `X.Y.Z-rc.N` is published again as `X.Y.Z`. */
export function releasedAs(version) {
  const stable = /^(\d+\.\d+\.\d+)-rc\.\d+$/.exec(version)?.[1];
  return stable ? [version, stable] : [version];
}

/** Why a user would lose the plugin at the upgrade to this candidate, or undefined. */
export function rangeProblem(release, version) {
  const refused = releasedAs(version).filter(released => !satisfiesRange(released, release.range));
  if (refused.length === 0) return undefined;
  return `${release.title} refuses Squawk ${refused.join(' and ')} (candidate ${version}): its engines.squawk is ${JSON.stringify(release.range)}. `
    + `Release a plugin version that accepts Squawk ${refused.join(' and ')}, then run this job again (${NEXT_STEP}).`;
}

/** The folder of the candidate's own Webhooks, or undefined. Such a Squawk refuses the plugin. */
export function bundledWebhooks(prefix) {
  return BUNDLED.find(folder => existsSync(join(prefix, 'node_modules', ...SQUAWK.split('/'), folder)));
}

/** Whether the installed candidate has the test tools for plugins (ADR 0091). A help that does not run throws. */
export function hasPluginTools(prefix) {
  const help = execFileSync(process.execPath, [binary(prefix, SQUAWK), 'plugins', '--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: MINUTE_MS });
  return help.includes('hsq plugins compat');
}

const manifestOf = source => JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
const usesPlaywright = ({ dependencies, devDependencies }) =>
  ['playwright', '@playwright/test'].some(name => name in { ...dependencies, ...devDependencies });

/** Runs npm in `cwd`, with the time limit and the process cleanup of the release smoke. */
export function npmIn(cwd, args, { quiet, timeout }) {
  return runNpm(args, { quiet, timeout }, { start: (file, argv, options) => spawn(file, argv, { ...options, cwd }) });
}

/** The repositories are public, so Git gets no credential and must not ask for one. */
function git(cwd, args, options = {}) {
  return execFileSync('git', ['-c', 'credential.helper=', '-c', 'advice.detachedHead=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: MINUTE_MS, ...options, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

const urlOf = repository => `https://github.com/${repository}.git`;

/** Check out one tag or commit of a plugin in `folder`. */
function fetchSource(folder, repository, ref) {
  mkdirSync(folder, { recursive: true });
  git(folder, ['init', '--quiet']);
  git(folder, ['fetch', '--quiet', '--depth', '1', urlOf(repository), ref], { timeout: 3 * MINUTE_MS });
  git(folder, ['checkout', '--quiet', 'FETCH_HEAD']);
}

/** The newest commit of a branch and its package.json, without the other files: a plugin can be large. */
function readBranch(folder, repository, branch) {
  git('.', ['clone', '--quiet', '--depth', '1', '--filter=blob:none', '--no-checkout', '--branch', branch, urlOf(repository), folder]);
  return { commit: git(folder, ['rev-parse', 'HEAD']).trim(), manifest: JSON.parse(git(folder, ['show', 'HEAD:package.json'])) };
}

export function ending(error) {
  if (error.timedOut) return `did not finish within ${error.timedOut / MINUTE_MS} min`;
  return Number.isInteger(error.status) ? `ended with code ${error.status}` : `did not complete (${error.code ?? error.signal ?? error.message})`;
}

/** What users of the plugin get now: its version, its range and its source. `spec` is its npm package. */
async function newestRelease(root, plugin, { npm, branch }) {
  if (plugin.branch) {
    const { commit, manifest } = await branch(join(root, `${plugin.name}-branch`), plugin.repository, plugin.branch);
    return { title: `${manifest.name} ${manifest.version} (${plugin.branch}@${commit.slice(0, 9)})`, range: manifest.engines?.squawk, ref: commit };
  }
  const shown = JSON.parse(await npm(root, ['view', `${plugin.package}@latest`, 'version', 'engines', '--json', '--prefer-online'], { quiet: true, timeout: VIEW_ATTEMPT_MS }));
  return { title: `${plugin.package} ${shown.version}`, range: shown.engines?.squawk, ref: `refs/tags/v${shown.version}`, spec: `${plugin.package}@${shown.version}` };
}

const AGAIN = 'Read the output above. If npm or GitHub did not answer, run this job again.';

/** Runs a step. Its failure names the step, the Squawk version and what to do. */
const stepsFor = (version, log) => async (what, advice, action) => {
  try { return await action(); } catch (error) {
    // Only the npm lookup keeps its output from the log.
    if (error.stderr) log(error.stderr);
    throw new Error(`${what} ${ending(error)} for Squawk ${version}. ${advice}`, { cause: error });
  }
};

async function testPlugin(root, version, plugin, { install, npm, branch, fetch, log }) {
  const candidate = join(root, 'candidate');
  await install(candidate, `${SQUAWK}@${version}`);
  // First, because a rollback must pass whatever the newest plugin accepts.
  const bundled = plugin.package === WEBHOOKS && bundledWebhooks(candidate);
  if (bundled) {
    return `Squawk ${version} has its own Webhooks (\`${bundled}\`). It refuses the plugin, and its users do not need it. No plugin test ran.`;
  }

  const step = stepsFor(version, log);
  const release = await step(`The lookup of the newest release of the plugin "${plugin.name}"`, AGAIN, () => newestRelease(root, plugin, { npm, branch }));
  log(`release-plugin-compat: the newest release is ${release.title}, for Squawk ${release.range}.`);
  const problem = rangeProblem(release, version);
  if (problem) throw new Error(problem);

  const source = join(root, 'plugin');
  await step(`The download of the source of ${release.title}`, AGAIN, () => fetch(source, plugin.repository, release.ref));
  const manifest = manifestOf(source);
  const hasTools = await step('`hsq plugins --help` of the candidate', 'Read the output above. The candidate does not start.', () => hasPluginTools(candidate));
  // The short way, for a rollback or a maintenance release without the browser start that the plugin needs.
  // Only these two facts choose it, never a failed test. Remove it when no supported release line and no
  // possible rollback is older than the first stable Squawk with `hsq plugins compat`.
  const short = !hasTools && typeof manifest.scripts?.[MODULE_TESTS] === 'string';
  await step(`The install of the test tools of ${release.title}`, AGAIN,
    () => npm(source, ['ci', '--no-audit', '--no-fund'], { timeout: 5 * MINUTE_MS }));
  if (short) {
    await step(`The choice of the tests of ${release.title}`, AGAIN,
      () => npm(source, ['pkg', 'set', `scripts.test:built=npm run ${MODULE_TESTS}`], { timeout: MINUTE_MS }));
  } else if (usesPlaywright(manifest)) {
    // Without --with-deps: it starts apt-get as root, which the time limit cannot stop.
    await step(`The browser install for the tests of ${release.title}`, AGAIN,
      () => npm(source, ['exec', '--', 'playwright', 'install', 'chromium'], { timeout: 5 * MINUTE_MS }));
  }
  // The tools are those of the plugin, so a candidate without them can be tested too.
  await step(`The test run of ${release.title}`,
    `The failed test is above. If a Squawk change broke the plugin, undo it, or first release a plugin version that works with the old and the new Squawk (${NEXT_STEP}).`,
    () => npm(source, ['exec', '--', 'hsq', 'plugins', 'compat', '--squawk', version, ...(release.spec ? ['--plugin', release.spec] : [])], { timeout: 15 * MINUTE_MS }));
  return short
    ? `The server and screen tests of ${release.title} passed with Squawk ${version}. No browser test ran: this Squawk has no \`hsq plugins compat\`, so it does not have the browser start that the plugin's tests use.`
    : `The tests of ${release.title} passed with Squawk ${version}.`;
}

async function inFolder(action) {
  const root = mkdtempSync(join(tmpdir(), 'release-plugin-compat-'));
  let result;
  try {
    result = await action(root);
  } catch (error) {
    removeRoot(root, error);
    throw error;
  }
  removeRoot(root);
  return result;
}

/** Resolves to the result line, or throws with a message that says what to do. Tests pass fakes. */
export async function run({ name, version, plugin }, { install = registryInstall, npm = npmIn, branch = readBranch, fetch = fetchSource, log = console.log } = {}) {
  // The test runner of the plugin installs this package by its name.
  if (name !== SQUAWK) throw new Error(`The plugin tests need ${SQUAWK}, not ${name}`);
  return inFolder(root => testPlugin(root, version, plugin, { install, npm, branch, fetch, log }));
}

/** Resolves to one line for each plugin that accepts the version, or throws with every refusal. It runs no plugin code. */
export async function checkRanges(plugins, version, { npm = npmIn, branch = readBranch, log = console.log } = {}) {
  const step = stepsFor(version, log);
  return inFolder(async root => {
    const checked = await Promise.allSettled(plugins.map(async plugin => {
      const release = await step(`The lookup of the newest release of the plugin "${plugin.name}"`, AGAIN, () => newestRelease(root, plugin, { npm, branch }));
      const problem = rangeProblem(release, version);
      if (problem) throw new Error(problem);
      return `${release.title} accepts Squawk ${releasedAs(version).join(' and ')}.`;
    }));
    const failures = checked.filter(({ status }) => status === 'rejected').map(({ reason }) => reason.message);
    if (failures.length > 0) throw new Error(failures.join('\n'));
    return checked.map(({ value }) => value);
  });
}

export function report(line) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: { package: { type: 'string' }, version: { type: 'string' }, plugin: { type: 'string' }, ranges: { type: 'boolean' } } });
  if (!VERSION.test(values.version ?? '')) throw new Error(`Invalid version: ${values.version}`);
  const plugins = releasedPlugins(listedPlugins());
  if (values.ranges) return checkRanges(plugins, values.version);
  return [await run({ name: values.package, version: values.version, plugin: namedPlugin(plugins, values.plugin) })];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    for (const line of await main(process.argv.slice(2))) {
      console.log(`release-plugin-compat: ${line}`);
      report(line);
    }
  } catch (error) {
    // The `Error:` form that .github/scripts/failure-diagnostics.cjs files as the cause.
    console.error(`release-plugin-compat: Error: ${error.message}`);
    report(error.message);
    process.exitCode = 1;
  }
}
