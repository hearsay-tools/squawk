#!/usr/bin/env node
// Test a published Squawk with the newest released Webhooks plugin: the plugin's own server,
// screen and browser tests, from the tag of that release. The plugin and Squawk release apart,
// so this finds a Squawk change that breaks the plugin before users get it.
// Used by .github/workflows/release-candidate-tests.yml (docs/publishing.md § The Webhooks plugin).
//
//   node scripts/release-plugin-compat.mjs --package @hearsay-tools/squawk --version <version>
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { satisfiesRange } from '../packages/cezar/src/plugin/semver.ts';
import { binary, parseArgs, registryInstall, removeRoot, runNpm, VIEW_ATTEMPT_MS } from './release-smoke.mjs';

const SQUAWK = '@hearsay-tools/squawk';
const PLUGIN = '@hearsay-tools/squawk-plugin-webhooks';
const REPOSITORY = 'https://github.com/hearsay-tools/squawk-plugin-webhooks.git';
// 0.19.0 and older stable versions have the second folder.
const BUNDLED = ['dist/features/webhooks', 'dist/webhooks'];
/** The plugin's script for its server and screen tests alone. A plugin that has it takes its browser start from Squawk. */
const MODULE_TESTS = 'test:modules';
const MINUTE_MS = 60_000;
const NEXT_STEP = 'docs/publishing.md § The Webhooks plugin';

/** The versions that users get from this candidate: `X.Y.Z-rc.N` is published again as `X.Y.Z`. */
export function releasedAs(version) {
  const stable = /^(\d+\.\d+\.\d+)-rc\.\d+$/.exec(version)?.[1];
  return stable ? [version, stable] : [version];
}

/** Why a user would lose the plugin at the upgrade to this candidate, or undefined. */
export function rangeProblem(plugin, version) {
  const refused = releasedAs(version).filter(released => !satisfiesRange(released, plugin.range));
  if (refused.length === 0) return undefined;
  return `${PLUGIN} ${plugin.version} refuses Squawk ${refused.join(' and ')} (candidate ${version}): its engines.squawk is ${JSON.stringify(plugin.range)}. `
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

function hasModuleTests(source) {
  return typeof JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).scripts?.[MODULE_TESTS] === 'string';
}

/** Runs npm in `cwd`, with the time limit and the process cleanup of the release smoke. */
export function npmIn(cwd, args, { quiet, timeout }) {
  return runNpm(args, { quiet, timeout }, { start: (file, argv, options) => spawn(file, argv, { ...options, cwd }) });
}

