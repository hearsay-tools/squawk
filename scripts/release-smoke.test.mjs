import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { FETCH_ATTEMPT_MS, INSTALL_ATTEMPT_MS, INSTALL_WAIT_MS, PUBLISH_WAIT_MS, TARBALL_WAIT_MS, VIEW_ATTEMPT_MS, bootEnv, cockpitAsset, failureLine, killProcessTree, npmCli, parseArgs, registryInstall, removeRoot, run, runNpm, upgradeHoldsProjects } from './release-smoke.mjs';

const { causesForStep, sanitize } = createRequire(import.meta.url)('../.github/scripts/failure-diagnostics.cjs');

test('the smoke takes a package, an exact version and an optional upgrade source', () => {
  assert.deepEqual(parseArgs(['--package', '@hearsay-tools/squawk', '--version', '1.2.1-rc.1']),
    { name: '@hearsay-tools/squawk', version: '1.2.1-rc.1', upgradeFrom: undefined });
  assert.deepEqual(parseArgs(['--package', '@hearsay-tools/squawk', '--version', '1.2.1', '--upgrade-from', '1.2.0']),
    { name: '@hearsay-tools/squawk', version: '1.2.1', upgradeFrom: '1.2.0' });
  assert.throws(() => parseArgs(['--package', '@hearsay-tools/squawk']), /--version is required/);
  assert.throws(() => parseArgs(['--package', '@hearsay-tools/squawk', '--version', 'latest']), /Invalid version/);
  assert.throws(() => parseArgs(['--package', 'x; rm -rf /', '--version', '1.0.0']), /Invalid package name/);
  assert.throws(() => parseArgs(['--tag', 'next']), /Usage/);
});

test('the cockpit check needs the module script a built cockpit page loads', () => {
  assert.equal(cockpitAsset('<script type="module" crossorigin src="/assets/index-AbC123.js"></script>'), '/assets/index-AbC123.js');
  assert.equal(cockpitAsset('<html><body>Build the cockpit first</body></html>'), null);
});

test('no ambient product setting reaches the booted package', () => {
  const env = bootEnv({ PATH: '/bin', CEZ_PREVIEW: '1', hsq_task_id: 'x', HSQ_HOME: '/real' }, '/tmp/h');
  assert.equal(env.PATH, '/bin');
  assert.equal(env.CEZ_PREVIEW, undefined);
  assert.equal(env.hsq_task_id, undefined);
  assert.equal(env.HSQ_HOME, '/tmp/h/product');
  assert.deepEqual(Object.keys(env).filter(key => /^CEZ_/i.test(key)), []);
  assert.equal(env.HOME, '/tmp/h/user');
  assert.equal(env.HSQ_DRY_RUN, '1');
});

