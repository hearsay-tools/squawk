#!/usr/bin/env node
// One local gate before a PR opens (spec: .ai/specs/2026-11-11-one-full-run-delivery-pipeline.md,
// § Before the PR). It reads Squeal's results for the changed files and for lint, and runs
// what Squeal does not cover: repository lint checks, typecheck, citations, clones, spec statuses, Markdown links,
// the policy and anchor guards, the complexity ratchet and GitHub's per-file patch limits.
// Edited test files and the test files that read a changed file directly need a current verdict;
// the rest of the selection with no result is reported as pending, and CI decides it.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readOpenPullRequest } from './branch-pr.mjs';
import { directImporters, nearConsumers } from './direct-importers.mjs';
import { changedRunnerGuards, focusedTests, runVitest, vitestFiles } from './focused-tests.mjs';
import { shellWord } from './restack-after-squash.mjs';
import { nodeTestReaders } from './test-inputs.mjs';

const require = createRequire(import.meta.url);
const { isDocsPath } = require('../.github/scripts/change-surface.cjs');
const { GITHUB_PATCH_LIMITS, localPatches, patchEnv } = require('../.github/scripts/missing-patches.cjs');

export const SQUEAL_WAIT_MS = 600_000;
const INACTIVITY_MS = 120_000;
// bound: after required results, give near consumers one poll interval before deferring to CI.
const OPTIONAL_WAIT_MS = 5000;
/** Max pending direct or near-consumer test files promoted in one `squeal status --wait` call (hearsay-tools/squawk#5304). */
export const DIRECT_WAIT_CHUNK = 16;
/** Max pending near-consumer test files listed in the copyable `squeal status --wait 60000` command (hearsay-tools/squawk#5711). */
export const PENDING_CONSUMER_COMMAND_CAP = 10;

/**
 * Tests that scan the repository by path, not by import, so no changed file reaches them directly
 * and Squeal's result for them may still be pending: the auto-merge never-list, the
 * squeal.config.json `inputs` tripwire and the scripts/readers.mjs anchors. Each runs in under a
 * second, so prepr runs them itself on every change (hearsay-tools/squawk#4364).
 */
export const POLICY_GUARDS = ['.github/scripts/auto-merge-gates.test.cjs', 'scripts/test-inputs.test.mjs', 'scripts/readers.test.mjs'];

const isFailedFile = f => f.verdict === 'fail' || (f.state === 'current' && !['pass', 'skip'].includes(f.verdict));
const isCurrentFailedFile = f => f.state === 'current' && !['pass', 'skip'].includes(f.verdict);
const hasSelectionFailures = failures => Boolean(failures?.tests || failures?.testFiles || failures?.setups);

// With checkLint false (--tests-only), an exit 1 that Squeal lint findings alone explain is not a test failure.
const isExitFailure = (exitCode, status, checkLint) => exitCode === 1 && (checkLint || !(status?.lint?.failing > 0));

/**
 * Judge one `squeal status --wait <ms> <paths> --json` result (exit code and parsed stdout). A
 * file with no result is missing when `isDirect` holds for it, a pending near-consumer when
 * `isConsumer` holds for it, and pending transitive otherwise. An unmatched path that `isDeleted`
 * names (deleted, or the old side of a rename) is `deleted`, not unmatched: no test can read a
 * file that is gone (hearsay-tools/squawk#5276).
 */
export function judgeSqueal(exitCode, status, ignorePath = () => false, lintExpected = false, isDirect = () => true, isDeleted = () => false, checkLint = true, isConsumer = () => false) {
  const selection = status?.selection ?? {};
  // Browser specs are CI's: Squeal runs them only on request.
  const files = (selection.testFiles ?? []).filter(f => !f.path.endsWith('.e2e.ts'));
  const noTest = (selection.unmatched ?? []).map(u => u?.path ?? String(u)).filter(p => !ignorePath(p));
  const deleted = noTest.filter(isDeleted);
  const unmatched = noTest.filter(p => !deleted.includes(p));
  // A known failure names its file in any state: a stale file's stored failure still fails the selection.
  const failed = files.filter(isFailedFile).map(f => f.path);
  const notCurrent = files.filter(f => f.state !== 'current');
  const missingPaths = notCurrent.filter(f => isDirect(f.path)).map(f => f.path);
  const discovery = discoveryGap(selection, status);
  const missing = [...gapNames(discovery), ...missingPaths];
  const nonDirect = notCurrent.filter(f => !isDirect(f.path)).map(f => ({ path: f.path, reason: f.reason }));
  const pendingConsumers = nonDirect.filter(f => isConsumer(f.path));
  const pending = nonDirect.filter(f => !isConsumer(f.path));
  const lint = checkLint ? lintOf(status, lintExpected) : { failing: 0, unfinished: 0, ignored: true };
  // A failure keeps the files with no result and the unmatched paths, so the report names them too.
  if (isExitFailure(exitCode, status, checkLint) || failed.length || hasSelectionFailures(selection.verdict?.failures) || lint.failing) {
    return { state: 'fail', failed, missing, missingPaths, discovery, pending, pendingConsumers, unmatched, deleted, lint };
  }
  // Lint that has not finished is not judged here: prepr runs `npm run lint` for it.
  const state = missing.length || unmatched.length ? 'incomplete' : 'pass';
  return { state, failed: [], missing, missingPaths, discovery, pending, pendingConsumers, unmatched, deleted, lint, count: files.length - nonDirect.length };
}

/**
 * Why the selected files are not yet the whole selection of the current revision, in Squeal's own terms, or
 * undefined when they are. Current cached files alone do not say so. A runner that cannot list its files comes
 * first: Squeal then also calls the revision unlisted, but waiting does not help. `unlisted` comes before
 * `unsynced`: right after an edit Squeal gives the reason `unsynced` for a revision that it has not listed
 * either (hearsay-tools/squawk#6267).
 */
function discoveryGap(selection, status) {
  const { complete, reason, result, verdict } = selection;
  const none = result === 'none' ? reason : undefined;
  const unlisted = verdict?.unlisted === true || none === 'unlisted';
  if (!unlisted && none !== 'unsynced' && complete !== false) return undefined;
  const kind = status?.awaitingInstall ? 'install' : none === 'runner-failed' ? 'runner' : unlisted ? 'unlisted' : none === 'unsynced' ? 'unsynced' : 'partial';
  return { kind, why: GAP_WHY[kind](selection), paths: (selection.paths ?? []).map(p => p.path) };
}

const gapNames = gap => (gap ? [`test discovery: ${gap.why}`] : []);

const GAP_WHY = {
  install: ({ reason = 'awaitingInstall' }) => `Squeal cannot list all test files before this worktree's dependencies are installed (${reason})`,
  runner: () => 'a runner cannot list its test files (runner-failed)',
  unlisted: ({ reason = 'unlisted', waitsFor }) => `Squeal has not listed the test files of the current revision (${reason})${remoteText(waitsFor)}`,
  unsynced: selection => `Squeal has a list of the test files, but has not confirmed yet that nothing changed since these results (unsynced)${unconfirmed(selection)}`,
  partial: ({ reason = 'complete: false' }) => `Squeal's list of the affected test files is incomplete, so other test files can be missing (${reason})`,
};

