import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PreviewServer } from '@open-mercato/cezar-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnOwnedGroupMock, stopGroupMock } = vi.hoisted(() => ({ spawnOwnedGroupMock: vi.fn(), stopGroupMock: vi.fn() }));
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
  rmSync(root, { recursive: true, force: true });
});

describe('DevServer on Windows', () => {
  it('uses the retained Job Object after the wrapper leader exits, not taskkill on its PID', async () => {
    const leader = fakeLeader(4242);
    const job = 'Local\\squawk-process-12345678-1234-1234-1234-123456789abc';
    spawnOwnedGroupMock.mockReturnValue({ child: leader, leader: { pid: leader.pid, job, jobKeeper: fakeLeader(4243) } });
    const { DevServer } = await import('./dev-server.ts');
    const supervisor = new DevServer({ server, worktreePath: root, dir: join(root, 'preview'), probeMs: 60_000 });
    supervisor.start();
    leader.exitCode = 3;
    leader.emit('exit', 3, null);
    expect(supervisor.state).toBe('exited');
    await supervisor.stop('release');
    expect(stopGroupMock).toHaveBeenCalledWith(expect.objectContaining({ pid: 4242, job }), expect.anything());
  });
});
