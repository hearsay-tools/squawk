import { ABSENT_PROCESS_PID } from '../task-scope/process-enumeration.testkit.ts';
import childProcess, { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasLinuxPython, singleThreadZombie, threadHoldingPort } from '../linux-zombie.testkit.ts';
import { nonDumpableHolder } from '../task-scope/non-dumpable.testkit.ts';
import { processesWithCwdUnder } from '../core/process-liveness.ts';
import { parseProcStat, pidExists, processStartToken, recordedProcessLive, describeProcesses } from '../core/process-stat.ts';
import { recordedHolders } from '../runs/task-resource-holders.ts';

// Scope only enumeration to the processes this fixture owns, so host processes never enter a scan.
// Keep cwd/stat/token reads real, including ENOENT after our child has exited;
// the injected-reader cases below cover unreadable cwds separately.
const procScope = vi.hoisted(() => ({
  entries: undefined as string[] | undefined, boot: undefined as string | null | undefined,
  statError: undefined as string | undefined,
  /** How many times `/proc` was listed: one listing is one full scan (hearsay-tools/cezarion#879). */
  listings: 0,
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (procScope.statError && args[0] === `/proc/${ABSENT_PROCESS_PID}/stat`) {
        throw Object.assign(Error(procScope.statError), { code: procScope.statError });
      }
      if (args[0] === '/proc/sys/kernel/random/boot_id' && procScope.boot !== undefined) {
        if (procScope.boot === null) throw Object.assign(Error('unreadable boot ID'), { code: 'EACCES' });
        return procScope.boot;
      }
      return actual.readFileSync(...args);
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      if (args[0] === '/proc') procScope.listings++;
      return args[0] === '/proc' && procScope.entries ? procScope.entries : actual.readdirSync(...args);
    },
  };
});

const linux = process.platform === 'linux';
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  procScope.statError = undefined;
  procScope.entries = undefined; procScope.boot = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function child(cwd: string) {
  const proc = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(()=>{},1000)"], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>(resolve => proc.stdout!.once('data', () => resolve()));
  procScope.entries = [String(process.pid), String(proc.pid!)];
  return { proc, exited: new Promise<void>(resolve => proc.once('exit', () => resolve())) };
}

