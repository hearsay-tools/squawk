import { execFile, spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { createWorktree, pruneOrphans, removeWorktree } from './git-worktree.ts';
import { describeMutationHolder, withWorktreeMutation, WorktreeMutationLockTimeout } from './git-worktree-lock.ts';
import { processStartToken, type RecordedProcess } from './core/process-stat.ts';
import { acquireMutationClaim, queuedWaitBudget, readMutationClaim, type ClaimHost } from './git-worktree-claims.ts';

const exec = promisify(execFile);
const loader = resolve(dirname(fileURLToPath(import.meta.url)), '../../../node_modules/tsx/dist/loader.mjs');
const roots: string[] = [];
const groups: number[] = [];
afterEach(async () => {
  for (const group of groups.splice(0)) try { process.kill(-group, 'SIGKILL'); } catch { /* gone */ }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 10 });
});
async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'cezar-worktree-lock-'));
  roots.push(root);
  await exec('git', ['init', '-q', '-b', 'main', root]);
  await exec('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'base'], { cwd: root });
  return root;
}
const claimsOf = (root: string) => join(root, '.git/cezar-worktree-mutations');
const claimEntries = async (root: string) => (await readdir(claimsOf(root))).filter(entry => entry.endsWith('.json'));
/** A PID that no process has: a child that already exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise<void>(resolve => child.once('exit', () => resolve()));
  return child.pid!;
}
/** A process group that lives until the test ends: a detached Node process is its leader. */
function liveGroup(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  child.unref();
  groups.push(child.pid!);
  return child.pid!;
}
/** Whether a probe leaves `pid` possibly running: only ESRCH says it is gone. */
const mayRun = (probe: (pid: number) => void, pid: number) => { try { probe(pid); return true; } catch { return false; } };
const esrch = () => Object.assign(new Error('no such process'), { code: 'ESRCH' });
/** A host where only `alive` PIDs (and `-pgid` groups) exist; `live` says which recorded processes run. */
const host = (platform: NodeJS.Platform, alive: number[], live: (process: RecordedProcess) => boolean = entry => alive.includes(entry.pid)): ClaimHost => ({
  platform,
  probe: pid => { if (!alive.includes(pid)) throw esrch(); },
  processLive: live,
});

it('serializes concurrent creations through linked checkouts and symlink aliases', async () => {
  const root = await repo();
  const linked = join(root, 'linked');
  await exec('git', ['worktree', 'add', '-qb', 'linked', linked], { cwd: root });
  const alias = join(root, 'alias');
  await symlink(linked, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => createWorktree([root, linked, alias][i % 3]!, `task000${i}-parallel`, 'main')));
  expect(new Set(results.map(result => result.path)).size).toBe(8);
  for (const result of results) {
    expect((await exec('git', ['branch', '--show-current'], { cwd: result.path })).stdout.trim()).toBe(result.branch);
  }
  expect(await readdir(claimsOf(root))).toEqual([]);
}, 15_000);

it('does not block an unrelated Git common directory', async () => {
  const first = await repo();
  const second = await repo();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = withWorktreeMutation(first, async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); });
  await started;
  try {
    const result = await createWorktree(second, 'separate0000', 'main');
    expect(result.branch).toBe('cez/separate');
  } finally { release(); await held; }
});

it('surfaces genuine Git add failures and releases the lock for the next caller', async () => {
  const root = await repo();
  await expect(createWorktree(root, 'invalid00000', 'missing-ref')).rejects.toThrow(/git worktree add failed:.*invalid reference/s);
  await expect(createWorktree(root, 'valid0000000', 'main')).resolves.toMatchObject({ branch: 'cez/valid000' });
});

it('starts no Node process for a mutation (hearsay-tools/squawk#4430)', async () => {
  const root = await repo();
  // A keeper per mutation cost 83 ms of CPU; a Node child now cannot start at all.
  const original = process.execPath;
  process.execPath = join(root, 'missing-node');
  try {
    await expect(createWorktree(root, 'nonode000000', 'main')).resolves.toMatchObject({ branch: 'cez/nonode00' });
  } finally { process.execPath = original; }
  expect(await readdir(claimsOf(root))).toEqual([]);
});

