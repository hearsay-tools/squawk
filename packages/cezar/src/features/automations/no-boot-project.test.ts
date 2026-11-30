import '../../built-in-run-slots.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import { registerCapability, sealCapabilities } from '../../core/capability-registry.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { automationsCapability } from './capability.ts';
sealTestRunners(claudeRunner);
registerCapability(automationsCapability);
sealCapabilities();
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NO_BOOT_PROJECT_ERROR_CODE } from '@open-mercato/cezar-contract/projects';
import { testHome } from '../../home/test-home.testkit.ts';
import { createRunner } from '../../core/runner-registry.ts';
import { acquireCiResources } from '../../ci-wait/resources.ts';
import { RunManager } from '../../workflows/run.ts';
import { startServer } from '../../server/start-server.ts';
import { automationChecksHttpRoute, automationsHttpRoute, automationsServerHook } from './server-plugin.ts';

describe('automations on a server with no boot project (hearsay-tools/squawk#4538)', () => {
  const dirs: string[] = [];
  const servers: Array<ReturnType<typeof startServer>> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  const makeGitRepo = (name: string): string => {
    const parent = makeTempDir('hsq-auto-no-boot-repo-');
    const dir = join(parent, name);
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    execFileSync('git', ['-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    return dir;
  };

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.shutdownForRestart();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('boots cleanly with zero projects, returns named 409 unscoped, and serves scoped routes after adding a project', async () => {
    const home = testHome({ CEZ_HOME: makeTempDir('hsq-auto-no-boot-home-') });
    const repo = makeGitRepo('auto-proj');
    const server = startServer({
      home,
      version: '0.0.0-test',
      createRunner,
      createManager: (store, root, options) => new RunManager(store, root, { ...options, acquireCiResources }),
      detectEnvironment: async () => [],
      httpRoutes: [automationsHttpRoute, automationChecksHttpRoute],
      serverHooks: [automationsServerHook],
    }, 0);
    servers.push(server);
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Unscoped project automation route answers the named 409.
    const unscoped = await fetch(`${origin}/api/v1/automations`);
    expect(unscoped.status).toBe(409);
    expect(await unscoped.json()).toMatchObject({ code: NO_BOOT_PROJECT_ERROR_CODE });

    // Workspace-scoped automation-checks route is mounted and serves normally.
    const check = await fetch(`${origin}/api/v1/automation-checks/missing-check`);
    expect(check.status).toBe(404);

    // Adding a project makes its scoped automations routes serve and persist schedules.
    const added = (await (await fetch(`${origin}/api/v1/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: repo }),
    })).json()) as { project: { id: string } };

    const listEmpty = await fetch(`${origin}/api/v1/p/${added.project.id}/automations`);
    expect(listEmpty.status).toBe(200);
    expect(await listEmpty.json()).toMatchObject({ automations: [] });

    const createRes = await fetch(`${origin}/api/v1/p/${added.project.id}/automations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'schedule',
        name: 'Daily check',
        schedule: { type: 'daily', hour: 9, minute: 0 },
        task: { prompt: 'Check repo health' },
      }),
    });
    expect(createRes.status).toBe(201);

    const listAfter = await fetch(`${origin}/api/v1/p/${added.project.id}/automations`);
    expect(listAfter.status).toBe(200);
    const listed = (await listAfter.json()) as { automations: Array<{ name: string }> };
    expect(listed.automations.map((a) => a.name)).toEqual(['Daily check']);
  });
});
