import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveHome } from '../home/resolve.ts'; // test-home-read: resolves the environment the kit gives a command
import { loadWorkspaceConfig } from '../workspace/config.ts';
import type { SquawkPlugin } from './api.ts';
import { EXIT, refuse, request, resolveCockpit, resolveTaskId, workerParent } from './cli-kit.ts';
import { createPluginTestHost, type PluginTestHost } from './test-kit.ts';

type Run = (argv: string[], env: NodeJS.ProcessEnv) => Promise<number>;

const command = (run: Run, name = 'notes'): SquawkPlugin => api => {
  api.registerCliCommand({ name, usage: [`  hsq ${name}`], homeMode: 'none', runtimeMode: 'none', parseMode: 'subcommand', load: async () => run });
};

const hosts: PluginTestHost[] = [];
async function host(plugin: SquawkPlugin): Promise<PluginTestHost> {
  const kit = await createPluginTestHost(plugin);
  hosts.push(kit);
  return kit;
}
afterEach(async () => { vi.unstubAllEnvs(); for (const kit of hosts.splice(0)) await kit.close(); });

/** What a command does with its environment: one request to the project the environment names. */
async function list(env: NodeJS.ProcessEnv): Promise<string> {
  const response = await fetch(`${env.HSQ_COCKPIT_URL}/api/v1/p/${env.HSQ_PROJECT_ID}/notes`);
  return `${response.status} ${await response.text()}`;
}

