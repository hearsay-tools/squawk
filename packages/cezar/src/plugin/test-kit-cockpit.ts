/**
 * A real cockpit for the browser tests of a plugin, in the server test kit. It starts the Squawk
 * that this file belongs to, with a temporary home that has only the plugin.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { productEnv } from '../core/product-env.ts';
import { SessionDescendants } from '../core/session-descendants.ts';
import { spawnDetached, stopGroup } from '../detached-process.ts';
import { squawkInvocation } from '../home/squawk-command.ts';
import { runningSquawkVersion } from './loader.ts';
import { packPlugin } from './plugin-project.ts';
import { PluginSourceError, type CommandRunner } from './sources.ts';

export interface PluginTestCockpitOptions {
  /** The folder of the built plugin. Default: `HSQ_PLUGIN_DIR`, which `hsq plugins compat` sets, or the current folder. */
  readonly plugin?: string;
  /** Folder of mock agent executables to put first on the server's PATH. */
  readonly binDir?: string;
}

export interface PluginTestCockpit {
  /** The address of the cockpit, such as `http://127.0.0.1:41234`. */
  readonly origin: string;
  /** The id of the one project. It is a Git repository with one commit. */
  readonly project: string;
  /** The installed package: what npm publishes from the plugin's folder, unpacked in a temporary folder. */
  readonly pluginDir: string;
  /** The version of the Squawk that runs the cockpit. */
  readonly squawkVersion: string;
  /** Read `/api/v1<path>` as JSON. Rejects when the status is not 2xx. */
  get(path: string): Promise<unknown>;
  /** Start a quick task on the named runner and return the task id, without waiting for completion. */
  startTask(input: { runner: string; task: string; model?: string; effort?: string }): Promise<string>;
  /** Request cancellation. False if the task was not running. */
  cancelTask(id: string): Promise<boolean>;
  /** Stop the cockpit and every process that it started, and remove its files. */
  close(): Promise<void>;
}

