// real-clock: fixed registration timestamps only; no clock-dependent assertions.
import { Home } from '../../home/home.ts';
import { testHome, useTestHome } from '../../home/test-home.testkit.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PreviewServer } from '@open-mercato/cezar-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { processStartToken } from '../../core/process-stat.ts';
import type { SpawnScope } from '../../core/spawn-scope.ts';
import { DevServer, probePort, SHUTDOWN_STOP, sweepPreviewLeftovers, trimLog, type DevServerState } from './dev-server.ts';
import { groupRunning, stopGroup } from '../../detached-process.ts';
import { forgetLegacyRunIds, LEGACY_RUNS_FILE } from '../../legacy-runs.ts';
import { fixtureProcessGuard } from './preview.testkit.ts';
import { shellQuote } from '../../core/shell-env.ts';
import { allowLaunches } from '../../test-launch-guard.testkit.ts';

// This file supervises real dev servers, the fake-dev-server fixture, on purpose (hearsay-tools/squawk#2369).
allowLaunches('dev-server');

vi.mock('../../core/process-stat.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/process-stat.ts')>();
  return { ...actual, processStartToken: vi.fn(actual.processStartToken) };
});

vi.mock('../../detached-process.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../detached-process.ts')>();
  return { ...actual, stopGroup: vi.fn(actual.stopGroup) };
});

const FIXTURE = fileURLToPath(new URL('./__fixtures__/fake-dev-server.mjs', import.meta.url));
// Tags every fixture launch below, so afterEach can fail the test that leaves one running (hearsay-tools/cezarion#1880).
const guard = fixtureProcessGuard();

let root: string;
let supervisors: DevServer[];
let strays: ChildProcess[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cez-devserver-'));
  supervisors = [];
  strays = [];
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(supervisors.map(supervisor => supervisor.stop('release')));
  for (const stray of strays) {
    try { process.kill(-stray.pid!, 'SIGKILL'); } catch { /* not a group leader, or gone */ }
    stray.kill('SIGKILL');
  }
  rmSync(root, { recursive: true, force: true });
  await guard.assertNoneLeft();
});

const readyFiles = new WeakMap<DevServer, string>();
const registrations = new WeakMap<DevServer, PreviewServer>();

function fixturePort(supervisor: DevServer): number {
  return Number(readFileSync(readyFiles.get(supervisor)!, 'utf8'));
}

function fixtureCommand(args: string[]): string {
  return [process.execPath, FIXTURE, ...args, ...guard.args].map(shellQuote).join(' ');
}

function supervise(port: number, fixtureArgs: string[], opts: { probeMs?: number; waitMs?: number } = {}): DevServer {
  const readyFile = join(root, `fixture-${supervisors.length}.port`);
  const server: PreviewServer = { port, command: fixtureCommand(['--port', '0', '--ready-file', readyFile, ...fixtureArgs]), label: 'fake', registeredAt: '2026-10-02T10:00:00.000Z', answeredAtRegistration: false };
  const supervisor = new DevServer({ server, worktreePath: root, dir: join(root, 'preview'), ...opts });
  supervisors.push(supervisor);
  readyFiles.set(supervisor, readyFile);
  registrations.set(supervisor, server);
  // Production previews register a known port. This test adapter supplies the port that
  // the fixture itself bound, before each probe, without widening that production API.
  supervisor.on('attempt', () => {
    if (!existsSync(readyFile) || server.port !== 0) return;
    const bound = fixturePort(supervisor);
    if (!bound) return;
    // DevServer keys its files by the registration port. Move the existing files with
    // the test registration; the child's open log fd continues writing the same inode.
    for (const suffix of ['log', 'pid.json']) {
      renameSync(join(root, 'preview', `0.${suffix}`), join(root, 'preview', `${bound}.${suffix}`));
    }
    server.port = bound;
  });
  return supervisor;
}

function stateChanges(supervisor: DevServer): string[] {
  const seen: string[] = [];
  supervisor.on('state', state => seen.push(state));
  return seen;
}

/** Resolves once the supervisor is in `want` (or `want()` holds): checked now, then at each of its
 *  own 'state' and 'attempt' events. The test timeout ends a hang. */
