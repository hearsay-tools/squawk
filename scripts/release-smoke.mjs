#!/usr/bin/env node
// Test a published package as a user gets it: install it from the registry into an empty
// prefix, boot it, and load the cockpit. With --upgrade-from, first boot the older version
// on the same home and project, then check the new version keeps that state.
// Used by .github/workflows/release-candidate-tests.yml and the Release promotion
// (docs/publishing.md § Stable releases).
//
//   node scripts/release-smoke.mjs --package <name> --version <version> [--upgrade-from <version>]
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { get, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!['--package', '--version', '--upgrade-from'].includes(flag) || value === undefined) {
      throw new Error('Usage: release-smoke.mjs --package <name> --version <version> [--upgrade-from <version>]');
    }
    options[flag.slice(2)] = value;
  }
  if (!NAME.test(options.package ?? '')) throw new Error(`Invalid package name: ${options.package}`);
  for (const key of ['version', 'upgrade-from']) {
    if (options[key] !== undefined && !VERSION.test(options[key])) throw new Error(`Invalid ${key}: ${options[key]}`);
  }
  if (!options.version) throw new Error('--version is required');
  return { name: options.package, version: options.version, upgradeFrom: options['upgrade-from'] };
}

// The cockpit page loads one module script from /assets; a fallback hint page has none.
export function cockpitAsset(html) {
  const match = /<script[^>]*type="module"[^>]*src="(\/assets\/[^"]+\.js)"/.exec(html);
  return match ? match[1] : null;
}

// No ambient product setting reaches the booted package: a runner or a developer shell
// may carry CEZ_*/HSQ_* values that change what boots.
export function bootEnv(env, home) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(CEZ|HSQ)_/i.test(key)));
  const productHome = join(home, 'product');
  const userHome = join(home, 'user');
  return {
    ...clean, HOME: userHome, USERPROFILE: userHome,
    CEZ_HOME: productHome, HSQ_HOME: productHome,
    CEZ_DRY_RUN: '1', HSQ_DRY_RUN: '1', CEZ_AUTONAME: '0', HSQ_AUTONAME: '0', CEZ_REMOTE: '0', HSQ_REMOTE: '0',
  };
}

// npm processes a new version before the registry serves it. On 2026-11-13 a nightly
// appeared 6 min 12 s after `npm publish` returned (hearsay-tools/squawk#3483).
export const PUBLISH_WAIT_MS = 15 * 60_000;
// The registry lists a new version before its CDN serves the tarball and the abbreviated
// document `npm install` reads; on 2026-12-09 the tarball came 4 min 15 s after the listing
// (hearsay-tools/squawk#5203).
export const TARBALL_WAIT_MS = 5 * 60_000;
export const INSTALL_WAIT_MS = 3 * 60_000;
export const POLL_MS = 15_000;
// One npm call of each kind: a slow runner still finishes a working call within it.
export const VIEW_ATTEMPT_MS = 30_000;
export const FETCH_ATTEMPT_MS = 60_000;
export const INSTALL_ATTEMPT_MS = 4 * 60_000;

// npm's own CLI, started by this Node without a shell: on Windows `npm.cmd` needs cmd.exe,
// and a timeout that ends cmd.exe leaves npm running (hearsay-tools/squawk#5024).
export function npmCli(execPath = process.execPath, platform = process.platform) {
  const path = platform === 'win32' ? win32 : posix;
  const lib = platform === 'win32' ? path.dirname(execPath) : path.join(path.dirname(execPath), '..', 'lib');
  return path.join(lib, 'node_modules', 'npm', 'bin', 'npm-cli.js');
}

// Ends npm and every process it started. On POSIX npm leads its own process group.
export function killProcessTree(child, platform = process.platform) {
  if (platform === 'win32') {
    const taskkill = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return once(taskkill, 'close');
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
    // ESRCH: every process of the group has already exited.
    if (error.code !== 'ESRCH') throw error;
  }
  return Promise.resolve();
}

