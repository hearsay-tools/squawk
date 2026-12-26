import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { acquireInertCiResources } from '../ci-wait/inert-ci-resources.testkit.ts';
import { createRunner } from '../core/runner-registry.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { RunManager } from './run.ts';
import { TrackedWork } from './run/tracked-work.ts';
import { trackedWorkSettled } from './run/tracked-work.testkit.ts';
// A settled run reaps its scratch, which asks the removal slots.
import '../built-in-run-slots.testkit.ts';

const wire = vi.hoisted(() => ({ file: '', layers: [] as unknown[] }));
vi.mock('../core/github-login-runtime.ts', async original => ({
  ...await original<typeof import('../core/github-login-runtime.ts')>(),
  resolveGithubAgentsLogin: async () => ({
    identity: { login: 'acme[bot]', id: 987 },
    overlay: () => ({
      GH_CONFIG_DIR: '/logins/bot', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'canary-of-the-login', '-GIT_AUTHOR_NAME': '',
      HSQ_MOCK_ARGS_FILE: wire.file, MOCK_CODEX_LAYERS: JSON.stringify(wire.layers),
    }),
  }),
}));

sealTestRunners(claudeRunner, codexRunner);

let root: string;
let outside: string;
let store: RunStore;
let manager: RunManager;
let work: TrackedWork;
beforeEach(() => {
  vi.stubEnv('HSQ_DRY_RUN', '1');
  vi.stubEnv('HSQ_AUTONAME', '0');
  root = mkdtempSync(join(tmpdir(), 'hsq-codex-login-run-'));
  outside = mkdtempSync(join(tmpdir(), 'hsq-codex-login-wire-'));
  wire.file = join(outside, 'wire.ndjson');
  store = RunStore.open(join(root, '.ai/squawk'));
  work = new TrackedWork();
  manager = new RunManager(store, root, { acquireCiResources: acquireInertCiResources, createRunner, home: testHome(), work });
});
afterEach(async () => {
  manager.dispose();
  await trackedWorkSettled(work);
  vi.unstubAllEnvs();
  for (const dir of [root, outside]) rmSync(dir, { recursive: true, force: true });
});

async function run(policy: unknown): Promise<string> {
  wire.layers = [{ name: { type: 'legacyManagedConfigTomlFromFile', file: '/etc/codex/managed_config.toml' }, config: { shell_environment_policy: policy, other: 'canary-of-the-settings' } }];
  const { id } = manager.startRun({ name: 'login', source: 'built-in', steps: [{ id: 'task', name: 'Task', prompt: '{{task}}' }] }, { task: 'work', runner: 'codex', worktree: false });
  await vi.waitFor(() => expect(store.getRun(id)?.status === 'failed' || store.eventLog.readEvents(id).some(event => event.type === 'turn-end')).toBe(true), { timeout: 12_000 });
  manager.finish(id);
  await trackedWorkSettled(work);
  store.persistence.flush();
  return id;
}
/** Each saved file that has the text. */
const saved = (text: string): string[] => readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).filter(file => readFileSync(file).includes(text));

it('gives the login to Codex, and saves no value of the login or of the Codex settings', async () => {
  const id = await run({ set: { MINE: 'canary-of-the-user' } });
  const start = readFileSync(wire.file, 'utf8');
  expect(start).toContain('"shell_environment_policy.set"');
  expect(start).toContain('canary-of-the-login');
  expect(saved(id)).not.toEqual([]);
  expect(saved('canary-of-')).toEqual([]);
});

it('saves the refusal with the name of the setting, not its value', async () => {
  const id = await run({ set: { GH_CONFIG_DIR: 'canary-of-the-user' } });
  expect(store.getRun(id)?.status).toBe('failed');
  expect(saved('shell_environment_policy.set.GH_CONFIG_DIR')).not.toEqual([]);
  expect(saved('canary-of-')).toEqual([]);
});
