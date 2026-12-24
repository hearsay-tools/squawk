import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { launchChromium } from './chromium.ts';

// The Windows path runs on any host: `spawn` and `spawnSync` are fakes file-wide, so no command
// starts and no process is signalled.
const { spawnMock, spawnSyncMock } = vi.hoisted(() => ({ spawnMock: vi.fn(), spawnSyncMock: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => spawnMock(...args),
    spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
  };
});

const hostPlatform = process.platform;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cez-chromium-win-'));
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: hostPlatform, configurable: true });
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('a shutdown during a launch on Windows ends the process tree while its leader still names it', async () => {
  const streams = [null, null, new PassThrough(), new PassThrough(), new PassThrough()];
  const proc = Object.assign(new EventEmitter(), {
    pid: 4242, exitCode: null as number | null, signalCode: null, stderr: streams[2], stdio: streams,
    kill: vi.fn(() => end()),
  });
  const end = () => {
    if (proc.exitCode !== null) return false;
    proc.exitCode = 1;
    proc.emit('exit', 1, null);
    proc.emit('close', 1, null);
    return true;
  };
  vi.spyOn(process, 'kill').mockImplementation(() => {
    if (proc.exitCode !== null) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  let leaderRan: boolean | undefined;
  spawnSyncMock.mockImplementation(() => { leaderRan = proc.exitCode === null; end(); return { status: 0, stdout: '', stderr: '' }; });
  spawnMock.mockReturnValue(proc);
  const shutdown = new AbortController();
  const launch = launchChromium('chrome.exe', join(root, 'profile'), {}, { shutdown: shutdown.signal });
  shutdown.abort();
  await expect(launch).rejects.toMatchObject({ message: 'Squawk is shutting down' });
  expect(spawnSyncMock).toHaveBeenCalledWith('taskkill', ['/pid', '4242', '/t', '/f'], { windowsHide: true, timeout: 5_000 });
  expect(leaderRan).toBe(true);
});