it('passes input, output and the exit status of each command under the lock', async () => {
  const root = await repo();
  const results = await withWorktreeMutation(root, async git => [
    await git(root, ['hash-object', '--stdin'], undefined, 'payload\n'),
    await git(root, ['rev-parse', '--verify', 'missing-ref']),
    await git(join(root, 'absent'), ['status']),
  ]);
  const expected = await new Promise<string>((resolve, reject) => {
    const child = execFile('git', ['hash-object', '--stdin'], { cwd: root }, (error, stdout) => { if (error) reject(error); else resolve(stdout); });
    child.stdin!.end('payload\n');
  });
  expect(results[0]).toEqual({ ok: true, stdout: expected, stderr: '' });
  expect(results[1]).toMatchObject({ ok: false, stderr: expect.stringContaining('fatal') });
  expect(results[2]).toMatchObject({ ok: false });
  expect(await readdir(claimsOf(root))).toEqual([]);
});

it('fails creation closed and preserves cleanup targets when coordination is unavailable', async () => {
  const root = await repo();
  const result = await createWorktree(root, 'preserve0000', 'main');
  const claims = claimsOf(root);
  await rm(claims, { recursive: true });
  await writeFile(claims, 'unavailable directory');
  await expect(createWorktree(root, 'another00000', 'main')).rejects.toThrow('coordination failed');
  await removeWorktree(root, result.path, result.branch);
  await expect(pruneOrphans(root, new Set())).resolves.toEqual([]);
  expect((await exec('git', ['branch', '--show-current'], { cwd: result.path })).stdout.trim()).toBe(result.branch);
});

it('refuses a malformed label before it queues', async () => {
  const root = await repo();
  let ran = false;
  await expect(withWorktreeMutation(root, async () => { ran = true; }, { label: { operation: '' } })).rejects.toThrow('invalid worktree mutation label');
  expect(ran).toBe(false);
});

it('reclaims the claim of a caller that died between commands, and the files its commands wrote', async () => {
  const root = await repo();
  const claims = claimsOf(root);
  await mkdir(claims);
  const caller = await deadPid();
  const stem = join(claims, `${caller}-dead`);
  await writeFile(`${stem}.json`, JSON.stringify({ caller, ticket: 1, gitRunning: false }));
  await writeFile(`${stem}.json.tmp`, 'a write it never finished');
  await writeFile(`${stem}.out`, 'left behind');
  await expect(createWorktree(root, 'recovery0000', 'main')).resolves.toMatchObject({ branch: 'cez/recovery' });
  expect(await readdir(claims)).toEqual([]);
});