const remoteText = waitsFor => (waitsFor?.remote ? `; its remote: ${waitsFor.remote}` : '');

/** What an `unsynced` answer still lacks: the edits it names, or `waitsFor` (Squeal 0.2.0-beta.262 and later). */
function unconfirmed({ unseen, waitsFor }) {
  if (unseen?.length) return `; not looked at yet: the edit of ${names(unseen.map(e => e.path))}`;
  if (!waitsFor) return '';
  const what = {
    listing: 'whether that list still holds',
    readers: `which test files read ${names(waitsFor.paths ?? [])}`,
    results: 'the results themselves',
    comparison: 'its comparison with the files on disk',
  }[waitsFor.what] ?? waitsFor.what;
  return `; not confirmed yet: ${what}${remoteText(waitsFor)}${waitsFor.running ? `; ${waitsFor.running} test file(s) running` : ''}`;
}

// lintExpected: a changed file is one Squeal lints, so a lint run that has not started is not a clean one.
function lintOf(status, lintExpected = false) {
  const l = status?.lint;
  if (!l) return { failing: 0, unfinished: 1 };
  if (l.off || l.failed || l.unreadable) return { failing: l.failing ?? 0, unfinished: 1, unavailable: String(l.off ?? l.failed ?? l.unreadable) };
  // Squeal omits `linting` once lint is done; an object with total 0 is a run that has not started.
  const total = l.linting?.total ?? 0;
  const notDone = l.linting ? Math.max(0, total - (l.linting.done ?? 0)) + (lintExpected && total === 0 ? 1 : 0) : 0;
  return { failing: l.failing ?? 0, unfinished: (l.pending ?? 0) + (l.stale ?? 0) + (l.unknown ?? 0) + notDone };
}

/** True when the parsed status shows a live Squeal daemon for this worktree. */
export function daemonAlive(status) {
  return status?.available === true && status?.daemon?.state === 'alive';
}

// Squeal's own answers for "no daemon validates this worktree"; any other answer comes from a daemon that may be busy.
// A daemon `down` only because its heartbeat is late (`heartbeatLate`) may be busy: Squeal says "busy or stopped".
const NO_STORE = new Set(['no-store', 'not-registered']);
const noDaemon = status => (status.available === false ? NO_STORE.has(status.reason)
  : !status.daemon?.heartbeatLate && (status.daemon?.state === 'down' || status.selection?.reason === 'no-daemon'));

/** Why a status that is not a live daemon's answer gives no result, for the report. */
function unansweredCause(status) {
  if (status.available === false) return `squeal status: ${[status.reason ?? 'unavailable', status.message].filter(Boolean).join(': ')}`;
  const late = status.daemon?.heartbeatLate?.ageMs;
  if (late !== undefined) return `the daemon's heartbeat is late (${Math.round(late / 1000)} s), so it may be busy or stopped`;
  return `the daemon is ${status.daemon?.state ?? 'in an unknown state'}`;
}

/**
 * Kill a process and every process it started: on POSIX its process group (the command runs detached),
 * on Windows the tree `taskkill /T` walks, since npm and Vitest there are not in a group.
 */
export function killTree(pid, platform = process.platform, runSync = spawnSync, kill = process.kill.bind(process)) {
  try {
    if (platform === 'win32') runSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else kill(-pid, 'SIGKILL');
  } catch { /* already gone */ }
}

/**
 * Run a command and collect its output. `boundMs` stops it at that bound and kills its whole process
 * tree (killTree), so test workers it started stop too and release the output pipes. A command a signal
 * ended also returns the `signal`, the elapsed `ms`, and `killed`: true when this process sent it.
 */
export function run(cmd, args, { boundMs, ...options } = {}) {
  return new Promise(resolve => {
    // Only npm, whose arguments are fixed here, goes through the Windows shell: never a file name.
    const npmOnWindows = process.platform === 'win32' && cmd === 'npm';
    const group = Boolean(boundMs) && process.platform !== 'win32';
    // Before spawn, which starts a `timeout` timer, so the elapsed time includes the whole timer.
    const started = performance.now();
    const child = spawn(npmOnWindows ? 'npm.cmd' : cmd, args, { shell: npmOnWindows, stdio: ['ignore', 'pipe', 'pipe'], detached: group, ...options });
    const kill = () => killTree(child.pid);
    // A detached group does not get the terminal's Ctrl-C: pass it on, then stop as the signal would.
    const onSignal = signal => { kill(); process.kill(process.pid, signal); };
    let timedOut = false;
    const timer = boundMs ? setTimeout(() => { timedOut = true; kill(); }, boundMs) : undefined;
    if (group) for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, onSignal);
    const settle = result => {
      clearTimeout(timer);
      if (group) for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, onSignal);
      resolve(boundMs ? { ...result, timedOut } : result);
    };
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => settle({ code: 127, out, err: err + String(e) }));
    child.on('close', (code, signal) => {
      const killed = signal ? { signal, killed: child.killed, ms: Math.round(performance.now() - started) } : {};
      settle({ code: code ?? 1, out, err, ...killed });
    });
  });
}

const tail = (text, n = 15) => text.trim().split('\n').slice(-n).join('\n');

const FETCH_TIMEOUT_MS = 60_000;
// Hide `refs/remotes/pr/*` so dangling PR refs cannot poison Git's fetch connectivity check (hearsay-tools/squawk#5819).
const ORIGIN_MAIN_FETCH_ARGS = [
  '-c', 'fetch.hideRefs=refs/remotes/pr/',
  'fetch', '--no-tags', '--no-write-fetch-head',
  'origin', '+refs/heads/main:refs/remotes/origin/main',
];
const isOriginMainBase = base => base === 'origin/main' || base === 'refs/remotes/origin/main';

/**
 * Refresh `refs/remotes/origin/main` with an explicit refspec before reading `origin/main` in
 * static/full mode, stopping with the fetch error instead of judging a stale base (hearsay-tools/squawk#5819).
 */
async function refreshOriginMain(io = realIo) {
  const r = await io.run('git', ORIGIN_MAIN_FETCH_ARGS, { boundMs: FETCH_TIMEOUT_MS });
  if (r.code === 0 && !r.timedOut && !r.signal) return;
  const cmd = 'git fetch origin +refs/heads/main:refs/remotes/origin/main';
  if (r.timedOut) throw new Error(`Failed to refresh origin/main: \`${cmd}\` timed out after ${Math.round(FETCH_TIMEOUT_MS / 1000)} s.`);
  if (r.signal) throw new Error(`Failed to refresh origin/main: \`${cmd}\` was killed by ${r.signal}.`);
  const detailText = tail((r.err ?? '').trim() || (r.out ?? '').trim(), 5);
  throw new Error(`Failed to refresh origin/main (\`${cmd}\` exited ${r.code})${detailText ? `:\n${detailText}` : '.'}`);
}