// `--prefer-online` revalidates npm's local metadata cache, so a document cached before
// the version appeared cannot keep answering "no such version". `timeout` stops one stalled
// call; it is never 0, which would mean no limit. The call settles only after npm has
// exited, so nothing it started still writes into the smoke's directory.
export function runNpm(args, { quiet = false, timeout } = {}, { start = spawn, killTree = killProcessTree } = {}) {
  const command = `npm ${args.join(' ')}`;
  return new Promise((resolve, reject) => {
    const child = start(process.execPath, [npmCli(), ...args],
      { stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', detached: process.platform !== 'win32' });
    let stdout = '', stderr = '', spawnError, killed;
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { spawnError = error; });
    // `killed` resolves to the kill error, if any, so a failed kill is reported with the timeout.
    const timer = setTimeout(() => { killed = Promise.resolve().then(() => killTree(child)).then(() => undefined, error => error); }, timeout);
    child.once('close', async (status, signal) => {
      clearTimeout(timer);
      const killError = await killed;
      if (status === 0 && !killed && !spawnError) return resolve(stdout);
      const error = spawnError ?? new Error(`Command failed: ${command}`, killError ? { cause: killError } : undefined);
      reject(Object.assign(error, { stdout, stderr, status, signal, timedOut: killed ? timeout : undefined }));
    });
  });
}

// npm's own wording, without its `npm error` prefix: a progress line must not read as the
// failure to .github/scripts/failure-diagnostics.cjs, which files the first such line.
function reason(error) {
  const line = `${error.stderr ?? ''}`.split(/\r?\n/).find(text => /\S/.test(text) && !text.startsWith('npm error code '));
  return quoted(line ?? describe(error));
}

// The CI failure filer (.github/scripts/failure-diagnostics.cjs) strips ANSI codes, then files
// the first `FAIL <test file>`, `<Name>Error:`, `npm error `/`npm ERR! ` or `##[error]` line.
const ANSI = /\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g;

// Child output the smoke logs, written so that none of those selectors matches it anywhere in
// the line: npm's leading level prefixes dropped, and each remaining trigger defused.
function quoted(text) {
  return `${text}`.replace(ANSI, '').trim()
    .replace(/^(?:npm (?:error|ERR!|warn|notice) +)+/, '')
    .replace(/npm (error|ERR!) /g, 'npm $1: ')
    .replace(/\b(\w*Error):/g, '$1 -')
    .replace(/##\[/g, '## [')
    .replace(/\bFAIL\b/g, 'Fail');
}

function relay(output, log) {
  for (const line of `${output ?? ''}`.split(/\r?\n/)) if (/\S/.test(line)) log(`release-smoke: npm: ${quoted(line)}`);
}

// A child process error reads `Command failed: <command>`, which the filer
// skips as a wrapper line; name the command and how it ended instead.
function describe(error) {
  const first = error.message.split('\n')[0];
  const command = /^Command failed: (.+)$/.exec(first)?.[1];
  if (!command) return first;
  if (error.timedOut) return `${command} did not finish within ${Math.round(error.timedOut / 1000)} s`;
  if (error.signal) return `${command} ended with signal ${error.signal}`;
  return Number.isInteger(error.status) ? `${command} ended with code ${error.status}` : `${command} did not complete`;
}

// The line a failed smoke ends on, in the `Error:` form the CI failure filer reads as the cause.
// A cleanup that also failed comes after the failure that ended the smoke.
export function failureLine(error) {
  const errors = error instanceof AggregateError ? error.errors : [error];
  return `release-smoke: Error: ${errors.map(describe).join('; then ')}`;
}

// Each attempt runs with the same fixed limit, and a new attempt starts only while the
// phase has time left, so a phase ends at most one attempt limit after `waitMs`.
async function untilDeadline(what, attempt, { waitMs, attemptMs }, { now, sleep, log }) {
  const start = now();
  const left = () => waitMs - (now() - start);
  for (let n = 1; ; n++) {
    try { return await attempt(attemptMs); } catch (error) {
      const elapsed = Math.round((now() - start) / 1000);
      if (left() <= 0) throw new Error(`${what} after ${elapsed} s (${n} attempts): ${reason(error)}`, { cause: error });
      const pause = Math.min(POLL_MS, left());
      log(`release-smoke: ${what} (attempt ${n}, ${elapsed} s elapsed): ${reason(error)}; retrying in ${Math.ceil(pause / 1000)} s.`);
      await sleep(pause);
    }
  }
}

// npm's own output goes through `relay`, so a failed attempt cannot become the filed cause.
async function relayed(exec, args, timeout, log) {
  try {
    relay(await exec(args, { quiet: true, timeout }), log);
  } catch (error) {
    relay(error.stdout, log);
    relay(error.stderr, log);
    throw error;
  }
}

// The dependencies a version pins to its own version, such as an alias's runtime packages:
// the same publish adds them, so the registry serves them as late as the version itself.
async function pinnedDependencies(spec, version, exec, timeout, log) {
  let shown;
  try {
    shown = `${await exec(['view', spec, 'dependencies', '--json', '--prefer-online'], { quiet: true, timeout }) ?? ''}`.trim();
  } catch (error) {
    relay(error.stderr, log);
    throw error;
  }
  return Object.entries(shown ? JSON.parse(shown) : {}).filter(([, range]) => range === version).map(([name]) => `${name}@${version}`);
}

// Wait until the registry lists the exact version and serves its tarball and those of its
// pinned dependencies, then install it. `npm cache add` fetches the abbreviated document and
// the tarball as `npm install` does, without resolving the dependency tree first.
export async function registryInstall(prefix, spec, { exec = runNpm, now = Date.now, sleep = delay, log = console.log } = {}) {
  const clock = { now, sleep, log };
  mkdirSync(prefix, { recursive: true });
  const version = spec.slice(spec.lastIndexOf('@') + 1);
  await untilDeadline(`${spec} is not on the registry`, async (timeout) => {
    const shown = `${await exec(['view', spec, 'version', '--prefer-online'], { quiet: true, timeout }) ?? ''}`.trim();
    if (shown !== version) throw new Error(`npm view printed "${shown}"`);
  }, { waitMs: PUBLISH_WAIT_MS, attemptMs: VIEW_ATTEMPT_MS }, clock);
  log(`release-smoke: the registry lists ${spec}.`);
  await untilDeadline(`the registry does not serve the ${spec} tarball`, async (timeout) => {
    const specs = [spec, ...await pinnedDependencies(spec, version, exec, VIEW_ATTEMPT_MS, log)];
    await relayed(exec, ['cache', 'add', ...specs, '--prefer-online', '--loglevel=error'], timeout, log);
  },
    { waitMs: TARBALL_WAIT_MS, attemptMs: FETCH_ATTEMPT_MS }, clock);
  log(`release-smoke: the registry serves the ${spec} tarball.`);
  await untilDeadline(`${spec} did not install`,
    timeout => relayed(exec, ['install', '--prefer-online', '--prefix', prefix, '--no-audit', '--no-fund', '--loglevel=error', spec], timeout, log),
    { waitMs: INSTALL_WAIT_MS, attemptMs: INSTALL_ATTEMPT_MS }, clock);
}

function binary(prefix, name) {
  const dir = join(prefix, 'node_modules', ...name.split('/'));
  const bin = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).bin;
  const entry = typeof bin === 'string' ? bin : bin?.hsq ?? bin?.cez ?? Object.values(bin ?? {})[0];
  if (!entry) throw new Error(`${name} declares no binary`);
  return join(dir, entry);
}

// node:http, so an ambient HTTP proxy cannot intercept the loopback request.
function localGet(url) {
  return new Promise((resolve, reject) => {
    const request = get(url, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, type: response.headers['content-type'] ?? '', body }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(5_000, () => request.destroy(new Error(`Timed out: ${url}`)));
  });
}

function localPost(url, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const call = request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: text }));
      response.on('error', reject);
    });
    call.on('error', reject);
    call.setTimeout(10_000, () => call.destroy(new Error(`Timed out: ${url}`)));
    call.end(payload);
  });
}

