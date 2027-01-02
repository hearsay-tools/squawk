#!/usr/bin/env node
/**
 * Lists the source files that start `gh` or name the address of GitHub's API, and compares them with the lists below. A `gh` call for a
 * project goes through `runGh` or `ghCommand` of `core/github-request-gate.ts`, which need a login.
 * A new file, and a listed file that no longer does it, both fail.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `gh` with no project, or before one exists: the host login, by the spec's table of actions. */
export const HOST_LOGIN = [
  'packages/cezar/src/core/backend-detect.ts',
  'packages/cezar/src/server-install/steps.ts',
  'packages/cezar/src/server/checkout.ts',
  'packages/cezar/src/server/create-project.ts',
];
/** The one place that starts `gh` for a project. */
export const HELPER = 'packages/cezar/src/core/github-request-gate.ts';

/** The files that name GitHub's API address, so a request that skips the login of the project is not new and unseen. */
export const API_ADDRESS = [
  // Compares the text of a reply. It sends nothing.
  'packages/cezar/src/features/automations/github-poller.ts',
  // Signs with the key of a GitHub App, which `gh` cannot do.
  'packages/cezar/src/features/github/github-app.ts',
  // Reads public data, with no login.
  'packages/cezar/src/plugin-marketplace/discovery/discovery.ts',
  // Reads public Actions run and job evidence for Dev builds, with no login.
  'packages/cezar/src/update-check/provenance.ts',
];

const NAMES_API = /https:\/\/api\.github\.com/;
const STARTS_GH = /(?:\(\s*|\b(?:file|command|bin)\s*:\s*)(['"`])gh\1\s*[,)}]/;

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    // Lint rules name commands to match them; they start none.
    if (entry.isDirectory()) return entry.name === 'lint' ? [] : sources(path);
    return /\.ts$/.test(entry.name) && !/\.(?:test|testkit|d)\.ts$/.test(entry.name) ? [path] : [];
  });
}

function compare(root, pattern, listed) {
  const found = sources(join(root, 'packages/cezar/src'))
    .filter(path => pattern.test(readFileSync(path, 'utf8')))
    .map(path => relative(root, path).replaceAll('\\', '/'));
  return {
    unlisted: found.filter(path => !listed.includes(path)),
    stale: listed.filter(path => !found.includes(path)),
  };
}

export function checkGithubExecutionSites(root, listed = [...HOST_LOGIN, HELPER]) { return compare(root, STARTS_GH, listed); }
export function checkGithubApiAddress(root, listed = API_ADDRESS) { return compare(root, NAMES_API, listed); }

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { unlisted, stale } = checkGithubExecutionSites(root);
  const api = checkGithubApiAddress(root);
  for (const path of unlisted) console.error(`${path} starts gh itself. Use runGh of core/github-request-gate.ts with the project's login.`);
  for (const path of stale) console.error(`${path} no longer starts gh. Remove it from the list in scripts/check-github-execution-sites.mjs.`);
  for (const path of api.unlisted) console.error(`${path} names https://api.github.com. Use gh with the project's login, or add the file and the reason to scripts/check-github-execution-sites.mjs.`);
  for (const path of api.stale) console.error(`${path} no longer names https://api.github.com. Remove it from the list in scripts/check-github-execution-sites.mjs.`);
  if (unlisted.length || stale.length || api.unlisted.length || api.stale.length) process.exitCode = 1;
  else console.log(`gh is started in ${HELPER} and in ${HOST_LOGIN.length} files with no project.`);
}
