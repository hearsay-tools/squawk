import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_CGROUP_PREFIX, setSessionContainment } from './session-containment.ts';
import { spawnSessionLeader } from './session-process.ts';
import { bindStartEvidence, type SpawnScope } from './spawn-scope.ts';

const NODE = process.execPath;
/** Prints its label and BOX, then becomes the command it wraps. */
const shellBox = (label: string, file: string, args: readonly string[]): [string, string[]] =>
  ['/bin/sh', ['-c', `echo "${label} \${BOX:-none}"; exec "$0" "$@"`, file, ...args]];

function outcome(child: ChildProcessWithoutNullStreams): Promise<{ stdout: string; code: number | null; error?: NodeJS.ErrnoException }> {
  return new Promise(resolve => {
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.once('error', (error: NodeJS.ErrnoException) => resolve({ stdout, code: null, error }));
    child.once('close', code => resolve({ stdout, code }));
  });
}

describe.runIf(process.platform !== 'win32')('spawnSessionLeader under an execution policy', () => {
  let cwd: string;
  let wrap: ReturnType<typeof vi.fn<NonNullable<SpawnScope['wrap']>>>;
  let started: ReturnType<typeof vi.fn<SpawnScope['started']>>;
  let scope: SpawnScope;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'hsq-policy-spawn-'));
    setSessionContainment({ backend: 'none' });
    wrap = vi.fn((file: string, args: readonly string[]) => {
      const [boxed, argv] = shellBox('boxed', file, args);
      return { file: boxed, argv, env: { BOX: 'on' } };
    });
    started = vi.fn();
    scope = { command: (file, args) => shellBox('placed', file, args), started, wrap };
  });
  afterEach(() => {
    setSessionContainment(undefined);
    rmSync(cwd, { recursive: true, force: true });
  });

  it('wraps the agent command first and places the wrapper, with the merged env', async () => {
    const env = { PATH: process.env.PATH, OWN: '1' };
    const child = spawnSessionLeader(NODE, ['-e', 'console.log("agent", process.env.OWN, process.env.BOX)'], { cwd, env, scope });
    expect(await outcome(child)).toEqual({ stdout: 'placed on\nboxed on\nagent 1 on\n', code: 0 });
    expect(wrap).toHaveBeenCalledWith(NODE, expect.any(Array), { cwd, env, purpose: 'agent-session' });
    expect(started).toHaveBeenCalledWith(child.pid);
    expect(env).toEqual({ PATH: process.env.PATH, OWN: '1' });
  });

  it('balances evidence for a session, MCP and a missing executable on one scope', async () => {
    const completions: (number | undefined)[] = [];
    const starting = vi.fn(() => (pid?: number) => { completions.push(pid); });
    bindStartEvidence(scope, { starting });
    const missing = outcome(spawnSessionLeader('hsq-no-such-cli', [], { cwd, env: process.env, scope }));
    const agent = spawnSessionLeader(NODE, ['-e', ''], { cwd, env: process.env, scope });
    const mcp = spawnSessionLeader(NODE, ['-e', ''], { cwd, env: process.env, scope, purpose: 'agent-mcp' });
    await Promise.all([missing, outcome(agent), outcome(mcp)]);
    expect(starting).toHaveBeenCalledTimes(3);
    expect(completions).toEqual([agent.pid, mcp.pid, undefined]);
    expect(started).toHaveBeenCalledTimes(2);
  });

  it('gives the provider the purpose of the spawn', async () => {
    await outcome(spawnSessionLeader(NODE, ['-e', ''], { cwd, env: process.env, scope, purpose: 'agent-mcp' }));
    expect(wrap.mock.calls[0]![2].purpose).toBe('agent-mcp');
  });

  it.runIf(process.platform === 'linux')('keeps the session cgroup outside the wrapper', async () => {
    // A plain folder stands in for a delegated cgroup: the placing shell writes `cgroup.procs` in it.
    const worker = join(cwd, 'worker');
    mkdirSync(worker);
    setSessionContainment({ backend: 'cgroup', base: cwd });
    const command = vi.fn(scope.command);
    const child = spawnSessionLeader(NODE, ['-e', 'console.log("agent")'], { cwd, env: process.env, scope: { ...scope, command, cgroupDir: () => worker } });
    expect(await outcome(child)).toEqual({ stdout: 'boxed on\nagent\n', code: 0 });
    expect(command).not.toHaveBeenCalled();
    expect(wrap.mock.calls[0]!.slice(0, 1)).toEqual([NODE]);
    const session = readdirSync(worker).find(name => name.startsWith(SESSION_CGROUP_PREFIX));
    expect(readFileSync(join(worker, session!, 'cgroup.procs'), 'utf8')).toBe('0\n');
  });

  it('reports a missing CLI as ENOENT, not as an exit code of the wrapper', async () => {
    const result = await outcome(spawnSessionLeader('hsq-no-such-cli', [], { cwd, env: process.env, scope }));
    expect(result.error?.code).toBe('ENOENT');
    expect(result.stdout).toBe('');
    expect(started).not.toHaveBeenCalled();
    expect(existsSync(cwd)).toBe(true);
  });

  it('starts nothing when the policy refuses, also for a missing CLI', () => {
    const command = vi.fn(scope.command);
    const refusing = { ...scope, command, wrap: () => { throw new Error('refused by policy'); } };
    for (const bin of [NODE, 'hsq-no-such-cli']) {
      expect(() => spawnSessionLeader(bin, [], { cwd, env: process.env, scope: refusing })).toThrow('refused by policy');
    }
    expect(command).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
  });

  it('refuses a wrapper that is no executable file', () => {
    wrap.mockImplementation((file, args) => ({ file: join(cwd, 'no-box'), argv: [file, ...args] }));
    expect(() => spawnSessionLeader(NODE, [], { cwd, env: process.env, scope }))
      .toThrow(`The command of the task's execution policy cannot run: ${join(cwd, 'no-box')} is not an executable file.`);
    expect(started).not.toHaveBeenCalled();
  });
});