const LINTED = /^(?:packages|plugins)\/.*\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NO_SQUEAL = { daemon: true, state: 'pass', count: 0, failed: [], missing: [], lint: { failing: 0, unfinished: 0 } };

/** Git readers for one checkout: `git` returns text, `gitBytes` a patch read's Buffer. */
export const gitIo = (cwd = undefined) => ({
  git: (...a) => spawnSync('git', a, { cwd, encoding: 'utf8' }).stdout,
  // A failed read throws: an empty patch from a failed command is not an empty change.
  gitBytes: (...a) => {
    const r = spawnSync('git', a, { cwd, env: patchEnv(), maxBuffer: 256 << 20 });
    if (r.status === 0) return r.stdout;
    const args = a.filter((x, i) => x !== '-c' && a[i - 1] !== '-c' && !x.startsWith('--')).join(' ');
    throw new Error(`git ${args} failed (exit ${r.status ?? r.signal ?? r.error?.code}): ${String(r.stderr ?? r.error).trim()}`);
  },
});

export const realIo = {
  run,
  ...gitIo(),
  nodeTests: paths => nodeTestReaders(paths, process.cwd()),
  directImporters: (testFiles, changed) => directImporters(process.cwd(), testFiles, changed),
  nearConsumers: (testFiles, changed, options) => nearConsumers(process.cwd(), testFiles, changed, options),
  vitestFiles: () => vitestFiles(process.cwd()),
  changedRunnerGuards: paths => changedRunnerGuards(process.cwd(), paths),
  runVitest: (files, boundMs) => runVitest(process.cwd(), files, boundMs, run),
  readFile: p => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } },
  load: () => ({ load: os.loadavg()[0], cpus: os.availableParallelism() }),
  now: () => Math.floor(performance.now()),
};

/**
 * One `squeal status --json` call, waiting up to `waitMs` when it is positive, and stopped at `boundMs`.
 * `stop` is the result when it ends the check.
 */
async function squealStatus(paths, waitMs, io, boundMs, signal) {
  const wait = waitMs > 0 ? ['--wait', String(waitMs)] : [];
  const r = await io.run('squeal', ['status', ...wait, '--json', ...paths], { boundMs, signal });
  let status;
  try { status = JSON.parse(r.out); } catch { status = undefined; }
  if (r.code === 127 || (status && noDaemon(status))) return { stop: { daemon: false } };
  // Output that is not Squeal's JSON (a timeout kill, a crash) is an unknown result, not an absent daemon.
  if (!status || (daemonAlive(status) && !Array.isArray(status.selection?.testFiles))) {
    const command = ['squeal', 'status', ...wait, '--json'].join(' ');
    const killed = r.signal ? { signal: r.signal, killed: r.killed || r.timedOut === true, seconds: Math.round(r.ms / 1000), paths } : {};
    return { stop: unreadable(io, { command, exit: r.code, ...killed, output: tail(r.out + r.err, 5) }) };
  }
  if (!daemonAlive(status)) return { code: r.code, status, unanswered: unansweredCause(status) };
  return { code: r.code, status };
}

function unreadable(io, fields) {
  const lint = { failing: 0, unfinished: 0, unavailable: 'squeal status was unreadable' };
  return { daemon: true, state: 'unreadable', lint, load: io.load(), ...fields };
}

/** For failing files outside the change and its direct readers: the ones whose newest stored failure is a timeout. */
async function loadRetries(failed, changed, direct, io, budget) {
  const outside = failed.filter(f => !changed.includes(f) && !direct.has(f));
  const timeout = budget.remaining();
  if (!outside.length || !timeout) return [];
  const r = await io.run('squeal', ['failures', '--json', ...outside, '--limit', '50'], { boundMs: timeout });
  let rows;
  try { rows = JSON.parse(r.out).failures ?? []; } catch { return []; }
  const newest = new Map();
  // Squeal lists failures newest first.
  for (const row of rows) if (!newest.has(row.check?.testPath)) newest.set(row.check?.testPath, row.summary ?? '');
  return outside.filter(f => /timed? ?out|timeout/i.test(newest.get(f) ?? ''));
}

const chunksOf = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

function batchFailed(res, ignore, checkLint = true) {
  const selection = res.status?.selection ?? {};
  const gap = discoveryGap(selection, res.status);
  if (gap && (gap.kind === 'unsynced' || gap.kind === 'unlisted')) return false;
  const files = (selection.testFiles ?? []).filter(f => !ignore(f.path));
  if (selection.verdict?.failures?.setups || files.some(isCurrentFailedFile)) return true;
  const lint = checkLint ? lintOf(res.status) : undefined;
  return Boolean(lint && lint.failing > 0 && !lint.unfinished);
}

// Only a complete selection can start the optional window. Cache path classification
// during the wait so each poll does not reread every queued test on a broad change.
function optionalWindow(io, paths, ignore) {
  const required = new Map();
  let end;
  function observe(selection, at) {
    const pending = selection.testFiles.filter(f => f.state !== 'current' && !ignore(f.path)).map(f => f.path);
    const unknown = pending.filter(p => !required.has(p));
    if (unknown.length) {
      const direct = new Set(io.directImporters(unknown, paths));
      for (const p of unknown) required.set(p, direct.has(p));
    }
    if (discoveryGap(selection) || pending.some(p => required.get(p))) end = undefined;
    else end ??= at + OPTIONAL_WAIT_MS;
  }
  return { observe, left: () => Math.max(0, (end ?? Infinity) - io.now()) };
}

// A named wait promotes its batch but does not report individual completions. Observe
// the whole selection alongside it, including results outside that batch. Never retry
// a timed-out wait. The latest whole selection is also our verdict at the deadline.
function waitBudget(io, paths, waitMs, ignore) {
  const start = io.now();
  const end = start + Math.min(Math.ceil(waitMs), SQUEAL_WAIT_MS);
  let idle = start + INACTIVITY_MS;
  const optional = optionalWindow(io, paths, ignore);
  const seen = new Set();
  const remaining = () => Math.max(0, Math.min(end, idle) - io.now());
  function observe(res, baseline = false, whole = res) {
    if (res.stop || res.unanswered || !remaining()) return;
    const current = res.status.selection.testFiles.filter(f => f.state === 'current' && !ignore(f.path) && !seen.has(f.path));
    const at = io.now();
    if (!baseline && current.length && io.directImporters(current.map(f => f.path), paths).length) idle = at + INACTIVITY_MS;
    for (const f of current) seen.add(f.path);
    optional.observe(whole.status.selection, at);
  }
  return { remaining, observe, optionalLeft: optional.left, totalLeft: () => end - io.now(), paths };
}

async function nextSnapshot(io, budget, signal) {
  // Reserve time for a fresh read instead of sleeping through the last interval.
  // With fast reads the intervals halve down to the clock's millisecond precision.
  // The optional deadline triggers a whole-selection read, not a kill. Discovery
  // can change and put us back on the original required-test deadlines.
  const interval = Math.min(5000, budget.optionalLeft(), Math.ceil(budget.remaining() / 2));
  await (io.delay ?? delay)(interval, undefined, { signal });
  const left = budget.remaining();
  if (!left) return { expired: true };
  const optionalDue = !budget.optionalLeft();
  return { optionalDue, snapshot: await squealStatus(budget.paths, 0, io, left, signal) };
}

