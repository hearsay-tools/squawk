import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { piRunner } from '../runners/pi/definition.ts';
import { productIdentity } from '../home/identity.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serve, type ServerType } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import type { CoreSessionController, SessionRunManager } from '../core/session-controller.ts';
import '../core/created-runners.testkit.ts';
import { fixture } from '../features/workers/service.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { startTaskSessionController } from '../server/task-session-client.testkit.ts';
import { applyProviderEnablement } from '../core/provider-availability.ts';
import { RunnerModelCatalog, type ModelDiscoveryContext } from '../core/runner-model-catalog.ts';
import { connectedProviderAuth } from '../server/provider-auth.testkit.ts';
import { createApp } from '../server/server.ts';
import { runDiscoverCommand } from './cli.ts';

sealTestRunners(claudeRunner, codexRunner, piRunner);

describe('cez discover', () => {
  let f: ReturnType<typeof fixture>;
  let controller: CoreSessionController;
  let privateUrl: string;
  let privateToken: string;
  let server: ServerType;
  let origin: string;
  let output: string[];
  let probeDirs: Array<string | undefined>;
  beforeEach(async () => {
    f = fixture(); output = []; probeDirs = [];
    const models = new RunnerModelCatalog({ adapters: { codex: { discover: async (options?: ModelDiscoveryContext) => { probeDirs.push(options?.cwd); return [
      { id: 'current', label: 'Current', description: '', effortLevels: ['low', 'high'] },
      { id: 'unknown-efforts', label: 'Unknown', description: '' },
      { id: 'no-efforts', label: 'None', description: '', effortLevels: [] },
    ]; } } } });
    const providerAuth = connectedProviderAuth();
    controller = await startTaskSessionController({
      home: testHome(),
      modelCatalog: models,
      providerStatus: async () => applyProviderEnablement(await providerAuth.status(), []),
    });
    controller.attachProject({ home: testHome(), id: 'project', root: f.root, dataDir: projectPaths(f.root).write, store: f.store, manager: f.manager as unknown as SessionRunManager });
    privateUrl = controller.url!;
    privateToken = controller.credentials.issue('project', f.parent.id, randomUUID());
    const app = createApp({ home: testHome(), repoRoot: f.root, store: f.store, manager: f.manager, version: 'test', modelCatalog: models, providerAuth, sessionController: controller });
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise<void>(resolve => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await controller?.close();
    if (server) { if ('closeAllConnections' in server) server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await f?.close(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  });
  const env = () => ({ HSQ_DELEGATION_URL: privateUrl, HSQ_DELEGATION_TOKEN: privateToken });
  const run = (args: string[], environment: NodeJS.ProcessEnv = {}) => runDiscoverCommand(args, environment, { stdout: line => output.push(line), discover: async () => ({ origin, projectId: 'default', api: `${origin}/api/v1/p/default` }) });
  const last = () => JSON.parse(output.at(-1)!);
  it('gives operators and parents the same model rows, preserving unknown versus empty effort metadata', async () => {
    expect(await run(['models', '--runner=codex'])).toBe(0);
    const operator = last();
    expect(operator).toMatchObject({ runner: 'codex', source: 'live', stale: false });
    expect(operator.models).toEqual([
      { id: 'current', label: 'Current', description: '', effortLevels: ['low', 'high'] },
      { id: 'unknown-efforts', label: 'Unknown', description: '' },
      { id: 'no-efforts', label: 'None', description: '', effortLevels: [] },
    ]);
    expect(await run(['models', '--runner=codex'], env())).toBe(0);
    expect(last()).toEqual({ ...operator, source: 'cache' });
    // Both read the catalog of the project, probed once in its root.
    expect(probeDirs).toEqual([f.root]);
  });
  it('lists runner status and scope for operators and parents', async () => {
    expect(await run(['runners'])).toBe(0);
    const operator = last();
    expect(operator).toMatchObject({ scope: 'host-default-account', runners: expect.arrayContaining([{ runner: 'codex', status: 'connected', enabled: true }]) });
    expect(await run(['runners'], env())).toBe(0);
    expect(last()).toEqual(operator);
  });
  it('returns unavailable catalogs without inventing models', async () => {
    expect(await run(['models', '--runner=pi'], env())).toBe(0);
    expect(last()).toMatchObject({ runner: 'pi', models: [], source: 'unavailable', reason: expect.any(String) });
  });
  it('never falls back to the cockpit on stale or partial delegation credentials', async () => {
    for (const bad of [{ ...env(), HSQ_DELEGATION_TOKEN: 'x'.repeat(43) }, { HSQ_DELEGATION_URL: privateUrl }, { HSQ_DELEGATION_TOKEN: f.token }]) {
      expect(await run(['runners'], bad)).not.toBe(0);
      expect(last()).not.toHaveProperty('runners');
      expect(output.at(-1)).not.toContain(f.token);
    }
    expect(await run(['runners', '--url', origin], env())).not.toBe(0);
  });
  // hearsay-tools/squawk#3819: discovery goes with the spawn grant, so a running worker that may start a worker has it.
  it('answers a running worker that holds a spawn grant, and refuses one that holds none even though the public cockpit is reachable', async () => {
    const { workerId } = await f.service.spawn(f.caller, { task: 'child', baseline: 'HEAD', requestId: randomUUID() });
    const token = controller.credentials.issue('project', workerId, randomUUID());
    setRunStatus(f.store, workerId, RUN_STATUS.running);
    expect(await run(['runners'], { ...env(), HSQ_DELEGATION_TOKEN: token })).toBe(0);
    const { spawnGrant: _grant, ...ungranted } = f.store.getRun(workerId)!.delegation as Record<string, unknown>;
    f.store.commitDelegation([{ id: workerId, delegation: ungranted as never }]);
    expect(await run(['runners'], { ...env(), HSQ_DELEGATION_TOKEN: token })).not.toBe(0);
    expect(last().code).toBe('denied_scope');
  });
  it.each([['models'], ['models', '--runner=bogus'], ['runners', '--runner=codex'], ['effort-levels'], ['models', '--runner=codex', '--backend=codex']])('rejects invalid usage %j', async (...args) => {
    expect(await run(args)).toBe(64);
    expect(last().code).toBe('invalid_input');
  });
  // hearsay-tools/cezarion#2784: a task with both settings off holds the endpoint without a token,
  // so it refuses; a worktree setup command (task id, no endpoint) still reaches the cockpit.
  it('refuses a task session that holds the endpoint alone, and lets a setup command use the cockpit', async () => {
    const discover = vi.fn(async () => ({ origin, projectId: 'default', api: `${origin}/api/v1` }));
    expect(await runDiscoverCommand(['runners'], { HSQ_TASK_ID: 'task', HSQ_DELEGATION_URL: privateUrl }, { stdout: line => output.push(line), discover })).toBe(2);
    expect(last()).toMatchObject({ code: 'unavailable_transport' });
    expect(discover).not.toHaveBeenCalled();
    expect(await runDiscoverCommand(['runners'], { HSQ_TASK_ID: 'task' }, { stdout: line => output.push(line), discover })).toBe(0);
    expect(discover).toHaveBeenCalledOnce();
  });
  it('passes trimmed HSQ_URL and --url with their override source to operator discovery', async () => {
    const discover = vi.fn(async () => ({ origin, projectId: 'default', api: `${origin}/api/v1/p/default` }));
    expect(await runDiscoverCommand(['runners'], { HSQ_URL: `  ${origin}  ` }, { stdout: line => output.push(line), discover })).toBe(0);
    expect(discover).toHaveBeenLastCalledWith({ repoDir: process.cwd(), url: origin, urlSource: 'HSQ_URL' });
    expect(await runDiscoverCommand(['runners', '--url', origin], { HSQ_URL: 'http://127.0.0.1:1' }, { stdout: line => output.push(line), discover })).toBe(0);
    expect(discover).toHaveBeenLastCalledWith({ repoDir: process.cwd(), url: origin, urlSource: '--url' });
  });
  it('prints help without a controller or catalog', async () => {
    expect(await run(['--help'], { HSQ_DELEGATION_TOKEN: 'bad' })).toBe(0);
    expect(output.join('\n')).toContain('models --runner');
  });
});

it('dispatches discovery before global CLI parsing and needs no controller for help', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../index.ts', import.meta.url)), 'discover', 'models', '--runner=codex', '--help']);
  expect(stdout).toContain(`${productIdentity().command} discover models`);
  expect(stdout).not.toContain('start the cockpit');
}, 15000);