function reached(supervisor: DevServer, want: DevServerState | (() => boolean)): Promise<void> {
  const holds = typeof want === 'function' ? want : () => supervisor.state === want;
  return new Promise(resolve => {
    if (holds()) return resolve();
    const check = () => {
      if (!holds()) return;
      supervisor.off('state', check).off('attempt', check);
      resolve();
    };
    supervisor.on('state', check).on('attempt', check);
  });
}

function pidRecord(supervisor: DevServer): { path: string; pid: number; startToken: string } {
  const path = join(root, 'preview', `${registrations.get(supervisor)!.port}.pid.json`);
  return { path, ...(JSON.parse(readFileSync(path, 'utf8')) as { pid: number; startToken: string }) };
}

describe('probePort', () => {
  it('is true for a listener on 127.0.0.1 and false for a closed port', async () => {
    // oxlint-disable-next-line cez/probe-release-port -- the test probes the port it released; no other listener gets it
    const listener = createServer().listen(0, '127.0.0.1');
    await new Promise(resolve => listener.once('listening', resolve));
    const { port } = listener.address() as { port: number };
    expect(await probePort(port)).toBe(true);
    await new Promise(resolve => listener.close(resolve));
    expect(await probePort(port)).toBe(false);
  });

  it('counts a listener on ::1 only (Vite resolving localhost to IPv6)', async () => {
    const listener = createServer();
    await new Promise<void>(resolve => listener.listen(0, '::1', resolve));
    const { port } = listener.address() as { port: number };
    expect(await probePort(port)).toBe(true);
    await new Promise(resolve => listener.close(resolve));
  });
});

