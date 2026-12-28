#!/usr/bin/env node
// Build and test the plugins of .github/plugin-checks.json with the Squawk of this checkout, so that a
// change which breaks a plugin fails before it merges. The job `plugin-check` of ci.yml runs it
// (docs/sdlc/ci.md § Plugin check).
//
//   npm run build && node scripts/plugin-checks.mjs     pack the build, then test each plugin
//   node scripts/plugin-checks.mjs --pack <folder>      only pack the build and the list into the folder
//   node scripts/plugin-checks.mjs --packed <folder>    test each plugin with the build and the list of that folder
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ending, npmIn, report } from './release-plugin-compat.mjs';
import { npmCli, removeRoot } from './release-smoke.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const MINUTE_MS = 60_000;
const NEXT_STEP = 'docs/sdlc/ci.md § Plugin check';
/** The time limit of each step. A download has two attempts, each with this limit. */
export const LIMITS = { fetch: 0.25, install: 0.75, squawk: 0.5, browser: 1.5, compat: 4, typecheck: 0.5, package: 0.5 };

const FIELDS = {
  name: [/^[a-z][a-z0-9-]*$/, 'a lowercase name'],
  // The job runs this code in our CI.
  repository: [/^hearsay-tools\/[A-Za-z0-9][\w.-]*$/, 'a repository of hearsay-tools'],
  commit: [/^[0-9a-f]{40}$/, 'a full commit SHA'],
};

/** The plugins of the list file, or an error that names the wrong value. */
export function readPlugins(text) {
  const plugins = JSON.parse(text);
  if (!Array.isArray(plugins) || plugins.length === 0) throw new Error('.github/plugin-checks.json names no plugin');
  for (const [index, plugin] of plugins.entries()) {
    for (const [field, [pattern, what]] of Object.entries(FIELDS)) {
      const value = plugin?.[field];
      if (typeof value !== 'string' || !pattern.test(value)) {
        throw new Error(`.github/plugin-checks.json: ${field} of entry ${index + 1} must be ${what}, not ${JSON.stringify(value)}`);
      }
    }
  }
  return plugins;
}

/**
 * Pack the built Squawk as `squawk.tgz`, under its public name and with a version as a pull request build
 * has: a plugin can name prerelease builds in `engines.squawk`. The plugin list goes beside it, so both come
 * from one checkout. The sources of the checkout do not change.
 */
