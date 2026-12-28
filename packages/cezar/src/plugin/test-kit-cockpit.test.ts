// real-clock: starts the real `hsq serve` as a child process.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pidExists } from '../core/process-stat.ts';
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

// bound: longer than each test needs, so a process that nothing ends still runs when the test looks.
const WRITE_LATE = 'sleep 30; mkdir -p "$HOME/late"';

/**
 * An `opencode` on PATH that writes to its home late, as itself and as a child that `--version` leaves
 * behind. `hsq serve` waits for `--version` before it listens. Returns the file with the pids.
 */
function lateCli(): string {
  const bin = tempFolder('bin');
  const file = join(bin, 'pids');
  writeFileSync(join(bin, 'opencode'), `#!/bin/sh
if [ "$1" = --version ]; then (${WRITE_LATE}) >/dev/null 2>&1 & echo $! >> "\${0%/*}/pids"; echo 1.18.4
else echo $$ >> "\${0%/*}/pids"; ${WRITE_LATE}; fi
`, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  return file;
}

/** Plugin code that starts a child in its own process group and writes its pid to `file`. */
const detachedChild = (file: string) => `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(file)}, String(spawn('sh', ['-c', ${JSON.stringify(WRITE_LATE)}], { detached: true, stdio: 'ignore' }).pid));
`;

const pids = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map(Number);
const alive = (file: string) => pids(file).filter(pidExists);

const cockpitFolders = (temp: string) => readdirSync(temp).filter(name => name.startsWith('hsq-plugin-cockpit-'));

describe('startPluginTestCockpit', () => {
  it('starts the installed ACP runner in the project and stops its task', async () => {
    const fixture = join(import.meta.dirname, '__fixtures__', 'external-acp-runner');
    const runner = 'ext-acp-runner';
    const bin = tempFolder('agent');
    symlinkSync(process.execPath, join(bin, runner));
    const plugin = pluginProject({
      'package.json': JSON.stringify({ name: '@fixture/acp', version: '1.0.0', type: 'module', main: './index.mjs', engines: { squawk: '*' } }),
      'index.mjs': readFileSync(join(fixture, 'index.mjs'), 'utf8'),
      'adapter.mjs': readFileSync(join(fixture, 'adapter.mjs'), 'utf8'),
    });
    const cockpit = await startPluginTestCockpit({ plugin, binDir: bin });
    cockpits.push(cockpit);
    await expect(cockpit.startTask({ runner: ' ', task: 'hello' })).rejects.toThrow('runner is required');
    await expect(cockpit.startTask({ runner: 'absent', task: 'hello' })).rejects.toThrow(/400/);
    const id = await cockpit.startTask({ runner, task: 'mock:permission-race-perm-first' });
    const path = `/p/${cockpit.project}/runs/${id}`;
    await vi.waitFor(async () => {
      expect(await cockpit.get(path)).toMatchObject({ runner, steps: [expect.objectContaining({ backend: runner, sessionId: expect.any(String) })] });
    }, { timeout: 20_000, interval: 100 });
    expect(await cockpit.cancelTask(id)).toBe(true);
  }, 90_000);

  it('installs the plugin of HSQ_PLUGIN_DIR in an empty home, nothing of the calling session reaches it, and close() ends the CLI checks and a detached child that still run', async () => {
    const realHome = tempFolder('real-home');
    const checks = lateCli();
    const child = join(tempFolder('child'), 'pid');
    const plugin = pluginProject({ ...WITNESS, 'index.js': `${detachedChild(child)}${WITNESS['index.js']}` });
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

    expect([alive(checks).length > 0, alive(child).length]).toEqual([true, 1]);
    await cockpits.pop()!.close();
    expect({ checks: alive(checks), child: alive(child) }).toEqual({ checks: [], child: [] });
    expect(cockpitFolders(temp)).toEqual([]);
    await cockpit.close();
    await expect(fetch(cockpit.origin)).rejects.toThrow();
  }, 90_000);

  it('ends the same processes, removes its files and shows why when the plugin cannot be installed or loaded, or its package has no part of it', async () => {
    const temp = tempFolder('cockpit-temp');
    vi.stubEnv('TMPDIR', temp);
    const checks = lateCli();
    const child = join(tempFolder('child'), 'pid');
    const nameless = pluginProject({ 'package.json': '{}' });
    const broken = pluginProject({ ...WITNESS, 'index.js': `${detachedChild(child)}throw new Error('no setup');\n` });
    const partial = pluginProject({
      'package.json': JSON.stringify({ ...JSON.parse(WITNESS['package.json']) as object, files: ['index.js'] }),
      'index.js': "import './part.js';\nexport default () => {};\n", 'part.js': '',
    });
    await Promise.all([
      expect(startPluginTestCockpit({ plugin: nameless })).rejects.toThrow('name missing is not a valid npm package name'),
      expect(startPluginTestCockpit({ plugin: broken })).rejects.toThrow(/did not load the plugin:[\s\S]*no setup/),
      expect(startPluginTestCockpit({ plugin: partial })).rejects.toThrow(/did not load the plugin:[\s\S]*part\.js/),
    ]);
    expect([pids(checks).length > 0, pids(child).length]).toEqual([true, 1]);
    expect({ checks: alive(checks), child: alive(child) }).toEqual({ checks: [], child: [] });
    expect(cockpitFolders(temp)).toEqual([]);
  }, 90_000);

  it('ends when the test process is killed, so no cockpit and no CLI check stays', async () => {
    const checks = lateCli();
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
    await vi.waitFor(() => { expect(alive(checks)).toEqual([]); }, { timeout: 20_000, interval: 100 });
  }, 90_000);
});
