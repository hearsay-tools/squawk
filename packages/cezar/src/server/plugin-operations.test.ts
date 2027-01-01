// real-clock: the two install times distinguish manifest entries and are never compared to the clock.
import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { once } from 'node:events';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pluginOperationSchema, pluginsInstalledResponseSchema, type PluginOperation, type PluginOperationRequest } from '@open-mercato/cezar-contract/plugin-management';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { Home } from '../home/home.ts';
import { storeRoot } from '../home/store.testkit.ts';
import { RegistryFixture } from '../plugin-marketplace/discovery/registry-fixture.testkit.ts';
import type { runPluginCommand } from '../plugin-marketplace/manage/child-process.ts';
import { PluginManagement, type PluginManagementOptions } from '../plugin-marketplace/manage/management.ts';
import { NpmRegistry } from '../plugin-marketplace/manage/npm-registry.testkit.ts';
import { OfficialProof } from '../plugin-marketplace/manage/official-proof.ts';
import { installPlugin, type PluginCommandContext } from '../plugin/installer.ts';
import { context, homeSnapshot, git, gitEnv, gitRepository, gitServer, installFixtures, manifestOf, packFolder, terminal, work, writePlugin, type PluginFiles } from '../plugin/installer.testkit.ts';
import { PLUGIN_FAILURE_TEXT } from '../plugin/loader.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { serverAppLifecycle } from './plugin-server-hooks.ts';
import { createApp } from './server.ts';
import { startServer } from './start-server.ts';

/**
 * The plugin management with the real installer, npm and git, against registries on loopback. A start of
 * `hsq` from source costs more than the operation, so only a case about the process starts it: the routes
 * with the command, the environment of a task and a server stop. The other cases run the command in this process.
 */

sealTestRunners(claudeRunner);
installFixtures();

const NAME = '@ann/notes';
let registry: NpmRegistry;
let home: Home;
const servers: Server[] = [];
const startedGroups = new Set<number>();

beforeEach(async () => {
  registry = await new NpmRegistry().start();
  const root = storeRoot();
  home = Home.sandbox(root);
  // The command reads its environment from this process. A task id or a test runner's name changes what it does.
  for (const name of ['HSQ_TASK_ID', 'CEZ_TASK_ID', 'VITEST', 'NODE_OPTIONS']) vi.stubEnv(name, undefined);
  const env = gitEnv({ HSQ_HOME: root, npm_config_offline: 'false', npm_config_registry: registry.origin, GIT_CONFIG_GLOBAL: join(work, 'gitconfig') });
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
});
afterEach(async () => {
  for (const pid of startedGroups) { try { process.kill(-pid, 'SIGKILL'); } catch { /* it ended */ } }
  startedGroups.clear();
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
  await registry.stop();
  vi.unstubAllEnvs();
});

function publish(version: string, options: PluginFiles = {}): void {
  registry.publish(NAME, version, packFolder(writePlugin(join(work, 'package'), { name: NAME, version, engines: '*', ...options }), join(work, `${version}.tgz`)));
}

