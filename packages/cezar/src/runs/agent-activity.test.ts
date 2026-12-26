import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScratchActivity } from './agent-activity.ts';
import { agentTmpEnv, sweepAgentTmpDirs } from './agent-tmpdir.ts';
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
    active(generation).started(process.pid);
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
    sweep(() => {
      if (++calls !== 3) return false;
      if (event === 'return') mkdirSync(project);
      if (event === 'use') expect(() => active()).toThrow('cleanup in progress');
      if (event === 'owner') writeFileSync(join(scratch, '.cez-owner'), 'changed');
      return event === 'gate';
    });
    expect(calls).toBe(3);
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
