import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPluginsCommand } from './cli.ts';
import { compatRequest, testPluginCompat, type NpmRun } from './compat.ts';
import { cleanPluginProjects, pluginProject, PLUGIN_SOURCES, tempFolder } from './plugin-project.testkit.ts';
import { npmInvocation, runCommand } from './sources.ts';

afterEach(() => {
  cleanPluginProjects();
  vi.unstubAllEnvs();
});

const manifest = (scripts: Record<string, string>) => ({ 'package.json': JSON.stringify({ ...JSON.parse(PLUGIN_SOURCES['package.json']), scripts }) });
const project = (scripts: Record<string, string> = { build: 'x', 'test:built': 'x' }) => pluginProject({ ...PLUGIN_SOURCES, ...manifest(scripts) });

/** An npm that "installs" Squawk 2.0.0 and fails at `failAt`. It records what the tests of the plugin would see. */
function fakeNpm(failAt?: string) {
  const calls: Array<{ command: string; pluginDir: string | undefined; packageName: unknown; ignored: string | undefined }> = [];
  const npm: NpmRun = (root, args, env) => {
    const pluginDir = env.HSQ_PLUGIN_DIR;
    const ignore = join(root, '.hsq-compat/.gitignore');
    calls.push({
      command: args.join(' '), pluginDir,
      packageName: pluginDir && (JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')) as { name: unknown }).name,
      ignored: existsSync(ignore) ? readFileSync(ignore, 'utf8') : undefined,
    });
    if (args.includes(failAt ?? '')) throw new Error(`npm ${args.join(' ')} failed`);
    const installed = join(root, 'node_modules/@hearsay-tools/squawk/package.json');
    mkdirSync(dirname(installed), { recursive: true });
    writeFileSync(installed, '{"version":"2.0.0"}');
  };
  return { calls, npm };
}

const INSTALL = 'install --no-save --no-audit --no-fund --ignore-scripts @hearsay-tools/squawk@nightly';

describe('hsq plugins compat', () => {
  it('installs the other Squawk, builds the plugin and runs its tests, and says before and after how to go back', async () => {
    vi.stubEnv('HSQ_PLUGIN_DIR', '/another/plugin');
    const root = project();
    const { calls, npm } = fakeNpm();
    const lines: string[] = [];
    await testPluginCompat(root, compatRequest('nightly', undefined, root), line => { lines.push(line); }, npm);
    expect(calls).toEqual([INSTALL, 'run build', 'run test:built'].map(command => ({ command, pluginDir: undefined, packageName: undefined, ignored: undefined })));
    expect(lines).toEqual([
      `This replaces Squawk in ${join(root, 'node_modules')} with @hearsay-tools/squawk@nightly. Run npm ci to go back to the Squawk of the lockfile.`,
      'Squawk 2.0.0',
      'node_modules has another Squawk now. Run npm ci to go back to the Squawk of the lockfile.',
    ]);
  });

  it('tests a package of the plugin in an ignored folder of the plugin, without a build, and removes the folder', async () => {
    const root = project({ 'test:built': 'x' });
    const packages = tempFolder('packages');
    const { command, args } = npmInvocation(['pack', pluginProject(PLUGIN_SOURCES), '--ignore-scripts', '--pack-destination', packages]);
    await runCommand(command, args, { cwd: packages, env: process.env });
    const { calls, npm } = fakeNpm();
    await testPluginCompat(root, compatRequest('nightly', 'fixture-notes-1.0.0.tgz', packages), () => undefined, npm);
    const seen = { pluginDir: join(root, '.hsq-compat/package'), packageName: '@fixture/notes', ignored: '*\n' };
    expect(calls).toEqual([{ command: INSTALL, ...seen }, { command: 'run test:built', ...seen }]);
    expect(existsSync(join(root, '.hsq-compat'))).toBe(false);
  });

  it('finds the Squawk that npm installs above a workspace member', async () => {
    const root = join(tempFolder('workspace'), 'packages/notes');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), manifest({ build: 'x', 'test:built': 'x' })['package.json']);
    const lines: string[] = [];
    const { npm } = fakeNpm();
    await testPluginCompat(root, compatRequest('nightly', undefined, root), line => { lines.push(line); }, (_root, args, env) => { npm(dirname(dirname(root)), args, env); });
    expect(lines[1]).toBe('Squawk 2.0.0');
  });

  it.each(['install', 'build', 'test:built'])('says how to go back when %s fails', async failAt => {
    const root = project();
    const lines: string[] = [];
    await expect(testPluginCompat(root, compatRequest('nightly', undefined, root), line => { lines.push(line); }, fakeNpm(failAt).npm)).rejects.toThrow('failed');
    expect(lines.at(-1)).toBe('node_modules has another Squawk now. Run npm ci to go back to the Squawk of the lockfile.');
  });

  it('changes nothing when a script or the package of the plugin is missing', async () => {
    const { calls, npm } = fakeNpm();
    const without = project({ 'test:built': 'x' });
    await expect(testPluginCompat(without, compatRequest('nightly', undefined, without), () => undefined, npm)).rejects.toThrow(/package\.json has no script build$/);
    const root = project();
    await expect(testPluginCompat(root, compatRequest('nightly', './gone.tgz', root), () => undefined, npm)).rejects.toThrow('gone.tgz');
    expect(calls).toEqual([]);
    expect(existsSync(join(root, '.hsq-compat'))).toBe(false);
  });

  it('reads a version, a tag or a file, and refuses other sources as a wrong argument', async () => {
    expect(compatRequest('0.20.0', '@fixture/notes@1.0.0', '/work')).toEqual({ squawk: { kind: 'npm', spec: '@hearsay-tools/squawk@0.20.0' }, plugin: { kind: 'npm', spec: '@fixture/notes@1.0.0' } });
    expect(compatRequest('squawk.tgz', undefined, tmpdir())).toEqual({ squawk: { kind: 'tarball', path: join(tmpdir(), 'squawk.tgz') } });
    const root = project();
    for (const args of [[], ['--squawk', '../x'], ['--squawk', 'nightly', '--plugin', './folder'], ['--squawk', 'nightly', '--plugin', 'git+https://x.test/a.git']]) {
      const out = { log: vi.fn(), error: vi.fn() };
      expect(await runPluginsCommand(['compat', root, ...args], { HSQ_TASK_ID: 'task-123' }, out as unknown as Console), args.join(' ')).toBe(1);
      expect(out.error.mock.calls[0]![0], args.join(' ')).toMatch(/\n\nusage: hsq plugins/);
    }
  });
});