type App = Parameters<typeof apiRequest>[0];
const start = async (app: App, body: PluginOperationRequest): Promise<PluginOperation> => {
  const response = await apiRequest(app, '/api/v1/plugins/operations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(response.status).toBe(202);
  return pluginOperationSchema.parse(await response.json());
};
const current = async (app: App) => pluginOperationSchema.nullable().parse(await (await apiRequest(app, '/api/v1/plugins/operations/current')).json());
const installed = async (app: App) => pluginsInstalledResponseSchema.parse(await (await apiRequest(app, '/api/v1/plugins/installed')).json()).plugins.filter(plugin => plugin.origin === 'installed');

/** Run one operation to its end. */
async function run(app: App, body: PluginOperationRequest): Promise<PluginOperation> {
  const { id } = await start(app, body);
  return completed(app, id);
}

async function completed(app: App, id: string): Promise<PluginOperation> {
  // bound: a hang guard for one start of the command from source, which takes seconds on a loaded host.
  return vi.waitFor(async () => {
    const operation = await current(app);
    expect(operation).toMatchObject({ id, state: expect.stringMatching(/succeeded|failed/) });
    return operation!;
  }, { timeout: 60_000, interval: 50 });
}
// bound: a hang guard for starts of the real command and for npm and git, one after another.
const COMMANDS_MS = 180_000;

/** The `hsq plugins` command in this process, with its real arguments, output, exit code and environment. */
const inProcess: typeof runPluginCommand = args => runCli(args);

async function runCli([command, ...argv]: readonly string[], overrides: Partial<PluginCommandContext> = {}) {
  expect(command).toBe('plugins');
  const { runPluginsCommand } = await import('../plugin/cli.ts');
  const io = terminal();
  const code = await runPluginsCommand(argv, process.env, console, { home: () => home, context: { io, ...overrides } });
  return { kind: 'exited' as const, code, stdout: io.lines.out.join('\n') };
}

/** A manager without a server and without a start of `hsq`. */
function manager(options: Partial<PluginManagementOptions> = {}) {
  const view = { hostDetails: false };
  const management = new PluginManagement({ home, loadReport: () => ({ folders: [], loaded: [], failed: [] }), failureText: PLUGIN_FAILURE_TEXT, run: inProcess, ...options });
  const run = async (request: PluginOperationRequest): Promise<PluginOperation> => {
    expect(management.start(request, view).ok).toBe(true);
    // bound: a hang guard for npm or git.
    await vi.waitFor(() => { expect(management.current(view)!.state).not.toBe('running'); }, { timeout: 60_000 });
    return pluginOperationSchema.parse(management.current(view));
  };
  return { management, run, review: async (request: PluginOperationRequest) => reviewOf(await run(request)), installed: () => pluginsInstalledResponseSchema.parse(management.installed(view)).plugins };
}

function reviewOf(operation: PluginOperation) {
  if (operation.state !== 'succeeded' || operation.result.kind !== 'review') throw new Error(JSON.stringify(operation));
  return operation.result.review;
}

it('the routes review and install a plugin with the real command, whose work runs in its own process while the server answers', { timeout: COMMANDS_MS }, async () => {
  const app = createApp({ home, version: '0.20.0' });
  publish('1.0.0');
  const { digest } = reviewOf(await run(app, { action: 'review-install', source: NAME, name: 'my-notes' }));
  expect(await installed(app)).toEqual([]);
  // The review already downloaded this archive. Force the install to fetch it again.
  vi.stubEnv('npm_config_cache', join(work, 'install-cache'));
  registry.holdArchives = true;
  try {
    const { id } = await start(app, { action: 'install', source: NAME, name: 'my-notes', expectDigest: digest });
    // bound: wait for the real installer to reach the held download.
    await vi.waitFor(() => expect(registry.downloads).toBeGreaterThan(0), { timeout: 60_000 });
    expect(await current(app)).toMatchObject({ id, state: 'running' });
    // The installer's synchronous work can never hold up a timer of the server: another process does it.
    if (process.platform === 'linux') expect([...operationGroup().values()]).toContainEqual(expect.stringContaining(' plugins install '));
    registry.releaseArchives();
    expect(await completed(app, id)).toMatchObject({ state: 'succeeded', result: { kind: 'installed', id: 'my-notes', version: '1.0.0', digest } });
    expect(await installed(app)).toMatchObject([{ id: 'my-notes', packageName: NAME, version: '1.0.0', state: 'pending-install' }]);
  } finally {
    registry.releaseArchives();
    await serverAppLifecycle(app)?.onServerStop();
  }
});

describe('the entry between admission and the cold command', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const entry = {
    id: 'notes', packageName: NAME, version: '1.0.0', entry: 'index.mjs', squawkEngine: '*',
    source: { kind: 'npm', spec: NAME, resolvedName: NAME, integrity: 'sha512-AAAA' },
    releaseDir: `releases/${'a'.repeat(16)}`, digest, installedAt: '2026-12-24T10:00:00.000Z',
  };
  const seed = (target: Home, notes = entry) => Home.seed(target, target.pluginsManifest, { schemaVersion: 1, plugins: { notes } });
  const requests: PluginOperationRequest[] = [
    { action: 'review-update', id: 'notes' }, { action: 'update', id: 'notes', expectDigest: digest }, { action: 'remove', id: 'notes' },
  ];

  it.each(requests)('rejects a replacement before fetching or removing: %j', async request => {
    seed(home);
    const fetch = vi.fn(async () => { throw new Error('unexpected fetch'); });
    const { run } = manager({ run: args => {
      seed(home, { ...entry, installedAt: '2026-12-25T10:00:00.000Z' });
      return runCli(args, { run: fetch });
    } });
    expect(await run(request)).toMatchObject({ state: 'failed', error: { code: 'digest-mismatch' } });
    expect(fetch).not.toHaveBeenCalled();
    expect(manifestOf(home).notes?.installedAt).toBe('2026-12-25T10:00:00.000Z');
  });

  it('refuses removal if the manifest becomes unreadable after admission', async () => {
    seed(home);
    const { run } = manager({ run: args => {
      Home.seedBytes(home, home.pluginsManifest, Buffer.from('{'));
      return runCli(args);
    } });
    expect(await run({ action: 'remove', id: 'notes' })).toMatchObject({ state: 'failed', error: { code: 'manifest-invalid' } });
    expect(readFileSync(home.pluginsManifest, 'utf8')).toBe('{');
  });

  it('keeps a prompt exclusive in its home and removes only from the selected home', async () => {
    const other = Home.sandbox(storeRoot());
    seed(home);
    seed(other);
    const io = terminal({ isTTY: true, answer: async () => {
      const busy = manager({ run: args => runCli(args, { lockTimeoutMs: 0 }) });
      for (const request of requests) expect(await busy.run(request)).toMatchObject({ state: 'failed', error: { code: 'locked' } });
      return false;
    } });
    await expect(installPlugin(writePlugin(join(work, 'other')), {}, context(home, { io }))).rejects.toMatchObject({ code: 'declined' });
    const before = homeSnapshot(other);
    const { installed, run } = manager();
    const expectEntry = installed()[0]!.entryRevision;
    expect(await run({ action: 'remove', id: 'notes', expectEntry })).toMatchObject({ state: 'succeeded' });
    expect(installed()).toEqual([]);
    expect(homeSnapshot(other)).toEqual(before);
  });
});

