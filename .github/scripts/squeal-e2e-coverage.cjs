'use strict';

// Names every browser spec a merge-group Squeal export left out (docs/sdlc/ci.md § Squeal shared
// results; hearsay-tools/squawk#4768). `squeal ci export` drops a spec whose inputs in the clean
// export checkout differ from what its shard read, and prints only the first few names. This
// compares the export's `e2e` test files with packages/web/e2e/*.e2e.ts and reports each missing
// spec as an error annotation and in the step summary. It exits 0: the export job stays green,
// so the publish still runs and the other results reach refs/squeal/<sha>.
//
// node .github/scripts/squeal-e2e-coverage.cjs <squeal-results.json.gz> [repo root]
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SPEC_DIR = 'packages/web/e2e';
const SPEC = /\.e2e\.ts$/;

/** The browser specs in the repository, as repository-relative paths. */
function browserSpecs(repoRoot) {
  return fs.readdirSync(path.join(repoRoot, SPEC_DIR)).filter((name) => SPEC.test(name)).map((name) => `${SPEC_DIR}/${name}`).sort();
}

/** The `e2e` test files an export holds. */
function exportedSpecs(results) {
  return new Set((results.testFiles ?? []).filter((file) => file.project === 'e2e').map((file) => file.path));
}

function missingSpecs(results, specs) {
  const exported = exportedSpecs(results);
  return specs.filter((spec) => !exported.has(spec));
}

function report(missing, total) {
  if (missing.length === 0) {
    return { annotations: [], summary: `Squeal export: all ${total} browser specs are in the shared results.\n` };
  }
  const annotations = missing.map((spec) => `::error file=${spec},title=Browser spec left out of the Squeal export::${spec} is not in squeal-results.json.gz: \`squeal ci export\` found its inputs in the clean checkout differ from what its shard read. Worktrees will run it again at this commit. See docs/sdlc/ci.md § Squeal shared results.`);
  const summary = [
    `### Squeal export left out ${missing.length} of ${total} browser specs`,
    '',
    ...missing.map((spec) => `- \`${spec}\``),
    '',
    'Each spec read a file in its shard that the clean export checkout does not have, or has with other content. This does not block the merge.',
    '',
  ].join('\n');
  return { annotations, summary };
}

function main(argv, env = process.env, out = process.stdout) {
  const [resultsPath, repoRoot = process.cwd()] = argv;
  if (!resultsPath) {
    process.stderr.write('usage: squeal-e2e-coverage.cjs <squeal-results.json.gz> [repo root]\n');
    return 2;
  }
  let results;
  let specs;
  try {
    results = JSON.parse(zlib.gunzipSync(fs.readFileSync(resultsPath)).toString('utf8'));
    specs = browserSpecs(repoRoot);
  } catch (error) {
    out.write(`::warning title=Squeal browser coverage unknown::Could not read ${resultsPath} or ${SPEC_DIR}: ${error.message}\n`);
    return 0;
  }
  const { annotations, summary } = report(missingSpecs(results, specs), specs.length);
  for (const line of annotations) out.write(`${line}\n`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  else out.write(summary);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { browserSpecs, missingSpecs, report, main };
