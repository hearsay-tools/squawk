'use strict';

// Browser specs must stay exportable to Squeal's shared results (hearsay-tools/squawk#4768).
// `squeal ci export` leaves out a spec that read a repository path the clean export checkout does
// not have. Two patterns did that, and these tests keep them out of packages/web/e2e:
// - a Vite fixture folder created under packages/web/.e2e-fixtures/: vite-fixture.ts keeps the
//   files in a temp folder and loads them under that path without writing there;
// - the served project's data folder derived from servedRoot() with project-paths.ts, which reads
//   the clone's .git: servedDataDir() reads the folder from the test-env descriptor.
// The squeal-export job's coverage check (squeal-e2e-coverage.cjs) catches the other causes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const repoRoot = path.join(__dirname, '..', '..');
const e2eDir = path.join(repoRoot, 'packages', 'web', 'e2e');
/** The two files that own the fixture folder path. */
const FIXTURE_OWNERS = new Set(['vite-fixture.ts', 'fixtures/vite-server.mjs']);
const SOURCE = /\.(?:ts|tsx|mts|mjs|js|cjs)$/;

function sources(dir = e2eDir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path.join(dir, entry.name), rel);
    return SOURCE.test(entry.name) ? [rel] : [];
  });
}

/** Problems in one e2e source file, as messages. */
function exportProblems(rel, text) {
  const problems = [];
  if (!FIXTURE_OWNERS.has(rel) && text.includes('.e2e-fixtures')) {
    problems.push('names .e2e-fixtures: start the page with spawnViteFixture({ name, html, tsx }) and open viteFixturePath()');
  }
  if (/\bservedRoot\b/.test(text) && /\b(?:projectPaths|readProjectPath|dataReadDirs|readDataPath)\(/.test(text)) {
    problems.push('derives a project data folder beside servedRoot(): read servedDataDir() instead');
  }
  return problems;
}

test('the guard flags both patterns and passes their replacements', () => {
  assert.equal(exportProblems('a.e2e.ts', "const dir = resolve(webRoot, '.e2e-fixtures', name)").length, 1);
  assert.equal(exportProblems('vite-fixture.ts', "return `/.e2e-fixtures/${name}/index.html`").length, 0);
  assert.equal(exportProblems('a.e2e.ts', 'const dataDir = projectPaths(servedRoot()).write').length, 1);
  assert.equal(exportProblems('a.e2e.ts', 'const root = servedRoot()\nconst file = readProjectPath(root, "config.json")').length, 1);
  assert.equal(exportProblems('a.e2e.ts', 'const dataDir = servedDataDir()').length, 0);
  // A spec-owned temp project is outside the repository, so projectPaths on it is fine.
  assert.equal(exportProblems('a.e2e.ts', 'const db = join(projectPaths(dataRoot).write, "runs.db")').length, 0);
});

test('no browser spec or helper reads a repository path the Squeal export checkout lacks', () => {
  const found = sources().flatMap((rel) => exportProblems(rel, fs.readFileSync(path.join(e2eDir, rel), 'utf8')).map((problem) => `packages/web/e2e/${rel}: ${problem}`));
  assert.deepEqual(found, []);
});
