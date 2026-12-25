#!/usr/bin/env node
/**
 * Lists the source files that start `gh` themselves, and compares them with the two lists below
 * (hearsay-tools/squawk#5815). The epic's end state: each `gh` call of the cockpit that belongs to a project goes
 * through one helper that needs a login. Slice 2 empties KNOWN_GAPS. A new file, and a file that no
 * longer starts `gh`, both fail.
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
/** `gh` for a project with the host login. They need the project's Cockpit login (slice 2). */
export const KNOWN_GAPS = [
  'packages/cezar/src/features/automations/github-poller.ts',
  'packages/cezar/src/features/github/ci-wait/github.ts',
  'packages/cezar/src/features/github/github-branch-forge.ts',
  // The future helper. Its callers do not give it a login yet.
  'packages/cezar/src/features/github/github-cli.ts',
  'packages/cezar/src/features/github/github-create-pr.ts',
];

const STARTS_GH = /(?:\(\s*|\b(?:file|command|bin)\s*:\s*)(['"`])gh\1\s*[,)}]/;

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    // Lint rules name commands to match them; they start none.
    if (entry.isDirectory()) return entry.name === 'lint' ? [] : sources(path);
    return /\.ts$/.test(entry.name) && !/\.(?:test|testkit|d)\.ts$/.test(entry.name) ? [path] : [];
  });
}

export function checkGithubExecutionSites(root, listed = [...HOST_LOGIN, ...KNOWN_GAPS]) {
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
  for (const path of unlisted) console.error(`${path} starts gh itself. Use the gh() helper of features/github/github-cli.ts with the project's login.`);
  for (const path of stale) console.error(`${path} no longer starts gh. Remove it from the lists in scripts/check-github-execution-sites.mjs.`);
  if (unlisted.length || stale.length) process.exitCode = 1;
  else console.log(`gh is started in ${HOST_LOGIN.length} files with no project and in ${KNOWN_GAPS.length} known gaps:\n${KNOWN_GAPS.map(path => `  ${path}`).join('\n')}`);
}
