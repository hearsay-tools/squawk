import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { runtimeImports } from '../core/module-imports.testkit.ts';
import type { CgroupFs } from '../core/os-cgroup.ts';
import { Home } from '../home/home.ts';
import { runIds } from '../runs/run-store.testkit.ts';
import type { RunRecord } from '../runs/store.ts';
import { allowLaunches } from '../test-launch-guard.testkit.ts';
import type { WorkflowDef } from '../workflows/types.ts';

/**
 * An external execution provider, end to end (ADR 0090). Two plain-JS plugins sit in
 * `<config>/plugins/`, outside the repository: a runner and the provider that wraps its processes.
 * Each `boot()` is a fresh module graph that boots as `hsq` does, so each one is a restart. The
 * tasks run through the headless entry of `hsq run`, which has no option for a policy: the manager
 * it builds adds the policy an operator's `POST /runs` would name.
 */

// The preview case supervises a real dev server, a short echo command, on purpose (hearsay-tools/squawk#2369).
allowLaunches('dev-server');

const fixtures = fileURLToPath(new URL('./__fixtures__', import.meta.url));
const PROVIDER = 'ext-box';
const AGENT_STEP: WorkflowDef['steps'][number] = { id: 'work', prompt: '{{task}}' };
const AGENT: WorkflowDef = { name: 'boxed', source: 'built-in', steps: [AGENT_STEP] };
const CHECKED: WorkflowDef = { ...AGENT, steps: [{ id: 'verify', command: 'echo "$EXT_BOX" > checked.txt' }, AGENT_STEP] };

let root: string;
let home: Home;
let repo: string;
let log: string;
let cgroups: string;

interface BoxRecord { purpose?: string; command?: string[]; cgroups?: string[]; env?: string; writable?: string[]; disposed?: string }
const boxLog = (): BoxRecord[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as BoxRecord) : []);

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

