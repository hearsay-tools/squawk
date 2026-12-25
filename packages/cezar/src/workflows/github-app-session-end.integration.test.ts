import '../ci-wait/tools.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeCliRunner } from '../runners/claude/claude-cli-runner.ts';
import { RunStore } from '../runs/store.ts';
import { createFixtureManager, fixtureWorkSettled, removeFixtureRepo } from './fixture-claude.testkit.ts';
import type { RunManager } from './run.ts';
import type { WorkflowDef } from './types.ts';

/** The tokens that a timer keeps valid now, and how many launches asked for one. */
const timers = vi.hoisted(() => ({ live: 0, started: 0 }));
vi.mock('../core/github-login-runtime.ts', async original => {
  const actual = await original<typeof import('../core/github-login-runtime.ts')>();
  return {
    ...actual,
    resolveGithubAgentsLogin: async () => ({
      identity: { login: 'acme[bot]', id: 987 },
      overlay: () => ({}),
      keepValid(note: (note: { message: string; warning: boolean }) => void) {
        timers.live += 1;
        timers.started += 1;
        note({ message: 'could not be renewed', warning: true });
        let stopped = false;
        return () => { if (!stopped) { stopped = true; timers.live -= 1; } };
      },
    }),
  };
});

sealTestRunners();

const workflow: WorkflowDef = { name: 'app-session', source: 'built-in', steps: [{ id: 'task', name: 'Task', prompt: '{{task}}' }] };

let root: string;
let store: RunStore;
let manager: RunManager;
let opened: Promise<void>;
beforeEach(() => {
  vi.stubEnv('HSQ_DRY_RUN', '1');
  vi.stubEnv('HSQ_AUTONAME', '0');
  Object.assign(timers, { live: 0, started: 0 });
  root = mkdtempSync(join(tmpdir(), 'hsq-app-session-'));
  store = RunStore.open(join(root, '.ai/squawk'));
  manager = createFixtureManager(store, root, { home: testHome() });
  const startSession = ClaudeCliRunner.prototype.startSession;
  opened = new Promise(resolve => {
    vi.spyOn(ClaudeCliRunner.prototype, 'startSession').mockImplementation(function (this: ClaudeCliRunner, ...args) {
      resolve();
      return startSession.apply(this, args);
    });
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await removeFixtureRepo(root);
});

const start = () => manager.startRun(workflow, { task: 'work', runner: 'claude', worktree: false }).id;

it('a finished session, and the next one of Continue, leave no timer', async () => {
  const id = start();
  await opened;
  expect(timers.live).toBe(1);
  expect(manager.finish(id)).toBe(true);
  await fixtureWorkSettled(root);
  expect([timers.live, timers.started, store.getRun(id)?.status]).toEqual([0, 1, 'done']);
  expect(store.eventLog.readEvents(id)).toContainEqual(expect.objectContaining({ type: 'note', tone: 'warning', message: 'could not be renewed' }));
  expect(manager.continueRun(id, { text: 'again' })).toEqual({ ok: true });
  await vi.waitFor(() => expect([timers.live, timers.started]).toEqual([1, 2]), { timeout: 15_000 });
  expect(manager.finish(id)).toBe(true);
  await fixtureWorkSettled(root);
  expect(timers.live).toBe(0);
});

it('a stopped session leaves no timer', async () => {
  const id = start();
  await opened;
  expect(manager.cancel(id)).toBe(true);
  expect(timers.live).toBe(0);
  await fixtureWorkSettled(root);
  expect([timers.live, store.getRun(id)?.status]).toEqual([0, 'cancelled']);
});

it('a session that cannot start leaves no timer', async () => {
  vi.mocked(ClaudeCliRunner.prototype.startSession).mockImplementation(() => { throw new Error('no agent'); });
  const id = start();
  await fixtureWorkSettled(root);
  expect([timers.live, timers.started, store.getRun(id)?.status]).toEqual([0, 1, 'failed']);
});

it('the stop of the cockpit leaves no timer', async () => {
  start();
  await opened;
  manager.dispose();
  expect(timers.live).toBe(0);
});