export async function pack(folder, root = ROOT) {
  const source = path => import(new URL(`../packages/cezar/src/release/${path}.ts`, import.meta.url));
  const [{ publicationManifests, RELEASE_MANIFEST_DIRS }, { stampManifests }, { withPublicationPackage }] =
    await Promise.all(['manifests', 'snapshot', 'publication'].map(source));
  const manifests = Object.fromEntries(Object.entries(RELEASE_MANIFEST_DIRS)
    .map(([key, dir]) => [key, JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'))]));
  const { cezar } = publicationManifests(stampManifests(manifests, `${manifests.cezar.version}-pr0.1`));
  mkdirSync(folder, { recursive: true });
  const [packed] = JSON.parse(withPublicationPackage(join(root, RELEASE_MANIFEST_DIRS.cezar), cezar, cwd => execFileSync(process.execPath,
    [npmCli(), 'pack', '--ignore-scripts', '--json', '--pack-destination', folder], { cwd, encoding: 'utf8', timeout: MINUTE_MS })));
  renameSync(join(folder, packed.filename), join(folder, 'squawk.tgz'));
  copyFileSync(join(root, '.github/plugin-checks.json'), join(folder, 'plugin-checks.json'));
}

/** The repositories are public, so Git gets no credential and must not ask for one. */
function fetchCommit(folder, { repository, commit }, timeout) {
  const git = (...args) => execFileSync('git', ['-c', 'credential.helper=', ...args],
    { cwd: folder, stdio: 'inherit', timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  mkdirSync(folder, { recursive: true });
  git('init', '--quiet');
  git('fetch', '--quiet', '--depth', '1', `https://github.com/${repository}.git`, commit);
  git('-c', 'advice.detachedHead=false', 'checkout', '--quiet', commit);
}

/** Test one plugin in `folder`. A rejection says if the plugin broke or if a download failed. */
async function testPlugin(folder, plugin, squawk, { fetch, npm, log }) {
  const label = `the plugin "${plugin.name}" (${plugin.repository}@${plugin.commit.slice(0, 9)})`;
  const step = async (what, name, action) => {
    log(`plugin-checks: ${what} for ${label}`);
    await action(LIMITS[name] * MINUTE_MS);
  };
  const download = async (what, name, action) => {
    try {
      await step(what, name, action);
    } catch (first) {
      log(`plugin-checks: ${what} ${ending(first)}. Trying once more.`);
      try {
        await step(what, name, action);
      } catch (error) {
        throw new Error(`${what} ${ending(error)}, two times, for ${label}. No test of the plugin ran, so this does not say that your change broke it. Run this job again.`, { cause: error });
      }
    }
  };
  const verify = async (what, name, args) => {
    try {
      await step(what, name, timeout => npm(folder, args, { timeout }));
    } catch (error) {
      throw new Error(`${what} ${ending(error)} for ${label}. The output is above. The commit of the plugin is fixed, so the usual cause is your change: undo the part that broke the plugin, or make a planned break (${NEXT_STEP}). If the output shows a cause outside your change, run this job again.`, { cause: error });
    }
  };

  await download('The download', 'fetch', timeout => fetch(folder, plugin, timeout));
  await download('The install of the tools', 'install', timeout => npm(folder, ['ci', '--no-audit', '--no-fund'], { timeout }));
  // compat installs this package too. After this step it finds all in the cache, so a network failure ends here.
  await download('The install of this Squawk', 'squawk',
    timeout => npm(folder, ['install', '--no-save', '--no-audit', '--no-fund', '--ignore-scripts', squawk], { timeout }));
  // --with-deps installs system packages with sudo.
  await download('The browser install', 'browser',
    timeout => npm(folder, ['exec', '--', 'playwright', 'install', ...(process.env.CI ? ['--with-deps'] : []), 'chromium'], { timeout }));
  await verify('The build and test run', 'compat', ['exec', '--', 'hsq', 'plugins', 'compat', '--squawk', squawk]);
  // compat leaves this Squawk in node_modules. A type that is gone fails no test.
  await verify('The type check', 'typecheck', ['run', 'typecheck']);
  await verify('The package check', 'package', ['run', 'check:package']);
}

/** Resolves to one result line for each plugin, or throws with every failure. Tests pass fakes. */
export async function run(plugins, squawk, { fetch = fetchCommit, npm = npmIn, log = console.log, now = Date.now } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'plugin-checks-'));
  const passed = [], failures = [];
  for (const plugin of plugins) {
    const start = now();
    try {
      await testPlugin(join(root, plugin.name), plugin, squawk, { fetch, npm, log });
      passed.push(`The plugin "${plugin.name}" (${plugin.repository}@${plugin.commit.slice(0, 9)}) passed in ${Math.round((now() - start) / 1000)} s.`);
    } catch (error) {
      if (error.cause?.stderr) log(`${error.cause.stderr}`);
      failures.push(error.message);
    }
  }
  const failure = failures.length > 0 ? new Error(failures.join('\n')) : undefined;
  removeRoot(root, failure);
  if (failure) throw failure;
  return passed;
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: { pack: { type: 'string' }, packed: { type: 'string' } } });
  const check = folder => run(readPlugins(readFileSync(join(folder, 'plugin-checks.json'), 'utf8')), join(folder, 'squawk.tgz'));
  if (values.packed !== undefined) return check(resolve(values.packed));
  if (values.pack !== undefined) {
    await pack(resolve(values.pack));
    return [`Packed Squawk and the plugin list into ${resolve(values.pack)}`];
  }
  const folder = mkdtempSync(join(tmpdir(), 'plugin-checks-squawk-'));
  try {
    await pack(folder);
    return await check(folder);
  } finally {
    removeRoot(folder);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    for (const line of await main(process.argv.slice(2))) {
      console.log(`plugin-checks: ${line}`);
      report(line);
    }
  } catch (error) {
    // The `Error:` form that .github/scripts/failure-diagnostics.cjs files as the cause.
    console.error(`plugin-checks: Error: ${error.message}`);
    report(error.message);
    process.exitCode = 1;
  }
}
