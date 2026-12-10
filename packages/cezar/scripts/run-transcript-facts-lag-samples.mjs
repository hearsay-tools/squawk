/** Strict lag gate: node packages/cezar/scripts/run-transcript-facts-lag-samples.mjs [probe.mjs]
 * Runs measure-transcript-facts-lag.mjs in SAMPLES fresh processes, one after another, so each
 * sample opens a cold store with a cold JIT. A broken invariant or a crash in any sample fails at
 * once: correctness gets no second sample. The blocking budget fails on the median sample, so a
 * persistent regression fails while one tick that happens to hold two adjacent slices does not.
 * A single sample over budget stays visible as a GitHub warning annotation, a failure as an error one.
 * Prints one JSON object that keeps every sample's full result. Exits 0, BUDGET_EXIT_CODE or 1.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BUDGET_MS, BUDGET_EXIT_CODE } from './transcript-facts-lag-budget.mjs';

export const SAMPLES = 3;
const DEFAULT_PROBE = fileURLToPath(new URL('./measure-transcript-facts-lag.mjs', import.meta.url));

/** One probe process: its exit, its parsed JSON line (null when it printed none) and its stderr. */
export function runSample(probe, run = spawnSync) {
  const child = run(process.execPath, ['--expose-gc', '--import', 'tsx', probe], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let result = null;
  try { result = JSON.parse(child.stdout.trim().split('\n').at(-1)); }
  catch { /* A crash before the result line: the sample counts as broken. */ }
  return { exitCode: child.status, signal: child.signal, error: child.error?.message, result, stderr: child.stderr };
}

const brokenSample = sample => sample.result === null || !(sample.exitCode === 0 || sample.exitCode === BUDGET_EXIT_CODE)
  || typeof sample.result.maxBlockingMs !== 'number';

/** The gate's verdict over the samples taken so far. */
export function evaluate(samples) {
  const broken = samples.findIndex(brokenSample);
  const blocking = samples.map(sample => sample.result?.maxBlockingMs).filter(value => typeof value === 'number');
  const sorted = [...blocking].sort((a, b) => a - b);
  const medianMaxBlockingMs = broken === -1 && sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)] : null;
  const overBudget = blocking.filter(value => !(value < BUDGET_MS)).length;
  const exitCode = broken !== -1 ? 1 : medianMaxBlockingMs < BUDGET_MS ? 0 : BUDGET_EXIT_CODE;
  const message = broken !== -1 ? `lag sample ${broken + 1} failed an invariant or crashed (exit ${samples[broken].exitCode ?? samples[broken].signal})`
    : exitCode === BUDGET_EXIT_CODE ? `median max interval blocking ${medianMaxBlockingMs.toFixed(3)}ms must be <${BUDGET_MS}ms (${overBudget} of ${samples.length} samples over)`
      : overBudget > 0 ? `${overBudget} of ${samples.length} lag samples over the ${BUDGET_MS}ms budget (max ${Math.max(...blocking).toFixed(3)}ms); median ${medianMaxBlockingMs.toFixed(3)}ms passes`
        : null;
  return { exitCode, message, medianMaxBlockingMs, overBudget };
}

/** Take samples until all SAMPLES are in or one breaks; print the aggregate and return its exit. */
export function main({ probe = DEFAULT_PROBE, sample = () => runSample(probe), out = console.log, err = console.error } = {}) {
  const samples = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    const taken = sample();
    if (taken.stderr) err(taken.stderr.trimEnd());
    samples.push(taken);
    if (brokenSample(taken)) break;
  }
  const verdict = evaluate(samples);
  out(JSON.stringify({ kind: 'transcript-facts-lag-samples', budgetMs: BUDGET_MS, samplesPlanned: SAMPLES, ...verdict,
    samples: samples.map(({ stderr, ...taken }) => taken) }));
  // Annotations: the workflow replays `::` lines to the step log, so the verdict shows on the run page.
  if (verdict.message) err(`::${verdict.exitCode === 0 ? 'warning' : 'error'} title=Strict cold-history timing::${verdict.message}`);
  return verdict.exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv[2] ? { probe: process.argv[2] } : {});