// A fake npm on a fake clock: `npm view` shows the version from `visibleAt` on, `npm cache add`
// fetches the tarball from `servedAt` on, and `npm install` fails until `installableAt`.
function fakeRegistry({ visibleAt = 0, servedAt = visibleAt, installableAt = servedAt, version = '1.2.1', dependencies } = {}) {
  const calls = [];
  let now = 0;
  const notFound = () => Object.assign(new Error('Command failed: npm'), { stderr: `npm error code E404\nnpm error 404 No match found for version ${version}\n` });
  return {
    calls, logs: [], get now() { return now; },
    options() {
      return {
        now: () => now, sleep: async ms => { now += ms; }, log: line => this.logs.push(line),
        exec: (args, { timeout } = {}) => {
          calls.push({ at: now, command: args[0], args, timeout });
          if (args[0] === 'view' && args[2] === 'dependencies') return dependencies ? JSON.stringify(dependencies) : '';
          if (args[0] === 'view') { if (now < visibleAt) throw notFound(); return `${version}\n`; }
          if (args[0] === 'cache') { if (now < servedAt) throw Object.assign(new Error('Command failed: npm cache add'), { stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.example/fake/-/fake-1.2.1.tgz\n', status: 1, signal: null }); return ''; }
          if (now < installableAt) throw Object.assign(new Error('Command failed: npm install'), { stderr: '', status: 1, signal: null });
          return null;
        },
      };
    },
  };
}

test('the smoke install waits until the registry serves a version npm is still processing', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  // The 2026-11-13 nightly appeared 6 min 12 s after npm publish returned.
  const registry = fakeRegistry({ visibleAt: 372_000 });
  await registryInstall(prefix, 'fake@1.2.1', registry.options());
  const installs = registry.calls.filter(call => call.command === 'install');
  assert.equal(installs.length, 1);
  assert.ok(installs[0].at >= 372_000);
  assert.ok(installs[0].args.includes('--prefer-online') && installs[0].args.includes('fake@1.2.1'));
  assert.ok(registry.calls.filter(call => call.command === 'view').every(call => call.args.includes('--prefer-online')));
  assert.match(registry.logs[0], /fake@1\.2\.1 is not on the registry \(attempt 1, 0 s elapsed\): 404 No match found/);
  assert.ok(registry.logs.includes('release-smoke: the registry lists fake@1.2.1.'));
  assert.equal(registry.logs.at(-1), 'release-smoke: the registry serves the fake@1.2.1 tarball.');
});

test('npm view must print the exact version before the install starts', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry();
  const options = registry.options();
  let views = 0;
  const exec = (args, more) => (args[0] === 'view' && args[2] === 'version' && ++views < 3 ? '' : options.exec(args, more));
  await registryInstall(prefix, 'fake@1.2.1', { ...options, exec });
  assert.equal(views, 3);
  assert.equal(registry.now, 30_000);
});

test('a version the registry never serves fails at the publish bound without an install', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry({ visibleAt: Infinity });
  await assert.rejects(registryInstall(prefix, 'fake@1.2.1', registry.options()),
    new RegExp(`fake@1\\.2\\.1 is not on the registry after ${PUBLISH_WAIT_MS / 1000} s`));
  assert.equal(registry.now, PUBLISH_WAIT_MS);
  assert.equal(registry.calls.filter(call => call.command === 'install').length, 0);
});

test('an install that keeps failing once the version is visible stops at the shorter install bound', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry({ installableAt: Infinity });
  await assert.rejects(registryInstall(prefix, 'fake@1.2.1', registry.options()),
    new RegExp(`fake@1\\.2\\.1 did not install after ${INSTALL_WAIT_MS / 1000} s`));
  assert.equal(registry.now, INSTALL_WAIT_MS);
  assert.equal(registry.calls.filter(call => call.command === 'view' && call.args[2] === 'version').length, 1);
});

test('a tarball the registry never serves fails at the tarball bound, naming the 404, without an install', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry({ servedAt: Infinity });
  const error = await registryInstall(prefix, 'fake@1.2.1', registry.options()).then(() => assert.fail('the install must fail'), caught => caught);
  assert.equal(failureLine(error), `release-smoke: Error: the registry does not serve the fake@1.2.1 tarball after ${TARBALL_WAIT_MS / 1000} s (21 attempts): 404 Not Found - GET https://registry.example/fake/-/fake-1.2.1.tgz`);
  assert.equal(registry.calls.filter(call => call.command === 'install').length, 0);
});

test('the tarball probe also fetches the dependencies a version pins to its own version', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry({ dependencies: { '@scope/runtime': '1.2.1', 'other': '^2.0.0', 'older': '1.2.0' } });
  await registryInstall(prefix, 'fake@1.2.1', registry.options());
  const probe = registry.calls.find(call => call.command === 'cache');
  assert.ok(probe, 'the tarball probe runs');
  assert.deepEqual(probe.args.slice(0, 4), ['cache', 'add', 'fake@1.2.1', '@scope/runtime@1.2.1']);
  assert.ok(!probe.args.some(arg => /^(other|older)@/.test(arg)));
});