// The workspace registry, as the cockpit's project switcher reads it.
async function projectIds(base) {
  const response = await localGet(`${base}/api/v1/projects`);
  if (response.status !== 200) throw new Error(`GET /api/v1/projects answered HTTP ${response.status}`);
  return JSON.parse(response.body).projects.map(project => project.id);
}

async function boot({ bin, home, repo }) {
  const child = spawn(process.execPath, [bin, '--port', '0', '--no-open', '--repo', repo],
    { cwd: repo, env: bootEnv(process.env, home), stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  let base, pending = '';
  let spawnError;
  child.once('error', error => { spawnError = error; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    process.stdout.write(chunk);
    const lines = (pending + chunk).split('\n');
    pending = (lines.pop() ?? '').slice(-1024);
    for (const line of lines) {
      const match = /^\s*cockpit → (http:\/\/127\.0\.0\.1:\d+)\s*$/.exec(line);
      if (match) base = match[1];
    }
  });
  // bound: a cold first boot migrates the home and builds the project index.
  for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`The server exited with ${child.exitCode} before it answered`);
    try {
      if (!base) throw new Error('Awaiting listener announcement');
      const response = await localGet(`${base}/api/v1/health`);
      if (response.status === 200) return { base, health: JSON.parse(response.body), stop: () => stop(child, exited) };
    } catch { /* not listening yet */ }
    await delay(500);
  }
  await stop(child, exited);
  throw new Error('The server did not answer /api/v1/health within 120 s');
}

async function stop(child, exited) {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  const timer = delay(15_000).then(() => child.kill('SIGKILL'));
  await exited;
  timer.catch(() => {});
}