function stopReason(res, ignore, checkLint) {
  const { outcome, reason } = res.status.selection;
  if (outcome === 'on-hold' || reason === 'on-hold') return 'on-hold';
  if (outcome === 'timeout') return 'timeout';
  return batchFailed(res, ignore, checkLint) ? 'failed' : undefined;
}

// A named batch cannot replace the whole selection: other required paths must
// survive if there is no time for another read. Only update files in the batch.
function rememberBatch(budget, batch, result) {
  const latest = budget.latest;
  if (latest.unanswered) return;
  const names = new Set(batch);
  const updates = new Map(result.status.selection.testFiles.filter(f => names.has(f.path)).map(f => [f.path, f]));
  const selection = latest.status.selection;
  selection.testFiles = selection.testFiles.map(f => updates.get(f.path) ?? f);
}

function selectionTransition(read, ignore, checkLint, { discovering, named, waiting, optionalDue, budget }) {
  const reason = stopReason(read, ignore, checkLint);
  if (reason) return { final: read, stoppedBy: reason };
  if (discoveryGap(read.status.selection)) return;
  if (named || (!waiting && !discovering)) return { final: read };
  if (discovering) return { discovered: true };
  if (optionalDue && !budget.optionalLeft()) return { final: read };
}

async function monitoredWait(batch, budget, io, ignore, checkLint, discovering = false) {
  const controller = new AbortController();
  const { signal } = controller;
  if (!budget.remaining()) return { final: budget.latest };
  const total = budget.totalLeft();
  if (total <= 0) return { final: budget.latest };
  let waiting = squealStatus(batch, total, io, total, signal).then(result => ({ result }));
  try {
    do {
      const poll = nextSnapshot(io, budget, signal);
      const { result, snapshot, expired, optionalDue } = await (waiting ? Promise.race([waiting, poll]) : poll);
      const read = result ?? snapshot;
      if (expired || (!budget.remaining() && read.stop?.killed)) break;
      if (read.stop) return read;
      if (read.unanswered) {
        if (optionalDue) return { final: read };
        if (result) return read;
        continue;
      }
      if (result && batch !== budget.paths) {
        rememberBatch(budget, batch, read);
        budget.observe(read, false, budget.latest);
        return result;
      }
      budget.latest = read;
      budget.observe(read);
      if (result) waiting = undefined;
      const transition = selectionTransition(read, ignore, checkLint, { discovering, named: result, waiting, optionalDue, budget });
      if (transition) return transition;
    } while (budget.remaining());
    return { final: budget.latest };
  } finally {
    controller.abort();
  }
}

async function waitDirectBatches(batches, budget, ignore, io, checkLint) {
  for (const batch of batches) {
    if (!budget.remaining()) return { final: budget.latest };
    if (!budget.optionalLeft()) break;
    const res = await monitoredWait(batch, budget, io, ignore, checkLint);
    if (res.stop || res.final) return res;
    if (res.unanswered) return {};
    const reason = stopReason(res, ignore, checkLint);
    if (reason === 'timeout') return { doneEarly: true };
    if (reason) return { doneEarly: true, stoppedBy: reason };
  }
  return {};
}

async function finalSelection(promoted, budget, ignore, io, checkLint) {
  if (promoted.final) return promoted.final;
  const left = budget.remaining();
  if (!left) return budget.latest;
  if (promoted.doneEarly) return squealStatus(budget.paths, 0, io, left);
  const result = await monitoredWait(budget.paths, budget, io, ignore, checkLint);
  if (result.stoppedBy) promoted.stoppedBy = result.stoppedBy;
  return result.final ?? result;
}

function baseReaderFor(base, io) {
  if (!base || typeof io.git !== 'function') return undefined;
  const mergeBase = io.git('merge-base', base, 'HEAD').trim();
  if (!mergeBase) return undefined;
  return file => io.git('show', `${mergeBase}:${file}`) ?? '';
}

function classifySelection(status, paths, ignore, io, consumerOptions) {
  const selected = (status.selection?.testFiles ?? []).filter(f => !ignore(f.path));
  const selectedPaths = selected.map(f => f.path);
  const direct = new Set(io.directImporters(selectedPaths, paths));
  const nonDirectPaths = selectedPaths.filter(p => !direct.has(p));
  const consumers = new Set(io.nearConsumers ? io.nearConsumers(nonDirectPaths, paths, consumerOptions) : []);
  return { selected, direct, consumers };
}

async function promoteTests(budget, ignore, io, checkLint, consumerOptions) {
  const { paths, latest } = budget;
  // Only a named wait wakes dormant discovery. Once the list is available,
  // switch to promoting the edited tests and direct readers in that list.
  if (latest.unanswered || discoveryGap(latest.status.selection)) {
    const result = await monitoredWait(paths, budget, io, ignore, checkLint, true);
    if (!result.discovered) return { final: result.final ?? result, stoppedBy: result.stoppedBy };
  }
  const early = classifySelection(budget.latest.status, paths, ignore, io, consumerOptions);
  const changed = new Set(paths);
  const pending = early.selected.filter(f => f.state !== 'current');
  const editedWaiting = pending.filter(f => changed.has(f.path)).map(f => f.path);
  const importerWaiting = pending.filter(f => !changed.has(f.path) && early.direct.has(f.path)).map(f => f.path);
  const pendingPaths = new Set(pending.map(f => f.path));
  // In nearConsumers' order, guards first: the wait may end before the last chunk.
  const consumerWaiting = [...early.consumers].filter(p => pendingPaths.has(p));
  return waitDirectBatches([
    ...chunksOf(editedWaiting, DIRECT_WAIT_CHUNK),
    ...chunksOf(importerWaiting, DIRECT_WAIT_CHUNK),
    ...chunksOf(consumerWaiting, DIRECT_WAIT_CHUNK),
  ], budget, ignore, io, checkLint);
}

/**
 * Squeal's verdict on the changed paths within `waitMs`. It waits on pending edited test files
 * first, then remaining direct importers, then near-consumer tests (guards first) in chunks of `DIRECT_WAIT_CHUNK`,
 * then the whole selection with the time left. `deleted` names the changed paths git reports as
 * deleted: they go to Squeal too, so the tests that read them stay selected, but they are never
 * unmatched.
 */