test('a failed dependency lookup is retried with the tarball probe and its npm error is logged', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry({ dependencies: { '@scope/runtime': '1.2.1' } });
  const options = registry.options();
  let lookups = 0;
  const exec = (args, more) => {
    if (args[2] === 'dependencies' && ++lookups === 1) throw Object.assign(new Error('Command failed: npm view'), { status: 1, signal: null, stderr: 'npm error code ECONNRESET\nnpm error network socket hang up\n' });
    return options.exec(args, more);
  };
  await registryInstall(prefix, 'fake@1.2.1', { ...options, exec });
  assert.equal(lookups, 2);
  assert.ok(registry.logs.includes('release-smoke: npm: network socket hang up'));
  assert.ok(registry.calls.some(call => call.command === 'install'));
});

// Nightly 48351569049 on Windows (hearsay-tools/squawk#5203): the registry listed the version
// but answered 404 for its tarball for 4 min more. Each install that met the 404 ran 31-71 s,
// and a working install runs 50-105 s.
test('a tarball served late still gets an install with a full limit on a slow runner', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const servedAt = 260_000;
  let now = 0;
  const calls = [];
  const tarball404 = command => Object.assign(new Error(`Command failed: npm ${command}`), { status: 1, signal: null,
    stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.example/fake/-/fake-1.2.1.tgz - Not found\n' });
  const exec = async (args, { timeout }) => {
    calls.push({ at: now, command: args[0], timeout });
    if (args[0] === 'view') return args[2] === 'dependencies' ? '' : '1.2.1\n';
    if (args[0] === 'cache') { now += 1_000; if (now < servedAt) throw tarball404('cache add'); return ''; }
    if (now < servedAt) { now += 45_000; throw tarball404('install'); }
    if (timeout < 60_000) { now += timeout; throw Object.assign(new Error('Command failed: npm install'), { status: null, signal: 'SIGKILL', timedOut: timeout }); }
    now += 60_000;
    return 'added 1 package in 60s\n';
  };
  await registryInstall(prefix, 'fake@1.2.1', { now: () => now, sleep: async ms => { now += ms; }, log: () => {}, exec });
  const installs = calls.filter(call => call.command === 'install');
  assert.equal(installs.length, 1, 'the install starts once the tarball is served');
  assert.ok(installs[0].at >= servedAt);
});

test('each npm call runs with the fixed limit of its kind, however little of its phase is left', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry({ visibleAt: 60_000, servedAt: 120_000, installableAt: Infinity });
  await assert.rejects(registryInstall(prefix, 'fake@1.2.1', registry.options()), /did not install/);
  const limits = command => [...new Set(registry.calls.filter(call => call.command === command).map(call => call.timeout))];
  assert.deepEqual(limits('view'), [VIEW_ATTEMPT_MS]);
  assert.deepEqual(limits('cache'), [FETCH_ATTEMPT_MS]);
  assert.deepEqual(limits('install'), [INSTALL_ATTEMPT_MS]);
  assert.ok(registry.calls.find(call => call.command === 'cache')?.args.includes('--prefer-online'), 'the tarball probe revalidates the registry documents');
});

test('an npm attempt that takes time before it fails keeps its fixed limit, and the pause stops at the bound', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  // Each `npm view` runs 50 s and fails: attempts start 65 s apart, and the 14th ends 5 s before the bound.
  let now = 0;
  const views = [], pauses = [];
  const options = {
    now: () => now, log: () => {},
    sleep: async ms => { pauses.push({ at: now, ms }); now += ms; },
    exec: (args, { timeout }) => {
      views.push({ at: now, timeout });
      now += 50_000;
      throw Object.assign(new Error('Command failed: npm view'), { stderr: 'npm error 404 No match found\n' });
    },
  };
  await assert.rejects(registryInstall(prefix, 'fake@1.2.1', options), /is not on the registry after 950 s \(15 attempts\)/);
  assert.ok(views.every(v => v.timeout === VIEW_ATTEMPT_MS));
  assert.ok(pauses.every(p => p.at + p.ms <= PUBLISH_WAIT_MS), 'no pause runs past the bound');
  assert.deepEqual(pauses.at(-1), { at: 895_000, ms: 5_000 }, 'the last pause is cut to what is left');
  assert.deepEqual(views.at(-1), { at: PUBLISH_WAIT_MS, timeout: VIEW_ATTEMPT_MS }, 'the attempt at the bound gets the full limit');
});

