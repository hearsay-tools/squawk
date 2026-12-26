import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_KILL_GRACE_MS, CHECK_TERMINATION_CONFIRM_MS, runGroupedCommand } from './grouped-command.ts';
import { bindStartEvidence, type SpawnScope } from '../core/spawn-scope.ts';
import { requirePid, requirePidText } from '../pid-file.testkit.ts';
import { signalPipe } from '../features/workers/signal-pipe.testkit.ts';
import { ignoreTermShell } from '../stubborn-child.testkit.ts';

/**
 * The process-group runner check steps and worktree setup (#917) share. Check-step Stop
 * semantics stay pinned in `check-stop-kill.test.ts`; this file pins the runner's own contract,
 * including what setup adds: a timeout and tail-first output.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cez-grouped-'));
  dirs.push(dir);
  return dir;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const base = (cwd: string) => ({ cwd, env: { ...process.env, TERM: 'xterm' },
  setInterrupt: () => undefined, keep: 'head' as const, cap: 20_000 });

describe('runGroupedCommand', () => {
  it.each(['worktree-setup', 'workflow-check'] as const)('reports a refused %s start without rejecting', async purpose => {
    const scope: SpawnScope = { command: (file, args) => [file, [...args]], started: () => { throw Error('unexpected launch'); } };
    bindStartEvidence(scope, { starting() { throw Error('Scratch directory changed'); } });
    await expect(runGroupedCommand({ ...base(scratch()), command: 'true', purpose, scope })).resolves.toEqual({
      exitCode: null, output: 'failed to start: Scratch directory changed', timedOut: false, spawnError: 'Scratch directory changed',
    });
  });

  it('records setup launch evidence before the scope receipt, including failed launches', async () => {
    const events: string[] = [];
    const scope: SpawnScope = { command: (file, args) => [file, [...args]], started: pid => events.push(`scope ${pid}`) };
    bindStartEvidence(scope, { starting() {
      events.push('starting');
      return pid => events.push(pid ? `child ${pid}` : 'no child');
    } });
    const opts = { ...base(scratch()), command: 'true', purpose: 'worktree-setup' as const, scope };
    expect((await runGroupedCommand(opts)).exitCode).toBe(0);
    expect(events).toEqual(['starting', expect.stringMatching(/^child [0-9]+$/), events[1]!.replace('child', 'scope')]);
    scope.command = () => ['hsq-no-such-cli', []];
    expect((await runGroupedCommand(opts)).spawnError).toBeDefined();
    expect(events.slice(3)).toEqual(['starting', 'no child']);
  });

  it('reports exit code and combined output', async () => {
    const result = await runGroupedCommand({ ...base(scratch()), command: 'echo out; echo err >&2; exit 4' });
    expect(result.exitCode).toBe(4);
    expect(result.output).toContain('out');
    expect(result.output).toContain('err');
    expect(result.timedOut).toBe(false);
  });

  it('a timeout kills a group that ignores SIGTERM', async () => {
    const dir = scratch();
    const pidFile = join(dir, 'pid');
    const started = Date.now();
    // 2 s, not less: a 300 ms timeout fired before `bash -l` had written the pid when the
    // full suite ran at load ~120 (final gate for #917), and the test then waited for a file
    // that was never written. The pid is read after the result, from the finished command.
    const timeoutMs = 2_000;
    const result = await runGroupedCommand({
      ...base(dir),
      command: `${ignoreTermShell()} echo $$ > ${pidFile}.tmp; mv ${pidFile}.tmp ${pidFile}; while true; do sleep 0.1; done`,
      timeoutMs,
    });
    expect(result.timedOut).toBe(true);
    expect(result.output.endsWith('(timed out after 2s)')).toBe(true);
    expect(alive(requirePid(pidFile))).toBe(false);
    expect(Date.now() - started).toBeLessThan(timeoutMs + CHECK_KILL_GRACE_MS + CHECK_TERMINATION_CONFIRM_MS + 2_000);
  }, 30_000);

  it('tail mode keeps the last cap characters', async () => {
    const result = await runGroupedCommand({
      ...base(scratch()),
      command: `node -e "process.stdout.write('a'.repeat(50)+'END')"`,
      keep: 'tail',
      cap: 10,
    });
    expect(result.output).toBe(`… (earlier output truncated)\n${'a'.repeat(7)}END`);
  });

  it("head mode keeps today's truncation", async () => {
    const result = await runGroupedCommand({
      ...base(scratch()),
      command: `node -e "process.stdout.write('a'.repeat(50)+'END')"`,
      cap: 10,
    });
    expect(result.output.startsWith('aaaaaaaaaa')).toBe(true);
    expect(result.output.endsWith('… (output truncated)')).toBe(true);
  });

  it('the stop function passed to setInterrupt stops the command', async () => {
    const dir = scratch();
    // The command writes its pid to the pipe once it runs: that write is the signal.
    const started = signalPipe();
    let stop: () => void = () => undefined;
    const pending = runGroupedCommand({
      ...base(dir),
      command: `echo $$ > ${started.path}; while true; do sleep 0.1; done`,
      setInterrupt: (fn) => { stop = fn; },
    });
    const pid = requirePidText(await started.written, 'the command');
    stop();
    const result = await pending;
    expect(result.exitCode).not.toBe(0);
    expect(result.timedOut).toBe(false);
    expect(alive(pid)).toBe(false);
  }, 20_000);

  it('reports empty output as (no output)', async () => {
    const result = await runGroupedCommand({ ...base(scratch()), command: 'true' });
    expect(result).toEqual({ exitCode: 0, output: '(no output)', timedOut: false });
  });
});
