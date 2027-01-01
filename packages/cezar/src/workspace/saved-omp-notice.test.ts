import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { seedRuns } from '../runs/run-store.testkit.ts';
import { Home } from '../home/home.ts';

// real-clock: nothing compares the install time of an entry with now.
let dir: string;
let home: Home;
beforeEach(() => {
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), 'saved-omp-notice-'));
  home = Home.sandbox(join(dir, 'home'));
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const root = (name: string) => join(dir, name);
const data = (name: string) => join(root(name), '.ai', 'squawk');
const register = (names: string[], agentDefaults: object = {}) => write(home.workspaceConfig, JSON.stringify({
  version: 1, agentDefaults, projects: names.map(name => ({ id: name, root: root(name) })),
}));
const install = (id: string) => write(home.pluginsManifest, JSON.stringify({
  schemaVersion: 1,
  plugins: { [id]: {
    id, packageName: '@hearsay-tools/squawk-plugin-omp', version: '0.2.2', entry: 'dist/index.js', squawkEngine: '>=0.20.0',
    source: { kind: 'folder', spec: '/plugin' }, releaseDir: 'releases/abababababababab', installedAt: '2026-12-31T00:00:00.000Z',
  } },
}));
const run = (fields: object) => ({
  id: 'r1', title: 'Work', workflow: 'quick-task', task: 'work', status: RUN_STATUS.done,
  createdAt: '2026-01-01T00:00:00.000Z', tokensUsed: 0, archived: false, steps: [], ...fields,
});

/** The notice of a process whose runners are the bundled ones and `extra`. */
async function notice(...extra: string[]): Promise<string | undefined> {
  const registry = await import('../core/runner-registry.ts');
  const bundled = await import('../core/bundled-runners.testkit.ts');
  await bundled.registerBundledRunners();
  for (const id of extra) registry.registerRunner({ ...(await bundled.bundledRunnerDefinitions())[0]!, id });
  registry.sealRunners();
  return (await import('./saved-omp-notice.ts')).terminalOmpNotice(home);
}

it.each<[string, () => void]>([
  ['its default runner', () => write(join(data('a'), 'config.json'), '{"defaultRunner":"omp"}')],
  ['a workflow step', () => write(join(data('a'), 'workflows', 'build.yaml'), 'name: build\nsteps:\n  - id: one\n    prompt: go\n    runner: omp\n')],
  ['a task', () => { mkdirSync(data('a'), { recursive: true }); seedRuns(data('a'), [run({ runner: 'omp' })]); }],
  ['one step of a task on another runner', () => {
    mkdirSync(data('a'), { recursive: true });
    const step = { kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 };
    seedRuns(data('a'), [run({ runner: 'codex', steps: [{ ...step, id: 'plan', name: 'Plan', backend: 'codex' }, { ...step, id: 'build', name: 'Build', backend: 'omp' }] })]);
  }],
  ['a later step of a queued task', () => {
    mkdirSync(data('a'), { recursive: true });
    seedRuns(data('a'), [run({ runner: 'codex', status: RUN_STATUS.queued, workflowDef: { name: 'build', steps: [{ id: 'one', prompt: 'go', runner: 'omp' }] } })]);
  }],
])('tells a user whose project uses OMP through %s how to install the plugin', async (_name, save) => {
  register(['a', 'b']);
  save();
  expect(await notice()).toBe('OMP is now a plugin. 1 project uses it, and Squawk cannot run it without the plugin. '
    + 'On the host, run `hsq plugins install git+https://github.com/hearsay-tools/squawk-plugin-omp.git`, then restart Squawk. '
    + 'The plugin includes OMP for Linux x64 and Apple Silicon.');
});

it('counts the projects that follow the machine default, and not one with its own runner', async () => {
  register(['a', 'b', 'c'], { runner: 'omp' });
  write(join(data('c'), 'config.json'), '{"defaultRunner":"codex"}');
  expect(await notice()).toContain('2 projects use it');
});

it('gives none for other runners, an archived OMP task, text that only mentions omp, and damaged files', async () => {
  register(['a', 'b', 'missing']);
  mkdirSync(data('a'), { recursive: true });
  seedRuns(data('a'), [run({ runner: 'omp', archived: true }), run({ id: 'r2', runner: 'codex', title: 'omp' })]);
  write(join(data('a'), 'workflows', 'talk.yml'), 'name: omp\nsteps:\n  - id: omp\n    prompt: compare omp\n    runner: pi\n');
  write(join(data('b'), 'config.json'), '{ damaged omp');
  write(join(data('b'), 'workflows', 'bad.yaml'), 'steps: [omp');
  write(join(data('b'), 'runs.db'), 'not a database: omp');
  expect(await notice()).toBeUndefined();
});

it('gives none when a runner has the id omp', async () => {
  register(['a'], { runner: 'omp' });
  expect(await notice('omp')).toBeUndefined();
});

it('asks for an update when the installed plugin loaded without omp, and leaves a skipped plugin to its own message', async () => {
  register(['a'], { runner: 'omp' });
  install('my-omp');
  expect(await notice('omp-sdk')).toContain('run `hsq plugins update my-omp`, then restart Squawk.');
  vi.resetModules();
  expect(await notice()).toBeUndefined();
});

it('says nothing before the runners of the process are registered', async () => {
  register(['a'], { runner: 'omp' });
  expect(await (await import('./saved-omp-notice.ts')).terminalOmpNotice(home)).toBeUndefined();
});
