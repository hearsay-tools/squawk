// The Vitest tests that `npm run prepr` runs when no Squeal daemon runs. The full suite takes too
// long for a local gate, so this runs the tests most likely to catch the change, in a fixed time,
// and reports how many selected files it did not run:
//
//   1. the guard tests of a changed runner (scripts/runner-guard-tests.mjs), then the tests that
//      read a changed file directly. The gate fails without their result;
//   2. the near consumers (scripts/direct-importers.mjs), then the rest of a narrow selection,
//      while there is time.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, matchesGlob, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedRunners, runnerGuardTests, vitestArgs } from './runner-guard-tests.mjs';
import { VITEST_TEST } from './test-inputs.mjs';

const { isDocsPath } = createRequire(import.meta.url)('../.github/scripts/change-surface.cjs');

/** All focused tests stop at this bound. */
export const FALLBACK_TEST_MS = 600_000;
/** After this time no new batch of optional files starts. */
export const OPTIONAL_TEST_MS = 360_000;
/** Test files in one Vitest process. The time limit is read between two processes. */
export const VITEST_BATCH = 40;
/** Failed test names listed for each file. */
const NAMES_PER_FILE = 5;
const ERROR_LENGTH = 400;

const FIRST_PR = 'CI runs them, but CI on a first pull request waits for a maintainer\'s approval.';
const failLine = text => ({ ok: false, text: `- FAIL: ${text}` });
const lastLines = r => `${r.out}${r.err}`.trim().split('\n').slice(-15).join('\n');

/** Every Vitest unit test file in the checkout, repository-relative. */
export function vitestFiles(root) {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 16 << 20 })
    .split('\0').filter(path => matchesGlob(path, VITEST_TEST) && existsSync(join(root, path)));
}

/** The guard tests of the runners whose folder holds one of `paths`. */
export function changedRunnerGuards(root, paths) {
  const ids = changedRunners(paths.filter(path => !isDocsPath(path))).filter(id => existsSync(join(root, 'packages/cezar/src/runners', id)));
  return ids.length ? runnerGuardTests(root, ids) : [];
}

/** Names the file that the reporter below writes. */
const RESULTS_VARIABLE = 'PREPR_VITEST_RESULTS';

/** The Vitest reporter of `runVitest`: one JSON line for each test file when it ends, so a process that the bound stops keeps the results it had. */
export default class FileResultReporter {
  onTestModuleEnd(module) {
    const tests = [...module.children.allTests('failed')];
    const [first] = [...module.errors(), ...tests.flatMap(test => test.result().errors ?? [])];
    const error = first && `${first.name ? `${first.name}: ` : ''}${first.message}`.split('\n')[0].slice(0, ERROR_LENGTH);
    appendFileSync(process.env[RESULTS_VARIABLE], `${JSON.stringify({ file: module.moduleId, ok: module.ok(), tests: tests.map(test => test.fullName), error })}\n`);
  }
}

