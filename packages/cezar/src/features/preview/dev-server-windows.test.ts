import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PreviewServer } from '@open-mercato/cezar-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnOwnedGroupMock, stopGroupMock } = vi.hoisted(() => ({ spawnOwnedGroupMock: vi.fn(), stopGroupMock: vi.fn() }));
// Keep the pre-fix path inert as well: the regression proof must never start a real
// command or signal a process that happens to have the fake leader's PID.
const taskkill = vi.hoisted(() => vi.fn(() => ({ status: 0, stdout: '', stderr: '' })));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: () => spawnOwnedGroupMock().child, spawnSync: taskkill,
}));
vi.mock('../../detached-process.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../detached-process.ts')>();
  return { ...actual, spawnOwnedGroup: (...args: unknown[]) => spawnOwnedGroupMock(...args), stopGroup: (...args: unknown[]) => stopGroupMock(...args) };
});

const server: PreviewServer = { port: 1, command: 'npm run dev', label: 'fake', registeredAt: '2026-10-26T10:00:00.000Z', answeredAtRegistration: false };
const hostPlatform = process.platform;
function fakeLeader(pid: number): EventEmitter & { pid: number; exitCode: number | null; signalCode: null } {
  return Object.assign(new EventEmitter(), { pid, exitCode: null as number | null, signalCode: null });
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cez-devserver-win-'));
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  stopGroupMock.mockResolvedValue(true);
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: hostPlatform, configurable: true });
  spawnOwnedGroupMock.mockReset();
  stopGroupMock.mockReset();
  taskkill.mockClear();
  rmSync(root, { recursive: true, force: true });
});

describe('DevServer on Windows', () => {
  it('reports a nested job refusal to the host without leaving a starting preview', async () => {
    const { DevServer } = await import('./dev-server.ts');
    const scope = { jobName: () => 'worker', command: vi.fn(), started: vi.fn() };
    const supervisor = new DevServer({ server, worktreePath: root, dir: root, scope });
    const state = vi.fn();
    supervisor.on('state', state);
    spawnOwnedGroupMock.mockImplementationOnce(() => { throw new Error('nested job denied'); });
    supervisor.start();
    expect(state).toHaveBeenCalledExactlyOnceWith('exited');
    expect(supervisor.state).toBe('exited');
    expect(supervisor.logTail()).toEqual(['Squawk could not start the command: nested job denied']);
    expect(existsSync(join(root, '1.pid.json'))).toBe(false);
    expect(await supervisor.stop('release')).toBe(true);
    expect(stopGroupMock).not.toHaveBeenCalled();
  });

  it('uses the retained Job Object after the wrapper leader exits, not taskkill on its PID', async () => {
    const leader = fakeLeader(4242);
    const job = '12345678-1234-4234-8234-123456789abc';
    spawnOwnedGroupMock.mockReturnValue({ child: leader, leader: { pid: leader.pid, job, jobKeeper: fakeLeader(4243) } });
    const { DevServer } = await import('./dev-server.ts');
    const supervisor = new DevServer({ server, worktreePath: root, dir: join(root, 'preview'), probeMs: 60_000 });
    supervisor.start();
    leader.exitCode = 3;
    leader.emit('exit', 3, null);
    expect(supervisor.state).toBe('exited');
    expect(taskkill).not.toHaveBeenCalledWith('taskkill', expect.anything(), expect.anything());
    await supervisor.stop('release');
    expect(stopGroupMock).toHaveBeenCalledWith(expect.objectContaining({ pid: 4242, job }), expect.anything());
  });

  it('publishes the sweep record only after assignment and before keeper commit', async () => {
    const { DevServer } = await import('./dev-server.ts');
    const child = fakeLeader(4242);
    const job = '12345678-1234-4234-8234-123456789abc';
    const leader = { pid: child.pid, job, handoff: Promise.resolve(true) };
    spawnOwnedGroupMock.mockReturnValue({ child, leader });
    const supervisor = new DevServer({ server, worktreePath: root, dir: root });
    const path = join(root, '1.pid.json');
    supervisor.start();
    try {
      expect(existsSync(path)).toBe(false);
      spawnOwnedGroupMock.mock.calls[0]![2].beforeJobCommit(leader);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ pid: child.pid, job });
    } finally {
      child.emit('exit', 0);
      await supervisor.stop('release');
    }
    expect(existsSync(path)).toBe(false);
  });

  it.each(['exit', 'sweep'])('keeps a successor with the same PID during %s cleanup', async kind => {
    const { DevServer, sweepPreviewLeftovers } = await import('./dev-server.ts');
    const dir = join(root, 'preview', 'run');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, '1.pid.json');
    const child = fakeLeader(4242);
    const job = '12345678-1234-4234-8234-123456789abc';
    const successor = JSON.stringify({ pid: child.pid, pgid: child.pid, job: '22345678-1234-4234-8234-123456789abc' });
    stopGroupMock.mockImplementationOnce(async () => { writeFileSync(path, successor); return true; });
    if (kind === 'exit') {
      spawnOwnedGroupMock.mockReturnValue({ child, leader: { pid: child.pid, job } });
      const scope = { jobName: () => 'worker', command: vi.fn(), started: vi.fn() };
      const supervisor = new DevServer({ server, worktreePath: root, dir, scope });
      supervisor.start();
      expect(spawnOwnedGroupMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ parentJobs: ['worker'] }));
      child.emit('exit', 0);
      await supervisor.stop('release');
    } else {
      writeFileSync(path, JSON.stringify({ pid: child.pid, pgid: child.pid, job }));
      await sweepPreviewLeftovers(root);
    }
    expect(stopGroupMock).toHaveBeenCalledWith(expect.objectContaining({ job }), expect.anything());
    expect(readFileSync(path, 'utf8')).toBe(successor);
  });
});
