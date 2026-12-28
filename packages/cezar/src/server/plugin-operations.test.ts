import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pluginOperationSchema, pluginsInstalledResponseSchema, type PluginOperation, type PluginOperationRequest } from '@open-mercato/cezar-contract/plugin-management';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { Home } from '../home/home.ts';
import { squawkInvocation } from '../home/squawk-command.ts';
import { storeRoot } from '../home/store.testkit.ts';
import { RegistryFixture } from '../plugin-marketplace/discovery/registry-fixture.testkit.ts';
import { runPluginCommand } from '../plugin-marketplace/manage/child-process.ts';
import { PluginManagement, type PluginManagementOptions } from '../plugin-marketplace/manage/management.ts';
import { NpmRegistry } from '../plugin-marketplace/manage/npm-registry.testkit.ts';
import { OfficialProof } from '../plugin-marketplace/manage/official-proof.ts';
import { git, gitEnv, gitRepository, gitServer, installFixtures, manifestOf, packFolder, work, writePlugin, type PluginFiles } from '../plugin/installer.testkit.ts';
import { PLUGIN_FAILURE_TEXT } from '../plugin/loader.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { serverAppLifecycle } from './plugin-server-hooks.ts';
import { createApp } from './server.ts';
import { startServer } from './start-server.ts';

/** The management routes with the real `hsq plugins` command, npm and git, against registries on loopback. */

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
async function review(app: App, body: PluginOperationRequest) {
  const operation = await run(app, body);
  if (operation.state !== 'succeeded' || operation.result.kind !== 'review') throw new Error(JSON.stringify(operation));
  return operation.result.review;
}
// bound: a hang guard for several starts of the real command, one after another.
const COMMANDS_MS = 180_000;

describe('a plugin from npm', () => {
  it('is reviewed, installed, updated and removed with only the reviewed files', { timeout: COMMANDS_MS }, async () => {
    const app = createApp({ home, version: '0.20.0' });
    publish('1.0.0');
    const first = await review(app, { action: 'review-install', source: NAME, name: 'my-notes' });
    expect(first).toMatchObject({
      id: 'my-notes', packageName: NAME, version: '1.0.0', squawkEngine: '*', tier: 'third-party', officialProof: null, previous: null, unchanged: false,
      source: { kind: 'npm', spec: NAME, packageName: NAME, integrity: registry.integrity(NAME, '1.0.0') },
    });
    expect(await installed(app)).toEqual([]);

    // The registry has another version after the review.
    publish('1.1.0', { files: { 'new.txt': 'new' } });
    const install = { action: 'install', source: NAME, name: 'my-notes', expectDigest: first.digest } as const;
    expect(await run(app, install)).toMatchObject({ state: 'failed', error: { code: 'digest-mismatch', text: 'The package changed after your review. Review it again.' } });
    expect(manifestOf(home)).toEqual({});
    expect(await run(app, { ...install, source: `${NAME}@1.0.0` })).toMatchObject({ state: 'succeeded', result: { kind: 'installed', id: 'my-notes', version: '1.0.0', digest: first.digest } });
    expect(await installed(app)).toMatchObject([{ id: 'my-notes', packageName: NAME, version: '1.0.0', loadedVersion: null, state: 'pending-install', tier: 'third-party', actions: ['update', 'remove'] }]);
    expect(await run(app, { ...install, source: `${NAME}@1.0.0` })).toMatchObject({ state: 'failed', error: { code: 'id-taken' } });

    const same = await review(app, { action: 'review-update', id: 'my-notes' });
    expect(same).toMatchObject({ version: '1.0.0', previous: { version: '1.0.0', digest: first.digest }, unchanged: true });
    expect(await run(app, { action: 'update', id: 'my-notes', expectDigest: same.digest })).toMatchObject({ state: 'succeeded', result: { kind: 'unchanged', version: '1.0.0' } });

    expect(await run(app, { action: 'remove', id: 'my-notes' })).toMatchObject({ state: 'succeeded', result: { kind: 'removed', id: 'my-notes' } });
    expect(await installed(app)).toEqual([]);
    expect(await run(app, { action: 'update', id: 'my-notes', expectDigest: same.digest })).toMatchObject({ state: 'failed', error: { code: 'not-installed' } });
  });

  it('is updated to a new version', { timeout: COMMANDS_MS }, async () => {
    const app = createApp({ home, version: '0.20.0' });
    publish('1.0.0');
    const { digest } = await review(app, { action: 'review-install', source: NAME, name: 'notes' });
    await run(app, { action: 'install', source: NAME, name: 'notes', expectDigest: digest });
    publish('1.1.0');
    const next = await review(app, { action: 'review-update', id: 'notes' });
    expect(next).toMatchObject({ version: '1.1.0', previous: { version: '1.0.0', digest }, unchanged: false });
    expect(await run(app, { action: 'update', id: 'notes', expectDigest: digest })).toMatchObject({ state: 'failed', error: { code: 'digest-mismatch' } });
    expect(await run(app, { action: 'update', id: 'notes', expectDigest: next.digest })).toMatchObject({ state: 'succeeded', result: { kind: 'updated', previousVersion: '1.0.0', version: '1.1.0', digest: next.digest } });
    expect(await installed(app)).toMatchObject([{ id: 'notes', version: '1.1.0' }]);
  });
});