describe('a plugin from npm', () => {
  it('is reviewed, installed, updated and removed with only the reviewed files', { timeout: COMMANDS_MS }, async () => {
    const { management, run, review, installed } = manager();
    publish('1.0.0');
    const first = await review({ action: 'review-install', source: NAME, name: 'my-notes' });
    expect(first).toMatchObject({
      id: 'my-notes', packageName: NAME, version: '1.0.0', squawkEngine: '*', tier: 'third-party', officialProof: null, previous: null, unchanged: false,
      source: { kind: 'npm', spec: NAME, packageName: NAME, integrity: registry.integrity(NAME, '1.0.0') },
    });
    expect(installed()).toEqual([]);

    // The registry has another version after the review.
    publish('1.1.0', { files: { 'new.txt': 'new' } });
    const install = { action: 'install', source: NAME, name: 'my-notes', expectDigest: first.digest } as const;
    expect(await run(install)).toMatchObject({ state: 'failed', error: { code: 'digest-mismatch', text: 'The package changed after your review. Review it again.' } });
    expect(manifestOf(home)).toEqual({});
    expect(await run({ ...install, source: `${NAME}@1.0.0` })).toMatchObject({ state: 'succeeded', result: { kind: 'installed', id: 'my-notes', version: '1.0.0', digest: first.digest } });
    expect(installed()).toMatchObject([{ id: 'my-notes', packageName: NAME, version: '1.0.0', loadedVersion: null, state: 'pending-install', tier: 'third-party', actions: ['update', 'remove'] }]);
    expect(await run({ ...install, source: `${NAME}@1.0.0` })).toMatchObject({ state: 'failed', error: { code: 'id-taken' } });

    const same = await review({ action: 'review-update', id: 'my-notes' });
    expect(same).toMatchObject({ version: '1.0.0', previous: { version: '1.0.0', digest: first.digest }, unchanged: true });
    expect(await run({ action: 'update', id: 'my-notes', expectDigest: same.digest })).toMatchObject({ state: 'succeeded', result: { kind: 'unchanged', version: '1.0.0' } });

    expect(await run({ action: 'remove', id: 'my-notes' })).toMatchObject({ state: 'succeeded', result: { kind: 'removed', id: 'my-notes' } });
    expect(installed()).toEqual([]);
    expect(management.start({ action: 'update', id: 'my-notes', expectDigest: same.digest }, { hostDetails: false })).toMatchObject({ ok: false, error: expect.stringMatching(/not installed/) });
  });

  it('is updated to a new version', { timeout: COMMANDS_MS }, async () => {
    const { run, review, installed } = manager();
    publish('1.0.0');
    const { digest } = await review({ action: 'review-install', source: NAME, name: 'notes' });
    await run({ action: 'install', source: NAME, name: 'notes', expectDigest: digest });
    publish('1.1.0');
    const next = await review({ action: 'review-update', id: 'notes' });
    expect(next).toMatchObject({ version: '1.1.0', previous: { version: '1.0.0', digest }, unchanged: false });
    expect(await run({ action: 'update', id: 'notes', expectDigest: digest })).toMatchObject({ state: 'failed', error: { code: 'digest-mismatch' } });
    expect(await run({ action: 'update', id: 'notes', expectDigest: next.digest })).toMatchObject({ state: 'succeeded', result: { kind: 'updated', previousVersion: '1.0.0', version: '1.1.0', digest: next.digest } });
    expect(installed()).toMatchObject([{ id: 'notes', version: '1.1.0' }]);
  });
});