it.runIf(process.platform !== 'win32')('respects a keeper claim while its process group lives, then reclaims it', async () => {
  const root = await repo();
  const claims = claimsOf(root);
  await mkdir(claims);
  const group = liveGroup();
  // The shape a keeper from before ADR 0076 wrote, and a caller writes for a timed-out command's survivors.
  await writeFile(join(claims, `${group}-keeper.json`), JSON.stringify({ pid: group, ticket: 1, gitRunning: true, operation: 'worker-spawn' }));
  const failure = await withWorktreeMutation(root, async () => {}, { waitMs: 100 }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(WorktreeMutationLockTimeout);
  expect((failure as WorktreeMutationLockTimeout).holder).toEqual({ pid: group, operation: 'worker-spawn' });
  process.kill(-group, 'SIGKILL');
  await vi.waitFor(() => { expect(() => process.kill(-group, 0)).toThrow(); }, { timeout: 10_000 }); // bound: a SIGKILLed group exits at once; this only guards a hang
  await expect(createWorktree(root, 'after0000000', 'main')).resolves.toMatchObject({ branch: 'cez/after000' });
  expect(await readdir(claims)).toEqual([]);
});

it.runIf(process.platform !== 'win32')('never starts a gated git whose caller dies before opening the gate', async () => {
  const root = await repo();
  const marker = join(root, 'created');
  const pidFile = join(root, 'gate-pid');
  const source = new URL('./git-command.ts', import.meta.url).href;
  // The caller starts git at its gate, records the group and dies before it opens the gate.
  const script = `import { writeFileSync } from 'node:fs';
const { spawnGatedGit } = await import(${JSON.stringify(source)});
const child = spawnGatedGit(['init', '-q', ${JSON.stringify(marker)}], { cwd: ${JSON.stringify(root)}, stdin: 'ignore', stdout: 1, stderr: 2 });
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
process.kill(process.pid, 'SIGKILL');`;
  await expect(exec(process.execPath, ['--import', loader, '--input-type=module', '-e', script], { cwd: root })).rejects.toMatchObject({ signal: 'SIGKILL' });
  const group = Number(await readFile(pidFile, 'utf8'));
  groups.push(group);
  await vi.waitFor(() => { expect(() => process.kill(-group, 0)).toThrow(); }, { timeout: 10_000 }); // bound: sh exits on the closed gate at once; this only guards a hang
  expect(existsSync(marker)).toBe(false);
});

it.runIf(process.platform !== 'win32')('reclaims the claim of a caller killed while it waited in the queue', async () => {
  const root = await repo();
  let release!: () => void; let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const held = withWorktreeMutation(root, async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); });
  await ready;
  const source = new URL('./git-worktree-lock.ts', import.meta.url).href;
  const script = `const { withWorktreeMutation } = await import(${JSON.stringify(source)}); await withWorktreeMutation(${JSON.stringify(root)}, async () => {});`;
  const waiter = spawn(process.execPath, ['--import', loader, '--input-type=module', '-e', script], { cwd: root, stdio: 'ignore' });
  try {
    // The product's own signal that the waiter is queued: its claim beside the holder's.
    await vi.waitFor(async () => { expect(await claimEntries(root)).toHaveLength(2); }, { timeout: 15_000 }); // bound: a hang guard for a cold tsx start
    waiter.kill('SIGKILL');
    await new Promise<void>(resolve => waiter.once('exit', () => resolve()));
  } finally { release(); await held; }
  await withWorktreeMutation(root, async () => {});
  expect(await readdir(claimsOf(root))).toEqual([]);
});

it('keeps a caller claim while its caller lives, and reclaims it once its PID belongs to another process', async () => {
  const root = await repo();
  const path = join(root, 'claim.json');
  const claim = { caller: 4242, start: '7', ticket: 1, gitRunning: false };
  await writeFile(path, JSON.stringify(claim));
  const asked: RecordedProcess[] = [];
  const running = (entry: RecordedProcess) => { asked.push(entry); return entry.startToken === '7'; };
  await expect(readMutationClaim(path, host('linux', [4242], running))).resolves.toEqual(claim);
  expect(asked).toEqual([{ pid: 4242, startToken: '7' }]);
  // The same PID, another incarnation: the caller is gone.
  await expect(readMutationClaim(path, host('linux', [4242], () => false))).resolves.toBeUndefined();
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps the claim of a dead caller while the group of its Git command lives', async () => {
  const root = await repo();
  const path = join(root, 'claim.json');
  const claim = { caller: 4242, ticket: 1, gitRunning: true, group: 5151 };
  await writeFile(path, JSON.stringify(claim));
  await expect(readMutationClaim(path, host('linux', [-5151]))).resolves.toEqual(claim);
  await expect(readMutationClaim(path, host('darwin', []))).resolves.toBeUndefined();
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reads the claim again after its caller died, so a group recorded meanwhile still holds it', async () => {
  const root = await repo();
  const path = join(root, 'claim.json');
  await writeFile(path, JSON.stringify({ caller: 4242, ticket: 1, gitRunning: false }));
  const probe = (pid: number) => {
    if (pid === 4242) {
      // The caller recorded its next command's group after the first read, then died.
      writeFileSync(path, JSON.stringify({ caller: 4242, ticket: 1, gitRunning: true, group: 5151 }));
      throw esrch();
    }
    if (pid !== -5151) throw esrch();
  };
  await expect(readMutationClaim(path, { platform: 'linux', probe, processLive: entry => mayRun(probe, entry.pid) })).resolves.toMatchObject({ group: 5151 });
  // And a caller that left its claim to a timed-out command's survivors before dying.
  await writeFile(path, JSON.stringify({ caller: 4242, ticket: 1, gitRunning: false }));
  const left = (pid: number) => {
    if (pid === 4242) { writeFileSync(path, JSON.stringify({ pid: 5151, ticket: 1, gitRunning: true })); throw esrch(); }
    if (pid !== -5151) throw esrch();
  };
  await expect(readMutationClaim(path, { platform: 'linux', probe: left, processLive: entry => mayRun(left, entry.pid) })).resolves.toMatchObject({ pid: 5151 });
});

