import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { copyGitTemplate } from './git-fixture.testkit.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('copyGitTemplate', () => {
  it('copies a real empty-commit Git repository on main and returns its HEAD SHA', () => {
    const first = scratch('cez-git-fixture-a-');
    const second = scratch('cez-git-fixture-b-');

    const firstSha = copyGitTemplate(first);
    const secondSha = copyGitTemplate(second);

    expect(firstSha).toMatch(/^[0-9a-f]{40}$/);
    expect(secondSha).toBe(firstSha);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: first, encoding: 'utf8' }).trim()).toBe(firstSha);
    expect(execFileSync('git', ['branch', '--show-current'], { cwd: first, encoding: 'utf8' }).trim()).toBe('main');
    expect(execFileSync('git', ['config', '--local', 'gc.auto'], { cwd: first, encoding: 'utf8' }).trim()).toBe('0');
    expect(execFileSync('git', ['config', '--local', 'maintenance.auto'], { cwd: first, encoding: 'utf8' }).trim()).toBe('false');
  });

  it('commits requested files into independent copies without cross-copy mutation', () => {
    const first = scratch('cez-git-fixture-files-a-');
    const second = scratch('cez-git-fixture-files-b-');

    const firstSha = copyGitTemplate(first, { files: { 'a.txt': 'one\n' }, localIdentity: true });
    writeFileSync(join(first, 'a.txt'), 'mutated\n');
    const secondSha = copyGitTemplate(second, { files: { 'a.txt': 'one\n' }, localIdentity: true });

    expect(secondSha).toBe(firstSha);
    expect(readFileSync(join(second, 'a.txt'), 'utf8')).toBe('one\n');
    expect(execFileSync('git', ['config', '--local', 'user.name'], { cwd: second, encoding: 'utf8' }).trim()).toBe('test');
    expect(execFileSync('git', ['config', '--local', 'user.email'], { cwd: second, encoding: 'utf8' }).trim()).toBe('test@local');
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: second, encoding: 'utf8' }).trim()).toBe('');
  });
});