describe('DevServer', () => {
  it('goes starting -> up when the fixture listens after 300 ms', async () => {
    const port = 0;
    const supervisor = supervise(port, ['--delay', '300'], { probeMs: 50 });
    const seen = stateChanges(supervisor);
    supervisor.start();
    expect(supervisor.state).toBe('starting');
    await reached(supervisor, 'up');
    expect(seen).toEqual(['up']);
    expect(supervisor.attempts).toBeGreaterThan(1);
  });

  it('emits attempt on every probe', async () => {
    const port = 0;
    const supervisor = supervise(port, ['--delay', '60000'], { probeMs: 30 });
    const attempts: number[] = [];
    supervisor.on('attempt', attempt => attempts.push(attempt));
    supervisor.start();
    await reached(supervisor, () => attempts.length >= 3);
    expect(attempts.slice(0, 3)).toEqual([1, 2, 3]);
  });

  it('counts a fixture listening on ::1 only as up', async () => {
    const port = 0;
    const supervisor = supervise(port, ['--host', '::1'], { probeMs: 50 });
    supervisor.start();
    await reached(supervisor, 'up');
  });

  it('goes starting -> stalled after waitMs, and keepWaiting returns to starting with a fresh window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const port = 0;
    const supervisor = supervise(port, ['--delay', '600000'], { probeMs: 2_000, waitMs: 10_000 });
    const seen = stateChanges(supervisor);
    supervisor.start();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(supervisor.state).toBe('starting');
    await vi.advanceTimersByTimeAsync(1);
    expect(supervisor.state).toBe('stalled');

    supervisor.keepWaiting();
    expect(supervisor.state).toBe('starting');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(supervisor.state).toBe('starting');
    await vi.advanceTimersByTimeAsync(1);
    expect(supervisor.state).toBe('stalled');
    expect(seen).toEqual(['stalled', 'starting', 'stalled']);
  });

  it('keepWaiting while starting neither reports a change nor extends the wait window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const supervisor = supervise(0, ['--delay', '600000'], { probeMs: 2_000, waitMs: 10_000 });
    const seen = stateChanges(supervisor);
    supervisor.start();
    await vi.advanceTimersByTimeAsync(5_000);
    supervisor.keepWaiting();
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen).toEqual(['stalled']);
  });

  it('keepWaiting does not revive an exited server', async () => {
    const supervisor = supervise(0, ['--exit-code', '1'], { probeMs: 50 });
    supervisor.start();
    await reached(supervisor, 'exited');
    supervisor.keepWaiting();
    expect(supervisor.state).toBe('exited');
  });

  it('goes to exited with the exit code, and logTail returns the last lines', async () => {
    const port = 0;
    const supervisor = supervise(port, ['--lines', '7', '--exit-code', '1'], { probeMs: 50 });
    supervisor.start();
    await reached(supervisor, 'exited');
    expect(supervisor.exitCode).toBe(1);
    expect(supervisor.logTail()).toEqual(['fake-dev-server line 4', 'fake-dev-server line 5', 'fake-dev-server line 6', 'fake-dev-server line 7']);
    expect(supervisor.logTail(2)).toEqual(['fake-dev-server line 6', 'fake-dev-server line 7']);
  });

  it('reports a failed spawn as exited with the reason in the log', async () => {
    const port = 0;
    const server: PreviewServer = { port, command: 'true', cwd: 'missing', label: 'fake', registeredAt: '2026-10-02T10:00:00.000Z', answeredAtRegistration: false };
    const supervisor = new DevServer({ server, worktreePath: root, dir: join(root, 'preview') });
    supervisors.push(supervisor);
    supervisor.start();
    await reached(supervisor, 'exited');
    expect(supervisor.logTail().join('\n')).toMatch(/ENOENT/);
  });

  it.runIf(process.platform !== 'win32')('runs the command in the execution policy of its task, placed around the wrapper', async () => {
    const server: PreviewServer = { port: 0, command: 'echo "server $BOX"', label: 'fake', registeredAt: '2026-10-02T10:00:00.000Z', answeredAtRegistration: false };
    const around = (label: string, file: string, args: readonly string[]): [string, string[]] => ['/bin/sh', ['-c', `echo ${label}; exec "$0" "$@"`, file, ...args]];
    const wrap = vi.fn<NonNullable<SpawnScope['wrap']>>((file, args) => {
      const [boxed, argv] = around('boxed', file, args);
      return { file: boxed, argv, env: { BOX: 'on' } };
    });
    const scope: SpawnScope = { command: (file, args) => around('placed', file, args), started: () => {}, wrap };
    const supervisor = new DevServer({ server, worktreePath: root, dir: join(root, 'preview'), scope });
    supervisors.push(supervisor);
    supervisor.start();
    await reached(supervisor, 'exited');
    expect(supervisor.logTail()).toEqual(['placed', 'boxed', 'server on']);
    expect(wrap).toHaveBeenCalledWith('/bin/sh', ['-c', server.command], { cwd: root, env: expect.any(Object), purpose: 'preview' });
  });

  it('starts nothing when the execution policy of its task refuses', async () => {
    const command = vi.fn<SpawnScope['command']>((file, args) => [file, [...args]]);
    const server: PreviewServer = { port: 0, command: 'echo leaked', label: 'fake', registeredAt: '2026-10-02T10:00:00.000Z', answeredAtRegistration: false };
    const supervisor = new DevServer({ server, worktreePath: root, dir: join(root, 'preview'), scope: { command, started: () => {}, wrap: () => { throw new Error('refused by policy'); } } });
    supervisors.push(supervisor);
    supervisor.start();
    await reached(supervisor, 'exited');
    expect(supervisor.logTail().join('\n')).toContain('refused by policy');
    expect(supervisor.logTail().join('\n')).not.toContain('leaked');
    expect(command).not.toHaveBeenCalled();
  });

  it('closes stdin: a fixture that reads it gets EOF and exits', async () => {
    const port = 0;
    const supervisor = supervise(port, ['--stdin-eof'], { probeMs: 50 });
    supervisor.start();
    await reached(supervisor, 'exited');
    expect(supervisor.exitCode).toBe(0);
    expect(supervisor.logTail()).toContain('stdin-eof');
  });

  it('runs in its own process group and writes a pid record that stop removes', async () => {
    const port = 0;
    const supervisor = supervise(port, [], { probeMs: 50 });
    supervisor.start();
    await reached(supervisor, 'up');
    const recordPath = join(root, 'preview', `${registrations.get(supervisor)!.port}.pid.json`);
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as { pid: number; pgid: number; startToken?: string };
    expect(record.pgid).toBe(record.pid);
    expect(record.startToken).toBe(processStartToken(record.pid));
    expect(record.pid).not.toBe(process.pid);
    await supervisor.stop('user');
    expect(existsSync(recordPath)).toBe(false);
  });

  it('stop("user") on a command that forks a port-holding child frees the port', async () => {
    const port = 0;
    const supervisor = supervise(port, ['--fork'], { probeMs: 50 });
    const seen = stateChanges(supervisor);
    supervisor.start();
    await reached(supervisor, 'up');
    expect(await probePort(fixturePort(supervisor))).toBe(true);
    await supervisor.stop('user');
    expect(supervisor.state).toBe('stopped');
    expect(seen).toEqual(['up', 'stopped']);
    // stop() resolves once no member of the group runs, and a process closes its sockets before it is a zombie.
    expect(await probePort(fixturePort(supervisor))).toBe(false);
  });

  it('reports stopped only once no member runs, not when the leader exits on SIGTERM', async () => {
    const supervisor = supervise(0, ['--fork', '--ignore-term'], { probeMs: 50 });
    supervisor.start();
    await reached(supervisor, 'up');
    const { pid, startToken } = pidRecord(supervisor);
    let memberRanAtStopped: boolean | undefined;
    supervisor.on('state', state => { if (state === 'stopped') memberRanAtStopped = groupRunning({ pid, start: startToken }); });
    const stopped = await supervisor.stop('user');
    expect(memberRanAtStopped).toBe(false);
    expect(stopped).toBe(true);
    expect(await probePort(fixturePort(supervisor))).toBe(false);
  });

  it('a stop whose group outlives SIGKILL is not "stopped": the record and the log say so, and the next stop tries again', async () => {
    const supervisor = supervise(0, ['--fork'], { probeMs: 50 });
    const seen = stateChanges(supervisor);
    supervisor.start();
    await reached(supervisor, 'up');
    const { path } = pidRecord(supervisor);
    vi.mocked(stopGroup).mockResolvedValueOnce(false);
    expect(await supervisor.stop('user')).toBe(false);
    expect(supervisor.state).toBe('up');
    expect(existsSync(path)).toBe(true);
    expect(supervisor.logTail().join('\n')).toMatch(/still run after SIGKILL/);
    expect(await supervisor.stop('user')).toBe(true);
    expect(seen).toEqual(['up', 'stopped']);
    expect(existsSync(path)).toBe(false);
    expect(await probePort(fixturePort(supervisor))).toBe(false);
  });

  it('runs the command in the curated env: host secrets and session authority stay out (#427)', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_leak');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-leak');
    vi.stubEnv('HSQ_TOOL_TOKEN', 'tool-leak');
    vi.stubEnv('HSQ_ENV_PASSTHROUGH', 'MY_DEV_FLAG');
    vi.stubEnv('MY_DEV_FLAG', 'kept');
    try {
      const port = 0;
      const command = 'echo "gh=${GITHUB_TOKEN:-unset} ant=${ANTHROPIC_API_KEY:-unset} tool=${HSQ_TOOL_TOKEN:-unset} flag=${MY_DEV_FLAG:-unset} path=${PATH:+set}"';
      const server: PreviewServer = { port, command, label: 'fake', registeredAt: '2026-10-02T10:00:00.000Z', answeredAtRegistration: false };
      const supervisor = new DevServer({ server, worktreePath: root, dir: join(root, 'preview') });
      supervisors.push(supervisor);
      supervisor.start();
      await reached(supervisor, 'exited');
      expect(supervisor.logTail()).toEqual(['gh=unset ant=unset tool=unset flag=kept path=set']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['0', '1'])('preview process strips the cockpit home with full-env=%s', async (full) => {
    useTestHome(Home.sandbox(testHome().rootOverride ?? testHome().root));
    vi.stubEnv('HSQ_AGENT_ENV_FULL', full);
    vi.stubEnv('HSQ_ENV_PASSTHROUGH', 'HSQ_HOME');
    try {
      const port = 0;
      const server: PreviewServer = { port, command: 'echo "home=${HSQ_HOME-unset}"', label: 'home test', registeredAt: '2026-11-06T10:00:00Z', answeredAtRegistration: false };
      const supervisor = new DevServer({ server, worktreePath: root, dir: join(root, 'preview') });
      supervisors.push(supervisor);
      supervisor.start();
      await reached(supervisor, 'exited');
      expect(supervisor.logTail()).toEqual(['home=unset']);
    } finally { vi.unstubAllEnvs(); }
  });

  it('a leader that exits on its own takes its SIGTERM-ignoring holder with it, and keeps the pid record until the group is gone', async () => {
    const port = 0;
    const supervisor = supervise(port, ['--fork', '--leader-exits', '--ignore-term'], { probeMs: 50 });
    supervisor.start();
    await reached(supervisor, 'exited');
    const recordPath = join(root, 'preview', `${registrations.get(supervisor)!.port}.pid.json`);
    expect(supervisor.exitCode).toBe(3);
    expect(existsSync(recordPath)).toBe(true);
    await supervisor.stop('user');
    expect(existsSync(recordPath)).toBe(false);
    expect(await probePort(fixturePort(supervisor))).toBe(false);
  });

  it('a shutdown ends the group of a leader that exited on its own without waiting out the longer grace', async () => {
    const supervisor = supervise(0, ['--fork', '--leader-exits', '--ignore-term'], { probeMs: 50 });
    supervisor.start();
    await reached(supervisor, 'exited');
    const { pid, startToken } = pidRecord(supervisor);
    vi.mocked(stopGroup).mockClear();
    expect(await supervisor.stop('shutdown')).toBe(true);
    expect(vi.mocked(stopGroup).mock.calls.map(([leader, times]) => [leader.pid, times])).toEqual([[pid, SHUTDOWN_STOP]]);
    expect(groupRunning({ pid, start: startToken })).toBe(false);
  });

  it('Start again shows only the new run in the log tail', async () => {
    const port = 0;
    const first = supervise(port, ['--lines', '3', '--exit-code', '1'], { probeMs: 50 });
    first.start();
    await reached(first, 'exited');
    const again = supervise(port, ['--exit-code', '2'], { probeMs: 50 });
    again.start();
    await reached(again, 'exited');
    expect(again.logTail()).toEqual([]);
  });

  it('stop is idempotent and safe after the process exited by itself', async () => {
    const port = 0;
    const supervisor = supervise(port, ['--exit-code', '2'], { probeMs: 50 });
    supervisor.start();
    await reached(supervisor, 'exited');
    await supervisor.stop('release');
    await supervisor.stop('release');
    expect(supervisor.state).toBe('exited');
  });
});