it('does not reclaim a Windows caller that died while its Git command ran', async () => {
  const root = await repo();
  const path = join(root, 'claim.json');
  await writeFile(path, JSON.stringify({ caller: 4242, ticket: 1, gitRunning: true }));
  await expect(readMutationClaim(path, host('win32', []))).rejects.toThrow('cannot prove');
  await writeFile(path, JSON.stringify({ caller: 4242, ticket: 1, gitRunning: false }));
  await expect(readMutationClaim(path, host('win32', []))).resolves.toBeUndefined();
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not reclaim a Windows keeper that became busy between reading its claim and dying', async () => {
  const root = await repo();
  const path = join(root, 'claim.json');
  await writeFile(path, JSON.stringify({ pid: 12345, ticket: 1, gitRunning: false }));
  await expect(readMutationClaim(path, { platform: 'win32', processLive: () => false, probe: () => {
    writeFileSync(path, JSON.stringify({ pid: 12345, ticket: 1, gitRunning: true }));
    throw esrch();
  } })).rejects.toThrow('cannot prove');
  expect(JSON.parse(await readFile(path, 'utf8')).gitRunning).toBe(true);
});

it('recovers an idle dead Windows keeper after confirming its final claim', async () => {
  const root = await repo();
  const path = join(root, 'claim.json');
  await writeFile(path, JSON.stringify({ pid: 12345, ticket: 1, gitRunning: false }));
  await expect(readMutationClaim(path, host('win32', []))).resolves.toBeUndefined();
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['win32', 'linux'] as const)('retains claims when the %s process probe is inconclusive', async platform => {
  const root = await repo();
  for (const claim of [{ pid: 12345, ticket: 1, gitRunning: false }, { caller: 12345, ticket: 1, gitRunning: true, group: 12346 }]) {
    const path = join(root, 'claim.json');
    await writeFile(path, JSON.stringify(claim));
    await expect(readMutationClaim(path, { platform, processLive: () => true, probe: () => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    } })).resolves.toEqual(claim);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(claim);
  }
});

it('refuses a claim it cannot read as either shape', async () => {
  const root = await repo();
  const path = join(root, 'claim.json');
  for (const claim of [{ ticket: 1 }, { caller: 0, ticket: 1 }, { caller: 4, ticket: -1 }, { caller: 4, ticket: 1, group: 'x' }]) {
    await writeFile(path, JSON.stringify(claim));
    await expect(readMutationClaim(path, host('linux', []))).rejects.toThrow('invalid worktree mutation claim');
  }
});

it('records its caller and the caller\'s start in its claim', async () => {
  const root = await repo();
  const claim = await withWorktreeMutation(root, async () => JSON.parse(await readFile(join(claimsOf(root), (await claimEntries(root))[0]!), 'utf8')) as Record<string, unknown>,
    { label: { operation: 'worker-spawn', owner: 'w' } });
  const start = processStartToken(process.pid);
  expect(claim).toEqual({ caller: process.pid, ...(start === undefined ? {} : { start }), ticket: 1, gitRunning: false, operation: 'worker-spawn', owner: 'w' });
});