async function checkCockpit(base) {
  const page = await localGet(`${base}/`);
  const asset = page.status === 200 ? cockpitAsset(page.body) : null;
  if (!asset) throw new Error(`The cockpit page did not load its module script (HTTP ${page.status})`);
  const script = await localGet(`${base}${asset}`);
  if (script.status !== 200 || !/javascript/.test(script.type)) throw new Error(`The cockpit script ${asset} answered HTTP ${script.status} (${script.type})`);
}

// Up to 0.18.0 the project registry took only a leading `/` as absolute, so on Windows
// it refused and dropped every project (hearsay-tools/squawk#3493, fixed by
// hearsay-tools/squawk#3498). Such a version holds no project to upgrade there.
const WINDOWS_REGISTRY_BROKEN_THROUGH = [0, 18, 0];

export function upgradeHoldsProjects(upgradeFrom, platform) {
  if (platform !== 'win32') return true;
  const core = upgradeFrom.split('-')[0].split('.').map(Number);
  for (const [i, part] of core.entries()) {
    if (part !== WINDOWS_REGISTRY_BROKEN_THROUGH[i]) return part > WINDOWS_REGISTRY_BROKEN_THROUGH[i];
  }
  return false;
}

// `install` is the registry install and `remove` deletes the work directory; tests pass fakes.
export async function run({ name, version, upgradeFrom }, { install = registryInstall, platform = process.platform, remove = rmSync } = {}) {
  if (upgradeFrom && !upgradeHoldsProjects(upgradeFrom, platform)) {
    console.log(`release-smoke: ${upgradeFrom} keeps no project on ${platform}, so the upgrade check is skipped.`);
    upgradeFrom = undefined;
  }
  const root = mkdtempSync(join(tmpdir(), 'release-smoke-'));
  try {
    await smoke(root, { name, version, upgradeFrom }, install);
  } catch (error) {
    removeRoot(root, error, remove);
    throw error;
  }
  removeRoot(root, undefined, remove);
}

// A cleanup error never hides the failure that ended the smoke: both are thrown together.
export function removeRoot(root, failure, remove = rmSync) {
  try { remove(root, { recursive: true, force: true }); } catch (cleanup) {
    if (!failure) throw cleanup;
    throw new AggregateError([failure, cleanup], failure.message);
  }
}

async function smoke(root, { name, version, upgradeFrom }, install) {
  const repository = name => {
    const dir = join(root, name);
    mkdirSync(dir);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Release smoke', '-c', 'user.email=smoke@example.invalid', ...args], { cwd: dir, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('commit', '--allow-empty', '-qm', 'fixture');
    return dir;
  };
  const repo = repository('repo');
  const home = join(root, 'home');
  let before = [];
  if (upgradeFrom) {
    await install(join(root, 'previous'), `${name}@${upgradeFrom}`);
    const server = await boot({ bin: binary(join(root, 'previous'), name), home, repo });
    try {
      // A second project only the saved registry knows: the new version boots the first
      // repository, so a lost registry would register that one again and drop this one.
      const added = await localPost(`${server.base}/api/v1/projects`, { root: repository('saved') });
      if (added.status !== 200) throw new Error(`${upgradeFrom} refused to register a second project (HTTP ${added.status}): ${added.body.slice(0, 200)}`);
      before = await projectIds(server.base);
    } finally { await server.stop(); }
    if (before.length < 2) throw new Error(`${upgradeFrom} kept ${before.length} project(s); the upgrade check needs the boot project and a saved one`);
    console.log(`release-smoke: ${upgradeFrom} booted with projects ${before.join(', ')}.`);
  }
  await install(join(root, 'current'), `${name}@${version}`);
  const server = await boot({ bin: binary(join(root, 'current'), name), home, repo });
  try {
    if (server.health.version !== version) throw new Error(`Booted version ${server.health.version}, expected ${version}`);
    const after = new Set(await projectIds(server.base));
    const lost = before.filter(id => !after.has(id));
    if (lost.length) throw new Error(`The upgrade lost projects: ${lost.join(', ')}`);
    if (!after.size) throw new Error('The booted server registered no project');
    await checkCockpit(server.base);
  } finally { await server.stop(); }
  console.log(`release-smoke: ${name}@${version} installed, booted and served the cockpit${upgradeFrom ? ` after ${upgradeFrom}` : ''} on Node ${process.version}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(parseArgs(process.argv.slice(2))).catch(error => {
    console.error(failureLine(error));
    process.exitCode = 1;
  });
}
