import { projectPaths } from '../../src/project-paths.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { fixtureProcessEnumeration } from '../../src/task-scope/process-enumeration.testkit.ts';
import { readPersistedRuns } from '../../src/runs/run-store.testkit.ts';
import { execFile as execFileCallback, spawn as spawnProcess } from 'node:child_process';
import { access, cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

const execFile = promisify(execFileCallback);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cli = join(packageRoot, 'dist/hsq.js');

test('built worker CLI runs without hsq on PATH; headless provision stays local and exits cleanly', { timeout: 120_000 }, async () => {
  // Squawk may pin TMPDIR under a checkout; ancestor dependencies must not mask
  // a missing dependency in this copied installation.
  const root = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', "cez-worker's-package-"));
  const cwd = join(root, 'empty working directory');
  await mkdir(cwd);
  const cleanEnv = { ...process.env, HSQ_HOME: join(root, 'home'), HSQ_DELEGATION_URL: '', HSQ_DELEGATION_TOKEN: '' };
  try {
    // The absolute installation entry is sufficient; the shell cannot find any hsq executable.
    const command = await execFile(process.execPath, [cli, 'worker', 'inspect', '00000000-0000-4000-8000-000000000000'], {
      cwd, env: { ...cleanEnv, PATH: '' }, timeout: 15_000,
    }).then(result => ({ ...result, code: 0 }), error => ({ stdout: String(error.stdout), stderr: String(error.stderr), code: error.code }));
    assert.equal(command.code, 1);
    assert.equal(JSON.parse(command.stdout).code, 'unavailable_transport');
    assert.doesNotMatch(command.stderr, /Unknown option|Cannot find module/);

    // Exercise the instruction's shell quoting from an installation path containing spaces/apostrophes.
    const copied = join(root, "installation's copy"); await mkdir(copied);
    await cp(join(packageRoot, 'dist'), join(copied, 'dist'), { recursive: true });
    await writeFile(join(copied, 'package.json'), '{"type":"module"}');
    await symlink(join(packageRoot, 'node_modules'), join(copied, 'node_modules'), 'dir');
    const launchPart = await import(pathToFileURL(join(copied, 'dist/features/workers/launch-part.js')).href);
    const invocation: string = launchPart.bundledWorkerInvocation();
    const shell = await execFile('/bin/sh', ['-c', `${invocation} inspect 00000000-0000-4000-8000-000000000000`], {
      cwd, env: { ...cleanEnv, PATH: '' }, timeout: 15_000,
    }).then(result => ({ ...result, code: 0 }), error => ({ stdout: String(error.stdout), stderr: String(error.stderr), code: error.code }));
    assert.equal(shell.code, 1); assert.equal(JSON.parse(shell.stdout).code, 'unavailable_transport');

    const repo = join(root, 'repo'); await mkdir(repo);
    const expectedDataDir = projectPaths(repo).write;
    await execFile('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    await execFile('git', ['config', 'gc.auto', '0'], { cwd: repo });
    await execFile('git', ['config', 'maintenance.auto', 'false'], { cwd: repo });
    await execFile('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'base'], { cwd: repo });
    const run = await execFile(process.execPath, [cli, 'run', 'mock:cezar-done', '--repo', repo], {
      cwd, env: { ...cleanEnv, HSQ_DRY_RUN: '1', HSQ_AUTONAME: '0' }, timeout: 60_000,
    });
    assert.match(run.stdout, /run (done|review)/);
    const records = readPersistedRuns(expectedDataDir);
    assert.equal(records.length, 1); assert.equal(records[0].delegation.role, 'root');
    assert.deepEqual(records[0].delegation.receipts, []);
    assert.doesNotMatch(JSON.stringify(records), /HSQ_DELEGATION_TOKEN|HSQ_DELEGATION_URL/);
  } finally { await rm(root, { recursive: true, force: true }); }
});


// This catches missing installed entry points, lost acceptance receipts, slot-release
// wiring, attribution, and unchecked deletion. The external Claude mock uses the
// existing stream-json golden wire. Host process enumeration is confined to this
// fixture; installed code, process identities, cwd reads and cleanup remain real.
test('installed CLI completes owned-worker lifecycle with lost spawn reply and one slot', { timeout: 120_000 }, async t => {
  if (process.platform === 'linux') {
    const enumeration = t.mock.method(fs, 'readdirSync', fixtureProcessEnumeration());
    syncBuiltinESMExports();
    t.after(() => { enumeration.mock.restore(); syncBuiltinESMExports(); });
  }
  const root = await mkdtemp(join(tmpdir(), "cez-installed-workers-"));
  const saved = { ...process.env };
  let manager: import('../../src/workflows/run.ts').RunManager | undefined;
  let store: import('../../src/runs/store.ts').RunStore | undefined;
  let controller: import('../../src/core/session-controller.ts').CoreSessionController | undefined;
  const { TrackedWork } = await import('../../dist/workflows/run/tracked-work.js') as unknown as typeof import('../../src/workflows/run/tracked-work.ts');
  const work = new TrackedWork();
  const exists = async (path: string) => access(path).then(() => true, () => false);
  async function until(check: () => boolean | Promise<boolean>, label: string) {
    const deadline = Date.now() + 15_000;
    while (!(await check())) {
      assert.ok(Date.now() < deadline, `${label}; runs=${JSON.stringify(store?.queries.listRuns())}`);
      // e2e-wait: condition-poll — retry interval follows the fixture state probe; never signals readiness
      await new Promise(done => setTimeout(done, 20));
    }
  }
  async function cleanup() {
    if (manager && store) {
      for (const run of store.queries.listRuns()) {
        await writeFile(join(root, 'wire', run.id + '.release'), 'teardown');
        manager.cancel(run.id);
      }
      for (const run of store.queries.listRuns()) if (run.delegation?.role === 'worker') assert.equal(await manager.awaitRunTermination(run.id, 15_000), true);
      while (work.pending.size) await Promise.allSettled([...work.pending.keys()]);
      manager.dispose(); store.persistence.flush();
    }
    await controller?.close();
    process.env = saved;
    await rm(root, { recursive: true, force: true });
  }
  try {
    const pack = join(root, 'pack'); const consumer = join(root, "installation's directory");
    await mkdir(pack); await mkdir(consumer);
    const packed = await execFile('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', pack], { cwd: packageRoot });
    const tarball = JSON.parse(packed.stdout)[0].filename as string;
    await writeFile(join(consumer, 'package.json'), '{"private":true}');
    await execFile('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', join(pack, tarball)], { cwd: consumer });
    const installed = join(consumer, 'node_modules/@wjarka/cezarion');
    const load = (file: string) => import(pathToFileURL(join(installed, 'dist', file)).href);
    const { RunStore } = await load('runs/store.js') as typeof import('../../src/runs/store.ts');
    const { Home } = await load('home/home.js') as typeof import('../../src/home/home.ts');
    const { RunManager } = await load('workflows/run.js') as typeof import('../../src/workflows/run.ts');
    const { acquireCiResources } = await load('ci-wait/resources.js') as typeof import('../../src/ci-wait/resources.ts');
    const { createRunner } = await load('core/runner-registry.js') as typeof import('../../src/core/runner-registry.ts');
    const { bootRuntime } = await load('boot.js') as typeof import('../../src/boot.ts');
    await bootRuntime();
    const { CoreSessionController } = await load('core/session-controller.js') as typeof import('../../src/core/session-controller.ts');
    const { createSessionRunsRouter } = await load('server/session-runs-mount.js') as typeof import('../../src/server/session-runs-mount.ts');
    const { bundledWorkerInvocation } = await load('features/workers/launch-part.js') as typeof import('../../src/features/workers/launch-part.ts');
    const { productEnvEntries } = await load('core/product-env.js') as typeof import('../../src/core/product-env.ts');
    const { taskCleanups } = await load('workspaces/task-cleanup.js') as typeof import('../../src/workspaces/task-cleanup.ts');
    const { WorkspaceSemaphore } = await load('workspace/semaphore.js') as typeof import('../../src/workspace/semaphore.ts');
    const { QUICK_TASK_WORKFLOW } = await load('workflows/types.js') as typeof import('../../src/workflows/types.ts');
    const repo = join(root, 'repo'); const wire = join(root, 'wire'); const home = join(root, 'claude-home');
    await mkdir(repo); await mkdir(wire); await mkdir(home);
    const git = (...args: string[]) => execFile('git', args, { cwd: repo });
    await git('init', '-q', '-b', 'main');
    await git('config', 'gc.auto', '0');
    await git('config', 'maintenance.auto', 'false');
    await git('config', 'user.name', 'test'); await git('config', 'user.email', 'test@local');
    await writeFile(join(repo, 'tracked.txt'), 'committed baseline\n');
    await git('add', 'tracked.txt'); await git('commit', '-qm', 'base');
    const baseline = (await git('rev-parse', 'HEAD')).stdout.trim();
    await writeFile(join(repo, 'tracked.txt'), 'dirty parent only\n');
    await writeFile(join(repo, 'untracked.txt'), 'untracked parent only\n');
    const mock = join(root, 'claude-wire.mjs');
    await writeFile(mock, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { existsSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const wire = ${JSON.stringify(wire)};
const id = process.env.HSQ_TASK_ID;
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
// e2e-wait: condition-poll — retry interval follows the fixture state probe; never signals readiness
const sleep = ms => new Promise(done => setTimeout(done, ms));
let turn = 0, queue = Promise.resolve();
emit({ type: 'system', subtype: 'init', session_id: id });
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  const message = JSON.parse(line);
  if (message.type !== 'user') return;
  queue = queue.then(async () => {
    // Claude's --replay-user-messages echo: the model read this line now (#505).
    if (typeof message.uuid === 'string') emit({ type: 'user', isReplay: true, uuid: message.uuid, message: message.message });
    const text = message.message.content.filter(b => b.type === 'text').map(b => b.text).join('\\n');
    appendFileSync(join(wire, id + '.inputs'), JSON.stringify({ text }) + '\\n');
    turn++;
    const parent = text.includes('package parent');
    if (turn === 1) {
      writeFileSync(join(wire, id + '.started'), JSON.stringify({ cwd: process.cwd(), pid: process.pid }));
      while (!existsSync(join(wire, id + '.release'))) await sleep(20);
      if (!parent) writeFileSync('tracked.txt', 'worker change\\n');
    }
    // hearsay-tools/cezarion#2397: the worker finishes through squawk_done over its MCP config.
    const finish = !parent && turn > 1 && text.includes('finish worker');
    const reply = finish ? 'Worker complete' + await (await import(${JSON.stringify(pathToFileURL(join(packageRoot, 'scripts/mock-ci-tool.mjs')).href)})).lifecycleCall('claude', process.argv.slice(2), 'squawk_done', {}) : 'Turn yielded';
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }], usage: { input_tokens: 1, output_tokens: 1 } } });
    emit({ type: 'result', subtype: 'success', result: reply, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 });
  });
});
rl.on('close', () => queue.then(() => process.exit(0)));
`, { mode: 0o755 });
    const selectedHome = Home.sandbox(join(root, 'hsq-home')); process.env.HSQ_DRY_RUN = '1';
    process.env.HSQ_AUTONAME = '0'; process.env.HSQ_REVIEW_GATE = '1';
    process.env.HSQ_CLAUDE_BIN = mock; process.env.CLAUDE_CONFIG_DIR = home;
    delete process.env.HSQ_DELEGATION_TOKEN; delete process.env.HSQ_DELEGATION_URL;
    store = RunStore.open(projectPaths(repo).write, { keepLive: true });
    const semaphore = new WorkspaceSemaphore({ home: selectedHome, initial: { maxParallel: 1 } });
    manager = new RunManager(store, repo, { home: selectedHome, createRunner, semaphore, work, acquireCiResources });
    // Observe the real launch session without replacing its identity, environment,
    // instructions, credential generation, or revocation behavior.
    const environments = new Map<string, Record<string, string>>();
    const setSession = manager.setLaunchSession.bind(manager);
    manager.setLaunchSession = attachment => setSession({
      ...attachment,
      session: {
        ...attachment.session,
        issueCredential: (projectId, runId, generation) => {
          const token = attachment.session.issueCredential(projectId, runId, generation);
          environments.set(runId, {
            ...productEnvEntries('DELEGATION_URL', attachment.session.url),
            ...productEnvEntries('DELEGATION_TOKEN', token),
          });
          return token;
        },
      },
    });

    controller = await CoreSessionController.start({
      cleanup: taskCleanups(),
      buildTaskRoutes: createSessionRunsRouter({
        home: selectedHome,
        modelCatalog: { get: async () => ({ runner: 'claude', status: 'unavailable', source: 'cache', models: [], stale: false, updatedAt: new Date(0).toISOString() }) },
        providerStatus: async () => ({ providers: [], discoveredAt: new Date(0).toISOString() }),
        workerCleanup: taskCleanups(),
      }),
    });
    controller.attachProject({ home: selectedHome, id: 'package-project', root: repo, dataDir: projectPaths(repo).write, store, manager });
    const parent = manager.startRun(QUICK_TASK_WORKFLOW, { task: 'package parent', runner: 'claude', worktree: false });
    await until(() => exists(join(wire, parent.id + '.started')), 'parent process starts');
    const invocation = bundledWorkerInvocation();
    assert.ok(invocation.includes(installed.replaceAll("'", "'\\''")), 'provisioned invocation points inside installed tarball');
    const command = async (args: string[], discard = false) => {
      const parentEnv = environments.get(parent.id);
      assert.ok(parentEnv);
      assert.deepEqual(Object.keys(parentEnv).sort(), ['HSQ_DELEGATION_TOKEN', 'HSQ_DELEGATION_URL']);
      const quoted = args.map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
      const env: NodeJS.ProcessEnv = { ...process.env, ...parentEnv, PATH: '' };
      for (const name of Object.keys(env)) {
        if (/^CEZ_/i.test(name)) delete env[name];
      }
      const result = await execFile('/bin/sh', ['-c', `${invocation} ${quoted}`], {
        cwd: consumer, env, timeout: 45_000,
      });
      assert.equal(result.stderr, '');
      return discard ? undefined : JSON.parse(result.stdout);
    };
    const request = randomUUID(); const spawn = ['spawn', '--baseline', 'parent-head', '--request-id', request, 'package worker'];
    await command(spawn, true); // Deliberately lose the accepted response before the caller sees its ID.
    const receipt = store.getRun(parent.id)!.delegation;
    assert.equal(receipt?.role, 'root'); if (receipt?.role !== 'root') throw Error('missing root');
    assert.equal(receipt.receipts.length, 1);
    const workerId = receipt.receipts[0]!.workerId;
    assert.equal(store.getRun(workerId)?.status, 'queued'); assert.equal(semaphore.busy(), 1);
    assert.equal(await exists(join(wire, workerId + '.started')), false);
    assert.equal(await readFile(join(repo, 'tracked.txt'), 'utf8'), 'dirty parent only\n');
    await git('commit', '--allow-empty', '-qm', 'parent moved after acceptance');
    const parentCode = store.codes.squawkCode(parent.id);
    assert.match(parentCode ?? '', /^\d{4}$/);
    assert.deepEqual(await command(spawn), { workerId, squawkCode: `${parentCode}.1`, baselineSha: baseline });
    assert.equal(store.queries.listRuns().length, 2);
    const wait = await command(['wait', workerId]);
    assert.equal(wait.done, false); assert.equal(wait.parked, true); assert.ok(typeof wait.waitId === 'string');
    await writeFile(join(wire, parent.id + '.release'), 'yield');
    await until(() => exists(join(wire, workerId + '.started')), 'worker admitted after parent yields');
    // Since #1235 phase 3a the agent's worker wait is an entry in the run's wait list, and the
    // parked parent holds no slot: the one busy slot is the worker's.
    const parked = store.getRun(parent.id);
    assert.equal(parked?.status, 'waiting');
    assert.ok(parked?.waits?.some(entry => entry.kind === 'task' && entry.relation === 'supervised' && entry.phase === 'open' && entry.ids.includes(workerId)), 'an open task wait entry names the worker');
    assert.equal(semaphore.busy(), 1);
    const inspection = await command(['inspect', workerId]);
    assert.equal(inspection.delegation.parentRunId, parent.id); assert.equal(inspection.status, 'running');
    const workspace = inspection.delegation.workspace;
    assert.equal(workspace.baselineSha, baseline);
    assert.equal(await readFile(join(workspace.path, 'tracked.txt'), 'utf8'), 'committed baseline\n');
    assert.equal(await exists(join(workspace.path, 'untracked.txt')), false);
    const steering = await command(['steer', workerId, 'finish worker']);
    assert.ok(['queued', 'deferred', 'delivered'].includes(steering.state));
    await writeFile(join(wire, workerId + '.release'), 'yield');
    await until(() => store!.getRun(workerId)?.status === 'review', 'worker reaches human review');
    await until(() => store!.getRun(parent.id)?.agentInputs?.some(input => input.source === 'lifecycle' && !!input.deliveredAt) === true, 'terminal worker wakes parent');
    assert.equal(await manager.awaitRunTermination(workerId, 15_000), true);
    assert.equal(store.getRun(workerId)?.agentInputs?.[0]?.source, 'agent');
    assert.equal(store.eventLog.readEvents(workerId).filter(event => event.type === 'user-message').length, 0);
    const diff = await command(['diff', workerId]);
    assert.match(diff.diff, /worker change/); assert.doesNotMatch(diff.diff, /dirty parent only|untracked parent only/);
    assert.equal((await command(['stop', workerId])).state, 'terminated');
    assert.equal(store.getRun(workerId)?.status, 'review', 'stop never accepts review');
    // A process outside the worker's scope works in the installed worker's checkout: it is not the
    // worker's, so destroy neither waits for it nor signals it (ADR 0032).
    const outsider = spawnProcess(process.execPath, ['-e', `
      process.stdout.write('ready');
      process.stdin.on('end', () => process.exit(0));
      process.stdin.resume();
    `], { cwd: workspace.path, stdio: ['pipe', 'pipe', 'inherit'] });
    const outsiderExit = once(outsider, 'exit');
    await once(outsider.stdout, 'data');
    const destroyed = { id: workerId, state: 'complete', removedWorktree: true, removedHistory: false };
    try {
      // The worker's commit is on no other ref, so the destroy discards it (hearsay-tools/squawk#3553).
      assert.deepEqual(await command(['destroy', workerId, '--discard-work']), destroyed);
      assert.deepEqual(await command(['destroy', workerId]), destroyed);
      assert.equal(outsider.exitCode, null); assert.equal(outsider.signalCode, null);
    } finally { outsider.stdin.end(); await outsiderExit; }
    assert.equal(await exists(workspace.path), false);
    assert.doesNotMatch((await git('worktree', 'list', '--porcelain')).stdout, new RegExp(workerId));
    assert.equal((await git('branch', '--list', workspace.branch)).stdout.trim(), '');
    assert.equal(store.getRun(workerId)?.status, 'review', 'destroy preserves the review history');
    assert.ok(store.eventLog.readEvents(workerId).length > 0);
    assert.equal(await readFile(join(repo, 'tracked.txt'), 'utf8'), 'dirty parent only\n');
    const publicState = JSON.stringify([store.queries.listRuns(), ...store.queries.listRuns().map(run => store!.eventLog.readEvents(run.id))]);
    for (const env of environments.values()) assert.equal(publicState.includes(env.HSQ_DELEGATION_TOKEN!), false);
  } finally {
    await cleanup();
  }
});
