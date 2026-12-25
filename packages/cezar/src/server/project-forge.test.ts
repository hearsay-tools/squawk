import '../features/github/built-in-forges.testkit.ts';
import '../core-registries.testkit.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { liveProjectForgeResolver } from './project-forge.ts';
import { testHome } from '../home/test-home.testkit.ts';

/**
 * A project's forge comes from its origin remote even before the first commit: a github.com
 * project cloned from an empty repository keeps its GitHub features (spec
 * 2026-11-28-forge-plugin-seam, "Default install, github.com remote").
 */
describe('liveProjectForgeResolver', () => {
  const resolveProjectForge = liveProjectForgeResolver(testHome());
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  /** A repository with an unborn HEAD: `git init`, no commit. */
  const unborn = (remote?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-project-forge-')); dirs.push(dir);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    if (remote) execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
    return dir;
  };

  it('resolves the GitHub forge for an unborn HEAD with a github.com origin', async () => {
    const forge = await resolveProjectForge(unborn('git@github.com:acme/empty.git'));

    expect(forge?.forge.id).toBe('github');
    expect(forge?.remote).toEqual({ host: 'github.com', owner: 'acme', repo: 'empty' });
  });

  it('resolves no forge for an unborn HEAD without a remote', async () => {
    expect(await resolveProjectForge(unborn())).toBeNull();
  });

  it('resolves no forge for a remote on a host no forge matches', async () => {
    expect(await resolveProjectForge(unborn('https://git.example.com/acme/empty.git'))).toBeNull();
  });
});
