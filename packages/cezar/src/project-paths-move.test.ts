import { existsSync, readdirSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { projectMoveMarked, projectPaths } from './project-paths.ts';
import { prepareProject } from './project-migration/auto.ts';
import { initCommand, openStore } from './project-commands.ts';
import { CockpitOwnership } from './server/cockpit-ownership.ts';
import { testHome } from './home/test-home.testkit.ts';

it.each(['empty', 'history', 'both'])('refuses an unmarked %s project before any write', async kind => {
  const repo = mkdtempSync(join(tmpdir(), 'unmoved-'));
  const ownership = new CockpitOwnership();
  try {
    execFileSync('git', ['init', '-q', repo]);
    const legacy = join(repo, '.ai/cezar');
    const current = join(repo, '.ai/squawk');
    mkdirSync(legacy, { recursive: true });
    if (kind !== 'empty') writeFileSync(join(legacy, 'runs.json'), '[]');
    if (kind === 'both') mkdirSync(current);
    const hint = /@hearsay-tools\/squawk@0\.19\.0 hsq migrate-project/;
    await expect(prepareProject(repo, { homes: [] })).rejects.toThrow(hint);
    await expect(initCommand(repo)).rejects.toThrow(hint);
    expect(() => openStore(testHome(), repo)).toThrow(hint);
    await expect(ownership.acquire(current)).rejects.toThrow(hint);
    expect(projectMoveMarked(repo)).toBe(false);
    expect(existsSync(current)).toBe(kind === 'both');
    if (kind === 'both') expect(readdirSync(current)).toEqual([]);
    expect(readdirSync(legacy)).toEqual(kind === 'empty' ? [] : ['runs.json']);
    expect(existsSync(join(repo, '.ai/squawk-migration.json'))).toBe(false);
  } finally { ownership.releaseAll(); rmSync(repo, { recursive: true, force: true }); }
});

it('starts a fresh project in squawk without creating legacy state', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'fresh-project-switch-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    expect(projectPaths(repo).write).toBe(join(repo, '.ai/squawk'));
    await initCommand(repo);
    expect(existsSync(join(repo, '.ai/squawk/workflows/fix-and-verify.yaml'))).toBe(true);
    expect(existsSync(join(repo, '.ai/cezar'))).toBe(false);
    expect(projectMoveMarked(repo)).toBe(true);
    mkdirSync(join(repo, '.ai/cezar'), { recursive: true });
    writeFileSync(join(repo, '.ai/cezar/runs.json'), '[]');
    expect(projectPaths(repo).write).toBe(join(repo, '.ai/squawk'));
  } finally { rmSync(repo, { recursive: true, force: true }) }
});

it('prepares a fresh cockpit project once before its first ownership claim', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'fresh-cockpit-switch-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    await prepareProject(repo, { homes: [] });
    expect(projectMoveMarked(repo)).toBe(true);
    const ownership = new CockpitOwnership();
    try {
      await ownership.acquire(projectPaths(repo).write);
      expect(existsSync(join(repo, '.ai/squawk/cockpit.lock'))).toBe(true);
    } finally { ownership.releaseAll(); }
    expect(projectPaths(repo).write).toBe(join(repo, '.ai/squawk'));
    expect(existsSync(join(repo, '.ai/cezar'))).toBe(false);
    await prepareProject(repo, { homes: [] });
  } finally { rmSync(repo, { recursive: true, force: true }) }
});

it.each(['symlink', 'dangling symlink', 'file'])('refuses a fresh project when squawk is a %s', async kind => {
  const repo = mkdtempSync(join(tmpdir(), 'unsafe-fresh-project-'));
  const outside = mkdtempSync(join(tmpdir(), 'outside-fresh-project-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    mkdirSync(join(repo, '.ai'));
    const destination = join(repo, '.ai/squawk');
    if (kind === 'file') writeFileSync(destination, 'keep');
    else symlinkSync(kind === 'symlink' ? outside : join(outside, 'missing'), destination, 'dir');
    await expect(initCommand(repo)).rejects.toThrow(/not a directory/);
    expect(projectMoveMarked(repo)).toBe(false);
    expect(existsSync(join(repo, '.ai/cezar'))).toBe(false);
    expect(existsSync(join(outside, 'workflows'))).toBe(false);
    expect(existsSync(join(outside, 'skills'))).toBe(false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