test('the CI failure filer reads the failure the smoke ends on, not a wait line before it', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry({ visibleAt: 30_000 });
  await registryInstall(prefix, 'fake@1.2.1', registry.options());
  const failure = failureLine(new Error('The booted server registered no project'));
  const log = [...registry.logs, failure, '##[error]Process completed with exit code 1.'].join('\n');
  const causes = causesForStep({ run: { id: 1, run_attempt: 1 }, job: { id: 2 }, step: { number: 5, name: 'Clean install, boot and cockpit' }, log });
  assert.deepEqual(causes.map(cause => cause.title), [failure]);
});

// The filer's causes for a failed smoke step whose log is `lines`.
const filed = lines => causesForStep({ run: { id: 1, run_attempt: 1 }, job: { id: 2 }, step: { number: 5, name: 'Clean install, boot and cockpit' },
  log: [...lines, '##[error]Process completed with exit code 1.'].join('\n') }).map(cause => cause.title);

test("npm's own output from a failed install attempt cannot become the filed cause of a later failure", async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry();
  const options = registry.options();
  let installs = 0;
  // The 2026-11-13 nightly's npm output, then an EPERM line, then a successful second attempt.
  const exec = (args, more) => {
    if (args[0] !== 'install') return options.exec(args, more);
    assert.equal(more.quiet, true, 'npm install output is captured, not inherited');
    if (++installs > 1) return 'added 1 package in 1s\n';
    throw Object.assign(new Error('Command failed: npm install'), { status: 1, signal: null, stdout: 'npm http fetch GET 404 https://registry.example/fake\n', stderr:
      'npm error code ETARGET\nnpm error notarget No matching version found for fake@1.2.1.\nnpm error Error: EPERM: operation not permitted\n' });
  };
  await registryInstall(prefix, 'fake@1.2.1', { ...options, exec });
  assert.ok(registry.logs.some(line => line === 'release-smoke: npm: notarget No matching version found for fake@1.2.1.'));
  assert.ok(registry.logs.some(line => line === 'release-smoke: npm: Error - EPERM: operation not permitted'));
  assert.ok(registry.logs.includes('release-smoke: npm: added 1 package in 1s'));
  assert.ok(registry.logs.includes('release-smoke: npm: npm http fetch GET 404 https://registry.example/fake'), 'a failed attempt keeps its stdout');
  const failure = failureLine(new Error('The booted server registered no project'));
  assert.deepEqual(filed([...registry.logs, failure]), [sanitize(failure)]);
});

test('no quoted child output matches a filer selector anywhere in its line', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const hostile = [
    'npm error npm error notarget missing',
    '\x1b[31mnpm error\x1b[39m notarget missing',
    'see npm error code E404 and npm ERR! here',
    'npm error Error: EPERM: operation not permitted',
    'TypeError: x is not a function',
    'note ##[error]injected annotation',
    ' FAIL  src/a.test.ts > works',
  ];
  const registry = fakeRegistry();
  const options = registry.options();
  let installs = 0;
  const exec = (args, more) => {
    if (args[0] !== 'install') return options.exec(args, more);
    if (++installs > 1) return 'added 1 package in 1s\n';
    throw Object.assign(new Error('Command failed: npm install'), { status: 1, signal: null, stderr: hostile.join('\n') });
  };
  await registryInstall(prefix, 'fake@1.2.1', { ...options, exec });
  assert.ok(registry.logs.includes('release-smoke: npm: notarget missing'), 'nested and coloured npm prefixes are dropped');
  const failure = failureLine(new Error('The booted server registered no project'));
  assert.deepEqual(filed([...registry.logs, failure]), [sanitize(failure)]);
});