/** The repository is public, so Git gets no credential and must not ask for one. */
function cloneTag(tag, folder) {
  execFileSync('git', ['-c', 'credential.helper=', '-c', 'advice.detachedHead=false', 'clone', '--quiet', '--depth', '1', '--branch', tag, REPOSITORY, folder],
    { stdio: 'inherit', timeout: 2 * MINUTE_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

export function ending(error) {
  if (error.timedOut) return `did not finish within ${error.timedOut / MINUTE_MS} min`;
  return Number.isInteger(error.status) ? `ended with code ${error.status}` : `did not complete (${error.code ?? error.signal ?? error.message})`;
}

async function latestPlugin(root, npm) {
  const shown = JSON.parse(await npm(root, ['view', `${PLUGIN}@latest`, 'version', 'engines', '--json', '--prefer-online'], { quiet: true, timeout: VIEW_ATTEMPT_MS }));
  return { version: shown.version, range: shown.engines?.squawk };
}

async function testPlugin(root, version, { install, npm, clone, log }) {
  const candidate = join(root, 'candidate');
  await install(candidate, `${SQUAWK}@${version}`);
  // First, because a rollback must pass whatever the newest plugin accepts.
  const bundled = bundledWebhooks(candidate);
  if (bundled) {
    return `Squawk ${version} has its own Webhooks (\`${bundled}\`). It refuses the plugin, and its users do not need it. No plugin test ran.`;
  }

  const step = async (what, advice, action) => {
    try { return await action(); } catch (error) {
      // Only the npm lookup keeps its output from the log.
      if (error.stderr) log(error.stderr);
      throw new Error(`${what} ${ending(error)} for Squawk ${version}. ${advice}`, { cause: error });
    }
  };
  const again = 'Read the output above. If npm or GitHub did not answer, run this job again.';
  const plugin = await step(`The npm lookup of ${PLUGIN}@latest`, again, () => latestPlugin(root, npm));
  log(`release-plugin-compat: the newest ${PLUGIN} is ${plugin.version}, for Squawk ${plugin.range}.`);
  const problem = rangeProblem(plugin, version);
  if (problem) throw new Error(problem);

  const tag = `v${plugin.version}`;
  const source = join(root, 'plugin');
  await step(`The download of the tag ${tag} of ${REPOSITORY}`, again, () => clone(tag, source));
  const hasTools = await step('`hsq plugins --help` of the candidate', 'Read the output above. The candidate does not start.', () => hasPluginTools(candidate));
  // The short way, for a rollback or a maintenance release without the browser start that the plugin needs.
  // Only these two facts choose it, never a failed test. Remove it when no supported release line and no
  // possible rollback is older than the first stable Squawk with `hsq plugins compat`.
  const short = !hasTools && hasModuleTests(source);
  await step(`The install of the test tools of ${PLUGIN} ${plugin.version}`, again,
    () => npm(source, ['ci', '--no-audit', '--no-fund'], { timeout: 5 * MINUTE_MS }));
  if (short) {
    await step(`The choice of the tests of ${PLUGIN} ${plugin.version}`, again,
      () => npm(source, ['pkg', 'set', `scripts.test:built=npm run ${MODULE_TESTS}`], { timeout: MINUTE_MS }));
  } else {
    // Without --with-deps: it starts apt-get as root, which the time limit cannot stop.
    await step(`The browser install for the tests of ${PLUGIN} ${plugin.version}`, again,
      () => npm(source, ['exec', '--', 'playwright', 'install', 'chromium'], { timeout: 5 * MINUTE_MS }));
  }
  await step(`The test run of ${PLUGIN} ${plugin.version}`,
    `The failed test is above. If a Squawk change broke the plugin, undo it, or first release a plugin version that works with the old and the new Squawk (${NEXT_STEP}).`,
    () => npm(source, ['run', 'test:compat', '--', '--squawk', version, '--plugin', `${PLUGIN}@${plugin.version}`], { timeout: 15 * MINUTE_MS }));
  return short
    ? `The server and screen tests of ${PLUGIN} ${plugin.version} passed with Squawk ${version}. No browser test ran: this Squawk has no \`hsq plugins compat\`, so it does not have the browser start that the plugin's tests use.`
    : `The server, screen and browser tests of ${PLUGIN} ${plugin.version} passed with Squawk ${version}.`;
}

/** Resolves to the result line, or throws with a message that says what to do. Tests pass fakes. */
export async function run({ name, version }, { install = registryInstall, npm = npmIn, clone = cloneTag, log = console.log } = {}) {
  // The test runner of the plugin installs this package by its name.
  if (name !== SQUAWK) throw new Error(`The plugin tests need ${SQUAWK}, not ${name}`);
  const root = mkdtempSync(join(tmpdir(), 'release-plugin-compat-'));
  let result;
  try {
    result = await testPlugin(root, version, { install, npm, clone, log });
  } catch (error) {
    removeRoot(root, error);
    throw error;
  }
  removeRoot(root);
  return result;
}

export function report(line) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await run(parseArgs(process.argv.slice(2)));
    console.log(`release-plugin-compat: ${result}`);
    report(result);
  } catch (error) {
    // The `Error:` form that .github/scripts/failure-diagnostics.cjs files as the cause.
    console.error(`release-plugin-compat: Error: ${error.message}`);
    report(error.message);
    process.exitCode = 1;
  }
}