describe('process liveness (#469)', () => {
  it('parses the start token after the last paren of a comm holding spaces and parens', () => {
    const tail = Array.from({ length: 30 }, (_, index) => String(index + 4)).join(' ');
    expect(parseProcStat(`42 (evil ) (x) y) S ${tail}`)).toEqual({ state: 'S', startToken: '22' });
    expect(parseProcStat('42 (short) S 1 2')).toBeUndefined();
    expect(parseProcStat('garbage')).toBeUndefined();
  });

  it.each([
    ['ENOENT', 'ESRCH', false],
    ['ESRCH', 'ESRCH', false],
    ['ENOENT', 'success', true],
    ['ESRCH', 'EPERM', true],
    ['EACCES', 'ESRCH', true],
  ] as const)('after signal 0 succeeds and stat fails with %s, a second probe would give %s: pidExists is %s', (statError, probe, expected) => {
    procScope.statError = statError;
    const kill = vi.fn().mockReturnValueOnce(true).mockImplementation(() => {
      if (probe === 'success') return true;
      throw Object.assign(Error(probe), { code: probe });
    });
    vi.stubGlobal('process', { ...process, platform: 'linux', kill });
    expect(pidExists(ABSENT_PROCESS_PID)).toBe(expected);
    expect(kill.mock.calls).toEqual(Array(statError === 'EACCES' ? 1 : 2).fill([ABSENT_PROCESS_PID, 0]));
  });

  it('an unsupported platform cannot scan and has no start token', () => {
    expect(processesWithCwdUnder(tmpdir(), 'aix')).toBe('unknown');
    expect(processStartToken(process.pid, 'win32')).toBeUndefined();
  });

  it('win32 has no cwd scan and answers no holders: recorded processes and the checked removal decide (hearsay-tools/cezarion#889)', () => {
    const unused = () => { throw Error('win32 never reads /proc'); };
    expect(processesWithCwdUnder(tmpdir(), 'win32', { readdir: unused, readlink: unused }, { lsof: unused })).toEqual([]);
  });

  it.each(['EACCES', 'EPERM', 'ENOENT', 'EIO'])('an unreadable working directory (%s) is no evidence, whoever owns the process (hearsay-tools/cezarion#889)', code => {
    const denied = () => { throw Object.assign(new Error(code), { code }); };
    expect(processesWithCwdUnder('/worker', 'linux', { readdir: () => ['7'], readlink: denied })).toEqual([]);
    // A readable holder beside it still blocks, under every protected path.
    const mixed = { readdir: () => ['7', '8', '9', '10'], readlink: (pid: string) =>
      pid === '7' ? denied() : pid === '8' ? '/worker/nested' : pid === '9' ? '/scratch' : '/elsewhere' };
    expect(processesWithCwdUnder(['/worker', '/scratch'], 'linux', mixed)).toEqual([8, 9]);
  });

  it('only a /proc that cannot be listed is unknown', () => {
    const proc = { readdir: () => { throw Error('unreadable /proc'); }, readlink: () => '/worker' };
    expect(processesWithCwdUnder('/worker', 'linux', proc)).toBe('unknown');
  });

  it('darwin: lsof alone names holders; a process it could not read is no evidence (hearsay-tools/cezarion#889)', () => {
    const linuxUnused = { readdir: () => [], readlink: () => '' };
    const dir = tmpdir();
    const darwin = (stdout: string, ok = true) => ({ lsof: () => ({ ok, stdout }) });
    // lsof saw 10 and 11; any other process of ours is absent from its output and holds nothing.
    expect(processesWithCwdUnder(dir, 'darwin', linuxUnused, darwin(`p10\nn/\np11\nn${dir}\n`))).toEqual([11]);
    // A failed lsof proves nothing.
    expect(processesWithCwdUnder(dir, 'darwin', linuxUnused, darwin('', false))).toBe('unknown');
  });

  it('darwin: the scan runs lsof and never reads a process table', () => {
    let failed = false;
    const spy = vi.spyOn(childProcess, 'spawnSync').mockImplementation(((command: string) => {
      if (command !== 'lsof') throw Error(`unexpected ${command}`);
      // Status 1 is ordinary: lsof could not read some process.
      const stdout = 'p10\nn/\np13\nn/worker/nested\n';
      return { pid: 14, status: failed ? 2 : 1, signal: null, stdout, stderr: '', output: [null, stdout, ''] };
    }) as typeof childProcess.spawnSync);
    syncBuiltinESMExports();
    try {
      expect(processesWithCwdUnder('/worker', 'darwin')).toEqual([13]);
      failed = true;
      expect(processesWithCwdUnder('/worker', 'darwin')).toBe('unknown');
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  });

  const oldBoot = '11111111-1111-4111-8111-111111111111';

  it.runIf(linux)('a real non-dumpable process is no evidence for the scan, while it keeps running (hearsay-tools/cezarion#889)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-hidden-holder-')); dirs.push(dir);
    const holder = await nonDumpableHolder(dir);
    procScope.entries = [String(holder.pid)];
    try {
      expect(processesWithCwdUnder(dir)).toEqual([]);
      await holder.write();
      expect(readFileSync(join(dir, 'holder-writes'), 'utf8')).toContain('still writable');
    } finally { await holder.close(); }
  });

  it.runIf(linux)('a live recorded process blocks even when its cwd is unreadable; a reused PID does not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-same-boot-')); dirs.push(dir);
    const recorded = await nonDumpableHolder(tmpdir()); procScope.entries = [String(recorded.pid)];
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const input = (startToken: string | undefined) => ({
      generation: 'g', controller: { pid: ABSENT_PROCESS_PID, startToken: `${boot}:100` },
      processes: [{ pid: recorded.pid, ...(startToken ? { startToken } : {}) }],
    });
    try {
      // The old incarnation of a reused PID, not this process.
      expect(recordedHolders(input(`${boot}:1`))).toBe('safe');
      for (const live of [processStartToken(recorded.pid), undefined]) expect(recordedHolders(input(live))).toEqual([recorded.pid]);
      await recorded.write();
    } finally { await recorded.close(); }
    expect(recordedHolders(input(undefined))).toBe('safe');
  });

  it.runIf(linux)('finds a real child by its working directory and loses it after exit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-liveness-')); dirs.push(dir);
    const nested = join(dir, 'nested'); mkdirSync(nested);
    const { proc, exited } = await child(nested);
    try {
      expect(processesWithCwdUnder(dir)).toContain(proc.pid);
      expect(processesWithCwdUnder(`${dir}-sibling`)).not.toContain(proc.pid);
      expect(processesWithCwdUnder(dir)).not.toContain(process.pid);
      // One scan pass over several roots.
      expect(processesWithCwdUnder([`${dir}-sibling`, nested])).toContain(proc.pid);
    } finally { proc.kill('SIGKILL'); await exited; }
    expect(processesWithCwdUnder(dir)).not.toContain(proc.pid);
  });

  it.runIf(linux)('a reused PID (token mismatch) counts as gone; a matching or token-less live PID is alive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-liveness-')); dirs.push(dir);
    const { proc, exited } = await child(tmpdir());
    try {
      const token = processStartToken(proc.pid!);
      // #469: `<boot_id>:<starttime>`, so a reboot cannot replay an old incarnation's token.
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      expect(token).toBe(`${boot}:${parseProcStat(readFileSync(`/proc/${proc.pid}/stat`, 'utf8'))!.startToken}`);
      expect(recordedProcessLive({ pid: proc.pid!, startToken: token })).toBe(true);
      expect(recordedProcessLive({ pid: proc.pid! })).toBe(true);
      expect(recordedProcessLive({ pid: proc.pid!, startToken: `${token}0` })).toBe(false);
      // Liveness only: a side without the boot id compares by starttime; two boot ids must agree.
      const start = token!.split(':')[1]!;
      expect(recordedProcessLive({ pid: proc.pid!, startToken: start })).toBe(true);
      expect(recordedProcessLive({ pid: proc.pid!, startToken: `${start}0` })).toBe(false);
      expect(recordedProcessLive({ pid: proc.pid!, startToken: `00000000-0000-0000-0000-000000000000:${start}` })).toBe(false);
      const record = (processes: { pid: number; startToken?: string | undefined }[]) => ({ generation: 'g', controller: { pid: process.pid }, processes });
      expect(recordedHolders(record([{ pid: proc.pid!, startToken: `${token}0` }]))).toBe('safe');
      expect(recordedHolders(record([{ pid: proc.pid!, startToken: token }]))).toEqual([proc.pid]);
      // Even with a previous-boot controller, a verified live record blocks.
      expect(recordedHolders({ generation: 'g', controller: { pid: ABSENT_PROCESS_PID, startToken: `${oldBoot}:100` },
        processes: [{ pid: proc.pid!, startToken: token }] })).toEqual([proc.pid]);
      expect(recordedHolders({ generation: 'g', controller: { pid: proc.pid!, startToken: token }, processes: [] })).toEqual([proc.pid]);
      // This process as controller is never a holder: the in-memory execution map owns it.
      expect(recordedHolders(record([]))).toBe('safe');
    } finally { proc.kill('SIGKILL'); await exited; }
    expect(recordedProcessLive({ pid: proc.pid! })).toBe(false);
  });
});

