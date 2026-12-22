// real-clock: explicit GIT_COMMITTER_DATE fixtures test git formatting without reading wall-clock time.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runGit } from './git-command.ts';
import { gitCommitterDateIsoStrict } from './git-date.testkit.ts';

describe('gitCommitterDateIsoStrict', () => {
  let root: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'cez-git-date-'));
    await runGit(['init', '-q', '-b', 'main'], { cwd: root });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('matches for-each-ref iso-strict and show %cI for UTC and non-UTC commits', async () => {
    const utc = '2025-02-01T00:00:00Z';
    await runGit(['commit', '--allow-empty', '-q', '-m', 'utc'], {
      cwd: root,
      env: { GIT_AUTHOR_DATE: utc, GIT_COMMITTER_DATE: utc },
    });
    const utcSha = (await runGit(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
    const expectedUtc = (await runGit(['for-each-ref', '--format=%(committerdate:iso-strict)', 'refs/heads/main'], { cwd: root })).stdout.trim();
    expect(await gitCommitterDateIsoStrict(root)).toBe(expectedUtc);
    expect(await gitCommitterDateIsoStrict(root, 'refs/heads/main')).toBe(expectedUtc);
    expect(await gitCommitterDateIsoStrict(root, `${utcSha}^{commit}`)).toBe(expectedUtc);
    expect(Date.parse(await gitCommitterDateIsoStrict(root))).toBe(Date.parse(utc));

    const offset = '2026-09-29T23:50:00+02:00';
    await runGit(['checkout', '-q', '-b', 'topic'], { cwd: root });
    await runGit(['commit', '--allow-empty', '-q', '-m', 'offset'], {
      cwd: root,
      env: { GIT_AUTHOR_DATE: offset, GIT_COMMITTER_DATE: offset },
    });
    const expectedOffset = (await runGit(['for-each-ref', '--format=%(committerdate:iso-strict)', 'refs/heads/topic'], { cwd: root })).stdout.trim();
    expect(await gitCommitterDateIsoStrict(root, 'topic')).toBe(expectedOffset);
    expect(await gitCommitterDateIsoStrict(root, 'refs/heads/topic')).toBe(offset);
  });

  it('rejects empty, whitespace, flag-like, and missing refs', async () => {
    for (const bad of ['', '   ', '-p', '--all', 'main HEAD']) {
      await expect(gitCommitterDateIsoStrict(root, bad)).rejects.toThrow(/invalid git ref/);
    }
    await expect(gitCommitterDateIsoStrict(root, 'HEAD')).rejects.toThrow();
    await expect(gitCommitterDateIsoStrict(root, 'refs/heads/missing')).rejects.toThrow();
  });
});
