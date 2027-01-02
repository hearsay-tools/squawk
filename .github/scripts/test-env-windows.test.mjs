import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { jobTargetMissing } from '../../packages/cezar/src/core/os-win-job.ts';
import { spawnOwnedGroup, stopGroup } from '../../packages/cezar/src/detached-process.ts';
import { acquireTestEnvLease } from '../../.ai/scripts/test-env-lease.mjs';

async function until(check, label = 'native Windows operation') {
  const end = Date.now() + 60_000;
  while (!check()) { assert.ok(Date.now() < end, `${label} must finish`); await delay(100); }
}
function cachedReceipt(root) {
  const text = readFileSync(join(root, 'cached.pid'), 'utf8').trim();
  assert.ok(text, 'cached app did not return a launch receipt');
  const receipt = JSON.parse(text);
  const cachedApp = typeof receipt === 'object' ? receipt : undefined;
  const cached = cachedApp?.pid ?? receipt;
  if (!process.env.TEST_ENV_PROOF_BASE) assert.ok(cachedApp.job && cachedApp.start);
  assert.ok(Number.isSafeInteger(cached) && cached > 0);
  return { cachedApp, cached };
}

function prepareLeaseFixture(root) {
  const scripts = join(root, '.ai/scripts');
  mkdirSync(scripts, { recursive: true });
  for (const file of ['test-env-lease.mjs', 'test-env-windows.ps1']) copyFileSync(resolve('.ai/scripts', file), join(scripts, file));
  mkdirSync(join(root, 'packages/cezar/src/core'), { recursive: true });
  copyFileSync(resolve('packages/cezar/src/detached-process.ts'), join(root, 'packages/cezar/src/detached-process.ts'));
  copyFileSync(resolve('packages/cezar/src/core/process-stat.ts'), join(root, 'packages/cezar/src/core/process-stat.ts'));
  copyFileSync(resolve('packages/cezar/src/core/os-win-job.ts'), join(root, 'packages/cezar/src/core/os-win-job.ts'));
  writeFileSync(join(root, 'packages/cezar/src/package.json'), '{"type":"module"}\n');
  mkdirSync(join(root, 'packages/cezar/scripts'));
  for (const path of ['packages/cezar/scripts/windows-worker-job.cs', 'packages/cezar/scripts/windows-worker-job.ps1']) {
    copyFileSync(resolve(path), join(root, path));
  }
  const helper = join(scripts, 'test-env-lease.mjs');
  if (process.env.TEST_ENV_PROOF_BASE) {
    const old = spawnSync('git', ['show', `${process.env.TEST_ENV_PROOF_BASE}:.ai/scripts/test-env-lease.mjs`], { encoding: 'utf8' });
    assert.equal(old.status, 0, old.stderr);
    writeFileSync(helper, old.stdout);
    const oldPs = spawnSync('git', ['show', `${process.env.TEST_ENV_PROOF_BASE}:.ai/scripts/test-env-windows.ps1`], { encoding: 'utf8' });
    if (oldPs.status === 0) writeFileSync(join(scripts, 'test-env-windows.ps1'), oldPs.stdout);
  }
  return helper;
}