it('a cockpit that a task started reviews a plugin and cannot install it', { timeout: COMMANDS_MS }, async () => {
  const app = createApp({ home, version: '0.20.0' });
  publish('1.0.0');
  vi.stubEnv('HSQ_TASK_ID', 'task-42');
  const { digest } = await review(app, { action: 'review-install', source: NAME, name: 'notes' });
  expect(await run(app, { action: 'install', source: NAME, name: 'notes', expectDigest: digest })).toMatchObject({ state: 'failed', error: { code: 'task-context' } });
});

/** Run one operation on a manager without a server. */
async function manage(options: Partial<PluginManagementOptions>, ...requests: PluginOperationRequest[]) {
  const view = { hostDetails: false };
  const management = new PluginManagement({ home, loadReport: () => ({ folders: [], loaded: [], failed: [] }), failureText: PLUGIN_FAILURE_TEXT, ...options });
  for (const request of requests) {
    expect(management.start(request, view).ok).toBe(true);
    // bound: a hang guard for one start of the command from source.
    await vi.waitFor(() => { expect(management.current(view)!.state).not.toBe('running'); }, { timeout: 60_000 });
  }
  return { operation: management.current(view)!, installed: management.installed(view).plugins };
}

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
    const proof = new OfficialProof({ endpoints: github.endpoints });
    const { operation } = await manage({ proof }, { action: 'review-install', source });
    if (operation.state !== 'succeeded' || operation.result.kind !== 'review') throw new Error(JSON.stringify(operation));
    expect(operation.result.review).toMatchObject({ tier, officialProof, source: { kind: 'git', url: 'https://github.com/hearsay-tools/notes', ref: ref.slice(1) || null } });
    const { installed: plugins } = await manage({ proof }, { action: 'install', source, expectDigest: operation.result.review.digest });
    expect(plugins).toMatchObject([{ id: 'notes', state: 'pending-install', tier, actions: ['update', 'remove'] }]);
  });
});

it('a change with unreadable output is failed, and the installed list shows what it did', { timeout: COMMANDS_MS }, async () => {
  publish('1.0.0');
  const reviewed = await manage({}, { action: 'review-install', source: NAME, name: 'notes' });
  if (reviewed.operation.state !== 'succeeded' || reviewed.operation.result.kind !== 'review') throw new Error(JSON.stringify(reviewed.operation));
  // The real command, and then more than 1 MiB.
  const loud = `const [file, ...args] = ${JSON.stringify(squawkInvocation())};
    process.exitCode = require('node:child_process').spawnSync(file, [...args, ...process.argv.slice(1)], { stdio: 'inherit' }).status;
    process.stdout.write(' '.repeat(2 * 1024 * 1024));`;
  const run: typeof runPluginCommand = (args, timeoutMs, stop) => runPluginCommand(args, timeoutMs, stop, { invocation: [process.execPath, '-e', loud] });
  const { operation, installed: plugins } = await manage({ run }, { action: 'install', source: NAME, name: 'notes', expectDigest: reviewed.operation.result.review.digest });
  expect(operation).toMatchObject({ state: 'failed', error: { code: 'failed' } });
  expect(plugins).toMatchObject([{ id: 'notes', version: '1.0.0', state: 'pending-install' }]);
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

it('a large install never holds up a timer of the server', { timeout: COMMANDS_MS }, async () => {
  const app = createApp({ home, version: '0.20.0' });
  const folder = writePlugin(join(work, 'package'), { name: NAME, engines: '*' });
  for (let part = 0; part < 20; part += 1) {
    mkdirSync(join(folder, `part-${part}`));
    for (let file = 0; file < 400; file += 1) writeFileSync(join(folder, `part-${part}`, `${file}.bin`), randomBytes(4 * 1024));
  }
  registry.publish(NAME, '1.0.0', packFolder(folder, join(work, 'large.tgz')));
  const { digest } = await review(app, { action: 'review-install', source: NAME, name: 'notes' });
  // The review already downloaded this archive. Force the install to fetch it again.
  vi.stubEnv('npm_config_cache', join(work, 'install-cache'));
  registry.holdArchives = true;
  try {
    const { id } = await start(app, { action: 'install', source: NAME, name: 'notes', expectDigest: digest });
    // bound: wait for the real installer to reach the held download.
    await vi.waitFor(() => expect(registry.downloads).toBeGreaterThan(0), { timeout: 60_000 });
    // The timer must see this install running before the registry sends the remaining bytes.
    const tick = new Promise<PluginOperation | null>(resolve => setTimeout(() => resolve(current(app)), 0));
    expect(await tick).toMatchObject({ id, state: 'running' });
    registry.releaseArchives();
    expect(await completed(app, id)).toMatchObject({ state: 'succeeded', result: { kind: 'installed', digest } });
  } finally {
    registry.releaseArchives();
    await serverAppLifecycle(app)?.onServerStop();
  }
});