/** An agent that has a login and fails each turn, so that a task starts, ends and changes its status with no model. */
const FAILING_AGENT = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('2.1.0 (Claude Code)');
else if (args[0] === 'auth') console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
else process.exit(1);
`;

/** Ends the cockpit's process group when the test process ends in any way: that closes the other side of its stdin. */
const STOP_WITH_PARENT = `data:text/javascript,${encodeURIComponent(
  "import { isMainThread } from 'node:worker_threads'; if (isMainThread) process.stdin.on('end', () => process.kill(0, 'SIGTERM')).resume();",
)}`;

// Together these are shorter than the limit of a usual browser test, so a start that hangs still cleans up.
const STEP_LIMIT_MS = 30_000;
const REQUEST_LIMIT_MS = 10_000;
const STOP_LIMIT_MS = 10_000;
const KILL_LIMIT_MS = 2_000;

/**
 * The whole environment of the cockpit. It copies only `PATH` from the caller, so neither the home, the task
 * nor a login of the caller reaches the cockpit or the plugin.
 */
function cockpitEnv(home: string, agent: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: home, HSQ_HOME: home, CEZ_HOME: home, HSQ_CLAUDE_BIN: agent, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

const run: CommandRunner = async (command, args, { cwd, env }) => {
  try {
    return await promisify(execFile)(command, [...args], { cwd, env, timeout: STEP_LIMIT_MS });
  } catch (error) {
    const { message, stdout = '', stderr = '' } = error as Error & { stdout?: string; stderr?: string };
    throw new PluginSourceError(`${message}\n${stdout}${stderr}`.trim());
  }
};

/** The address that `hsq serve` prints when it listens, and all that it printed until now. */
function address(server: ChildProcess): Promise<{ origin: string; printed: () => string }> {
  return new Promise((found, reject) => {
    let output = '';
    const fail = (reason: string) => { clearTimeout(limit); reject(new Error(`hsq serve ${reason}:\n${output}`)); };
    const limit = setTimeout(() => { fail(`printed no address in ${STEP_LIMIT_MS / 1000} seconds`); }, STEP_LIMIT_MS);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const url = /cockpit → (http:\/\/\S+)\s/.exec(output)?.[1];
      if (url) { clearTimeout(limit); found({ origin: url, printed: () => output }); }
    };
    server.stdout!.on('data', read);
    server.stderr!.on('data', read);
    server.once('error', error => { fail(`did not start: ${error.message}`); });
    server.once('exit', (code, signal) => { fail(`ended with ${signal ?? `code ${code}`}`); });
  });
}

/**
 * End the cockpit and what it started, and return what still runs. `hsq serve` does not wait for its checks
 * of the installed agent CLIs, which would write to the removed home again. They are in its process group. An
 * agent session leads its own group, so a snapshot finds it; a process that detaches before the snapshot can escape.
 */
async function stop(server: ChildProcess): Promise<string[]> {
  if (server.pid === undefined) return [];
  // The pid of a server that ended can name another process.
  const started = server.exitCode === null && server.signalCode === null ? new SessionDescendants(server) : undefined;
  started?.capture();
  const ended = await stopGroup({ pid: server.pid, child: server }, { graceMs: STOP_LIMIT_MS });
  const limit = performance.now() + KILL_LIMIT_MS;
  const kill = () => {
    // A process that still runs can start another one.
    started?.capture();
    return started?.signal('SIGKILL') ?? [];
  };
  let pids = kill();
  while (pids.length > 0 && performance.now() < limit) {
    await delay(20);
    pids = kill();
  }
  return [...(ended ? [] : [`group ${server.pid}`]), ...pids.map(String)];
}

function taskClient(origin: string, project: string): Pick<PluginTestCockpit, 'startTask' | 'cancelTask'> {
  const post = async (suffix: string, body: object) => {
    const path = `/api/v1/p/${project}/runs${suffix}`;
    const response = await fetch(origin + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_LIMIT_MS),
    });
    if (!response.ok) throw new Error(`POST ${path} answered ${response.status}: ${await response.text()}`);
    return response.json();
  };
  return {
    async startTask({ runner, task, model, effort }) {
      if (!runner?.trim()) throw new Error('A runner is required');
      const run = await post('', { workflow: 'quick-task', runner, task, model, effort }) as { id: string };
      return run.id;
    },
    async cancelTask(id) {
      const result = await post(`/${encodeURIComponent(id)}/cancel`, {}) as { cancelled: boolean };
      return result.cancelled;
    },
  };
}

/**
 * Start a cockpit on a free port of this computer, with a temporary home, the plugin packed as npm
 * publishes it and installed as `hsq plugins install` does it, one project and an agent that fails
 * each turn. It never uses the home, the task or a login of the caller, so it also works inside a
 * Squawk task (ADR 0091). Call `close()` at the end. It runs on Linux and macOS.
 */
export async function startPluginTestCockpit(options: PluginTestCockpitOptions = {}): Promise<PluginTestCockpit> {
  const plugin = resolve(options.plugin ?? (productEnv('PLUGIN_DIR') || '.'));
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hsq-plugin-cockpit-'));
  const [home, project, agent] = [join(dir, 'home'), join(dir, 'project'), join(dir, 'claude')];
  let server: ChildProcess | undefined;
  const close = async () => {
    const running = server ? await stop(server) : [];
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      if (running.length === 0) throw error;
    }
    if (running.length > 0) throw new Error(`The test cockpit could not end these processes: ${running.join(', ')}. Its folder is ${dir}`);
  };
  try {
    for (const folder of [home, project]) mkdirSync(folder);
    writeFileSync(agent, FAILING_AGENT);
    chmodSync(agent, 0o755);
    const env = cockpitEnv(home, agent);
    const [node, ...hsq] = squawkInvocation();
    await run('git', ['init', '-q', '-b', 'main'], { cwd: project, env });
    await run('git', ['commit', '-q', '--allow-empty', '-m', 'Start'], { cwd: project, env });
    const pluginDir = await packPlugin(plugin, join(dir, 'plugin'), { run, env });
    await run(node, [...hsq, 'plugins', 'install', pluginDir, '--yes'], { cwd: dir, env });
    if (options.binDir) env.PATH = [resolve(options.binDir), env.PATH].filter(Boolean).join(delimiter);
    server = spawnDetached(node, ['--import', STOP_WITH_PARENT, ...hsq, 'serve', '--repo', project, '--port', '0', '--no-open'], { cwd: project, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const { origin, printed } = await address(server);
    const get = async (path: string): Promise<unknown> => {
      const response = await fetch(`${origin}/api/v1${path}`, { signal: AbortSignal.timeout(REQUEST_LIMIT_MS) });
      if (!response.ok) throw new Error(`GET ${path} answered ${response.status}: ${await response.text()}`);
      return response.json();
    };
    // The plugin is the only one that can fail here. Its error is in the output, which health does not send.
    const { plugins } = await get('/health') as { plugins: { failed: ReadonlyArray<{ error: string }> } };
    if (plugins.failed.length > 0) throw new Error(`hsq serve did not load the plugin: ${plugins.failed[0]!.error}\n${printed()}`);
    const { projects } = await get('/projects') as { projects: ReadonlyArray<{ id: string }> };
    const projectId = projects[0]!.id;
    return { origin, project: projectId, pluginDir, squawkVersion: runningSquawkVersion(), get, close, ...taskClient(origin, projectId) };
  } catch (error) {
    await close().catch((unclean: unknown) => { throw new AggregateError([error, unclean], `${String(error)}\n${String(unclean)}`); });
    throw error;
  }
}
