import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as groups from '../../detached-process.ts';
import { groupRunning } from '../../detached-process.ts';
import { ignoreTermSource } from '../../stubborn-child.testkit.ts';
import { MAX_OUTPUT_BYTES, runPluginCommand, type ChildOptions } from './child-process.ts';

// The Windows cases stand in for `taskkill`; every other spawnSync runs as it is.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const MINUTE = 60_000;
const hostPlatform = process.platform;
const posix = hostPlatform !== 'win32';
let folder: string;
const never = new AbortController().signal;

beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'hsq-plugin-child-')); });
afterEach(() => {
  vi.useRealTimers();
  // Only the pids that the test's own processes recorded.
  for (const pid of pids()) { try { process.kill(pid, 'SIGKILL'); } catch { /* it ended */ } }
  rmSync(folder, { recursive: true, force: true });
});

const pids = (): number[] => { try { return readFileSync(join(folder, 'pids'), 'utf8').trim().split('\n').map(Number); } catch { return []; } };
/** Whether `pid` runs. A zombie does not. */
const alive = (pid: number): boolean => {
  if (hostPlatform !== 'linux') return /^[^Z\s]/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; }
};

const RECORD = `require('node:fs').appendFileSync(process.env.PIDS, process.pid + '\\n');`;
/** A Node program that stands in for `hsq`. */
const program = (source: string): ChildOptions => ({ invocation: [process.execPath, '-e', source], env: { ...process.env, PIDS: join(folder, 'pids') } });
/** Node statements that start `source` as another process of the same group, like npm or git. */
const helper = (source: string) => `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(`${source}; ${RECORD}setInterval(() => {}, 1000);`)}], { stdio: 'inherit' });`;
const started = (count: number) => vi.waitFor(() => { expect(pids()).toHaveLength(count); }, { timeout: 20_000 }); // bound: a hang guard for the start of two Node processes

describe('a command that ends by itself', () => {
  it('gets its arguments as a list, no stdin and the given environment', async () => {
    const report = 'console.log(JSON.stringify({ args: process.argv.slice(1), stdin: require("node:fs").readFileSync(0, "utf8"), home: process.env.HSQ_HOME }))';
    const end = await runPluginCommand(['plugins', 'a b', '$(id)', ';', '*'], MINUTE, never, { ...program(report), env: { ...process.env, HSQ_HOME: '/srv/home' } });
    expect(end).toEqual({ kind: 'exited', code: 0, stdout: `${JSON.stringify({ args: ['plugins', 'a b', '$(id)', ';', '*'], stdin: '', home: '/srv/home' })}\n` });
  });

  it('gives the exit code and drops stderr', async () => {
    expect(await runPluginCommand([], MINUTE, never, program('console.error("secret"); console.log("{}"); process.exitCode = 2;'))).toEqual({ kind: 'exited', code: 2, stdout: '{}\n' });
  });

  it('keeps output up to the limit, and drops more without a stop of the command', async () => {
    const write = (bytes: number) => program(`process.stdout.write('x'.repeat(${bytes}), () => { ${RECORD} });`);
    expect(await runPluginCommand([], MINUTE, never, write(MAX_OUTPUT_BYTES))).toEqual({ kind: 'exited', code: 0, stdout: 'x'.repeat(MAX_OUTPUT_BYTES) });
    expect(await runPluginCommand([], MINUTE, never, write(MAX_OUTPUT_BYTES * 3))).toEqual({ kind: 'too-large' });
    // Both programs reached the statement after their output.
    expect(pids()).toHaveLength(2);
  });

  it('ends a process that the command left in its group', async () => {
    const running = runPluginCommand([], MINUTE, never, program(`${helper('')} console.log('{}'); setInterval(() => { if (require('node:fs').existsSync(process.env.PIDS)) process.exit(0); }, 20);`));
    expect(await running).toEqual({ kind: 'exited', code: 0, stdout: '{}\n' });
    expect(pids().filter(alive)).toEqual([]);
  });
});