export async function squealChecks(paths, waitMs, io = realIo, deleted = [], { checkLint = true, base } = {}) {
  const lintExpected = checkLint && paths.some(p => LINTED.test(p));
  const ignore = p => p.endsWith('.e2e.ts') || isDocsPath(p);
  const budget = waitBudget(io, paths, waitMs, ignore);
  const left = budget.remaining();
  if (!left) return unreadable(io, { cause: 'no time left for the first status read' });
  const first = await squealStatus(paths, 0, io, left);
  if (first.stop) return first.stop;
  budget.latest = first;
  budget.observe(first, true);
  const readBase = baseReaderFor(base, io);
  const consumerOptions = readBase ? { readBase } : undefined;
  const promoted = await promoteTests(budget, ignore, io, checkLint, consumerOptions);
  if (promoted.stop) return promoted.stop;
  const last = await finalSelection(promoted, budget, ignore, io, checkLint);
  if (last.stop) return last.stop;
  if (last.unanswered) return unreadable(io, { cause: last.unanswered });
  // The first snapshot may come before discovery lists every test file: the final selection decides what is direct or near-consumer.
  const { direct, consumers } = classifySelection(last.status, paths, ignore, io, consumerOptions);
  const gone = new Set(deleted);
  const verdict = judgeSqueal(last.code, last.status, ignore, lintExpected, p => direct.has(p), p => gone.has(p), checkLint, p => consumers.has(p));
  if (promoted.stoppedBy === 'failed') verdict.state = 'fail';
  // The report names only the first files, so it takes the same order.
  const order = [...consumers];
  verdict.pendingConsumers.sort((a, b) => order.indexOf(a.path) - order.indexOf(b.path));
  const retry = verdict.state === 'fail' ? await loadRetries(verdict.failed, paths, direct, io, budget) : [];
  const stoppedBy = [last.status.selection.reason, last.status.selection.outcome].includes('on-hold') ? 'on-hold' : promoted.stoppedBy;
  return { daemon: true, load: io.load(), ...verdict, retry, stoppedBy };
}

/** True when Squeal's lint result does not cover every changed file: prepr then runs `npm run lint`. */
export const lintUnfinished = lint => Boolean(lint.unfinished || lint.unavailable);

const detail = r => (r.code ? `\n${r.whole ? (r.out + r.err).trim() : tail(r.out + r.err)}` : '');
const entry = (ok, text) => ({ ok, text: `- ${ok ? 'pass' : 'FAIL'}: ${text}` });
// A local lint run lowers a shrink-only baseline and prints a `lowered:` line; the report keeps it so the commit is not missed.
export const loweredNotes = out => out.split('\n').filter(line => line.startsWith('lowered: ')).map(line => `\n  - ${line}`).join('');

/** Why Squeal gave prepr no result: its own cause, a signal and who sent it, or the exit code. */
function unreadableWhy(squeal) {
  if (squeal.cause) return `gave no result (${squeal.cause})`;
  const command = `\`${squeal.command}\``;
  if (squeal.killed) return `prepr stopped ${command} with ${squeal.signal} after ${squeal.seconds} s, its bound,`;
  if (squeal.signal) return `${command} was killed by ${squeal.signal} after ${squeal.seconds} s`;
  return `${command} exited ${squeal.exit} without a readable result`;
}

const waitCommand = paths => `\`${['squeal status --wait 60000', ...paths.map(p => shellWord(p.startsWith('-') ? `./${p}` : p))].join(' ')}\``;

/** The report line for a selection that is not whole: Squeal's reason, and what helps for it. */
function discoveryLine({ discovery, missingPaths }, limit) {
  const command = waitCommand([...new Set([...missingPaths, ...discovery.paths])]);
  const runner = `Waiting may not help: \`squeal status\` names a runner that cannot list its test files, and its error. Clear that, then run prepr again.${missingPaths.length ? ` Check the files: ${command}.` : ''}`;
  const help = {
    unlisted: `Squeal makes the list on its own: wait for it with ${command}, then run prepr again.`,
    unsynced: `Another prepr run helps only after that: run ${command} once, and its last line says what is still open.`,
    install: `Waiting does not help: install the dependencies, then run prepr again. \`squeal status\` says what is missing.`,
    runner,
    partial: runner,
  }[discovery.kind];
  const files = missingPaths.length ? ` These edited test files or direct readers of a changed file have no result yet: ${names(missingPaths)}.` : '';
  return entry(false, `Squeal did not confirm its whole selection within ${limit}: test discovery: ${discovery.why}.${files} ${help}`);
}

function missingDirectLine(squeal, waitMs) {
  const missing = names(squeal.missing);
  const paths = squeal.missingPaths ?? squeal.missing;
  const command = paths.length ? ` Check them: ${waitCommand(paths)}.` : '';
  if (squeal.stoppedBy === 'on-hold') {
    return entry(false, `Squeal validation is on hold, so these edited test files or direct readers of a changed file have no result yet: ${missing}. Run \`squeal status\` to see what holds it, clear the hold, then run prepr again.${command}`);
  }
  const limit = waitMs <= INACTIVITY_MS ? `${Math.round(waitMs / 1000)} s` : `120 s without progress or ${Math.round(Math.min(waitMs, SQUEAL_WAIT_MS) / 1000)} s total`;
  if (squeal.discovery && squeal.stoppedBy !== 'failed') return discoveryLine(squeal, limit);
  const lead = squeal.stoppedBy === 'failed'
    ? `Squeal stopped waiting after a failing batch; these edited test files or direct readers of a changed file have no result yet: ${missing}.`
    : `Squeal had no result within ${limit} for these edited test files or direct readers of a changed file: ${missing}.`;
  return entry(false, `${lead}${command} Run prepr again.`);
}

/** Report lines for a Squeal result: an array of { ok, text }. */
export function squealLines(squeal, waitMs) {
  if (squeal.state === 'pass') {
    const lint = squeal.lint?.ignored || lintUnfinished(squeal.lint) ? '' : '; lint clean';
    return [entry(true, `Squeal: ${squeal.count} affected test file(s) current and passing${lint}`), ...noteLines(squeal)];
  }
  if (squeal.state === 'unreadable') {
    const next = squeal.signal ? `Inspect the same paths: \`squeal status --json ${squeal.paths.map(shellWord).join(' ')}\`, then run prepr again.`
      : 'Run `squeal status`, then prepr again.';
    return [entry(false, `Squeal: ${unreadableWhy(squeal)} at ${loadText(squeal.load)}, so the test and lint results are unknown. ${next}${squeal.output ? `\n${squeal.output}` : ''}`)];
  }
  const lines = [];
  if (squeal.state === 'fail') {
    const what = squeal.failed.length ? `failing test files: ${squeal.failed.join(', ')}`
      : squeal.lint.failing ? `${squeal.lint.failing} lint finding(s)` : 'known test failures';
    lines.push(entry(false, `Squeal: ${what}; ${loadText(squeal.load)} (\`squeal failures\`, \`squeal status\`)`));
    for (const f of squeal.retry ?? []) {
      lines.push({ ok: false, text: `  - ${f} is outside the change and timed out: if load caused it, \`squeal retry ${f} --reason load\`` });
    }
  }
  if (squeal.missing?.length) lines.push(missingDirectLine(squeal, waitMs));
  if (squeal.unmatched?.length) {
    lines.push(entry(false, `these changed paths select no test file: ${names(squeal.unmatched)}. `
      + 'Waiting does not change that: add a test that reads each path, or declare its reader in `squeal.config.json` `inputs`.'));
  }
  return [...lines, ...noteLines(squeal)];
}

