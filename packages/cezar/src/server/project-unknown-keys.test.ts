import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import '../core-registries.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome, useTestHome } from '../home/test-home.testkit.ts';
import { Home } from '../home/home.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { mergeWriteWorkspaceConfig } from '../workspace/config.ts';
import { clearProjectProbeCache, registerProject } from '../workspace/projects.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp, WorkspaceEventBus } from './server.ts';

sealTestRunners(claudeRunner);

/**
 * The registry keeps a key that Squawk does not know, and a plugin may save a token there, as the
 * Webhooks plugin does (spec 2026-12-22-webhooks-external-plugin § 2). No route or event may send it.
 */
const TOKEN = 'unknown-key-token';
let dir: string;
let store: RunStore;
let bootId: string;
let bootRoot: string;
let otherId: string;
let otherRoot: string;
let previousHome: string | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'project-unknown-keys-'));
  previousHome = process.env.HSQ_HOME;
  useTestHome(Home.sandbox(join(dir, 'home')));
  vi.stubEnv('HSQ_DRY_RUN', '1');
  clearProjectProbeCache();
  bootRoot = mkdtempSync(join(dir, 'boot-'));
  otherRoot = mkdtempSync(join(dir, 'other-'));
  store = RunStore.open(join(bootRoot, '.ai/squawk'));
  bootId = (await registerProject(bootRoot, undefined, testHome())).id;
  otherId = (await registerProject(otherRoot, undefined, testHome())).id;
  await mergeWriteWorkspaceConfig(config => {
    for (const project of config.projects) Object.assign(project, {
      pluginHooks: [{ url: 'https://bot.example/hook', token: TOKEN }],
      webhooks: [{ id: 'ops', name: 'Private name', url: 'https://bot.example/hook', token: TOKEN, tasks: true, agent: true }],
      webhook: { url: 'https://bot.example/hook', token: TOKEN },
    });
  }, testHome());
});
afterEach(() => {
  store.close();
  vi.unstubAllEnvs();
  useTestHome(previousHome ? Home.sandbox(previousHome) : undefined);
  rmSync(dir, { recursive: true, force: true });
});

it('sends no saved project key that Squawk does not know', async () => {
  const workspaceEvents = new WorkspaceEventBus();
  const events: unknown[] = [];
  workspaceEvents.on((event, data) => events.push({ event, data }));
  const app = createApp({ home: testHome(), repoRoot: bootRoot, bootProjectId: bootId, store, manager: {} as RunManager, version: '0.0.0-test', workspaceEvents });
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await apiRequest(app, `/api/v1${path}`, body === undefined ? { method }
      : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  const answers = {
    list: await send('GET', '/projects'),
    health: await send('GET', '/health'),
    config: await send('GET', '/workspace/config'),
    runs: await send('GET', '/workspace/runs-index'),
    search: await send('GET', '/workspace/runs-search?q=shop'),
    registerAgain: await send('POST', '/projects', { root: otherRoot }),
    edit: await send('PATCH', `/projects/${otherId}`, { name: 'Renamed', tags: ['web'], maxParallel: 2 }),
    editBoot: await send('PATCH', '/projects/default', { tags: ['boot'] }),
  };
  expect(Object.fromEntries(Object.entries(answers).map(([name, { status }]) => [name, status]))).toEqual({
    list: 200, health: 200, config: 200, runs: 200, search: 200, registerAgain: 409, edit: 200, editBoot: 200,
  });
  expect(answers.edit.text).toContain('Renamed');
  // The token was there to leak all the time, also after the edits.
  expect(readFileSync(testHome().workspaceConfig, 'utf8').split(TOKEN)).toHaveLength(7);
  // The notice for saved webhooks knows the number of projects and nothing else (ADR 0088 § 5).
  expect(healthResponseSchema.parse(JSON.parse(answers.health.text)).savedWebhookProjects).toBe(2);
  const removeBoot = await send('DELETE', '/projects/default');
  expect(removeBoot.status).toBe(200);
  const remove = await send('DELETE', `/projects/${otherId}`);
  expect(remove.status).toBe(200);
  expect(events.length).toBeGreaterThan(0);
  for (const [name, sent] of Object.entries({ ...answers, removeBoot, remove, events: JSON.stringify(events) })) {
    expect(JSON.stringify(sent), name).not.toMatch(/pluginHooks|\bwebhooks?\b|Private name|bot\.example|unknown-key-token/);
  }
});