test('a child process failure ends on a line the filer reads, not on its `Command failed` wrapper', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  // npm install writes to the inherited stdio, so its error carries no stderr text.
  const registry = fakeRegistry({ installableAt: Infinity });
  const error = await registryInstall(prefix, 'fake@1.2.1', registry.options()).then(() => assert.fail('the install must fail'), caught => caught);
  const install = failureLine(error);
  assert.match(install, /^release-smoke: Error: fake@1\.2\.1 did not install after 180 s \(\d+ attempts\): npm install ended with code 1$/);
  assert.deepEqual(filed([...registry.logs, install]), [sanitize(install)]);
  // A git or tool failure in run() reaches the same line without the deadline wrapper.
  const git = failureLine(Object.assign(new Error('Command failed: git init -q -b main\nfatal: boom'), { status: 128, signal: null }));
  assert.equal(git, 'release-smoke: Error: git init -q -b main ended with code 128');
  assert.deepEqual(filed([git]), [sanitize(git)]);
  const killed = failureLine(Object.assign(new Error('Command failed: npm view fake@1.2.1 version'), { status: null, signal: 'SIGTERM' }));
  assert.equal(killed, 'release-smoke: Error: npm view fake@1.2.1 version ended with signal SIGTERM');
  assert.equal(failureLine(new Error('Command failed: npm view x')), 'release-smoke: Error: npm view x did not complete');
});

// A package whose binary is a tiny server with the routes the smoke reads. Its project
// registry lives in the product home, unless `forget` drops what an older version saved.
const fakeServer = `
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const arg = name => process.argv[process.argv.indexOf(name) + 1];
mkdirSync(process.env.HSQ_HOME, { recursive: true });
const store = join(process.env.HSQ_HOME, 'projects.json');
const saved = !pkg.forget && existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : [];
const projects = [...new Set([basename(arg('--repo')), ...saved])];
const save = () => writeFileSync(store, JSON.stringify(projects));
save();
const server = createServer((req, res) => {
  const json = body => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  if (req.url === '/api/v1/health') return json({ version: pkg.version, projects: projects.map(id => ({ id, name: id })) });
  if (req.url === '/api/v1/projects' && req.method === 'POST') {
    let body = ''; req.on('data', c => { body += c; });
    return req.on('end', () => { projects.push(basename(JSON.parse(body).root)); save(); json({}); });
  }
  if (req.url === '/api/v1/projects') return json({ projects: projects.map(id => ({ id })) });
  if (req.url === '/') return res.end('<script type="module" src="/assets/app.js"></script>');
  if (req.url === '/assets/app.js') { res.setHeader('content-type', 'text/javascript'); return res.end(''); }
  res.statusCode = 404; res.end();
});
server.listen(Number(arg('--port')), '127.0.0.1', () => console.log('cockpit → http://127.0.0.1:' + server.address().port));
`;

