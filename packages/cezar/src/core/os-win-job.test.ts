import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { probeJobs, realJobHelper, spawnJobProcess } from './os-win-job.ts';

const launch = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), spawn: launch,
}));

function processStub(pid: number) {
  return Object.assign(new EventEmitter(), {
    pid, exitCode: null as number | null, signalCode: null, kill: vi.fn(), unref: vi.fn(),
    stdin: Object.assign(new EventEmitter(), { unref: vi.fn(), end: vi.fn(), destroy: vi.fn() }),
  });
}

let root: string;
let helper: string;
beforeEach(() => {
  vi.useFakeTimers();
  root = mkdtempSync(join(tmpdir(), 'job-test-'));
  helper = join(root, 'job helper.exe');
  writeFileSync(helper, '');
  vi.spyOn(realJobHelper, 'call').mockReturnValue(`ok ${helper}`);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  launch.mockReset();
  rmSync(root, { force: true, recursive: true });
});

it('retries failed probes and reuses a confirmed real helper only while it exists', () => {
  const probe = vi.mocked(realJobHelper.call);
  probe.mockImplementationOnce(() => { throw new Error('denied'); }).mockReturnValueOnce('ok');
  expect(probeJobs()).toEqual({ reason: expect.stringContaining('denied') });
  expect(probeJobs()).toEqual({ reason: expect.stringContaining('path') });
  expect(probeJobs()).toEqual({ ok: true });
  expect(probeJobs()).toEqual({ ok: true });
  expect(probe).toHaveBeenCalledTimes(3);
  expect(probeJobs({ ...realJobHelper, call: () => 'no' })).toHaveProperty('reason');
  rmSync(helper);
  probe.mockReturnValueOnce('no');
  expect(probeJobs()).toHaveProperty('reason');
  expect(probe).toHaveBeenCalledTimes(4);
});

function start(job: string | string[], beforeCommit = vi.fn()) {
  expect(probeJobs()).toEqual({ ok: true });
  const keeper = processStub(42);
  const child = processStub(43);
  launch.mockImplementationOnce((_file: string, args: string[]) => {
    writeFileSync(args[2]!, 'ready');
    return keeper;
  }).mockReturnValueOnce(child);
  const { handoff, cancel } = spawnJobProcess(job, 'tool', ['arg'], {}, beforeCommit);
  const [, [, jobs, argv, marker]] = launch.mock.calls.at(-1)!;
  return { keeper, child, handoff, cancel, jobs, argv, marker, beforeCommit };
}

it('creates and admits each nested job separately even on a probe cache hit', async () => {
  for (const name of ['one', 'two']) {
    const { keeper, child, handoff, jobs, argv, marker, beforeCommit } = start(['worker', name]);
    expect(launch).toHaveBeenCalledWith(helper, ['keep-process', name, marker], expect.objectContaining({ detached: true, cwd: tmpdir() }));
    expect(jobs).toBe(`worker,${name}`);
    expect(readFileSync(argv, 'utf8')).toBe('tool\0arg');
    vi.advanceTimersByTime(20);
    expect(beforeCommit).not.toHaveBeenCalled();
    writeFileSync(marker, 'admitted');
    vi.advanceTimersByTime(40);
    expect(beforeCommit).toHaveBeenCalledTimes(1);
    expect(keeper.stdin.end).toHaveBeenCalledExactlyOnceWith('commit\n');
    expect(beforeCommit).toHaveBeenCalledBefore(keeper.stdin.end);
    writeFileSync(marker, 'owned');
    vi.advanceTimersByTime(20);
    expect(await handoff).toBe(true);
    child.emit('exit');
    expect(child.kill).not.toHaveBeenCalled();
    expect(existsSync(marker) || existsSync(argv)).toBe(false);
  }
  expect(realJobHelper.call).toHaveBeenCalledTimes(1);
});

it.each(['cancel', 'record', 'keeper', 'wrapper', 'pipe'])('closes the keeper on admission failure: %s', async failure => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { keeper, child, handoff, cancel, marker, argv } = start('job', vi.fn(() => { throw new Error('record failed'); }));
  if (failure === 'cancel') cancel();
  if (failure === 'record') writeFileSync(marker, 'admitted');
  if (failure === 'keeper') keeper.exitCode = 1;
  if (failure === 'wrapper') child.exitCode = 1;
  if (failure === 'pipe') keeper.stdin.emit('error', new Error('closed'));
  vi.advanceTimersByTime(20);
  expect(await handoff).toBe(false);
  expect(keeper.stdin.end).not.toHaveBeenCalled();
  expect(keeper.stdin.destroy).toHaveBeenCalledTimes(1);
  expect(child.kill).toHaveBeenCalledTimes(failure === 'wrapper' ? 0 : 1);
  expect(existsSync(marker) || existsSync(argv)).toBe(false);
});

it('discards the marker and argv when the wrapper cannot spawn', () => {
  expect(probeJobs()).toEqual({ ok: true });
  const keeper = processStub(42);
  launch.mockImplementationOnce((_file: string, args: string[]) => {
    writeFileSync(args[2]!, 'ready');
    return keeper;
  }).mockImplementationOnce(() => { throw new Error('spawn failed'); });
  expect(() => spawnJobProcess('job', 'tool', [])).toThrow('spawn failed');
  const [, [, , argv, marker]] = launch.mock.calls[1]!;
  expect(keeper.stdin.destroy).toHaveBeenCalledTimes(1);
  expect(existsSync(marker) || existsSync(argv)).toBe(false);
});