/** One Vitest process on `files`. `ran` names the files that ended, also when the bound stopped the process. */
export async function runVitest(root, files, boundMs, run) {
  const dir = mkdtempSync(join(tmpdir(), 'prepr-vitest-'));
  const path = join(dir, 'results.ndjson');
  try {
    const r = await run(process.execPath, [...vitestArgs(root, files), '--reporter=default', `--reporter=${fileURLToPath(import.meta.url)}`],
      { cwd: root, boundMs, env: { ...process.env, [RESULTS_VARIABLE]: path } });
    const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').slice(0, -1) : [];
    const results = lines.map(line => JSON.parse(line)).map(result => ({ ...result, file: relative(root, result.file).replaceAll('\\', '/') }));
    return { ...r, ran: results.map(result => result.file), failed: results.filter(result => !result.ok).map(({ file, tests, error }) => ({ file, tests, error })) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What `scripts/test-changed.mjs` selects: `skip`, `changed` with its files, or `full` with every file. */
async function selection(base, io) {
  const r = await io.run('node', ['scripts/test-changed.mjs', `--base=${base}`, '--ci', '--plan']);
  let plan;
  try { plan = JSON.parse(r.out); } catch { plan = { mode: 'full', reason: 'the selection is not readable' }; }
  if (plan.mode === 'changed' && plan.testFiles) return { mode: 'changed', files: plan.testFiles.map(file => file.replaceAll('\\', '/')) };
  return plan.mode === 'skip' ? { mode: 'skip', files: [] } : { mode: 'full', files: io.vitestFiles(), reason: plan.reason };
}

/** The files to run, `required` first, and the `total` number of files that the change selects. */
export async function planFocusedTests(base, changed, io, consumerOptions) {
  const { mode, files, reason } = await selection(base, io);
  const guards = io.changedRunnerGuards(changed);
  const all = [...new Set([...guards, ...files])];
  const required = new Set([...guards, ...io.directImporters(files, changed)]);
  const near = io.nearConsumers(all.filter(file => !required.has(file)), changed, consumerOptions);
  const optional = new Set([...near, ...(mode === 'changed' ? all : [])].filter(file => !required.has(file)));
  return { mode, reason, total: all.length, required: [...required], optional: [...optional] };
}

const batchesOf = files => Array.from({ length: Math.ceil(files.length / VITEST_BATCH) }, (_, i) => files.slice(i * VITEST_BATCH, (i + 1) * VITEST_BATCH));

/** Run the plan's batches in order until the bounds, and collect the results. */
async function runPlan({ required, optional }, io) {
  const start = io.now();
  const outcome = { ran: new Set(), failed: [], broken: undefined };
  const batches = [...batchesOf(required).map(files => ({ files, until: FALLBACK_TEST_MS })), ...batchesOf(optional).map(files => ({ files, until: OPTIONAL_TEST_MS }))];
  for (const { files, until } of batches) {
    const elapsed = io.now() - start;
    if (elapsed >= until) break;
    const r = await io.runVitest(files, FALLBACK_TEST_MS - elapsed);
    for (const file of r.ran) outcome.ran.add(file);
    outcome.failed.push(...r.failed);
    // Vitest can fail with no failed file: it did not start, or an error escaped every test.
    if (r.code !== 0 && !r.failed.length && !r.timedOut) outcome.broken ??= lastLines(r);
    if (r.timedOut) break;
  }
  return outcome;
}

function failedLine({ file, tests, error }) {
  const more = tests.length > NAMES_PER_FILE ? [`and ${tests.length - NAMES_PER_FILE} more`] : [];
  return `\n  - ${file}: ${[...tests.slice(0, NAMES_PER_FILE), ...more].join('; ') || 'the file did not load'}${error ? `\n    ${error}` : ''}`;
}

/** The report lines of one run. `notRun` on a line is the text for the verdict line. */
export function focusedTestLines({ mode, reason, total, required }, { ran, failed, broken }, base) {
  if (!total) return [{ ok: true, text: '- skipped: Vitest: the change selects no test' }];
  const lines = [];
  const commandFor = files => `\`npm test -- ${files.join(' ')}\``;
  if (failed.length) lines.push(failLine(`Vitest: ${failed.length} of ${ran.size} test files that ran failed. Run them again with ${commandFor(failed.map(f => f.file))}:${failed.map(failedLine).join('')}`));
  if (broken !== undefined) lines.push(failLine(`Vitest failed outside a test file:\n${broken}`));
  const unfinished = required.filter(file => !ran.has(file));
  if (unfinished.length) lines.push(failLine(`Vitest: ${unfinished.length} test files that guard this change have no result after ${FALLBACK_TEST_MS / 60_000} minutes. Run ${commandFor(unfinished)}`));
  else if (!ran.size) lines.push(failLine('Vitest: no test file ran'));
  if (!lines.length) lines.push({ ok: true, text: `- pass: Vitest: ${ran.size} test files ran and passed` });
  const missing = total - ran.size;
  if (missing > 0) {
    const notRun = `${missing} of ${total} selected Vitest test files did not run`;
    const command = mode === 'full' ? 'npm test' : `npm run test:changed -- --base=${base}`;
    const why = mode === 'full' ? ` This change selects the full suite (${reason}).` : '';
    lines.push({ ok: true, notRun, text: `- NOT RUN: ${notRun}.${why} Run them with \`${command}\`. ${FIRST_PR}` });
  }
  return lines;
}

/** Plan, run and report the focused tests of the `changed` paths against `base`. */
export async function focusedTests(base, changed, io, consumerOptions) {
  const plan = await planFocusedTests(base, changed, io, consumerOptions);
  return focusedTestLines(plan, await runPlan(plan, io), base);
}