describe('trimLog', () => {
  it('keeps the last 1 MiB once the log passes 5 MiB', () => {
    const path = join(root, 'big.log');
    const head = Buffer.alloc(5 * 1024 * 1024 + 10, 'a');
    writeFileSync(path, Buffer.concat([head, Buffer.from('THE-END\n')]));
    trimLog(path);
    const kept = readFileSync(path);
    expect(kept.length).toBe(1024 * 1024);
    expect(kept.toString('utf8').endsWith('THE-END\n')).toBe(true);
  });

  it('leaves a log at or under 5 MiB alone', () => {
    const path = join(root, 'small.log');
    writeFileSync(path, Buffer.alloc(5 * 1024 * 1024, 'a'));
    trimLog(path);
    expect(statSync(path).size).toBe(5 * 1024 * 1024);
  });
});

describe('sweepPreviewLeftovers', () => {
  function strayFixture(): ChildProcess {
    const child = spawn(process.execPath, [FIXTURE, '--port', '0', '--delay', '600000', ...guard.args], { detached: true, stdio: 'ignore' });
    strays.push(child);
    return child;
  }
  const exited = (child: ChildProcess) => new Promise<void>(resolve => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', () => resolve())));

  function writeRecord(dataDir: string, runId: string, port: number, record: unknown): string {
    const dir = join(dataDir, 'preview', runId);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${port}.pid.json`);
    writeFileSync(path, JSON.stringify(record));
    return path;
  }

  it('kills a live recorded group and deletes the record', async () => {
    const child = strayFixture();
    const pid = child.pid!;
    const record = writeRecord(root, 'run-a', 5173, { pid, pgid: pid, startToken: processStartToken(pid) });
    expect(await sweepPreviewLeftovers(root)).toBe(1);
    await exited(child);
    expect(existsSync(record)).toBe(false);
  });

  it('keeps the record of a group that outlived SIGKILL, so the next boot tries again', async () => {
    const child = strayFixture();
    const pid = child.pid!;
    const record = writeRecord(root, 'run-g', 5181, { pid, pgid: pid, startToken: processStartToken(pid) });
    vi.mocked(stopGroup).mockResolvedValueOnce(false);
    expect(await sweepPreviewLeftovers(root)).toBe(1);
    expect(existsSync(record)).toBe(true);
    expect(await sweepPreviewLeftovers(root)).toBe(1);
    await exited(child);
    expect(existsSync(record)).toBe(false);
  });

  it('keeps the record a server started on the port wrote while the sweep stopped the old group', async () => {
    const child = strayFixture();
    const pid = child.pid!;
    const record = writeRecord(root, 'run-k', 5182, { pid, pgid: pid, startToken: processStartToken(pid) });
    vi.mocked(stopGroup).mockImplementationOnce(async (group, options) => {
      const stopped = await vi.mocked(stopGroup).getMockImplementation()!(group, options);
      writeFileSync(record, JSON.stringify({ pid: 1, pgid: 1, startToken: 'successor' }));
      return stopped;
    });
    expect(await sweepPreviewLeftovers(root)).toBe(1);
    await exited(child);
    expect(JSON.parse(readFileSync(record, 'utf8'))).toMatchObject({ startToken: 'successor' });
  });

  it('sweeps the records of a task the project move left in .ai/cezar/ too', async () => {
    const kept = '20000000-0000-4000-8000-000000000002';
    const moved = join(root, '.ai', 'squawk');
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(moved, LEGACY_RUNS_FILE), JSON.stringify({ version: 1, runs: [kept] }));
    forgetLegacyRunIds(moved);
    try {
      const child = strayFixture();
      const pid = child.pid!;
      const record = writeRecord(join(root, '.ai', 'cezar'), kept, 5174, { pid, pgid: pid, startToken: processStartToken(pid) });
      expect(await sweepPreviewLeftovers(moved)).toBe(1);
      await exited(child);
      expect(existsSync(record)).toBe(false);
    } finally { forgetLegacyRunIds(moved); }
  });

  it('never sweeps through a kept task\'s preview directory that is a link to another run\'s', async () => {
    const kept = '20000000-0000-4000-8000-000000000002';
    const moved = join(root, '.ai', 'squawk');
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(moved, LEGACY_RUNS_FILE), JSON.stringify({ version: 1, runs: [kept] }));
    forgetLegacyRunIds(moved);
    try {
      const child = strayFixture();
      const pid = child.pid!;
      // Another run's live record, which a link at the kept task's preview/<id> points at.
      const record = writeRecord(join(root, 'elsewhere'), 'other-run', 5175, { pid, pgid: pid, startToken: processStartToken(pid) });
      mkdirSync(join(root, '.ai', 'cezar', 'preview'), { recursive: true });
      symlinkSync(join(root, 'elsewhere', 'preview', 'other-run'), join(root, '.ai', 'cezar', 'preview', kept));
      expect(await sweepPreviewLeftovers(moved)).toBe(0);
      expect(existsSync(record)).toBe(true);
      expect(child.exitCode).toBeNull();
      // A link at preview/ itself is refused too.
      rmSync(join(root, '.ai', 'cezar', 'preview'), { recursive: true });
      mkdirSync(join(root, 'elsewhere', 'preview', kept), { recursive: true });
      symlinkSync(join(root, 'elsewhere', 'preview'), join(root, '.ai', 'cezar', 'preview'));
      writeRecord(join(root, 'elsewhere'), kept, 5176, { pid, pgid: pid, startToken: processStartToken(pid) });
      expect(await sweepPreviewLeftovers(moved)).toBe(0);
      expect(child.exitCode).toBeNull();
    } finally { forgetLegacyRunIds(moved); }
  });

  it('never kills a group the live host still owns, and keeps its record (#781 review)', async () => {
    const child = strayFixture();
    const pid = child.pid!;
    const record = writeRecord(root, 'run-live', 5179, { pid, pgid: pid, startToken: processStartToken(pid) });
    const keep = vi.fn((runId: string, port: number | 'browser') => runId === 'run-live' && port === 5179);
    expect(await sweepPreviewLeftovers(root, { keep })).toBe(0);
    expect(keep).toHaveBeenCalledWith('run-live', 5179);
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(existsSync(record)).toBe(true);
  });

  it('skips a record whose startToken differs (a reused pid) but still deletes it', async () => {
    const child = strayFixture();
    const pid = child.pid!;
    const record = writeRecord(root, 'run-b', 5174, { pid, pgid: pid, startToken: 'some-other-incarnation' });
    expect(await sweepPreviewLeftovers(root)).toBe(0);
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(existsSync(record)).toBe(false);
  });

  it('skips a live pid whose record has no startToken, but deletes the record', async () => {
    const child = strayFixture();
    const pid = child.pid!;
    const record = writeRecord(root, 'run-d', 5177, { pid, pgid: pid });
    expect(await sweepPreviewLeftovers(root)).toBe(0);
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(existsSync(record)).toBe(false);
  });

  it('skips a live pid whose current start token cannot be read, but deletes the record', async () => {
    const child = strayFixture();
    const pid = child.pid!;
    const record = writeRecord(root, 'run-e', 5178, { pid, pgid: pid, startToken: processStartToken(pid) });
    vi.mocked(processStartToken).mockReturnValue(undefined);
    try {
      expect(await sweepPreviewLeftovers(root)).toBe(0);
    } finally {
      vi.mocked(processStartToken).mockRestore();
    }
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(existsSync(record)).toBe(false);
  });

  it('skips a record whose pgid is not its verified pid, but deletes it', async () => {
    const child = strayFixture();
    const pid = child.pid!;
    const other = strayFixture();
    const record = writeRecord(root, 'run-f', 5180, { pid, pgid: other.pid!, startToken: processStartToken(pid) });
    expect(await sweepPreviewLeftovers(root)).toBe(0);
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(() => process.kill(other.pid!, 0)).not.toThrow();
    expect(existsSync(record)).toBe(false);
  });

  it('deletes the record of a dead process and a malformed record, killing nothing', async () => {
    const dead = writeRecord(root, 'run-c', 5175, { pid: 2_147_483_000, pgid: 2_147_483_000, startToken: 'x' });
    const malformed = writeRecord(root, 'run-c', 5176, 'not an object');
    expect(await sweepPreviewLeftovers(root)).toBe(0);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(malformed)).toBe(false);
  });

  describe("a task's Chromium (chromium.pid.json)", () => {
    // Chromium is not detached: it shares Squawk's process group, so only its pid may be signalled.
    function strayBrowser(): ChildProcess {
      const child = spawn(process.execPath, [FIXTURE, '--port', '0', '--delay', '600000', ...guard.args], { stdio: 'ignore' });
      strays.push(child);
      return child;
    }
    function writeBrowserRecord(runId: string, record: unknown): string {
      const dir = join(root, 'preview', runId);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'chromium.pid.json');
      writeFileSync(path, JSON.stringify(record));
      return path;
    }

    it('kills the recorded pid, never its group, and deletes the record', async () => {
      const child = strayBrowser();
      const pid = child.pid!;
      const record = writeBrowserRecord('run-h', { pid, startToken: processStartToken(pid) });
      expect(await sweepPreviewLeftovers(root)).toBe(1);
      await exited(child);
      expect(existsSync(record)).toBe(false);
    });

    it('spares a browser the live host owns, and keeps its record', async () => {
      const child = strayBrowser();
      const pid = child.pid!;
      const record = writeBrowserRecord('run-i', { pid, startToken: processStartToken(pid) });
      const keep = vi.fn((runId: string, what: number | 'browser') => runId === 'run-i' && what === 'browser');
      expect(await sweepPreviewLeftovers(root, { keep })).toBe(0);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(existsSync(record)).toBe(true);
    });

    it('skips a reused pid (another start token) but deletes the record', async () => {
      const child = strayBrowser();
      const pid = child.pid!;
      const record = writeBrowserRecord('run-j', { pid, startToken: 'another-incarnation' });
      expect(await sweepPreviewLeftovers(root)).toBe(0);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(existsSync(record)).toBe(false);
    });
  });

  it('returns 0 when there is no preview directory', async () => {
    expect(await sweepPreviewLeftovers(join(root, 'absent'))).toBe(0);
  });
});
