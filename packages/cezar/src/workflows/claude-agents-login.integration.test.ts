import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { acquireInertCiResources } from '../ci-wait/inert-ci-resources.testkit.ts';
import { createRunner } from '../core/runner-registry.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { RunStore } from '../runs/store.ts';
import { RunManager } from './run.ts';
import { TrackedWork } from './run/tracked-work.ts';
import { trackedWorkSettled } from './run/tracked-work.testkit.ts';
// A settled run reaps its scratch, which asks the removal slots.
import '../built-in-run-slots.testkit.ts';

const wire = vi.hoisted(() => ({ file: '', env: {} }));
vi.mock('../core/github-login-runtime.ts', async original => ({
  ...await original<typeof import('../core/github-login-runtime.ts')>(),
  resolveGithubAgentsLogin: async () => ({
    identity: { login: 'acme[bot]', id: 987 },
    overlay: () => ({
      GH_CONFIG_DIR: '/logins/bot', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'canary-of-the-login', '-GIT_AUTHOR_NAME': '',
      HSQ_MOCK_ARGS_FILE: wire.file, HSQ_MOCK_CLAUDE_SETTINGS: JSON.stringify([{ source: 'userSettings', settings: { env: wire.env, other: 'canary-of-the-settings' } }]),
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
  root = mkdtempSync(join(tmpdir(), 'hsq-claude-login-run-'));
  outside = mkdtempSync(join(tmpdir(), 'hsq-claude-login-wire-'));
  wire.file = join(outside, 'args.ndjson');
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

/** The saved files that have the text, and the arguments of Claude Code, after a task with these variables in the user's settings. */
async function run(env: Record<string, string>) {
  wire.env = env;
  const { id } = manager.startRun({ name: 'login', source: 'built-in', steps: [{ id: 'task', name: 'Task', prompt: '{{task}}' }] }, { task: 'work', runner: 'claude', worktree: false });
  await vi.waitFor(() => expect(store.getRun(id)?.status === 'failed' || store.eventLog.readEvents(id).some(event => event.type === 'turn-end')).toBe(true), { timeout: 12_000 });
  manager.finish(id);
  await trackedWorkSettled(work);
  store.persistence.flush();
  const saved = (text: string) => readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(text)).map(entry => entry.name);
  return { id, saved, args: readFileSync(wire.file, 'utf8') };
}

it('gives Claude Code the program for the login, and saves no value of the login or of the settings, also not in the arguments', async () => {
  const { id, saved, args } = await run({ GH_TOKEN: 'canary-of-the-user' });
  expect(store.getRun(id)?.status).not.toBe('failed');
  expect(args).toContain('CLAUDE_CODE_SHELL_PREFIX');
  expect(args).not.toContain('canary-of-');
  expect(saved(id)).not.toEqual([]);
  expect(saved('canary-of-')).toEqual([]);
});

it('saves the refusal with the name of the setting, not its value', async () => {
  const { id, saved } = await run({ CLAUDE_CODE_SHELL_PREFIX: 'canary-of-the-user' });
  expect(store.getRun(id)?.status).toBe('failed');
  expect(saved('env.CLAUDE_CODE_SHELL_PREFIX')).not.toEqual([]);
  expect(saved('canary-of-')).toEqual([]);
});