describe('plugin test host command run', () => {
  it('reaches the host over HTTP and returns stdout, stderr and the exit code', async () => {
    const kit = await host(api => {
      command(async (argv, env) => {
        console.log(JSON.stringify(argv), await list(env));
        console.error('one warning');
        process.stdout.write(Buffer.from('é\n'));
        await new Promise<void>(resolve => { process.stderr.write('raw\n', () => { resolve(); }); });
        return 3;
      })(api);
      api.registerHttpRoute({ id: 'notes', method: 'GET', path: '/api/v1/p/:projectId/notes', handle: () => { console.log('route output'); return new Response('two notes'); } });
    });
    await kit.createProject();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await kit.runCommand(['notes', 'list', '--all'])).toEqual({
      exitCode: 3, stdout: '["list","--all"] 200 two notes\né\n', stderr: 'one warning\nraw\n',
    });
    // The cockpit app writes where it wrote before the run.
    expect(log.mock.calls).toEqual([['route output']]);
    log.mockRestore();
  });

  it("reads core's task routes with the command kit, for a task and for a worker", async () => {
    const kit = await host(command(async ([address = ''], env) => {
      const cockpit = await resolveCockpit(env, {}, undefined, 'name a cockpit');
      const result = await request(cockpit, `/runs/${await resolveTaskId(cockpit, address, 'steer')}`);
      if (result.status !== 200) refuse(result);
      const run = result.data as Parameters<typeof workerParent>[0] & { id: string; finishBlocked: string | null };
      const parent = workerParent(run);
      if (parent) console.error(`use the task ${parent}`);
      else console.log(run.id, run.finishBlocked);
      return parent ? EXIT.refused : EXIT.ok;
    }));
    const { id } = await kit.createProject();
    const task = await kit.seedRun({ title: 'Task' });
    const worker = await kit.seedRun({ title: 'Worker', workerOf: task.id });
    const rows = await (await kit.request(`/api/v1/p/${id}/runs`)).json() as Array<{ id: string; title: string; squawkCode: string }>;
    expect(new Map(rows.map(row => [row.id, row.title]))).toEqual(new Map([[task.id, 'Task'], [worker.id, 'Worker']]));

    const code = rows.find(row => row.id === task.id)!.squawkCode;
    for (const address of [task.id, code]) {
      expect(await kit.runCommand(['notes', address])).toEqual({ exitCode: EXIT.ok, stdout: `${task.id} null\n`, stderr: '' });
    }
    expect(await kit.runCommand(['notes', worker.id])).toEqual({ exitCode: EXIT.refused, stdout: '', stderr: `use the task ${task.id}\n` });
    await expect(kit.seedRun({ workerOf: worker.id })).rejects.toThrow('is a worker');
    await expect(kit.seedRun({ workerOf: 'none' })).rejects.toThrow('Unknown task none');
  });

  it("gives the command this host's address and home, never those of the session the test runs in", async () => {
    const session = ['HSQ_COCKPIT_URL', 'HSQ_PROJECT_ID', 'HSQ_TASK_ID', 'HSQ_URL', 'HSQ_DELEGATION_URL', 'HSQ_DELEGATION_TOKEN', 'HSQ_TOOL_TOKEN', 'HSQ_TOOL_CLIENT', 'HSQ_PREVIEW_CDP_URL', 'HSQ_ARTIFACTS_DIR'];
    for (const key of session) vi.stubEnv(key, 'real-session');
    vi.stubEnv('NOTES_FLAG', 'on');
    let seen: NodeJS.ProcessEnv = {};
    const kit = await host(command(async (_argv, env) => { seen = env; return 0; }));
    const project = await kit.createProject();
    const run = await kit.seedRun();

    await kit.runCommand(['notes'], { runId: run.id, env: { OWN: '1', NOTES_FLAG: undefined } });
    expect(Object.values(seen)).not.toContain('real-session');
    expect(seen).toMatchObject({ HSQ_COCKPIT_URL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), HSQ_PROJECT_ID: project.id, HSQ_TASK_ID: run.id, OWN: '1' });
    expect(seen).not.toHaveProperty('NOTES_FLAG');
    await kit.setProjectKeys({ notes: 'saved' });
    const { projects } = await loadWorkspaceConfig(resolveHome({ purpose: 'cli', env: seen }).workspaceConfig); // test-home-read: the kit's own temp home
    expect(projects).toMatchObject([{ id: project.id, notes: 'saved' }]);
    expect(process.env.HSQ_TASK_ID).toBe('real-session');

    await kit.runCommand(['notes'], { env: { HSQ_COCKPIT_URL: undefined, HSQ_PREVIEW_CDP_URL: 'ws://127.0.0.1:1' } });
    expect(seen).toMatchObject({ NOTES_FLAG: 'on', HSQ_PREVIEW_CDP_URL: 'ws://127.0.0.1:1' });
    for (const key of ['HSQ_TASK_ID', 'HSQ_COCKPIT_URL']) expect(seen).not.toHaveProperty(key);
  });

  it('reports a command that throws as hsq does, and refuses one it cannot run', async () => {
    const kit = await host(api => {
      command(async () => { throw new Error('no notes'); })(api);
      api.registerCliCommand({ name: 'root-notes', usage: [], homeMode: 'none', runtimeMode: 'none', parseMode: 'root', load: async () => async () => undefined });
    });
    await expect(kit.runCommand(['notes'])).rejects.toThrow('createProject');
    await kit.createProject();
    expect(await kit.runCommand(['notes'])).toEqual({ exitCode: 1, stdout: '', stderr: 'no notes\n' });
    await expect(kit.runCommand(['other'])).rejects.toThrow("registers no CLI command 'other'");
    await expect(kit.runCommand(['root-notes'])).rejects.toThrow("parseMode 'subcommand'");
    await expect(kit.runCommand(['notes'], { runId: 'none' })).rejects.toThrow('Unknown task none');
  });

  it('keeps the output of two runs apart, and gives the process its own output functions back', async () => {
    const before = [process.stdout.write, process.stderr.write, console.log];
    const kit = await host(command(async ([name]) => {
      for (let line = 0; line < 3; line += 1) { console.log(name, line); await new Promise(resolve => setImmediate(resolve)); }
      return 0;
    }));
    await kit.createProject();
    const results = await Promise.all([kit.runCommand(['notes', 'a']), kit.runCommand(['notes', 'b'])]);
    expect(results.map(result => result.stdout)).toEqual(['a 0\na 1\na 2\n', 'b 0\nb 1\nb 2\n']);
    expect([process.stdout.write, process.stderr.write, console.log]).toEqual(before);
  });

  it.each([{ when: 'after the run' }, { when: 'when the host closes during a run' }])('leaves no listener $when', async ({ when }) => {
    let origin = '';
    let release = (): void => undefined;
    let onStarted = (): void => undefined;
    const started = new Promise<void>(resolve => { onStarted = resolve; });
    const kit = await host(command(async (_argv, env) => {
      origin = env.HSQ_COCKPIT_URL!;
      await fetch(`${origin}/api/v1/health`);
      if (when !== 'after the run') await new Promise<void>(resolve => { release = resolve; onStarted(); });
      return 0;
    }));
    await kit.createProject();
    const running = kit.runCommand(['notes']);
    if (when === 'after the run') await running;
    else { await started; await kit.close(); }
    await expect(fetch(`${origin}/api/v1/health`)).rejects.toThrow('fetch failed');
    release();
    expect(await running).toMatchObject({ exitCode: 0 });
  });
});
