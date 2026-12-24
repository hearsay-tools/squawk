// real-clock: starts the real `hsq serve` as a child process.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanPluginProjects, pluginProject, tempFolder } from './plugin-project.testkit.ts';
import { startPluginTestCockpit } from './test-kit-cockpit.ts';

const cockpits: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const cockpit of cockpits.splice(0)) await cockpit.close();
  vi.unstubAllEnvs();
  cleanPluginProjects();
});

/** A plugin that shows the environment of the Squawk that runs it. */
const WITNESS = {
  'package.json': JSON.stringify({ name: '@fixture/witness', version: '1.0.0', type: 'module', main: './index.js', engines: { squawk: '*' } }),
  'index.js': "export default api => { api.registerHttpRoute({ id: 'env', method: 'GET', path: '/api/v1/env', handle: () => Response.json(process.env) }); };\n",
};

const cockpitFolders = (temp: string) => readdirSync(temp).filter(name => name.startsWith('hsq-plugin-cockpit-'));

describe('startPluginTestCockpit', () => {
  it('installs the plugin of HSQ_PLUGIN_DIR in an empty home, and nothing of the calling session reaches it', async () => {
    const realHome = tempFolder('real-home');
    const plugin = pluginProject(WITNESS);
    // npm leaves out a link, which an install of the folder refuses.
    symlinkSync('index.js', join(plugin, 'CLAUDE.md'));
    const temp = tempFolder('cockpit-temp');
    const session = {
      HSQ_HOME: realHome, CEZ_HOME: realHome, HOME: realHome, HSQ_TASK_ID: 'task-123', CEZ_TASK_ID: 'task-123', HSQ_COCKPIT_URL: 'http://127.0.0.1:1',
      HSQ_DELEGATION_TOKEN: 'secret', HSQ_TOOL_TOKEN: 'secret', HSQ_MCP_TOKEN: 'secret', GH_TOKEN: 'secret', ANTHROPIC_API_KEY: 'secret',
    };
    for (const [name, value] of Object.entries({ ...session, HSQ_PLUGIN_DIR: plugin, TMPDIR: temp })) vi.stubEnv(name, value);
    const cockpit = await startPluginTestCockpit();
    cockpits.push(cockpit);

    expect(cockpit).toMatchObject({ origin: expect.stringMatching(/^http:\/\/\S+:\d+$/), squawkVersion: expect.stringMatching(/^\d+\.\d+\.\d+/) });
    expect(cockpit.pluginDir.startsWith(temp)).toBe(true);
    expect(readFileSync(join(cockpit.pluginDir, 'package.json'), 'utf8')).toBe(WITNESS['package.json']);
    const env = await cockpit.get('/env') as Record<string, string>;
    expect(Object.keys(env).filter(name => name in session).sort()).toEqual(['CEZ_HOME', 'HOME', 'HSQ_HOME']);
    expect(Object.values(env)).not.toContain('secret');
    expect([env.HOME, env.HSQ_HOME, env.CEZ_HOME]).toEqual(Array(3).fill(env.HSQ_HOME));
    expect(dirname(dirname(env.HSQ_HOME!))).toBe(temp);
    expect(readdirSync(realHome)).toEqual([]);
    expect(await cockpit.get(`/p/${cockpit.project}/runs`)).toBeTruthy();
    await expect(cockpit.get('/no-such-route')).rejects.toThrow(/^GET \/no-such-route answered 404/);

    await cockpits.pop()!.close();
    expect(cockpitFolders(temp)).toEqual([]);
    await expect(fetch(cockpit.origin)).rejects.toThrow();
  }, 90_000);

  it('removes its files when the plugin cannot be installed or loaded, or its package has no part of it, and shows why', async () => {
    const temp = tempFolder('cockpit-temp');
    vi.stubEnv('TMPDIR', temp);
    await expect(startPluginTestCockpit({ plugin: pluginProject({ 'package.json': '{}' }) })).rejects.toThrow('name missing is not a valid npm package name');
    const broken = pluginProject({ ...WITNESS, 'index.js': "throw new Error('no setup');\n" });
    await expect(startPluginTestCockpit({ plugin: broken })).rejects.toThrow(/did not load the plugin:[\s\S]*no setup/);
    const partial = pluginProject({
      'package.json': JSON.stringify({ ...JSON.parse(WITNESS['package.json']) as object, files: ['index.js'] }),
      'index.js': "import './part.js';\nexport default () => {};\n", 'part.js': '',
    });
    await expect(startPluginTestCockpit({ plugin: partial })).rejects.toThrow(/did not load the plugin:[\s\S]*part\.js/);
    expect(cockpitFolders(temp)).toEqual([]);
  }, 90_000);

  it('ends when the test process is killed, so no cockpit stays', async () => {
    const module = pathToFileURL(join(import.meta.dirname, 'test-kit-cockpit.ts')).href;
    const script = `const { startPluginTestCockpit } = await import(${JSON.stringify(module)}); const { origin } = await startPluginTestCockpit(); console.log(origin);`;
    const test = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: import.meta.dirname, env: { ...process.env, HSQ_PLUGIN_DIR: pluginProject(WITNESS), TMPDIR: tempFolder('cockpit-temp') }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const origin = await new Promise<string>((found, reject) => {
      test.stdout.once('data', (chunk: Buffer) => { found(chunk.toString().trim()); });
      test.once('exit', code => { reject(new Error(`ended with ${code}`)); });
    });
    expect((await fetch(origin)).status).toBeLessThan(600);
    test.kill('SIGKILL');
    await vi.waitFor(() => expect(fetch(origin)).rejects.toThrow(), { timeout: 20_000, interval: 100 });
  }, 90_000);
});
