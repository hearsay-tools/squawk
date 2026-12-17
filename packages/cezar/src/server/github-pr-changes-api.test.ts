import '../built-in-wait-kinds.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { createGithubDriver } from '../features/github/github.ts';
import { githubProjectForge } from '../features/github/forge-fixture.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import type { ForgePrDiffResult } from '../features/github/types.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

describe('the GitHub PR changes API', () => {
  let repoRoot: string;
  let store: RunStore;
  const previous = process.env.HSQ_DRY_RUN;

  beforeAll(() => { process.env.HSQ_DRY_RUN = '1'; });
  afterAll(() => {
    if (previous === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = previous;
  });
  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-pr-changes-'));
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
  });
  afterEach(() => {
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('serves the structured changes through both route mounts', async () => {
    const app = createApp({ home: testHome(), repoRoot, store, manager: {} as RunManager, version: 'test', projectForge: githubProjectForge() });
    const legacy = await apiRequest(app, '/api/v1/github/prs/128/changes');
    const scoped = await apiRequest(app, '/api/v1/p/default/github/prs/128/changes');
    expect(legacy.status).toBe(200);
    expect(await scoped.json()).toEqual(await legacy.clone().json());
    const body = (await legacy.json()) as ForgePrDiffResult;
    expect(body.available).toBe(true);
    if (body.available) {
      expect(body.files.some((file) => file.status === 'renamed' && file.previousPath)).toBe(true);
      expect(body.truncated).toBe(true);
    }
  });

  it('validates the number and exact refresh flag', async () => {
    const app = createApp({ home: testHome(), repoRoot, store, manager: {} as RunManager, version: 'test', projectForge: githubProjectForge() });
    expect((await apiRequest(app, '/api/v1/github/prs/0/changes')).status).toBe(400);
    expect((await apiRequest(app, '/api/v1/github/prs/abc/changes')).status).toBe(400);
    expect((await apiRequest(app, '/api/v1/github/prs/1/changes?refresh=true')).status).toBe(400);
    expect((await apiRequest(app, '/api/v1/github/prs/1/changes?refresh=1')).status).toBe(200);
  });
  it('degrades when the driver omits prDiff', async () => {
    const withoutCapability = createApp({ home: testHome(),
      repoRoot, store, manager: {} as RunManager, version: 'test',
      projectForge: githubProjectForge((root) => {
        const driver = createGithubDriver(root, null);
        delete driver.prDiff;
        return driver;
      }),
    });
    for (const mount of ['/api/v1', '/api/v1/p/default']) {
      const response = await apiRequest(withoutCapability, `${mount}/github/prs/128/changes`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ available: false, reason: 'Forge `github` cannot show pull request changes.' });
    }
  });

});