it.runIf(hasLinuxPython)('counts a zombie leader with a live thread as running', async () => {
  const holder = await threadHoldingPort();
  try { expect(recordedProcessLive({ pid: holder.pid, startToken: processStartToken(holder.pid) })).toBe(true); }
  finally { await holder.stop(); }
});


it.runIf(linux)('counts a single-thread zombie as exited', async () => {
  const zombie = await singleThreadZombie();
  try { expect(recordedProcessLive({ pid: zombie.pid })).toBe(false); }
  finally { await zombie.stop(); }
});

// Destroy errors are persisted and returned by the API: a holder is named by its executable only, so
// no argument, in any form, reaches them.
it.runIf(process.platform === 'linux' || process.platform === 'darwin')('describeProcesses names the executable and no argument', async () => {
  const secret = 'dummy-secret';
  const child = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1e6)", '--',
    `--password=${secret}`, '--token', secret, '-u', `user:${secret}`, `Authorization: Bearer ${secret}`, `https://user:${secret}@host`, `KEY=${secret}`],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise(resolve => child.stdout!.once('data', resolve));
    const shown = describeProcesses([child.pid!]);
    expect(shown).toBe(`${child.pid} (node)`);
    expect(shown).not.toContain(secret);
  } finally { child.kill('SIGKILL'); }
});