describe.runIf(posix)('on Windows, which has no start identity and no process group', () => {
  let taskkills: number[];
  beforeEach(async () => {
    taskkills = [];
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    // `taskkill /pid N /t /f` ends a process tree; a SIGKILL of the group is its stand-in here. Without `/t` it ends one process.
    vi.mocked(spawnSync).mockImplementation(((file: string, args: readonly string[], options: object) => {
      if (file !== 'taskkill') return actual.spawnSync(file, args, options);
      const pid = Number(args[1]);
      taskkills.push(pid);
      try { process.kill(args.includes('/t') ? -pid : pid, 'SIGKILL'); } catch { /* it ended */ }
      return { pid: 0, output: [], stdout: '', stderr: '', status: 0, signal: null };
    }) as typeof spawnSync);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });
  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: hostPlatform, configurable: true });
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(spawnSync).mockImplementation(actual.spawnSync);
  });

  it('captures fast output even when admission settles after stdout closes', async () => {
    const launch = vi.spyOn(groups, 'spawnOwnedGroup').mockImplementationOnce((file, args, options) => {
      const child = groups.spawnDetached(file, args, options);
      const handoff = new Promise<boolean>(resolve => child.once('close', () => resolve(true)));
      return { child, leader: { pid: child.pid!, handoff } };
    });
    try {
      const result = await runPluginCommand([], MINUTE, never, program("process.stdout.write('quick')"));
      expect(launch).toHaveBeenCalledOnce();
      expect(result).toEqual({ kind: 'exited', code: 0, stdout: 'quick' });
    } finally { launch.mockRestore(); }
  });

  it('runs a command to its end', async () => {
    expect(await runPluginCommand([], MINUTE, never, program("console.log('{}')"))).toEqual({ kind: 'exited', code: 0, stdout: '{}\n' });
    expect(taskkills).toEqual([]);
  });

  it.each(['stopped', 'timeout'] as const)('ends the process tree once: %s', async kind => {
    if (kind === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stop = new AbortController();
    const running = runPluginCommand([], 10 * MINUTE, stop.signal, program(`${RECORD}${helper(ignoreTermSource())}setInterval(() => {}, 1000);`));
    await started(2);
    if (kind === 'timeout') vi.advanceTimersByTime(10 * MINUTE);
    else stop.abort();
    expect(await running).toEqual({ kind });
    // The command records its pid before it starts the helper.
    expect(taskkills).toEqual([pids()[0]]);
    // On Windows the answer waits only for the command, so the killed helper can still be on its way out.
    // bound: a hang guard; the kill is sent before the answer, and the helper never ends by itself.
    await vi.waitFor(() => { expect(pids().filter(alive)).toEqual([]); }, { timeout: 10_000 });
  });
});

describe('a command that does not start', () => {
  it('without its program', async () => {
    expect(await runPluginCommand([], MINUTE, never, { invocation: [join(folder, 'missing')] })).toEqual({ kind: 'not-started' });
  });

  it('when its start identity is unreadable, and it ends at once', async () => {
    let pid = 0;
    const end = await runPluginCommand([], MINUTE, never, { ...program('setInterval(() => {}, 1000)'), readStart: started => { pid = started; return undefined; } });
    expect(end).toEqual({ kind: 'not-started' });
    expect(pid).toBeGreaterThan(0);
    // bound: a hang guard; the SIGKILL is sent before the answer.
    await vi.waitFor(() => { expect(groupRunning({ pid })).toBe(false); }, { timeout: 10_000 });
  });
});

describe.runIf(posix)('a stop ends the whole group', () => {
  const wait = 'setInterval(() => {}, 1000);';
  const obeyTerm = `process.on('SIGTERM', () => { require('node:fs').writeFileSync(process.env.PIDS + '.term', 'received'); process.exit(0); });`;
  it.each([
    ['that obeys SIGTERM', obeyTerm], ['with a member that ignores SIGTERM', ignoreTermSource()],
  ])('at a server stop, a group %s', async (_name, onTerm) => {
    const stop = new AbortController();
    const running = runPluginCommand([], MINUTE, stop.signal, program(`${RECORD}${helper(onTerm)}${wait}`));
    await started(2);
    const from = performance.now();
    stop.abort();
    expect(await running).toEqual({ kind: 'stopped' });
    // `stopServe` ends the server after 5 s.
    expect(performance.now() - from).toBeLessThan(5_000);
    if (onTerm === obeyTerm) expect(readFileSync(join(folder, 'pids.term'), 'utf8')).toBe('received');
    expect(pids().filter(alive)).toEqual([]);
  });

  it('at the time limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const running = runPluginCommand([], 10 * MINUTE, never, program(`${RECORD}${helper(ignoreTermSource())}${wait}`));
    await started(2);
    vi.advanceTimersByTime(10 * MINUTE);
    expect(await running).toEqual({ kind: 'timeout' });
    expect(pids().filter(alive)).toEqual([]);
  });

  it('at a server stop while the stop of a time limit waits for a member', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stop = new AbortController();
    const running = runPluginCommand([], 10 * MINUTE, stop.signal, program(`process.once('SIGTERM', () => { require('node:fs').writeFileSync(process.env.PIDS + '.term', ''); }); ${RECORD}${helper(ignoreTermSource())}${wait}`));
    await started(2);
    vi.advanceTimersByTime(10 * MINUTE);
    // bound: a hang guard; the time limit sends SIGTERM.
    await vi.waitFor(() => { readFileSync(join(folder, 'pids.term')); }, { timeout: 10_000 });
    const from = performance.now();
    stop.abort();
    expect(await running).toEqual({ kind: 'stopped' });
    expect(performance.now() - from).toBeLessThan(4_500);
    expect(pids().filter(alive)).toEqual([]);
  });
});