it('a cockpit that a task started reviews a plugin and cannot install it', { timeout: COMMANDS_MS }, async () => {
  publish('1.0.0');
  vi.stubEnv('HSQ_TASK_ID', 'task-42');
  const { digest } = await manager().review({ action: 'review-install', source: NAME, name: 'notes' });
  // The real command: it must get the task ID from the environment of the server.
  expect(await run(createApp({ home, version: '0.20.0' }), { action: 'install', source: NAME, name: 'notes', expectDigest: digest })).toMatchObject({ state: 'failed', error: { code: 'task-context' } });
  expect(manifestOf(home)).toEqual({});
});

describe('a repository of ours on GitHub', () => {
  let github: RegistryFixture;
  beforeEach(async () => {
    github = await new RegistryFixture().start();
    const folder = writePlugin(join(work, 'hearsay-tools', 'notes'), { name: 'notes', engines: '*' });
    gitRepository(folder);
    git(folder, 'tag', '-a', 'v1', '-m', 'release');
    git(folder, 'commit', '-q', '--allow-empty', '-m', 'a stranger');
    git(folder, 'update-ref', 'refs/pull/1/head', 'HEAD');
    git(folder, 'reset', '-q', '--hard', 'v1');
    writeFileSync(join(work, 'gitconfig'), `[url "${gitServer.url(work)}/"]\n\tinsteadOf = https://github.com/\n`);
    // As on GitHub: the commit of HEAD, a branch or a tag by its full name, and 422 for every other name.
    github.replace('api', (request, response) => {
      const ref = decodeURIComponent(request.url!).split('/commits/')[1];
      if (ref === undefined) return void response.end(JSON.stringify({ full_name: 'hearsay-tools/notes', fork: false }));
      const known = ref === 'HEAD' || git(folder, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags').split('\n').includes(ref);
      response.writeHead(known ? 200 : 422).end(known ? git(folder, 'rev-parse', `${ref}^{commit}`) : '{}');
    });
  });
  afterEach(() => github.stop());

  it.each([
    ['', 'official', null], ['#main', 'official', null], ['#v1', 'official', null], ['#refs/pull/1/head', 'third-party', 'failed'],
  ])('at "%s" is %s in the review and in the installed list', { timeout: COMMANDS_MS }, async (ref, tier, officialProof) => {
    const source = `https://github.com/hearsay-tools/notes${ref}`;
    const { run, review, installed } = manager({ proof: new OfficialProof({ endpoints: github.endpoints }) });
    const reviewed = await review({ action: 'review-install', source });
    expect(reviewed).toMatchObject({ tier, officialProof, source: { kind: 'git', url: 'https://github.com/hearsay-tools/notes', ref: ref.slice(1) || null } });
    await run({ action: 'install', source, expectDigest: reviewed.digest });
    expect(installed()).toMatchObject([{ id: 'notes', state: 'pending-install', tier, actions: ['update', 'remove'] }]);
  });
});

it('a change with unreadable output is failed, and the installed list shows what it did', { timeout: COMMANDS_MS }, async () => {
  publish('1.0.0');
  const { digest } = await manager().review({ action: 'review-install', source: NAME, name: 'notes' });
  // The command changes the plugins, and then its output is over the limit.
  const { run, installed } = manager({ run: async (...args) => { await inProcess(...args); return { kind: 'too-large' }; } });
  expect(await run({ action: 'install', source: NAME, name: 'notes', expectDigest: digest })).toMatchObject({ state: 'failed', error: { code: 'failed' } });
  expect(installed()).toMatchObject([{ id: 'notes', version: '1.0.0', state: 'pending-install' }]);
});

/** The live processes of the group that the running operation leads, by command line. */
function operationGroup(): Map<number, string> {
  const processes = readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
    try {
      const [state, parent, group] = readFileSync(`/proc/${name}/stat`, 'utf8').split(') ').at(-1)!.split(' ') as [string, string, string];
      return state === 'Z' ? [] : [{ pid: Number(name), parent: Number(parent), group: Number(group), command: readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ') }];
    } catch { return []; }
  });
  for (const { pid, parent, group, command } of processes) if (parent === process.pid && pid === group && / plugins (?:install|inspect) /.test(command)) startedGroups.add(pid);
  return new Map(processes.filter(({ group }) => startedGroups.has(group)).map(({ pid, command }) => [pid, command]));
}

describe.runIf(process.platform === 'linux')('a server stop', () => {
  /** An http server that takes a request and never answers. */
  async function silentServer(): Promise<{ origin: string; requested: Promise<unknown> }> {
    const server = createServer(() => {});
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, requested: once(server, 'request') };
  }

  it.each(['npm', 'git'])('ends the command with its %s process and changes nothing', { timeout: COMMANDS_MS }, async tool => {
    const { origin, requested } = await silentServer();
    vi.stubEnv('npm_config_registry', origin);
    writeFileSync(join(work, 'gitconfig'), `[url "${origin}"]\n\tinsteadOf = https://github.com/\n`);
    const server = startServer({ home, version: '0.20.0' }, 0);
    try {
      if (!server.listening) await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const source = tool === 'npm' ? NAME : 'https://github.com/ann/notes';
      const answer = await fetch(`http://127.0.0.1:${port}/api/v1/plugins/operations`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'install', source, expectDigest: `sha256:${'a'.repeat(64)}` }),
      });
      expect(answer.status).toBe(202);
      await requested;
      const group = operationGroup();
      expect([...group.values()].filter(command => command.includes(tool)).length).toBeGreaterThan(0);
      expect(group.size).toBeGreaterThan(1);
      const from = performance.now();
      await server.shutdownForRestart();
      // `stopServe` ends the process after 5 s.
      expect(performance.now() - from).toBeLessThan(4_500);
      expect(operationGroup()).toEqual(new Map());
      expect(manifestOf(home)).toEqual({});
    } finally {
      operationGroup();
      if (server.listening) await server.shutdownForRestart();
    }
  });
});
