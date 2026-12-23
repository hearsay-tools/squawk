import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Home } from '../home/home.ts';
import { CORE_PROJECT_KEYS, mergeWriteWorkspaceConfig } from './config.ts';
import { projectPluginData } from './project-plugin-data.ts';
import { registerProject } from './projects.ts';

describe('projectPluginData', () => {
  let dir: string;
  let home: Home;
  let project: { id: string; root: string; home: Home };

  beforeEach(async () => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'project-plugin-data-'));
    home = Home.sandbox(join(dir, 'home'));
    const root = mkdtempSync(join(dir, 'repo-'));
    project = { id: (await registerProject(root, undefined, home)).id, root, home };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const seed = (values: Record<string, unknown>) => mergeWriteWorkspaceConfig(config => { Object.assign(config.projects[0]!, values); }, home);
  const file = () => readFileSync(home.workspaceConfig, 'utf8');
  const saved = () => (JSON.parse(file()) as { projects: Array<Record<string, unknown>> }).projects[0]!;
  /** The bytes and the inode: each write replaces the file, also one that saves the same text. */
  const snapshot = () => ({ text: file(), inode: statSync(home.workspaceConfig, { bigint: true }).ino });
  const data = (at = project) => projectPluginData(at, ['hooks', 'hook']);

  it('reads the named keys as the file holds them, and leaves out one that is not saved', async () => {
    const raw = { url: 7, extra: [null, { deep: true }] };
    await seed({ hook: raw, stranger: 'not named' });
    expect(await data().read()).toEqual({ projectId: project.id, values: { hook: raw } });
  });

  it('stores a new key and deletes the old one in one change, and keeps every other key', async () => {
    await seed({ hook: { url: 'https://old.example' }, stranger: 'stays', tags: ['work'] });
    const before = saved();
    const next = [{ url: 'https://old.example', id: 'first' }];
    const answer = await data().update(({ hook }) => {
      expect(saved(), 'nothing is written before the change returns').toEqual(before);
      return { hooks: [{ ...hook as object, id: 'first' }] };
    });
    expect(answer).toEqual({ projectId: project.id, values: { hooks: next } });
    const { hook: _deleted, ...rest } = before;
    expect(saved()).toEqual({ ...rest, hooks: next });
  });

  it('deletes a named key that the result leaves out or sets to undefined', async () => {
    await seed({ hooks: [1], hook: 2 });
    expect(await data().update(() => ({ hook: undefined }))).toEqual({ projectId: project.id, values: {} });
    expect(saved()).not.toHaveProperty('hooks');
    expect(saved()).not.toHaveProperty('hook');
  });

  it('runs the change under the home config lock', async () => {
    const claims = () => {
      try { return readdirSync(join(home.root, '.locks/write.lock')).filter(name => name.endsWith('.json')).length; }
      catch { return 0; }
    };
    let held = 0;
    await data().update(() => { held = claims(); return { hooks: [] }; });
    expect(held).toBe(1);
    expect(claims()).toBe(0);
  });

  it('gives each of two changes at the same time the result of the other', async () => {
    const add = (name: string) => data().update(({ hooks }) => ({ hooks: [...(hooks as string[] | undefined ?? []), name] }));
    await Promise.all([add('one'), add('two')]);
    expect((saved().hooks as string[]).sort()).toEqual(['one', 'two']);
  });

  it('finds the project behind the alias `default`, also through a symlink', async () => {
    const link = join(dir, 'link');
    symlinkSync(project.root, link);
    const alias = data({ id: 'default', root: link, home });
    expect(await alias.update(() => ({ hooks: ['x'] }))).toEqual({ projectId: project.id, values: { hooks: ['x'] } });
    expect(await alias.read()).toEqual({ projectId: project.id, values: { hooks: ['x'] } });
  });

  it('answers undefined for a project that is not registered, without a write', async () => {
    const before = snapshot();
    const unknown = data({ ...project, id: 'gone' });
    expect(await unknown.read()).toBeUndefined();
    expect(await unknown.update(() => { throw new Error('the change must not run'); })).toBeUndefined();
    expect(snapshot()).toEqual(before);
  });

  it('writes nothing when the change returns undefined', async () => {
    await seed({ hooks: [1] });
    const before = snapshot();
    expect(await data().update(() => undefined)).toBeUndefined();
    expect(snapshot()).toEqual(before);
  });

  it.each([
    { bad: 'throws', change: () => { throw new Error('my own check'); }, error: 'my own check' },
    { bad: 'returns a key it did not name', change: () => ({ hooks: [], name: 'taken' }), error: "returned the key 'name', which the caller did not name" },
    { bad: 'returns a promise', change: () => Promise.resolve({ hooks: [] }), error: 'must be synchronous' },
    { bad: 'returns no object', change: () => 'text', error: 'must return the new values or undefined' },
  ])('writes nothing and rejects when the change $bad', async ({ change, error }) => {
    await seed({ hooks: [1] });
    const before = snapshot();
    await expect(data().update(change as never)).rejects.toThrow(error);
    expect(snapshot()).toEqual(before);
  });

  it('refuses a key that Squawk defines, before it reads anything', () => {
    for (const key of ['id', 'root', 'name', 'maxParallel', 'tags']) {
      expect(CORE_PROJECT_KEYS.has(key), key).toBe(true);
      expect(() => projectPluginData(project, ['hooks', key])).toThrow(`Project key '${key}' belongs to Squawk; a plugin cannot use it.`);
    }
  });

  it('keeps the keys it checked when the caller changes its array later', async () => {
    const keys = ['hooks'];
    const own = projectPluginData(project, keys);
    keys.push('name');
    const { name } = saved();
    await own.update(() => ({ hooks: [1] }));
    expect(saved()).toMatchObject({ name, hooks: [1] });
    expect(await own.read()).toEqual({ projectId: project.id, values: { hooks: [1] } });
  });

  it('refuses an empty list and a key that no saved object can own', () => {
    expect(() => projectPluginData(project, [])).toThrow('at least one key');
    for (const key of ['', '__proto__']) expect(() => projectPluginData(project, [key])).toThrow('Invalid project key');
  });
});