function fakeInstall({ forget = [], bin = { hsq: 'cli.js' } } = {}) {
  return async (prefix, spec) => {
    const at = spec.lastIndexOf('@');
    const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
    const dir = join(prefix, 'node_modules', ...name.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module', bin, forget: forget.includes(version) }));
    writeFileSync(join(dir, 'cli.js'), fakeServer);
  };
}

test('smoke verification refuses a package that exposes only an old command', async () => {
  await assert.rejects(run({ name: 'fake', version: '1.2.1' }, { install: fakeInstall({ bin: { cez: 'cli.js' } }) }),
    /declares no hsq binary/);
});

test('an upgrade boots the old version, saves a project, and the new version keeps it', async () => {
  await run({ name: '@scope/fake', version: '1.2.1-rc.1', upgradeFrom: '1.2.0' }, { install: fakeInstall() });
});

test('an upgrade that loses the saved project fails', async () => {
  await assert.rejects(run({ name: 'fake', version: '1.2.1', upgradeFrom: '1.2.0' }, { install: fakeInstall({ forget: ['1.2.1'] }) }),
    /The upgrade lost projects: saved/);
});

test('on Windows an upgrade from a version whose registry refused Windows paths checks only the new version', async () => {
  await run({ name: 'fake', version: '0.18.1', upgradeFrom: '0.18.0' }, { install: fakeInstall({ forget: ['0.18.1'] }), platform: 'win32' });
});

test('only Windows upgrades from 0.18.0 or older skip the upgrade check', () => {
  assert.equal(upgradeHoldsProjects('0.18.0', 'win32'), false);
  assert.equal(upgradeHoldsProjects('0.17.9', 'win32'), false);
  assert.equal(upgradeHoldsProjects('0.18.0-rc.2', 'win32'), false);
  assert.equal(upgradeHoldsProjects('0.18.1', 'win32'), true);
  assert.equal(upgradeHoldsProjects('0.19.0', 'win32'), true);
  assert.equal(upgradeHoldsProjects('1.0.0', 'win32'), true);
  assert.equal(upgradeHoldsProjects('0.18.0', 'linux'), true);
});

test('a booted version other than the one installed fails', async () => {
  const install = async (prefix, spec) => fakeInstall()(prefix, spec.replace(/@1\.2\.1$/, '@1.2.0'));
  await assert.rejects(run({ name: 'fake', version: '1.2.1' }, { install }), /Booted version 1\.2\.0, expected 1\.2\.1/);
});

test("npm runs as this Node's own npm CLI, with no shell in between", async () => {
  assert.equal(npmCli('C:\\hostedtoolcache\\node\\node.exe', 'win32'), 'C:\\hostedtoolcache\\node\\node_modules\\npm\\bin\\npm-cli.js');
  assert.equal(npmCli('/opt/node/bin/node', 'linux'), '/opt/node/lib/node_modules/npm/bin/npm-cli.js');
  assert.ok(existsSync(npmCli()), 'this Node ships its npm CLI where the smoke looks for it');
  assert.match(await runNpm(['--version'], { quiet: true, timeout: 60_000 }), /^\d+\.\d+\.\d+/);
});

// A fake npm that runs until the test ends it: the timeout kills its tree, and it closes
// only when the test emits `close`, as a Windows npm does after taskkill ends it.
function stalledNpm() {
  const events = [];
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new PassThrough(), stderr: new PassThrough() });
  let killed;
  const kill = new Promise(resolve => { killed = resolve; });
  return {
    events, child, kill,
    deps: {
      start: (command, args, options) => { events.push({ started: args.slice(1), detached: options.detached }); return child; },
      killTree: target => { events.push('kill'); killed(target); },
    },
    close() { events.push('close'); child.stdout.end(); child.stderr.end(); child.emit('close', null, 'SIGKILL'); },
  };
}

test('an npm call that hits its timeout settles only after npm and its children have exited', async () => {
  const npm = stalledNpm();
  let settled = false;
  const call = runNpm(['install', 'fake@1.2.1'], { quiet: true, timeout: 10 }, npm.deps).finally(() => { settled = true; });
  assert.equal(await npm.kill, npm.child);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'the timeout alone does not settle the call');
  npm.child.stderr.write('npm error network aborted\n');
  npm.close();
  const error = await call.then(() => assert.fail('a timed-out call must fail'), caught => caught);
  assert.equal(error.timedOut, 10);
  assert.equal(error.stderr, 'npm error network aborted\n');
  assert.equal(failureLine(error), 'release-smoke: Error: npm install fake@1.2.1 did not finish within 0 s');
});