beforeEach(() => {
  // Automatic naming starts the runner outside the task, so without the policy.
  vi.stubEnv('HSQ_AUTONAME', '0');
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-external-execution-')));
  home = Home.sandbox(join(root, 'home'));
  log = join(root, 'box.ndjson');
  cgroups = join(root, 'cgroups');
  mkdirSync(cgroups);
  mkdirSync(home.plugins, { recursive: true });
  for (const name of ['external-runner', 'external-execution']) cpSync(join(fixtures, name), join(home.plugins, name), { recursive: true });
  repo = join(root, 'repo');
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init');
  mkdirSync(join(repo, '.ai/squawk'), { recursive: true });
  writeFileSync(join(repo, '.ai/squawk/config.json'), JSON.stringify({
    reviewGate: true, defaultRunner: 'ext-runner',
    worktreeSetup: { commands: ['echo "$EXT_BOX" > setup.txt'] },
    worktreeTeardown: { commands: [`echo "$EXT_BOX" > '${join(root, 'teardown.txt')}'`] },
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock('../core/os-cgroup.ts');
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const CGROUP_ROOT = '/sys/fs/cgroup';

/** The cgroup filesystem in the plain folder `cgroups`: a shell that enters a cgroup writes its
 *  `cgroup.procs` there. No host has to delegate a real one. */
function useFolderCgroups(): void {
  vi.doMock('../core/os-cgroup.ts', async original => {
    const actual = await original<typeof import('../core/os-cgroup.ts')>();
    const local = (path: string) => path.replace(CGROUP_ROOT, cgroups);
    const real = actual.realCgroupFs;
    const realCgroupFs: CgroupFs = {
      readFile: path => real.readFile(local(path)), writeFile: (path, data) => real.writeFile(local(path), data),
      mkdir: path => real.mkdir(local(path)), rmdir: path => real.rmdir(local(path)), isDir: path => real.isDir(local(path)),
      children: path => real.children(local(path)).map(child => child.replace(cgroups, CGROUP_ROOT)),
    };
    return { ...actual, realCgroupFs, cgroupCommand: (path: string, file: string, args: readonly string[]) => actual.cgroupCommand(local(path), file, args) };
  });
}

async function boot() {
  vi.resetModules();
  useFolderCgroups();
  const { bootRuntime } = await import('../boot.ts');
  const warnings: string[] = [];
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { warnings.push(String(chunk)); return true; });
  try { await bootRuntime({ pluginsDir: home.plugins }); } finally { write.mockRestore(); }
  const { setHostScope } = await import('../task-scope/task-scopes.ts');
  const { setSessionContainment } = await import('../core/session-containment.ts');
  setHostScope({ backend: 'cgroup', base: CGROUP_ROOT });
  setSessionContainment({ backend: 'cgroup', base: CGROUP_ROOT });
  const { RunStore } = await import('../runs/store.ts');
  const { projectPaths } = await import('../project-paths.ts');
  const open = () => RunStore.open(projectPaths(repo).write, { keepLive: true });

  /** Runs one task under the policy until it settles. */
  const runTask = async (workflow: WorkflowDef, config: Record<string, unknown> = {}): Promise<{ run: RunRecord; output: string }> => {
    const { defaultHeadlessDeps, runHeadless } = await import('../headless-run.ts');
    const { openStore } = await import('../project-commands.ts');
    const { taskCleanups } = await import('../workspaces/task-cleanup.ts');
    const executionPolicy = { provider: PROVIDER, config: { log, cgroups, ...config } };
    class PolicyManager extends defaultHeadlessDeps.RunManager {
      override startRun(...[definition, input, request]: Parameters<InstanceType<typeof defaultHeadlessDeps.RunManager>['startRun']>) {
        return super.startRun(definition, { ...input, executionPolicy }, request);
      }
    }
    const output: string[] = [];
    const print = (line: string) => { output.push(line); };
    await runHeadless(home, repo, 'write the note', workflow.name, undefined, {}, {
      ...defaultHeadlessDeps,
      RunManager: PolicyManager,
      loadWorkflows: async () => ({ workflows: [workflow], issues: [] }),
      process: Object.assign(new EventEmitter(), { platform: process.platform, pid: process.pid, kill: () => true, exitCode: undefined }) as unknown as NodeJS.Process,
      console: { log: print, error: print } as unknown as Console,
      initWorkspace: async () => undefined, openStore, onTerminal: () => false, workerCleanup: taskCleanups(),
    });
    const store = open();
    try {
      const newest = runIds(store)[0];
      const run = newest === undefined ? undefined : store.getRun(newest);
      if (!run) throw new Error(`hsq run started no task: ${output.join('\n')}`);
      return { run, output: output.join('\n') };
    } finally { store.close(); }
  };
  return { warnings: warnings.join(''), open, runTask };
}

// Linux only: `/bin/sh` places a command in a cgroup there.
// bound: a hang guard for each case, which boots Squawk and runs one short task.
describe.runIf(process.platform === 'linux')('an external plain-JS execution provider in <config>/plugins/', { timeout: 120_000 }, () => {
  it('imports Squawk through the plugin entry only', () => {
    const specifiers = ['index.mjs', 'box.mjs'].flatMap(file => runtimeImports(readFileSync(join(fixtures, 'external-execution', file), 'utf8'), file));
    expect(specifiers.filter(specifier => !specifier.startsWith('node:'))).toEqual(['@hearsay-tools/squawk/plugin']);
  });

  it('wraps every command of its task, inside the cgroup of the task', async () => {
    const { warnings, open, runTask } = await boot();
    expect(warnings).toBe('');
    const { run, output } = await runTask(CHECKED);
    expect(run.status, output).toBe(RUN_STATUS.review);
    expect(readFileSync(join(run.worktreePath!, 'setup.txt'), 'utf8')).toBe('worktree-setup\n');
    expect(existsSync(join(run.worktreePath!, 'EXTERNAL_RUNNER.md'))).toBe(true);
    expect(readFileSync(join(run.worktreePath!, 'checked.txt'), 'utf8')).toBe('workflow-check\n');

    const store = open();
    try {
      const { DevServer } = await import('../features/preview/dev-server.ts');
      const preview = new DevServer({
        server: { port: 0, command: 'echo "preview in $EXT_BOX"', label: 'boxed', registeredAt: run.createdAt, answeredAtRegistration: false },
        worktreePath: run.worktreePath!, dir: join(root, 'preview'), scope: store.taskExecutions.spawnScope(run.id, { recordExecutionProcess: false }),
      });
      const exited = new Promise<void>(resolve => { preview.on('state', state => { if (state === 'exited') resolve(); }); });
      preview.start();
      await exited;
      expect(preview.logTail()).toEqual(['preview in preview']);
      await preview.stop('release');

      const { removeTaskWorkspace } = await import('../workspaces/task-removal.ts');
      const removed = await removeTaskWorkspace(repo, store, run.id, {
        mode: 'remove', home, stopActive: false, stopScope: false, discardWork: true, allowHeadOffTaskBranch: true, removeBranch: true,
      });
      expect(removed).toMatchObject({ state: 'complete' });
      expect(removed).not.toHaveProperty('teardownWarning');
    } finally { store.close(); }
    expect(readFileSync(join(root, 'teardown.txt'), 'utf8')).toBe('worktree-teardown\n');

    const records = boxLog();
    const commands = records.filter(record => record.purpose);
    expect(commands.map(record => record.purpose)).toEqual(['worktree-setup', 'workflow-check', 'agent-session', 'preview', 'worktree-teardown']);
    const taskCgroup = `squawk-worker-${run.id}`;
    for (const { purpose, command, cgroups: entered, env, writable } of commands) {
      // The box received the plain command, so the placing shell is outside it.
      expect(command![0]).toBe(purpose === 'agent-session' ? process.execPath : purpose === 'preview' ? '/bin/sh' : 'bash');
      expect(command!.join(' ')).not.toContain('cgroup.procs');
      expect(entered).toEqual([purpose === 'agent-session' ? expect.stringMatching(new RegExp(`^${taskCgroup}/squawk-session-`)) : taskCgroup]);
      expect(env).toBe(purpose);
      expect(writable).toEqual(purpose === 'agent-session' ? [expect.any(String)] : undefined);
    }
    expect(records.filter(record => record.disposed)).toEqual([{ disposed: 'ext-runner' }]);
  });

  it.each(['prepare', 'wrap'])('starts no agent when %s throws', async fail => {
    const { runTask } = await boot();
    const { run } = await runTask(AGENT, { fail });
    expect(run).toMatchObject({
      status: RUN_STATUS.failed,
      error: expect.stringContaining(`Execution policy '${PROVIDER}' refused to start the process: ${fail} failed: ext-box cannot ${fail}`),
    });
    expect(boxLog().filter(record => record.purpose === 'agent-session')).toEqual([]);
    expect(existsSync(join(run.worktreePath!, 'EXTERNAL_RUNNER.md'))).toBe(false);
  });

  it.each([
    ['is removed', () => { rmSync(join(home.plugins, 'external-execution'), { recursive: true }); }],
    ['fails to load', () => { writeFileSync(join(home.plugins, 'external-execution', 'index.mjs'), "export default function setup() { throw new Error('ext-box: no user namespaces'); }\n"); }],
  ])('starts nothing for the task when the plugin %s', async (_name, breakPlugin) => {
    breakPlugin();
    const { runTask } = await boot();
    const { run, output } = await runTask(CHECKED);
    expect(run.status).toBe(RUN_STATUS.failed);
    expect(output).toContain(`Execution policy '${PROVIDER}' refused to start the process: no loaded plugin registers this execution provider`);
    expect(boxLog()).toEqual([]);
    for (const file of ['setup.txt', 'checked.txt', 'EXTERNAL_RUNNER.md']) expect(existsSync(join(run.worktreePath!, file))).toBe(false);

    const agent = await runTask(AGENT);
    expect(agent.run).toMatchObject({ status: RUN_STATUS.failed, error: expect.stringContaining(`Execution policy '${PROVIDER}' refused`) });
    expect(existsSync(join(agent.run.worktreePath!, 'EXTERNAL_RUNNER.md'))).toBe(false);
  });
});
