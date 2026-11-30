import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { workspaceIdentityResponseSchema } from '@open-mercato/cezar-contract/workspace';
import { Home, homePaths } from '../home/home.ts';
import { readInstallMarker } from '../home/install-marker.ts';
import { cleanStoreRoots, storeRoot } from '../home/store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';
import { createWorkspaceIdentityRoutes } from './workspace-identity-routes.ts';

describe('GET /api/v1/workspace/identity (hearsay-tools/squawk#4537)', () => {
  let repoRoot: string;
  let store: RunStore;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'hsq-identity-'));
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
  });

  afterEach(() => {
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
    cleanStoreRoots();
  });

  it('returns the home installId and server version on every server', async () => {
    const home = Home.sandbox(storeRoot());
    const expectedInstallId = readInstallMarker(home.root)?.installId;
    expect(expectedInstallId).toBeDefined();

    const app = createApp({
      home,
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '1.2.3-test',
    });

    const res = await apiRequest(app, '/api/v1/workspace/identity');
    expect(res.status).toBe(200);
    const body = workspaceIdentityResponseSchema.parse(await res.json());
    expect(body).toEqual({ installId: expectedInstallId, version: '1.2.3-test' });
  });

  it('answers 503 when the home has no install marker or an unreadable one', async () => {
    const dir = storeRoot();
    const home = homePaths(dir, join(dir, 'cache'), dir);
    const routes = createWorkspaceIdentityRoutes({ home, version: '1.2.3-test' });

    const missing = await routes.request('/workspace/identity');
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ error: 'Workspace install identity is unavailable.' });

    writeFileSync(join(dir, 'install.json'), '{not-json');
    const corrupt = await routes.request('/workspace/identity');
    expect(corrupt.status).toBe(503);
    expect(await corrupt.json()).toEqual({ error: 'Workspace install identity is unreadable.' });

    // Even when reading install.json throws an OS error naming the host path (e.g. EISDIR/EACCES),
    // the 503 response returns the fixed message and never leaks the home directory path.
    rmSync(join(dir, 'install.json'), { force: true });
    mkdirSync(join(dir, 'install.json'));
    const unreadable = await routes.request('/workspace/identity');
    expect(unreadable.status).toBe(503);
    const unreadableBody = await unreadable.json() as { error: string };
    expect(unreadableBody).toEqual({ error: 'Workspace install identity is unreadable.' });
    expect(unreadableBody.error).not.toContain(dir);
  });
});