test('a registry install past its bound rejects only after the stalled npm call closed', async t => {
  const prefix = mkdtempSync(join(tmpdir(), 'release-smoke-test-'));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const registry = fakeRegistry();
  const options = registry.options();
  const npm = stalledNpm();
  let now = 0;
  const exec = (args, more) => {
    if (args[0] !== 'install') return options.exec(args, more);
    now += INSTALL_WAIT_MS;
    return runNpm(args, { ...more, timeout: 10 }, npm.deps);
  };
  const install = registryInstall(prefix, 'fake@1.2.1', { ...options, now: () => now, exec })
    .then(() => assert.fail('the install must fail'), error => { npm.events.push('rejected'); return error; });
  await npm.kill;
  await new Promise(resolve => setImmediate(resolve));
  npm.close();
  const error = await install;
  assert.deepEqual(npm.events.slice(1), ['kill', 'close', 'rejected']);
  assert.match(failureLine(error), /fake@1\.2\.1 did not install after 180 s \(1 attempts\)/);
});

test('a kill that fails before npm closes is reported with the timeout, not as an unhandled rejection', async () => {
  const npm = stalledNpm();
  const denied = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  const deps = { ...npm.deps, killTree: target => { npm.deps.killTree(target); throw denied; } };
  const call = runNpm(['view', 'fake'], { quiet: true, timeout: 10 }, deps);
  await npm.kill;
  // Node reports an unhandled rejection once the microtask queue drains, before the next
  // macrotask: one setImmediate turn is enough for it to fail this file before the close.
  await new Promise(resolve => setImmediate(resolve));
  npm.close();
  const error = await call.then(() => assert.fail('the call must fail'), caught => caught);
  assert.equal(error.timedOut, 10);
  assert.equal(error.cause, denied);
});

test('a process group that has already exited counts as killed', { skip: process.platform === 'win32' }, async () => {
  const exited = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
  await once(exited, 'close');
  await killProcessTree(exited, 'linux');
});

test('a real npm process that outlives its timeout is killed and awaited', async () => {
  const start = (command, args, options) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
  const error = await runNpm(['view', 'fake'], { quiet: true, timeout: 50 }, { start }).then(() => assert.fail('the call must time out'), caught => caught);
  assert.equal(error.timedOut, 50);
  assert.ok(error.signal !== null || error.status !== 0);
});

test('a cleanup that fails after the smoke failed keeps the smoke failure first', async () => {
  const install = async () => { throw new Error('fake@1.2.1 did not install after 300 s (3 attempts): npm install fake@1.2.1 did not finish within 71 s'); };
  const remove = (root, options) => {
    rmSync(root, options);
    throw Object.assign(new Error("ENOTEMPTY: directory not empty, rmdir 'release-smoke-x'"), { code: 'ENOTEMPTY' });
  };
  const error = await run({ name: 'fake', version: '1.2.1' }, { install, remove }).then(() => assert.fail('the smoke must fail'), caught => caught);
  assert.ok(error instanceof AggregateError);
  assert.match(error.message, /did not install/);
  assert.equal(failureLine(error),
    "release-smoke: Error: fake@1.2.1 did not install after 300 s (3 attempts): npm install fake@1.2.1 did not finish within 71 s; then ENOTEMPTY: directory not empty, rmdir 'release-smoke-x'");
  const [cause, ...more] = filed([failureLine(error)]);
  assert.deepEqual(more, []);
  assert.ok(sanitize(failureLine(error)).startsWith(cause) && /did not install/.test(cause), 'the filed cause is the install failure');
});

test('a cleanup that fails after a passing smoke fails the smoke', () => {
  const cleanup = new Error('EBUSY: resource busy or locked');
  assert.throws(() => removeRoot('x', undefined, () => { throw cleanup; }), error => error === cleanup);
  removeRoot('x', new Error('earlier'), () => {});
});