const loadText = ({ load, cpus } = {}) => `load ${Number.isFinite(load) ? load.toFixed(1) : 'unknown'} on ${cpus ?? 'unknown'} cores`;

const noteLines = squeal => [
  ...(squeal.pendingConsumers?.length ? [{ ok: true, text: pendingConsumerLine(squeal.pendingConsumers, squeal.load) }] : []),
  ...(squeal.pending?.length ? [{ ok: true, text: pendingLine(squeal.pending, squeal.load) }] : []),
  ...(squeal.deleted?.length ? [{ ok: true, text: `- note: ${squeal.deleted.length} deleted path(s) select no test file and are not judged: ${names(squeal.deleted)}` }] : []),
];

const CPU_WAIT = /^queued, waiting for CPU/;

function causeSummary(pending, { load, cpus } = {}) {
  const causes = new Map();
  for (const { reason } of pending) {
    const cause = CPU_WAIT.test(reason ?? '')
      ? `queued waiting for CPU at load ${Number.isFinite(load) ? load.toFixed(1) : 'unknown'} on ${cpus ?? 'unknown'} CPUs`
      : (reason ?? 'no cause given').split(':')[0];
    causes.set(cause, (causes.get(cause) ?? 0) + 1);
  }
  return [...causes].map(([cause, n]) => `${n} ${cause}`).join('; ');
}

/** The non-failing line for pending near-consumer test files, naming files and a copyable Squeal wait command. */
export function pendingConsumerLine(pendingConsumers, load = {}) {
  const paths = pendingConsumers.map(p => p.path);
  const command = `squeal status --wait 60000 ${paths.slice(0, PENDING_CONSUMER_COMMAND_CAP).map(shellWord).join(' ')}`;
  return `- pending consumers: ${pendingConsumers.length} near-consumer test file(s) have no result (${causeSummary(pendingConsumers, load)}): ${names(paths)}. Check them: \`${command}\``;
}

/** The non-failing line for transitively affected test files with no result, counted by Squeal's cause. */
export function pendingLine(pending, load = {}) {
  return `- pending: ${pending.length} transitively affected test file(s) have no result (${causeSummary(pending, load)}); CI decides. \`squeal status --full\` gives each cause.`;
}

const names = list => [...list.slice(0, 10), ...(list.length > 10 ? [`and ${list.length - 10} more`] : [])].join(', ');

/** The report line for `npm run lint`, run because Squeal's lint did not finish. */
export function lintFallbackLine(lint, r) {
  const why = lint.unavailable ? `is unavailable (${lint.unavailable})` : `did not finish for ${lint.unfinished} file(s)`;
  return entry(r.code === 0, `lint: Squeal's lint ${why}, so prepr ran \`npm run lint\`${detail(r)}${loweredNotes(r.out)}`);
}

/** The root node:test files the changed paths select (squeal.config.json `inputs`), run with node --test. */
async function nodeReaderLine(files, io) {
  const { argv, files: tests } = io.nodeTests(files);
  if (!tests.length) return { ok: true, text: '- skipped: node:test readers: the changed paths select none' };
  const r = await io.run('node', [...argv, '--test', ...tests]);
  return entry(r.code === 0, `node:test readers of the changed paths (${tests.length} file(s))${detail(r)}`);
}

/** Report lines when no Squeal daemon runs: the focused tests, the node:test readers and lint. */
export async function fallbackLines(base, files, io = realIo) {
  const [tests, nodeReaders, lint] = await Promise.all([
    focusedTests(base, files, io, { readBase: baseReaderFor(base, io) }),
    nodeReaderLine(files, io),
    io.run('npm', ['run', '--silent', 'lint']),
  ]);
  const note = '- No Squeal daemon for this worktree: ran the focused checks (Vitest tests near the change, node:test readers, `npm run lint`).';
  return [
    { ok: true, text: note },
    ...tests,
    nodeReaders,
    entry(lint.code === 0, `lint (\`npm run lint\`)${detail(lint)}${loweredNotes(lint.out)}`),
  ];
}

/** True when the branch's open PR carries the owner's baseline-growth label. Any failed read is false. */
async function growthApproved(io) {
  const { pr } = await openPullRequest(io);
  return Boolean(pr?.labels.some(l => l.name === 'baseline-growth'));
}

// One `gh pr list` read per io, cached for the complexity ratchet.
const prReads = new WeakMap();

/**
 * The open PR for the checked-out branch as `{ pr }`; `{ none: true }` when the branch has no open PR;
 * or `{ failed }` with the cause when `gh` cannot answer.
 */
function openPullRequest(io) {
  if (!prReads.has(io)) prReads.set(io, readOpenPullRequest(io));
  return prReads.get(io);
}

/** CI's complexity ratchet on the committed head, with --allow-growth when the owner approved growth. */
export async function complexityRun(base, io = realIo) {
  const approved = await growthApproved(io);
  const r = await io.run('node', ['.ai/skills/check-code-quality/scripts/complexity-gate.mjs', '--base', base, '--head', 'HEAD', ...(approved ? ['--allow-growth'] : [])]);
  // The whole report: each function's headline comes before its decision-point lines.
  return { ...r, whole: true, name: approved ? 'complexity (growth approved by the baseline-growth label)' : 'complexity' };
}

function mergeBaseOf(base, io) {
  const mergeBase = io.git('merge-base', base, 'HEAD').trim();
  if (!mergeBase) throw new Error(`No merge base with ${base}: run \`git fetch origin +refs/heads/main:refs/remotes/origin/main\` first.`);
  return mergeBase;
}

/**
 * Report lines for GitHub's per-file patch limits on the committed branch: a file diff over
 * GITHUB_PATCH_LIMITS.fileBytes or one with a NUL byte gets no API patch, and the PR gate fails.
 * Renames are on, as on GitHub, so a moved file is measured by its rename patch.
 */
export function patchLimitLines(base, io = realIo) {
  const rows = localPatches(args => io.gitBytes(...args), mergeBaseOf(base, io), 'HEAD');
  const limit = GITHUB_PATCH_LIMITS.fileBytes;
  let added = 0;
  let deleted = 0;
  const refused = [];
  for (const { added: a, deleted: d, paths, facts, status } of rows) {
    if (a === '-') continue;
    added += Number(a);
    deleted += Number(d);
    if (status === 'D' && a === '0' && !facts.nul) continue;
    const cause = facts.nul ? 'its diff contains a NUL byte'
      : facts.bytes > limit ? `its diff is ${facts.bytes} bytes, over GitHub's ${limit}-byte per-file patch limit` : '';
    if (cause) refused.push(entry(false, `patch limits: ${JSON.stringify(paths.at(-1))}: ${cause}, so GitHub returns no patch and the PR gate fails. Split the change.`));
  }
  const total = `${added + deleted} changed lines (+${added}/-${deleted}) in ${rows.length} file${rows.length === 1 ? '' : 's'}`;
  if (refused.length) return [...refused, entry(false, `patch limits: ${refused.length} of ${rows.length} file diffs refused; ${total}`)];
  return [entry(true, `patch limits: every non-deletion file diff is at most ${limit} bytes with no NUL byte; ${total}`)];
}

