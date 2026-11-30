import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Home } from '../../home/home.ts';
import {
  detectStartMethod,
  spawnHostServerProcess,
  type StartMethodCommandResult,
} from './start-methods.ts';

function fakeRunner(
  handler: (file: string, args: readonly string[]) => StartMethodCommandResult,
) {
  return vi.fn(async (file: string, args: readonly string[]) => handler(file, args));
}

describe('remote host-server start methods (hearsay-tools/squawk#4539)', () => {
  let root: string;
  let home: Home;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hsq-start-methods-'));
    home = Home.sandbox(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('selects systemd-user when user systemd is reachable and linger is already enabled', async () => {
    const runCommand = fakeRunner((file, args) => {
      if (file === 'systemctl' && args[0] === '--user') return { code: 0, stdout: 'PATH=/usr/bin\n', stderr: '' };
      if (file === 'loginctl' && args[0] === 'show-user') return { code: 0, stdout: 'Linger=yes\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'unexpected' };
    });

    const result = await detectStartMethod({ platform: 'linux', username: 'alice', runCommand });
    expect(result).toEqual({ ok: true, method: 'systemd-user' });
    expect(runCommand).not.toHaveBeenCalledWith('loginctl', ['enable-linger', 'alice']);
  });

  it('tries loginctl enable-linger for the own user when linger is initially off', async () => {
    let lingerEnabled = false;
    const runCommand = fakeRunner((file, args) => {
      if (file === 'systemctl' && args[0] === '--user') return { code: 0, stdout: '', stderr: '' };
      if (file === 'loginctl' && args[0] === 'show-user') {
        return { code: 0, stdout: lingerEnabled ? 'Linger=yes\n' : 'Linger=no\n', stderr: '' };
      }
      if (file === 'loginctl' && args[0] === 'enable-linger') {
        lingerEnabled = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    });

    const result = await detectStartMethod({ platform: 'linux', username: 'alice', runCommand });
    expect(result).toEqual({ ok: true, method: 'systemd-user' });
    expect(runCommand).toHaveBeenCalledWith('loginctl', ['enable-linger', 'alice']);
  });

  it('falls back to detached when linger is refused and busctl confirms KillUserProcesses=no', async () => {
    const runCommand = fakeRunner((file, args) => {
      if (file === 'systemctl') return { code: 0, stdout: '', stderr: '' };
      if (file === 'loginctl' && args[0] === 'show-user') return { code: 0, stdout: 'Linger=no\n', stderr: '' };
      if (file === 'loginctl' && args[0] === 'enable-linger') return { code: 1, stdout: '', stderr: 'Access denied' };
      if (file === 'busctl') return { code: 0, stdout: 'b false\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    });

    const result = await detectStartMethod({ platform: 'linux', username: 'alice', runCommand });
    expect(result).toEqual({ ok: true, method: 'detached' });
  });

  it('falls back to detached when busctl fails and loginctl show-session reports KillUserProcesses=no', async () => {
    const runCommand = fakeRunner((file, args) => {
      if (file === 'systemctl') return { code: 1, stdout: '', stderr: 'Failed to connect to bus' };
      if (file === 'busctl') return { code: 127, stdout: '', stderr: 'not found' };
      if (file === 'loginctl' && args[0] === 'show-session') {
        return { code: 0, stdout: 'KillUserProcesses=no\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    });

    const result = await detectStartMethod({ platform: 'linux', username: 'alice', runCommand });
    expect(result).toEqual({ ok: true, method: 'detached' });
  });

  it('returns cannot-persist with the operator command when KillUserProcesses=yes and linger is refused', async () => {
    const runCommand = fakeRunner((file, args) => {
      if (file === 'systemctl') return { code: 0, stdout: '', stderr: '' };
      if (file === 'loginctl' && args[0] === 'show-user') return { code: 0, stdout: 'Linger=no\n', stderr: '' };
      if (file === 'loginctl' && args[0] === 'enable-linger') return { code: 1, stdout: '', stderr: 'Interactive authentication required' };
      if (file === 'busctl') return { code: 0, stdout: 'b true\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    });

    const result = await detectStartMethod({ platform: 'linux', username: 'alice', runCommand });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.method).toBe('cannot-persist');
      expect(result.operatorCommand).toBe('loginctl enable-linger alice');
    }
  });

  it('fails closed with cannot-persist when systemd/logind exists but KillUserProcesses cannot be read', async () => {
    const runCommand = fakeRunner(() => ({ code: 1, stdout: '', stderr: 'bus unavailable' }));
    const result = await detectStartMethod({
      platform: 'linux',
      username: 'bob',
      runCommand,
      pathExists: (path) => path === '/run/systemd/system',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.method).toBe('cannot-persist');
      expect(result.operatorCommand).toBe('loginctl enable-linger bob');
    }
  });

  it('selects detached on Linux without systemd/logind and on macOS', async () => {
    const noLogind = await detectStartMethod({
      platform: 'linux',
      username: 'container',
      runCommand: fakeRunner(() => ({ code: null, stdout: '', stderr: 'ENOENT' })),
      pathExists: () => false,
    });
    expect(noLogind).toEqual({ ok: true, method: 'detached' });

    const runMac = fakeRunner(() => ({ code: 1, stdout: '', stderr: 'should not run' }));
    const mac = await detectStartMethod({ platform: 'darwin', runCommand: runMac });
    expect(mac).toEqual({ ok: true, method: 'detached' });
    expect(runMac).not.toHaveBeenCalled();
  });

  it('spawns hosted hsq serve via systemd-run --user with forwarded home env and --start-claim', async () => {
    const runCommand = fakeRunner(() => ({ code: 0, stdout: '', stderr: '' }));
    const spawned = await spawnHostServerProcess(
      {
        method: 'systemd-user',
        home,
        starterInstallId: 'main-home-1',
        entryArgv: ['/usr/bin/node', '/opt/hsq/dist/hsq.js'],
        env: { PATH: '/usr/bin', HSQ_HOME: root, CEZ_HOME: root },
      },
      { runCommand },
    );
    expect(spawned.method).toBe('systemd-user');
    expect(spawned.unitName).toMatch(/^hsq-host-server-/);
    expect(runCommand).toHaveBeenCalledWith(
      'systemd-run',
      expect.arrayContaining([
        '--user',
        '--collect',
        '--no-block',
        '--setenv=HSQ_REMOTE=1',
        `--setenv=HSQ_HOME=${root}`,
        `--setenv=CEZ_HOME=${root}`,
        '--',
        '/usr/bin/node',
        '/opt/hsq/dist/hsq.js',
        'serve',
        '--no-project',
        '--no-open',
        '--port',
        '0',
        '--bind-host',
        '127.0.0.1',
        '--start-claim',
        'main-home-1',
      ]),
      expect.any(Number),
    );
  });

  it('spawns hosted hsq serve via detached-process helper with stdio ignore and unref', async () => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() }) as unknown as ChildProcess;
    const spawnDetachedProcess = vi.fn(() => {
      queueMicrotask(() => child.emit('spawn'));
      return child;
    });

    const spawned = await spawnHostServerProcess(
      {
        method: 'detached',
        home,
        starterInstallId: 'main-home-1',
        entryArgv: ['/usr/bin/node', '/opt/hsq/dist/hsq.js'],
        env: { PATH: '/usr/bin', HSQ_HOME: root },
      },
      { spawnDetachedProcess },
    );

    expect(spawned.method).toBe('detached');
    expect(spawnDetachedProcess).toHaveBeenCalledWith(
      '/usr/bin/node',
      [
        '/opt/hsq/dist/hsq.js',
        'serve',
        '--no-project',
        '--no-open',
        '--port',
        '0',
        '--bind-host',
        '127.0.0.1',
        '--start-claim',
        'main-home-1',
      ],
      expect.objectContaining({
        cwd: home.state,
        stdio: 'ignore',
        env: expect.objectContaining({ HSQ_REMOTE: '1', HSQ_HOME: root }),
      }),
    );
    expect(child.unref).toHaveBeenCalledOnce();
  });
});