test('Windows wrapper serializes callers, preserves arguments, and kills mutators after supervisor death', { skip: process.platform !== 'win32', timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cez-lease-windows-'));
  const helper = prepareLeaseFixture(root);
  // Native children and the escaped cached server run the exact production launcher.
  writeFileSync(join(root, 'mutator.cjs'), `require('node:fs').writeFileSync('mutator.pid', String(process.pid)); require('node:fs').writeFileSync('job.txt', process.env.TEST_ENV_LEASE_JOB); setInterval(() => {}, 1000)`);
  writeFileSync(join(root, 'cached.cjs'), `require('node:fs').writeFileSync('cached-env.json', JSON.stringify({ dryRun: process.env.CEZ_DRY_RUN, home: process.env.CEZ_HOME, preview: process.env.CEZ_PREVIEW, leaseKeys: Object.keys(process.env).filter(key => key.startsWith('TEST_ENV_LEASE_')) })); setInterval(() => {}, 1000)`);
  const script = join(root, 'mutation.sh');
  writeFileSync(script, `node .ai/scripts/test-env-lease.mjs join "$$"\nexport CEZ_DRY_RUN=1 CEZ_HOME=isolated-bootstrap-home CEZ_PREVIEW=1\nnode .ai/scripts/test-env-lease.mjs detach-app ${process.env.TEST_ENV_PROOF_BASE ? '' : '--json '}cached.log cached.cjs > cached.pid\nprintf '%s\\n' "$@" > args.txt\nnode mutator.cjs\n`);
  const outer = join(root, 'outer.sh');
  writeFileSync(outer, `node .ai/scripts/test-env-lease.mjs run sh mutation.sh "$@"\n`);
  const env = { ...process.env, PATH: `C:\\Program Files\\Git\\bin;${process.env.PATH}` };
  for (const key of Object.keys(env)) if (key.startsWith('TEST_ENV_LEASE_')) delete env[key];
  const supervisor = spawn(process.execPath, [helper, 'run', 'sh', outer, 'space value', '', 'trailing\\', 'quote"value'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const stage = message => console.log(`Windows lease: ${message}`);
  let log = '';
  supervisor.stdout.on('data', data => { log += data; });
  supervisor.stderr.on('data', data => { log += data; });
  const exited = new Promise(resolveExit => supervisor.once('exit', resolveExit));
  const closed = new Promise(resolveClose => supervisor.once('close', resolveClose));
  stage(`supervisor started pid=${supervisor.pid}`);
  let cachedApp;
  let cached;
  let mutator;
  try {
    await until(() => { assert.equal(supervisor.exitCode, null, log); return existsSync(join(root, 'mutator.pid')); });
    stage('mutator started');
    const mutatorText = readFileSync(join(root, 'mutator.pid'), 'utf8').trim();
    assert.match(mutatorText, /^\d+$/);
    mutator = Number(mutatorText);
    ({ cachedApp, cached } = cachedReceipt(root));
    assert.deepEqual(readFileSync(join(root, 'args.txt'), 'utf8').trimEnd().split('\n'), ['space value', '', 'trailing\\', 'quote"value']);
    const jobName = readFileSync(join(root, 'job.txt'), 'utf8');
    const membership = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Membership { [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr OpenJobObject(uint a,bool i,string n); [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint a,bool i,int p); [DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr p,IntPtr j,out bool r); }'; $j=[Membership]::OpenJobObject(4,$false,'${jobName}'); $p=[Membership]::OpenProcess(0x1000,$false,${mutator}); $r=$false; $ok=[Membership]::IsProcessInJob($p,$j,[ref]$r); Write-Output "job=$j process=$p queried=$ok member=$r"`], { encoding: 'utf8', timeout: 10_000 });
    stage(`mutator job membership: ${membership.stdout}; ${membership.stderr}`);
    assert.match(membership.stdout, /queried=True member=True/, 'mutator must belong to the lifetime job');
    stage('arguments verified; testing exclusion');
    await assert.rejects(acquireTestEnvLease(root, { timeoutMs: 50 }), /timed out/);
    stage('exclusion verified; killing supervisor');
    supervisor.kill('SIGKILL');
    await exited;
    stage('supervisor exited; checking mutator cleanup');
    // Start recovery immediately: it must never grant while a mutator is live.
    const next = await acquireTestEnvLease(root, { timeoutMs: 30_000 });
    try {
      assert.throws(() => process.kill(mutator, 0), { code: 'ESRCH' });
      stage('lease reclaimed with mutator stopped; checking cached server');
      assert.doesNotThrow(() => process.kill(cached, 0), 'cached server must survive every enclosing job');
      await until(() => existsSync(join(root, 'cached-env.json')), 'cached-app environment receipt');
      assert.deepEqual(JSON.parse(readFileSync(join(root, 'cached-env.json'), 'utf8')), { dryRun: '1', home: 'isolated-bootstrap-home', preview: '1', leaseKeys: [] }, 'cached app must inherit bootstrap environment without lease secrets');
    } finally { next.release(); }
    console.log('PASS: native wrapper, shell identity, argv, exclusive lease, job cleanup, cached server survival');
  } finally {
    supervisor.kill('SIGKILL');
    if (cachedApp?.job) await stopGroup(cachedApp);
    else if (cached) { try { process.kill(cached, 'SIGKILL'); } catch {} }
    // A descendant can retain the inherited pipes after the supervisor exits.
    // Bound cleanup so a failed assertion remains visible in the native log.
    await Promise.race([closed, delay(2000)]);
    supervisor.stdout.destroy();
    supervisor.stderr.destroy();
    stage(`cleanup; captured output: ${log}`);
    const snapshot = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -eq ${mutator || 0} -or $_.ParentProcessId -eq ${supervisor.pid} } | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json`], { encoding: 'utf8', timeout: 10_000 });
    stage(`native process snapshot: ${snapshot.stdout}; ${snapshot.stderr}`);
    if (mutator) { try { process.kill(mutator, 'SIGKILL'); } catch {} }
    try { rmSync(root, { recursive: true, force: true }); } catch (error) { stage(`fixture cleanup: ${error.message}`); }
  }
});

const native = { skip: process.platform !== 'win32' || !!process.env.TEST_ENV_PROOF_BASE, timeout: 120_000 };
function gone(pid) {
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

for (const live of [true, false]) {
  test(`another process stops children of a ${live ? 'live' : 'departed'} leader after starter exit`, native, async () => {
    const root = mkdtempSync(join(tmpdir(), 'squawk-process-'));
    const starterRoot = join(root, 'checkout');
    mkdirSync(starterRoot);
    const receipt = join(root, 'pids.json');
    // unref alone leaves the child in libuv's kill-on-parent-exit job. Detach only
    // the survivor; Windows still assigns it to the enclosing Squawk job.
    const target = `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {stdio:'ignore', detached: ${!live}});
      require('node:fs').writeFileSync('pids.json', JSON.stringify([process.pid, child.pid]));
      child.unref();
      ${live ? 'setTimeout(() => {}, 120000);' : 'process.exitCode = 17;'}
    `;
    const starter = `
      import { startOwnedGroup } from '${new URL('../../packages/cezar/src/detached-process.ts', import.meta.url).href}';
      const { child, leader } = await startOwnedGroup(process.execPath, ['-e', ${JSON.stringify(target)}], {stdio:'ignore', cwd: ${JSON.stringify(root)}});
      child.unref();
      console.log(JSON.stringify({leader, keeper: leader.jobKeeper.pid}));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', starter], { cwd: starterRoot, encoding: 'utf8', timeout: 45_000 });
    assert.equal(result.status, 0, result.stderr);
    const { leader, keeper } = JSON.parse(result.stdout);
    try {
      assert.ok(leader.job);
      await until(() => existsSync(receipt) && readFileSync(receipt, 'utf8').endsWith(']'));
      const [parent, member] = JSON.parse(readFileSync(receipt, 'utf8'));
      assert.ok(Number.isSafeInteger(member) && member > 0);
      if (!live) await until(() => gone(leader.pid), 'wrapper exit');
      assert.equal(gone(parent), !live);
      assert.equal(gone(keeper), false);
      rmSync(starterRoot, { recursive: true });
      assert.equal(existsSync(starterRoot), false, 'keeper must not lock the starter checkout');
      assert.equal(gone(member), false);
      assert.equal(gone(keeper), false);
      assert.equal(await stopGroup(leader), true);
      await until(() => [parent, member, keeper, leader.pid].every(gone), 'group and keeper cleanup');
      assert.equal(await stopGroup(leader), true);
    } finally {
      await stopGroup(leader);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('a failed recovery record cancels admission and releases the keeper', native, async () => {
  let assigned;
  const { leader } = spawnOwnedGroup(process.execPath, ['-e', 'setTimeout(() => {}, 90000)'], {
    stdio: 'ignore',
    beforeJobCommit(identity) { assigned = identity.job; throw new Error('record write failed'); },
  });
  try {
    assert.equal(await leader.handoff, false);
    assert.ok(assigned && assigned === leader.job);
    await until(() => gone(leader.pid) && gone(leader.jobKeeper.pid), 'cancelled admission');
  } finally { await stopGroup(leader); }
});

for (const mode of ['record', 'explicit', 'watch']) {
  test(`lease ${mode} stops by job alone without touching a reused PID`, native, async () => {
    const root = mkdtempSync(join(tmpdir(), 'squawk-job-only-'));
    const helper = prepareLeaseFixture(root);
    const { leader } = spawnOwnedGroup(process.execPath, ['-e', 'setTimeout(() => {}, 90000)'], { stdio: 'ignore' });
    const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 110000)'], { stdio: 'ignore' });
    try {
      assert.equal(await leader.handoff, true);
      const app = { pid: unrelated.pid, job: leader.job };
      const args = ['stop-app', '0'];
      if (mode === 'record') {
        mkdirSync(join(root, '.ai/qa'));
        writeFileSync(join(root, '.ai/qa/test-env.json'), JSON.stringify({ startedByThisRepo: true, app }));
      } else if (mode === 'explicit') args.push(String(app.pid), '', app.job);
      else args.splice(0, 2, 'watch-app', String(app.pid), '', root, root, app.job);
      const result = spawnSync(process.execPath, [helper, ...args], {
        env: { ...process.env, TEST_ENV_WATCH_INTERVAL_SECONDS: '0.1' }, encoding: 'utf8', timeout: 30000,
      });
      assert.equal(result.status, 0, result.stderr);
      await until(() => gone(leader.pid) && gone(leader.jobKeeper.pid), 'lease cleanup');
      assert.equal(gone(app.pid), false);
    } finally {
      unrelated.kill();
      await stopGroup(leader);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const interrupt of [true, false]) {
  test(interrupt ? 'wrapper death before admission releases its keeper' : 'an early serialized stop cannot precede a late launch', native, async () => {
    const { child, leader } = spawnOwnedGroup(process.execPath, ['-e', 'setTimeout(() => {}, 90000)'], { stdio: 'ignore' });
    try {
      assert.ok(leader.job);
      if (interrupt) {
        child.kill();
        assert.equal(await leader.handoff, false);
      } else {
        assert.equal(await stopGroup(JSON.parse(JSON.stringify(leader)), { killWaitMs: 10_000 }), true);
      }
      await until(() => gone(leader.pid) && gone(leader.jobKeeper.pid), 'early cleanup');
      assert.equal(await stopGroup(leader), true);
    } finally { await stopGroup(leader); }
  });
}

test('only a missing Windows target signals installation recovery', native, async () => {
  const root = mkdtempSync(join(tmpdir(), 'squawk-target-'));
  try {
    const invalid = join(root, 'invalid.exe');
    writeFileSync(invalid, 'not an executable');
    for (const [file, missing] of [[join(root, 'missing.exe'), true], [join(root, 'absent', 'app.exe'), true], [invalid, false], [process.execPath, false]]) {
      const { child, leader } = spawnOwnedGroup(file, ['-e', 'process.exit(126)'], { stdio: 'ignore' });
      try {
        assert.ok(leader.job);
        assert.equal(await leader.handoff, file === process.execPath);
        assert.equal(jobTargetMissing(child), missing);
      } finally { await stopGroup(leader); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('owned launches preserve Chromium pipes, arguments and exit status', native, async () => {
  const target = `
    const fs = require('node:fs');
    const data = Buffer.alloc(4);
    fs.readSync(3, data, 0, 4, null);
    fs.writeSync(4, JSON.stringify([data.toString(), ...process.argv.slice(1)]));
    process.exitCode = 17;
  `;
  const args = ['space value', '', 'trailing\\', 'quote"value'];
  const temp = mkdtempSync(join(tmpdir(), 'squawk alternate temp '));
  const { child, leader } = spawnOwnedGroup(process.execPath, ['-e', target, ...args], {
    env: { ...process.env, TEMP: temp, TMP: temp }, stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'],
  });
  try {
    assert.ok(leader.job);
    const exited = new Promise(resolveExit => child.once('exit', resolveExit));
    let output = '';
    child.stdio[4].on('data', chunk => { output += chunk; });
    child.stdio[3].end('ping');
    assert.equal(await leader.handoff, true, `pipe admission: wrapper=${child.exitCode}, keeper=${leader.jobKeeper.exitCode}`);
    assert.match(child.spawnfile, /squawk-worker-job-[a-f0-9]+\.exe$/i);
    assert.equal(await exited, 17);
    await until(() => output.endsWith(']'), 'pipe response');
    assert.deepEqual(JSON.parse(output), ['ping', ...args]);
  } finally {
    await stopGroup(leader);
    rmSync(temp, { recursive: true, force: true });
  }
});

test('broker reaps an app on disconnect before acknowledgement; a duplicate stop is safe', native, async () => {
  const root = mkdtempSync(join(tmpdir(), 'squawk-unclaimed-'));
  const helper = prepareLeaseFixture(root);
  writeFileSync(join(root, 'caller.sh'), 'node caller.cjs\n');
  writeFileSync(join(root, 'caller.cjs'), `
    const socket = require('node:net').connect(process.env.TEST_ENV_LEASE_BROKER);
    socket.setEncoding('utf8');
    socket.write(JSON.stringify({ operation: 'detach-app', token: process.env.TEST_ENV_LEASE_TOKEN,
      args: ['app.log', '-e', 'setTimeout(() => {}, 90000)'], env: { ...process.env } }) + '\\n');
    let receipt = '';
    socket.on('data', chunk => {
      receipt += chunk;
      if (!receipt.includes('\\n')) return;
      require('node:fs').writeFileSync('receipt.json', receipt);
      socket.destroy();
    });
  `);
  const env = { ...process.env, PATH: `C:\\Program Files\\Git\\bin;${process.env.PATH}` };
  for (const key of Object.keys(env)) if (key.startsWith('TEST_ENV_LEASE_')) delete env[key];
  const run = spawnSync(process.execPath, [helper, 'run', 'sh', 'caller.sh'], { cwd: root, env, encoding: 'utf8', timeout: 50_000 });
  assert.equal(run.status, 0, run.stderr);
  const receipt = JSON.parse(readFileSync(join(root, 'receipt.json'), 'utf8'));
  try {
    assert.ok(receipt.job, receipt.error ? 'broker rejected app launch' : 'broker omitted job identity');
    await until(() => gone(receipt.pid), 'cleanup of unclaimed app');
    assert.equal(await stopGroup(receipt), true);
  } finally {
    await stopGroup(receipt);
    rmSync(root, { recursive: true, force: true });
  }
});
