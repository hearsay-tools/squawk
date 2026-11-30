import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Home } from '../../home/home.ts';
import { detectStartMethod, spawnHostServerProcess, type StartMethodCommandResult } from './start-methods.ts';

const fakeRunner = (handler: (file: string, args: readonly string[]) => StartMethodCommandResult) =>
  vi.fn(async (file: string, args: readonly string[]) => handler(file, args));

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

  it('selects systemd-user when linger is on or when enable-linger succeeds for the own user', async () => {
    const alreadyOn = fakeRunner((file, args) =>
      file === 'systemctl' && args[0] === '--user' ? { code: 0, stdout: 'PATH=/usr/bin\n', stderr: '' }
        : file === 'loginctl' && args[0] === 'show-user' ? { code: 0, stdout: 'Linger=yes\n', stderr: '' }
          : { code: 1, stdout: '', stderr: 'unexpected' },
    );
    expect(await detectStartMethod({ platform: 'linux', username: 'alice', runCommand: alreadyOn })).toEqual({ ok: true, method: 'systemd-user' });
    expect(alreadyOn).not.toHaveBeenCalledWith('loginctl', ['enable-linger', 'alice']);

    let lingerEnabled = false;
    const enableSucceeds = fakeRunner((file, args) => {
      if (file === 'systemctl') return { code: 0, stdout: '', stderr: '' };
      if (file === 'loginctl' && args[0] === 'show-user') return { code: 0, stdout: lingerEnabled ? 'Linger=yes\n' : 'Linger=no\n', stderr: '' };
      if (file === 'loginctl' && args[0] === 'enable-linger') { lingerEnabled = true; return { code: 0, stdout: '', stderr: '' }; }
      return { code: 1, stdout: '', stderr: '' };
    });
    expect(await detectStartMethod({ platform: 'linux', username: 'alice', runCommand: enableSucceeds })).toEqual({ ok: true, method: 'systemd-user' });
    expect(enableSucceeds).toHaveBeenCalledWith('loginctl', ['enable-linger', 'alice']);
  });

  it('falls back to detached only when KillUserProcesses=no or logind is absent, and fails closed otherwise', async () => {
    // 1. Linger refused, busctl says KillUserProcesses=no -> detached.
    const busctlNo = fakeRunner((file, args) =>
      file === 'systemctl' ? { code: 0, stdout: '', stderr: '' }
        : file === 'loginctl' && args[0] === 'show-user' ? { code: 0, stdout: 'Linger=no\n', stderr: '' }
          : file === 'busctl' ? { code: 0, stdout: 'b false\n', stderr: '' }
            : { code: 1, stdout: '', stderr: 'denied' },
    );
    expect(await detectStartMethod({ platform: 'linux', username: 'alice', runCommand: busctlNo })).toEqual({ ok: true, method: 'detached' });

    // 2. busctl missing, loginctl show-session says KillUserProcesses=no -> detached.
    const sessionNo = fakeRunner((file, args) =>
      file === 'loginctl' && args[0] === 'show-session' ? { code: 0, stdout: 'KillUserProcesses=no\n', stderr: '' } : { code: 1, stdout: '', stderr: '' },
    );
    expect(await detectStartMethod({ platform: 'linux', username: 'alice', runCommand: sessionNo })).toEqual({ ok: true, method: 'detached' });

    // 3. KillUserProcesses=yes and linger refused -> cannot-persist with operator command.
    const killYes = fakeRunner((file, args) =>
      file === 'systemctl' ? { code: 0, stdout: '', stderr: '' }
        : file === 'loginctl' && args[0] === 'show-user' ? { code: 0, stdout: 'Linger=no\n', stderr: '' }
          : file === 'busctl' ? { code: 0, stdout: 'b true\n', stderr: '' }
            : { code: 1, stdout: '', stderr: 'denied' },
    );
    expect(await detectStartMethod({ platform: 'linux', username: 'alice', runCommand: killYes })).toMatchObject({
      ok: false,
      method: 'cannot-persist',
      operatorCommand: 'loginctl enable-linger alice',
    });

    // 4. systemd/logind present but unreadable -> fails closed as cannot-persist.
    expect(await detectStartMethod({
      platform: 'linux',
      username: 'bob',
      runCommand: fakeRunner(() => ({ code: 1, stdout: '', stderr: 'bus unavailable' })),
      pathExists: (path) => path === '/run/systemd/system',
    })).toMatchObject({ ok: false, method: 'cannot-persist', operatorCommand: 'loginctl enable-linger bob' });

    // 5. Linux without logind and macOS -> detached without probing systemd.
    expect(await detectStartMethod({
      platform: 'linux',
      username: 'container',
      runCommand: fakeRunner(() => ({ code: null, stdout: '', stderr: 'ENOENT' })),
      pathExists: () => false,
    })).toEqual({ ok: true, method: 'detached' });
    const runMac = fakeRunner(() => ({ code: 1, stdout: '', stderr: 'unexpected' }));
    expect(await detectStartMethod({ platform: 'darwin', runCommand: runMac })).toEqual({ ok: true, method: 'detached' });
    expect(runMac).not.toHaveBeenCalled();
  });

  it('spawns hosted hsq serve via systemd-run --user or detached-process with the same fixed env and no session credentials', async () => {
    const runCommand = fakeRunner(() => ({ code: 0, stdout: '', stderr: '' }));
    const localeAndUser = ['USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'] as const;
    const sessionEnv = {
      PATH: '/usr/bin', HOME: root, USER: 'alice', LOGNAME: 'alice', SHELL: '/bin/zsh', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', LC_CTYPE: 'UTF-8', TZ: 'UTC',
      HSQ_HOME: root, CEZ_HOME: root, GITHUB_TOKEN: 'gho_session', ANTHROPIC_API_KEY: 'sk-ant', SSH_AUTH_SOCK: '/tmp/ssh.sock',
    };
    const sysSpawned = await spawnHostServerProcess(
      { method: 'systemd-user', home, starterInstallId: 'main-1', entryArgv: ['/opt/$USER/node', '/opt/${USER}/hsq/dist/hsq.js'], env: sessionEnv },
      { runCommand },
    );
    expect(sysSpawned.method).toBe('systemd-user');
    expect(sysSpawned.unitName).toMatch(/^hsq-host-server-/);
    const sysArgs = runCommand.mock.calls[0]?.[1] as string[];
    expect(sysArgs).toEqual(expect.arrayContaining(['--user', '--collect', '--no-block', '--setenv=HSQ_REMOTE=1', `--setenv=HSQ_HOME=${root}`, `--setenv=CEZ_HOME=${root}`, '--', '/opt/$USER/node', '/opt/$${USER}/hsq/dist/hsq.js', 'serve', '--no-project', '--no-open', '--port', '0', '--bind-host', '127.0.0.1', '--start-claim', 'main-1']));
    const sysEnvNames = sysArgs.filter((a) => a.startsWith('--setenv=')).map((a) => a.slice('--setenv='.length).split('=')[0]!).sort();

    const child = Object.assign(new EventEmitter(), { unref: vi.fn() }) as unknown as ChildProcess;
    const spawnDetachedProcess = vi.fn(() => { queueMicrotask(() => child.emit('spawn')); return child; });
    const detSpawned = await spawnHostServerProcess(
      { method: 'detached', home, starterInstallId: 'main-1', entryArgv: ['/opt/$USER/node', '/opt/${USER}/hsq/dist/hsq.js'], env: sessionEnv },
      { spawnDetachedProcess },
    );
    expect(detSpawned.method).toBe('detached');
    const detEnv = ((spawnDetachedProcess.mock.calls[0] as unknown[])[2] as { env: Record<string, string> }).env;
    expect(Object.keys(detEnv).sort()).toEqual(sysEnvNames);
    for (const kept of localeAndUser) { expect(sysArgs).toContain(`--setenv=${kept}=${sessionEnv[kept]}`); expect(detEnv[kept]).toBe(sessionEnv[kept]); }
    for (const forbidden of ['GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK']) { expect(sysEnvNames).not.toContain(forbidden); expect(detEnv[forbidden]).toBeUndefined(); }
    expect(child.unref).toHaveBeenCalledOnce();
  });
});
