import { describe, expect, it } from 'vitest';
import { createProjectInputSchema, projectListEntrySchema } from './projects.ts';

/** The create body's name must be exactly what the route accepts (spec 2026-10-15-create-new-project):
 *  GitHub's repository-name characters, starting with a letter or digit like every checkout folder. */
describe('createProjectInputSchema name', () => {
  it('accepts names GitHub and the checkout root both take', () => {
    for (const name of ['app', '9lives', 'a.b-c_d', 'x'.repeat(100)]) {
      expect(createProjectInputSchema.safeParse({ name }).success, name).toBe(true);
    }
  });

  it('refuses what the route would refuse — never a name the middleware lets through for the handler to reject', () => {
    for (const name of ['-dash', '.hidden', '_under', '.', '..', 'my project', 'a/b', 'x'.repeat(101)]) {
      expect(createProjectInputSchema.safeParse({ name }).success, name).toBe(false);
    }
  });
});

/** The forge id is an open string (hearsay-tools/squawk#4471); a `github.com` entry keeps its bytes. */
describe('projectListEntrySchema forge', () => {
  const entry = {
    id: 'p1', name: 'demo', root: '/repo', addedAt: 'added-at', lastOpenedAt: 'opened-at',
    source: 'local', status: 'ok', branch: 'main', forge: 'github', repoUrl: 'https://github.com/acme/demo',
  };

  it('sends the same bytes for a github.com project', () => {
    expect(JSON.stringify(projectListEntrySchema.parse(entry))).toBe(JSON.stringify(entry));
  });

  it('accepts a plugin forge id and refuses an empty one', () => {
    expect(projectListEntrySchema.parse({ ...entry, forge: 'gitea' }).forge).toBe('gitea');
    expect(projectListEntrySchema.safeParse({ ...entry, forge: '' }).success).toBe(false);
  });

  it('preserves optional repoIdentity and accepts entries without it', () => {
    expect(projectListEntrySchema.parse({ ...entry, repoIdentity: 'github.com/acme/demo' }).repoIdentity).toBe('github.com/acme/demo');
    expect(projectListEntrySchema.parse(entry).repoIdentity).toBeUndefined();
  });
});
