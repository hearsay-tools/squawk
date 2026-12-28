import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindStartEvidence, spawnWithEvidence } from '../core/spawn-scope.ts';
import { ChildProcess } from 'node:child_process';
import { ScratchActivity } from './agent-activity.ts';
import { agentTmpEnv, sweepAgentTmpDirs } from './agent-tmpdir.ts';
import { RunStore } from './store.ts';
import { sealTestRunSlots } from './removal-slots.testkit.ts';

sealTestRunSlots();
const grace = 30 * 86_400_000;

describe('foreign scratch after a project move', () => {
  let base: string, project: string, moved: string, scratch: string;
  const sweep = (spare = () => false) => sweepAgentTmpDirs(moved, ['task'], dir => dir !== scratch || spare());
  const active = (generation = randomUUID()) => {
    const execution = new ScratchActivity({}, 'task', generation);
    execution.hold(scratch);
    return execution;
  };

  beforeEach(() => {
    base = mkdtempSync(join(realpathSync(process.platform === 'win32' ? tmpdir() : '/tmp'), 'sq-'));
    vi.stubEnv('HSQ_AGENT_TMPDIR', base);
    project = join(base, 'repo', '.ai', 'squawk');
    moved = join(base, 'other', '.ai', 'squawk');
    scratch = agentTmpEnv(project, 'task').TMPDIR!;
    mkdirSync(moved, { recursive: true });
    renameSync(project, join(moved, 'project'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('protects quiet overlapping generations and starts fresh at the last exit', () => {
    using now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const first = active(), second = active();
    sweep();
    first.release();
    now.mockReturnValue(Date.now() + grace);
    sweep();
    expect(existsSync(scratch)).toBe(true);
    second.release();
    now.mockReturnValue(Date.now() + grace - 1);
    sweep();
    expect(existsSync(scratch)).toBe(true);
    now.mockReturnValue(Date.now() + 1);
    sweep();
    expect(existsSync(scratch)).toBe(false);
  });

  it('retains a surviving child after a crash, then counts from proof of exit', () => {
    using now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const generation = randomUUID();
    active(generation).starting()(process.pid);
    const path = join(scratch, '.cez-active-' + generation);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const gone = 2147483647;
    writeFileSync(path, JSON.stringify({ ...record, controller: gone }));
    sweep();
    now.mockReturnValue(Date.now() + grace);
    sweep();
    expect(existsSync(path)).toBe(true);
    writeFileSync(path, JSON.stringify({ ...record, controller: gone, children: [] }));
    sweep();
    expect(existsSync(path)).toBe(false);
    sweep();
    expect(existsSync(scratch)).toBe(true);
    now.mockReturnValue(Date.now() + grace);
    sweep();
    expect(existsSync(scratch)).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each(['alive', 'EPERM'])('keeps a wrapper group after its leader exits (%s)', state => {
    using now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const generation = randomUUID();
    const execution = active(generation);
    const leader = 2147483647;
    execution.starting()(leader);
    const path = join(scratch, '.cez-active-' + generation);
    const kill = process.kill;
    using probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid !== -leader || signal !== 0) return kill(pid, signal);
      if (state === 'EPERM') throw Object.assign(Error('unknown'), { code: state });
      return true;
    });
    sweep();
    execution.release();
    now.mockReturnValue(Date.now() + grace);
    sweep();
    expect(existsSync(path)).toBe(true);
    probe.mockRestore();
    sweep();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(scratch)).toBe(true);
    now.mockReturnValue(Date.now() + grace);
    sweep();
    expect(existsSync(scratch)).toBe(false);
  });

  it('binds a delayed started callback to its own execution, not a replacement', () => {
    const store = RunStore.open(moved);
    try {
      const { id } = store.createRun({ title: 'task', task: 'work', workflow: 'quick-task', steps: [] });
      using inner = vi.spyOn(store.taskExecutions.scopes, 'spawnScope').mockReturnValue({
        command: (file, args) => [file, [...args]], started: vi.fn(),
      });
      const firstGeneration = randomUUID();
      const first = new ScratchActivity(store.taskExecutions, id, firstGeneration);
      first.hold(scratch);
      const scope = store.taskExecutions.spawnScope(id)!;
      const attempt = spawnWithEvidence(scope, () => new ChildProcess());
      const firstRecord = () => JSON.parse(readFileSync(join(scratch, '.cez-active-' + firstGeneration), 'utf8'));
      expect(firstRecord().pending).toHaveLength(1);
      const generation = randomUUID();
      const second = new ScratchActivity(store.taskExecutions, id, generation);
      second.hold(scratch);
      attempt.started(2147483647);
      expect(firstRecord()).toMatchObject({ children: [2147483647], pending: [] });
      first.release();
      expect(inner).toHaveBeenCalledOnce();
      expect(ScratchActivity.current(store.taskExecutions, id)).toBe(second);
      expect(JSON.parse(readFileSync(join(scratch, '.cez-active-' + generation), 'utf8')).children).toEqual([]);
      second.release();
    } finally { store.close(); }
  });

  it('retains unresolved starts after controller death despite other completed attempts', () => {
    using now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const generation = randomUUID();
    const execution = active(generation);
    const scope = { started: vi.fn(), command: vi.fn() };
    bindStartEvidence(scope, execution);
    const { child } = spawnWithEvidence(scope, () => new ChildProcess());
    execution.starting(); // controller dies during this spawn, before recording a PID
    expect(() => spawnWithEvidence(scope, () => { throw Error('sync failure'); })).toThrow('sync failure');
    child.emit('error', Error('async failure'));
    const path = join(scratch, '.cez-active-' + generation);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    expect(record.pending).toHaveLength(1);
    writeFileSync(path, JSON.stringify({ ...record, controller: 2147483647 }));
    sweep();
    now.mockReturnValue(Date.now() + grace);
    sweep();
    expect(existsSync(path)).toBe(true);
  });

  it('treats a crashed wrapper as unknown but releases a clean close without a group on Windows', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const finished = randomUUID(), crashed = randomUUID();
      const clean = active(finished);
      clean.starting()(2147483647);
      clean.release();
      expect(existsSync(join(scratch, '.cez-active-' + finished))).toBe(false);
      active(crashed).starting()(2147483647);
      const path = join(scratch, '.cez-active-' + crashed);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...record, controller: 2147483647 }));
      sweep();
      expect(existsSync(path)).toBe(true);
    } finally { Object.defineProperty(process, 'platform', platform); }
  });

  it('clears the first observation when either project alias returns', () => {
    using now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    sweep();
    const alias = join(project, '..', 'cezar');
    mkdirSync(alias);
    now.mockReturnValue(Date.now() + grace);
    sweep();
    expect(existsSync(join(scratch, '.cez-absent'))).toBe(false);
    rmSync(alias, { recursive: true });
    sweep();
    expect(existsSync(scratch)).toBe(true);
  });

  it.each(['return', 'use', 'gate', 'owner'])('rechecks %s during the removal claim', event => {
    using now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    sweep();
    now.mockReturnValue(Date.now() + grace);
    let calls = 0;
    let launchError: unknown;
    sweep(() => {
      if (++calls !== 3) return false;
      if (event === 'return') mkdirSync(project);
      if (event === 'use') {
        try { active(); } catch (error) { launchError = error; }
      }
      if (event === 'owner') writeFileSync(join(scratch, '.cez-owner'), 'changed');
      return event === 'gate';
    });
    expect(calls).toBe(3);
    if (event === 'use') expect(launchError).toMatchObject({ message: expect.stringContaining('cleanup in progress') });
    expect(existsSync(scratch)).toBe(true);
  });

  it.each(['malformed', 'symlink', 'backdated', 'unknown session'])('keeps scratch on %s evidence', kind => {
    using now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    sweep();
    const path = join(scratch, '.cez-absent');
    if (kind === 'malformed') writeFileSync(path, '{');
    if (kind === 'unknown session') writeFileSync(join(scratch, '.cez-active-unknown'), '?');
    if (kind === 'backdated') writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), since: 0 }));
    if (kind === 'symlink') {
      renameSync(path, path + '.copy');
      symlinkSync(path + '.copy', path);
    }
    now.mockReturnValue(Date.now() + grace);
    sweep();
    expect(existsSync(scratch)).toBe(true);
  });
});