it('withdraws timed-out cleanup without running its queued mutation after unlock (hearsay-tools/cezarion#839)', async () => {
  const root = await repo();
  let release!: () => void; let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const held = withWorktreeMutation(root, async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); });
  await ready;
  let ran = false;
  try {
    await expect(withWorktreeMutation(root, async () => { ran = true; }, { waitMs: 100 })).rejects.toThrow(/timed out waiting for worktree mutation lock/);
    expect(ran).toBe(false);
    expect(await readdir(claimsOf(root))).toHaveLength(1);
    // The waiter runs on a clock that moves only when it sleeps: the budget it enforces, whatever the host speed.
    let now = 0;
    const clock = { now: () => now, sleep: async (ms: number) => { now += ms; } };
    await expect(acquireMutationClaim(claimsOf(root), { waitMs: 100, perClaimMs: 0, clock })).resolves.toHaveProperty('holder');
    // It gave up at its 100 ms budget: one 25 ms poll past it at most.
    expect(now).toBeGreaterThanOrEqual(100);
    expect(now).toBeLessThanOrEqual(125);
    expect(await readdir(claimsOf(root))).toHaveLength(1);
  } finally { release(); await held; }
  await withWorktreeMutation(root, async () => {});
  expect(ran).toBe(false);
  expect(await readdir(claimsOf(root))).toEqual([]);
});

it('adds the per-claim wait for each claim queued ahead to its budget', async () => {
  const root = await repo();
  const claims = claimsOf(root);
  await mkdir(claims);
  for (const name of ['a', 'b']) await writeFile(join(claims, `${process.pid}-${name}.json`), JSON.stringify({ caller: process.pid, ticket: 1, gitRunning: false }));
  let now = 0;
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms; } };
  await expect(acquireMutationClaim(claims, { waitMs: 100, perClaimMs: 1_000, clock })).resolves.toHaveProperty('holder');
  expect(now).toBeGreaterThanOrEqual(2_100);
  expect(now).toBeLessThanOrEqual(2_125);
});

it('names the holder, by its label and caller PID, when a wait times out (hearsay-tools/squawk#3817)', async () => {
  const root = await repo();
  let release!: () => void; let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const held = withWorktreeMutation(root, async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); },
    { label: { operation: 'worker-spawn', owner: 'worker-1' } });
  await ready;
  try {
    const failure = await withWorktreeMutation(root, async () => {}, { waitMs: 100, label: { operation: 'worker-destroy', owner: 'worker-2' } }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorktreeMutationLockTimeout);
    expect((failure as WorktreeMutationLockTimeout).holder).toEqual({ pid: process.pid, operation: 'worker-spawn', owner: 'worker-1' });
    expect((failure as Error).message).toBe(`timed out waiting for worktree mutation lock; held by worker-spawn for worker-1 (pid ${process.pid})`);
  } finally { release(); await held; }
});

it('describes a holder whose claim carries no label as an unknown operation', () => {
  expect(describeMutationHolder({ pid: 7 })).toBe('an unknown operation (pid 7)');
  expect(describeMutationHolder({ pid: 7, operation: 'worktree-prune' })).toBe('worktree-prune (pid 7)');
});

it('adds the per-claim wait for each claim queued ahead, up to 10 minutes', () => {
  expect(queuedWaitBudget(120_000, 60_000, 0)).toBe(120_000);
  expect(queuedWaitBudget(120_000, 60_000, 3)).toBe(300_000);
  expect(queuedWaitBudget(120_000, 60_000, 50)).toBe(600_000);
  expect(queuedWaitBudget(1_000, 0, 50)).toBe(1_000);
});

it('refuses a wait budget out of range', async () => {
  const root = await repo();
  for (const options of [{ waitMs: -1 }, { waitMs: 120_001 }, { waitMs: 1.5 }, { perClaimMs: 600_001 }]) {
    await expect(withWorktreeMutation(root, async () => {}, options)).rejects.toThrow('invalid worktree mutation wait budget');
  }
});