/** How many matched browser specs the printed `squeal run browser` command holds. */
export const BROWSER_COMMAND_SPECS = 10;
// A web component file, not its tests: the hooks browser specs find elements by.
const WEB_COMPONENT = /^packages\/web\/src\/(?!.*\.(?:test|testkit)\.tsx$).*\.tsx$/;
const HOOK = /data-(?:slot|action|testid)=\{?["'`]([\w-]+)["'`]/g;
const hooksOf = text => [...text.matchAll(HOOK)].map(m => m[1]);
// A use of a value: in a hook attribute (`[data-slot="x"]`, `[data-slot=x]`), through a prefix or suffix
// selector, or as a whole quoted string (`slot('run-actions')`) when it has a hyphen. A one-word string is
// often a tag, role, event or branch name (`'input'`, `'main'`); a bare word or a word in backticks is code or prose.
const SELECTOR = /data-(?:slot|action|testid)([$^]?)=["'`]?([\w-]+)(\$\{)?/g;
const HYPHENATED = /(["'])([\w-]*-[\w-]*)\1/g;

/** A test for whether a spec's text uses a hook, parsed once: `^=` and `$=` select every hook that starts or ends with the value. */
function hookUses(text) {
  const exact = new Set([...text.matchAll(HYPHENATED)].map(m => m[2]));
  const affixes = [];
  // A value cut at `${` in a template (`[data-slot="run-activity-${row}"]`) selects the hooks that start with it.
  for (const [, op, value, cut] of text.matchAll(SELECTOR)) (op || cut) ? affixes.push([op || '^', value]) : exact.add(value);
  return hook => exact.has(hook) || affixes.some(([op, value]) => (op === '^' ? hook.startsWith(value) : hook.endsWith(value)));
}
const SPEC_DIR = 'packages/web/e2e';
const HELPER_IMPORT = /from ['"]\.\/([\w.-]+?)(?:\.ts)?['"]/g;

/** A spec's text with the e2e helpers it imports, which find elements for it. */
function specText(path, io) {
  const text = io.readFile(path);
  return [text, ...[...text.matchAll(HELPER_IMPORT)].map(m => io.readFile(`${SPEC_DIR}/${m[1]}.ts`))].join('\n');
}

/** The specs that use any of the hooks, with how many each uses, most first. */
function specsUsing(hooks, io) {
  const specs = io.git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `${SPEC_DIR}/*.e2e.ts`).split('\0').filter(Boolean);
  return specs.map(path => {
    const uses = hookUses(specText(path, io));
    return { path, count: hooks.filter(uses).length };
  }).filter(s => s.count).sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
}

/**
 * A note naming the browser specs that use a `data-slot`, `data-action` or `data-testid` value a changed
 * web component has on the head or the base, most values first. Each spec's closure is the whole served
 * app, so Squeal selects every spec for any web change and cannot narrow them (hearsay-tools/squawk#5275).
 */
export function browserSpecLines(files, base, io = realIo) {
  const changed = files.filter(f => WEB_COMPONENT.test(f));
  if (!changed.length) return [];
  const mergeBase = mergeBaseOf(base, io);
  const hooks = [...new Set(changed.flatMap(f => [...hooksOf(io.readFile(f)), ...hooksOf(io.git('show', `${mergeBase}:${f}`))]))];
  const matched = hooks.length ? specsUsing(hooks, io) : [];
  if (!matched.length) return [];
  const one = matched.length === 1;
  const listed = matched.map(s => `${s.path.slice(s.path.lastIndexOf('/') + 1)} (${s.count})`).join(', ');
  const first = matched.slice(0, BROWSER_COMMAND_SPECS).map(s => s.path);
  const run = one ? 'Run it' : matched.length > first.length ? `Run the first ${first.length}` : 'Run them';
  return [{ ok: true, text: `- note: ${matched.length} ${one ? 'browser spec uses' : 'browser specs use'} data-slot, data-action or data-testid values of the changed web files; prepr does not run ${one ? 'it' : 'them'}, CI does. Most values first: ${listed}. ${run}: \`squeal run browser ${first.join(' ')} --wait 60000\`` }];
}

const nulList = text => text.split('\0').filter(Boolean);

const PACKAGED_DIR = 'packages/cezar/test/e2e';
const PACKAGED_SPEC = /^packages\/cezar\/test\/e2e\/[^/]+\.test\.ts$/;
const PACKAGED_HELPER = /^packages\/cezar\/test\/e2e\/(.+)\.(?:[cm]?[jt]sx?)$/;
const PACKAGED_SOURCE = /^packages\/cezar\/src\/(.+)\.tsx?$/;
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The paths whose change can break the packaged CLI E2E specs' types: the cezar and contract
 * packages, the cockpit-kit public declarations and the root workspace files.
 */
export const PACKAGED_TYPECHECK = /^(?:packages\/(?:cezar|contract)\/|packages\/web\/src\/plugin-kit\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$)/;

/** A test for whether a spec's text reads a changed file: a helper by its import path, a source module by its `dist/` path. */
function packagedReads(files) {
  const patterns = files.flatMap(f => {
    const source = PACKAGED_SOURCE.exec(f);
    if (source) return [new RegExp(`(?<![\\w-])dist/${escapeRegExp(source[1])}\\.js`)];
    const helper = PACKAGED_SPEC.test(f) ? null : PACKAGED_HELPER.exec(f);
    return helper ? [new RegExp(`['"/](?:\\./)?${escapeRegExp(helper[1])}(?:\\.[cm]?[jt]sx?)?['"]`)] : [];
  });
  return text => patterns.some(p => p.test(text));
}

/**
 * A note naming the packaged CLI E2E specs the change edits or that read a changed file: a helper
 * they import, or a source module they load from `dist/`. Only CI's build job runs them, after
 * a build (hearsay-tools/squawk#5483).
 */
export function packagedSpecLines(files, io = realIo) {
  const reads = packagedReads(files);
  const specs = nulList(io.git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `${PACKAGED_DIR}/*.test.ts`)).filter(p => PACKAGED_SPEC.test(p));
  const matched = specs.filter(p => files.includes(p) || reads(io.readFile(p))).sort();
  if (!matched.length) return [];
  const one = matched.length === 1;
  return [{ ok: true, text: `- note: ${matched.length} packaged CLI E2E ${one ? 'spec reads' : 'specs read'} the changed files; prepr does not run ${one ? 'it' : 'them'}, CI's \`Build and package\` job does. ${one ? 'Run it' : 'Run them'}: \`npm run test:package -- ${matched.join(' ')}\`` }];
}


/**
 * The changed paths against the merge base, and the ones among them git reports as deleted (the old
 * side of a rename included). Git's own status, not the file system: it holds on a case-insensitive
 * file system too. An untracked file at a deleted path is a changed file, not a deleted one.
 */
export function changedFiles(base, io) {
  const mergeBase = mergeBaseOf(base, io);
  const tracked = nulList(io.git('diff', '--name-only', '--no-renames', '-z', mergeBase));
  const untracked = nulList(io.git('ls-files', '--others', '--exclude-standard', '-z'));
  const gone = nulList(io.git('diff', '--name-only', '--no-renames', '--diff-filter=D', '-z', mergeBase));
  return { files: [...new Set([...tracked, ...untracked])], deleted: gone.filter(p => !untracked.includes(p)) };
}

export const PREPR_MODES = new Set(['all', 'static', 'tests']);

const MODE_META = {
  all: { label: 'prepr', command: 'npm run prepr' },
  static: { label: 'prepr (--static)', command: 'npm run prepr -- --static' },
  tests: { label: 'prepr (--tests-only)', command: 'npm run prepr -- --tests-only' },
};

function requireValue(value, flag) {
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function parseWaitMs(raw) {
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`--wait-ms must be a positive number: ${raw}`);
  return ms;
}

/** Parse `scripts/prepr.mjs` CLI arguments into `{ help, base, waitMs, mode }`. */
export function parsePreprArgs(argv) {
  const flags = new Set();
  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '--static' || arg === '--tests-only') {
      flags.add(arg);
    } else if (arg === '--base' || arg === '--wait-ms') {
      values[arg] = requireValue(argv[++i], arg);
    } else if (arg.startsWith('--base=') || arg.startsWith('--wait-ms=')) {
      const [name, ...rest] = arg.split('=');
      values[name] = requireValue(rest.join('='), name);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (flags.has('--static') && flags.has('--tests-only')) {
    throw new Error('Cannot combine --static and --tests-only; omit both to run the full gate.');
  }
  return {
    help: flags.has('--help'),
    base: values['--base'],
    waitMs: values['--wait-ms'] === undefined ? undefined : parseWaitMs(values['--wait-ms']),
    mode: flags.has('--static') ? 'static' : flags.has('--tests-only') ? 'tests' : 'all',
  };
}

function staticDirectChecks(base, docsOnly, fullLint, packaged) {
  return [
    fullLint ? ['lint', 'npm', ['run', '--silent', 'lint']] : ['repository lint', 'node', ['packages/cezar/src/lint/run.ts', '--repository-only']],
    ...(docsOnly ? [] : [['typecheck', 'npm', ['run', '--silent', 'typecheck']]]),
    ...(packaged ? [['packaged CLI E2E typecheck', 'npm', ['run', '--silent', 'typecheck:package:source']]] : []),
    ['citations', 'node', ['.github/scripts/check-citations.cjs', '--base', base]],
    ['clones', 'node', ['.github/scripts/check-clones.cjs', '--base', base, '--head', 'HEAD']],
    ['spec statuses', 'node', ['.github/scripts/check-spec-status.cjs']],
    ['markdown links', 'node', ['.github/scripts/check-markdown-links.cjs']],
    ['policy guards (auto-merge never-list, squeal.config.json inputs, readers.mjs anchors)', 'node', ['--import', './scripts/test-home-env.mjs', '--test', ...POLICY_GUARDS]],
  ];
}

async function testEntries(base, files, deleted, waitMs, checkLint, io) {
  const emptySqueal = checkLint ? NO_SQUEAL : { ...NO_SQUEAL, lint: { failing: 0, unfinished: 0, ignored: true } };
  const squeal = files.length ? await squealChecks(files, waitMs, io, deleted, { checkLint, base }) : emptySqueal;
  if (!checkLint && !squeal.daemon) return [entry(false, 'No Squeal daemon: run `squeal start` and retry --tests-only.')];
  const entries = squeal.daemon ? squealLines(squeal, waitMs) : await fallbackLines(base, files, io);
  if (checkLint && squeal.daemon && lintUnfinished(squeal.lint)) {
    entries.push(lintFallbackLine(squeal.lint, await io.run('npm', ['run', '--silent', 'lint'])));
  }
  return entries;
}

export async function prepr({ base = 'origin/main', waitMs = SQUEAL_WAIT_MS, mode = 'all', io = realIo } = {}) {
  if (!PREPR_MODES.has(mode)) throw new Error(`Unknown prepr mode: ${mode}`);
  const runStatic = mode !== 'tests';
  const runTests = mode !== 'static';
  if (runStatic && isOriginMainBase(base)) await refreshOriginMain(io);
  const { files, deleted } = changedFiles(base, io);
  const docsOnly = files.every(isDocsPath);
  const packaged = files.some(f => PACKAGED_TYPECHECK.test(f) && !isDocsPath(f));
  const directRuns = runStatic
    ? [...staticDirectChecks(base, docsOnly, mode === 'static', packaged).map(([name, cmd, args]) => io.run(cmd, args).then(r => ({ ...r, name }))), complexityRun(base, io)]
    : [];
  const entries = runTests ? await testEntries(base, files, deleted, waitMs, mode === 'all', io) : [];
  if (runStatic) {
    entries.push(...patchLimitLines(base, io), ...browserSpecLines(files, base, io), ...packagedSpecLines(files, io));
    for (const r of await Promise.all(directRuns)) entries.push(entry(r.code === 0, `${r.name}${detail(r)}${loweredNotes(r.out)}`));
    if (docsOnly) entries.push({ ok: true, text: '- skipped: typecheck (docs-only change)' });
    if (!packaged) entries.push({ ok: true, text: '- skipped: packaged CLI E2E typecheck (no change under packages/cezar, packages/contract, packages/web/src/plugin-kit or the root workspace files)' });
  }
  const failed = entries.some(e => !e.ok);
  const head = io.git('rev-parse', '--short', 'HEAD').trim();
  const dirty = io.git('status', '--porcelain').trim() !== '';
  const { label, command } = MODE_META[mode];
  const notRun = entries.find(e => e.notRun)?.notRun;
  const verdict = failed ? 'FAIL' : notRun ? `PASS, but ${notRun}` : 'PASS';
  const report = [`${label}: ${verdict}`, '', `### Local gate (\`${command}\`)`, '', `Head ${head}${dirty ? ' (uncommitted changes present)' : ''}, base ${base}, ${files.length} changed file(s).`, '', ...entries.map(e => e.text)].join('\n');
  return { failed, report };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { help, base, waitMs, mode } = parsePreprArgs(process.argv.slice(2));
    if (help) {
      console.log('Usage: npm run prepr -- [--base <ref>] [--wait-ms <ms>] [--static | --tests-only]\nOne verdict and the PR-body evidence block. --static runs lint, typecheck and repository checks without waiting on Squeal; --tests-only runs only the read-only Squeal test wait (requires a live daemon). Squeal stops after 120 s without a new required test result or 10 minutes total. Once required tests are current, optional tests share a 5 s wait. --wait-ms sets a shorter total limit.');
    } else {
      const { failed, report } = await prepr({ base, waitMs, mode });
      console.log(report);
      process.exitCode = failed ? 1 : 0;
    }
  } catch (error) {
    console.error(`prepr: ${error.message}`);
    process.exitCode = 2;
  }
}
