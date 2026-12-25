#!/usr/bin/env node
/**
 * Lists the source files that start `gh`, and compares them with the list below. A `gh` call for a
 * project goes through `runGh` or `ghCommand` of `core/github-request-gate.ts`, which need a login.
 * A new file, and a listed file that no longer starts `gh`, both fail.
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

const STARTS_GH = /(?:\(\s*|\b(?:file|command|bin)\s*:\s*)(['"`])gh\1\s*[,)}]/;

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    // Lint rules name commands to match them; they start none.
    if (entry.isDirectory()) return entry.name === 'lint' ? [] : sources(path);
    return /\.ts$/.test(entry.name) && !/\.(?:test|testkit|d)\.ts$/.test(entry.name) ? [path] : [];
  });
}

export function checkGithubExecutionSites(root, listed = [...HOST_LOGIN, HELPER]) {
  const found = sources(join(root, 'packages/cezar/src'))
    .filter(path => STARTS_GH.test(readFileSync(path, 'utf8')))
    .map(path => relative(root, path).replaceAll('\\', '/'));
  return {
    unlisted: found.filter(path => !listed.includes(path)),
    stale: listed.filter(path => !found.includes(path)),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { unlisted, stale } = checkGithubExecutionSites(fileURLToPath(new URL('..', import.meta.url)));
  for (const path of unlisted) console.error(`${path} starts gh itself. Use runGh of core/github-request-gate.ts with the project's login.`);
  for (const path of stale) console.error(`${path} no longer starts gh. Remove it from the list in scripts/check-github-execution-sites.mjs.`);
  if (unlisted.length || stale.length) process.exitCode = 1;
  else console.log(`gh is started in ${HELPER} and in ${HOST_LOGIN.length} files with no project.`);
}
