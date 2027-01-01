import '../../built-in-wait-kinds.testkit.ts';
import '../../core/runner-registry.testkit.ts';
import './http-routes.testkit.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_NOT_CONNECTED_REASON,
  hostResponseSchema,
  hostsListResponseSchema,
  hostsSignalsResponseSchema,
  removeHostResponseSchema,
} from '@open-mercato/cezar-contract/hosts';
import { Home } from '../../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import { disableRemoteSettings, enableRemoteSettings } from '../../remote-settings.ts';
import { RunStore } from '../../runs/store.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { createApp } from '../../server/server.ts';
import { registerProject } from '../../workspace/projects.ts';
import type { RunManager } from '../../workflows/run.ts';
import { createHostsRoutes } from './routes.ts';
import { runHostCommand } from './cli.ts';

function startWorker(store: RunStore, parentRunId: string) {
  const worker = store.createRun({
    title: 'Worker',
    workflow: 'quick-task',
    task: 'Worker',
    steps: [],
  });
  store.move(worker.id, 'start', {
    delegation: {
      role: 'worker',
      parentRunId,
      permissions: [],
      workspace: { ownerRunId: worker.id, resourceId: '00000000-0000-4000-8000-000000000001', kind: 'owned-isolated', path: '/tmp/worker', branch: 'cez/worker', baselineSha: 'a'.repeat(40) },
    },
  });
  return worker;
}

describe('hosts HTTP routes and ADR 0055 trust rules (hearsay-tools/squawk#4537)', () => {
  let repoRoot: string;
  let sshHome: string;
  let store: RunStore;
  let home: Home;
  let app: Hono;
  const prevHome = process.env.HOME;
  const prevCezRemote = process.env.HSQ_REMOTE;
  const prevHsqRemote = process.env.HSQ_REMOTE;

  const buildCockpit = (targetHome: Home, port = 4321) =>
    createApp({
      home: targetHome,
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.19.0-test',
      squawkPort: () => port,
    });

  beforeEach(() => {
    delete process.env.HSQ_REMOTE;
    repoRoot = mkdtempSync(join(tmpdir(), 'hsq-hosts-repo-'));
    sshHome = mkdtempSync(join(tmpdir(), 'hsq-hosts-ssh-'));
    mkdirSync(join(sshHome, '.ssh'), { recursive: true });
    writeFileSync(
      join(sshHome, '.ssh', 'config'),
      'Host gpu-box build-box *.internal\n  User agent\n',
      'utf8',
    );
    process.env.HOME = sshHome;

    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    home = Home.sandbox(storeRoot());
    app = buildCockpit(home, 4321);
  });

  afterEach(() => {
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(sshHome, { recursive: true, force: true });
    cleanStoreRoots();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCezRemote === undefined) delete process.env.HSQ_REMOTE;
    else process.env.HSQ_REMOTE = prevCezRemote;
    if (prevHsqRemote === undefined) delete process.env.HSQ_REMOTE;
    else process.env.HSQ_REMOTE = prevHsqRemote;
  });

  const postHost = (target: Hono, body: unknown) =>
    apiRequest(target, '/api/v1/hosts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const patchHost = (target: Hono, id: string, body: unknown) =>
    apiRequest(target, `/api/v1/hosts/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const deleteHost = (target: Hono, id: string) =>
    apiRequest(target, `/api/v1/hosts/${id}`, { method: 'DELETE' });

  it('checks the saved revision before editing, forgetting or retrying the selected entry', async () => {
    const { host } = hostResponseSchema.parse(await (await postHost(app, { sshAlias: 'gpu' })).json());
    const headers = { 'If-Match': host.revision!, 'content-type': 'application/json' };
    const ensureConnected = vi.fn(async () => undefined);
    const routes = createHostsRoutes({
      home, capabilities: () => ({ settingsAdmin: true }),
      supervisorManager: { ensureConnected, getState: () => undefined, getTrackedFingerprint: () => undefined, getTunnelPort: () => undefined },
    });
    const retry = () => routes.request('/hosts/gpu/retry', { method: 'POST', headers });
    expect((await retry()).status).toBe(200);
    expect(ensureConnected).toHaveBeenCalledWith('gpu', expect.objectContaining({ sshAlias: 'gpu' }));
    const patch = () => routes.request('/hosts/gpu', { method: 'PATCH', headers, body: JSON.stringify({ sshAlias: 'other' }) });
    expect((await patch()).status).toBe(200);
    expect((await patch()).status).toBe(409);
    expect((await routes.request('/hosts/gpu', { method: 'DELETE', headers })).status).toBe(409);
    expect((await retry()).status).toBe(409);
    expect(ensureConnected).toHaveBeenCalledTimes(1);
    expect((await deleteHost(app, 'gpu')).status).toBe(200);
    expect((await retry()).status).toBe(404);
  });

  it('behaves with an empty list and no warning when no hosts.json exists', async () => {
    const res = await apiRequest(app, '/api/v1/hosts');
    expect(res.status).toBe(200);
    const body = hostsListResponseSchema.parse(await res.json());
    expect(body).toEqual({
      hosts: [],
      sshSuggestions: ['gpu-box', 'build-box'],
    });
    const health = await apiRequest(app, '/api/v1/health');
    expect(health.status).toBe(200);
  });

  it('allows POST, PATCH, DELETE in local mode and returns admin fields + sshSuggestions', async () => {
    const createdRes = await postHost(app, { sshAlias: 'gpu-box', label: 'GPU Box', port: 4325 });
    expect(createdRes.status).toBe(201);
    const created = hostResponseSchema.parse(await createdRes.json());
    expect(created.host).toMatchObject({
      id: 'gpu-box',
      label: 'GPU Box',
      state: 'unreachable',
      reason: HOST_NOT_CONNECTED_REASON,
      kind: 'ssh',
      sshAlias: 'gpu-box',
      port: 4325,
    });

    const patchedRes = await patchHost(app, 'gpu-box', { label: 'GPU Main', port: null });
    expect(patchedRes.status).toBe(200);
    const patched = hostResponseSchema.parse(await patchedRes.json());
    expect(patched.host.label).toBe('GPU Main');
    expect(patched.host.port).toBeUndefined();

    const deletedRes = await deleteHost(app, 'gpu-box');
    expect(deletedRes.status).toBe(200);
    expect(removeHostResponseSchema.parse(await deletedRes.json())).toEqual({
      removed: true,
      id: 'gpu-box',
    });

    expect((await postHost(app, { sshAlias: 'box', id: 'projects' })).status).toBe(400);
    expect((await postHost(app, { sshAlias: 'runs-index' })).status).toBe(400);
    expect((await postHost(app, { sshAlias: 'box', id: 'runs-search' })).status).toBe(400);
    expect((await postHost(app, { sshAlias: 'box', id: 'signals' })).status).toBe(400);

    const longAlias = `host-${'a'.repeat(250)}`;
    const longRes = await postHost(app, { sshAlias: longAlias });
    expect(longRes.status).toBe(201);
    const longBody = hostResponseSchema.parse(await longRes.json());
    expect(longBody.host.label).toBe(longAlias);
  });

  it('enforces the 409 matrix in hosted mode without grant, and passes when remote-settings is granted', async () => {
    // Seed one host locally first so PATCH and DELETE target an existing id.
    expect((await postHost(app, { sshAlias: 'gpu-box', label: 'GPU Box', port: 4325 })).status).toBe(201);

    // Switch to hosted mode without grant -> settingsAdmin is false.
    process.env.HSQ_REMOTE = '1';

    expect((await postHost(app, { sshAlias: 'build-box' })).status).toBe(409);
    expect((await patchHost(app, 'gpu-box', { label: 'Blocked' })).status).toBe(409);
    expect((await deleteHost(app, 'gpu-box')).status).toBe(409);

    expect((await apiRequest(app, '/api/v1/hosts/gpu-box/retry', { method: 'POST' })).status).toBe(409);

    // Non-settingsAdmin GET /api/v1/hosts returns EXACTLY { id, label, state } per host and omits sshSuggestions.
    const ungrantedGet = await apiRequest(app, '/api/v1/hosts');
    expect(ungrantedGet.status).toBe(200);
    const ungrantedJson = await ungrantedGet.json() as Record<string, unknown>;
    expect('sshSuggestions' in ungrantedJson).toBe(false);
    const ungrantedParsed = hostsListResponseSchema.parse(ungrantedJson);
    expect(ungrantedParsed.sshSuggestions).toBeUndefined();
    expect(ungrantedParsed.hosts).toEqual([
      { id: 'gpu-box', label: 'GPU Box', state: 'unreachable' },
    ]);
    expect(Object.keys(ungrantedParsed.hosts[0]!).sort()).toEqual(['id', 'label', 'state']);

    // Grant remote-settings for this cockpit's port (4321) -> mutations and sshSuggestions now pass.
    await enableRemoteSettings(4321, process.env, new Date(), home);

    const grantedGet = await apiRequest(app, '/api/v1/hosts');
    expect(grantedGet.status).toBe(200);
    const grantedParsed = hostsListResponseSchema.parse(await grantedGet.json());
    expect(grantedParsed.sshSuggestions).toEqual(['gpu-box', 'build-box']);
    expect(grantedParsed.hosts[0]).toMatchObject({
      id: 'gpu-box',
      label: 'GPU Box',
      state: 'unreachable',
      reason: HOST_NOT_CONNECTED_REASON,
      kind: 'ssh',
      sshAlias: 'gpu-box',
      port: 4325,
    });

    expect((await postHost(app, { sshAlias: 'build-box', label: 'Build Box' })).status).toBe(201);
    expect((await patchHost(app, 'build-box', { label: 'Build Updated' })).status).toBe(200);
    expect((await deleteHost(app, 'build-box')).status).toBe(200);

    // Withdraw the grant -> mutations 409 again on the next request without restart.
    await disableRemoteSettings(process.env, 4321, home);
    expect((await postHost(app, { sshAlias: 'after-revoke' })).status).toBe(409);
    expect((await patchHost(app, 'gpu-box', { label: 'After Revoke' })).status).toBe(409);
    expect((await deleteHost(app, 'gpu-box')).status).toBe(409);
    const afterRevokeGet = await (await apiRequest(app, '/api/v1/hosts')).json() as Record<string, unknown>;
    expect('sshSuggestions' in afterRevokeGet).toBe(false);
  });

  it('propagates hsq host CLI changes to a second cockpit of the same home without restart', async () => {
    const secondCockpit = buildCockpit(home, 4322);
    const initial = hostsListResponseSchema.parse(
      await (await apiRequest(secondCockpit, '/api/v1/hosts')).json(),
    );
    expect(initial.hosts).toEqual([]);

    expect(await runHostCommand(
      ['add', 'gpu-box', '--label', 'GPU From CLI'],
      {},
      { home: () => home, stdout: () => {}, stderr: () => {} },
    )).toBe(0);

    const afterAdd = hostsListResponseSchema.parse(
      await (await apiRequest(secondCockpit, '/api/v1/hosts')).json(),
    );
    expect(afterAdd.hosts.map((host) => ({ id: host.id, label: host.label, state: host.state }))).toEqual([
      { id: 'gpu-box', label: 'GPU From CLI', state: 'unreachable' },
    ]);

    expect(await runHostCommand(
      ['remove', 'gpu-box'],
      {},
      { home: () => home, stdout: () => {}, stderr: () => {} },
    )).toBe(0);

    const afterRemove = hostsListResponseSchema.parse(
      await (await apiRequest(secondCockpit, '/api/v1/hosts')).json(),
    );
    expect(afterRemove.hosts).toEqual([]);
  });

  it('reports a path-free warning on corrupt hosts.json and refuses every mutation without overwriting it', async () => {
    const raw = '{ corrupt hosts';
    writeFileSync(home.hosts, raw, 'utf8');

    const getRes = await apiRequest(app, '/api/v1/hosts');
    expect(getRes.status).toBe(200);
    const body = hostsListResponseSchema.parse(await getRes.json());
    expect(body.hosts).toEqual([]);
    expect(body.warning).toBeDefined();
    expect(body.warning).not.toContain(home.config);

    expect((await postHost(app, { sshAlias: 'gpu-box' })).status).toBe(409);
    expect((await patchHost(app, 'gpu-box', { label: 'X' })).status).toBe(409);
    expect((await deleteHost(app, 'gpu-box')).status).toBe(409);
    expect(readFileSync(home.hosts, 'utf8')).toBe(raw);
  });

  it.each(['owned', 'disk'])('counts a finished local parent only while its worker is open (%s)', async (source) => {
    const root = source === 'owned' ? repoRoot : storeRoot();
    const dir = join(root, '.ai/squawk');
    mkdirSync(dir, { recursive: true });
    const target = source === 'owned' ? store : RunStore.open(dir);
    const entry = await registerProject(root, 'local', home);
    const parent = target.createRun({ title: 'Parent', workflow: 'quick-task', task: 'Parent', steps: [] });
    target.move(parent.id, 'start');
    const worker = startWorker(target, parent.id);
    target.move(parent.id, 'succeed', { finishedAt: parent.createdAt });
    const readLocal = async () => {
      target.persistence.flush();
      const response = await apiRequest(app, '/api/v1/hosts/signals');
      return hostsSignalsResponseSchema.parse(await response.json()).local;
    };
    const signals = { [entry.id]: { needsYou: 0, failedUnread: 0, inMotion: 0, finishedUnread: 1 } };
    expect(await readLocal()).toEqual({ known: true, inFlight: 1, signals });
    target.move(worker.id, 'succeed', { finishedAt: worker.createdAt });
    expect(await readLocal()).toEqual({ known: true, inFlight: 0, signals });
  });

  it('serves GET /api/v1/hosts/signals for open and cold local projects without admin fields', async () => {
    const bootEntry = await registerProject(repoRoot, 'local', home);
    const coldRoot = mkdtempSync(join(tmpdir(), 'hsq-hosts-cold-'));
    let coldStore: RunStore | undefined;
    try {
      mkdirSync(join(coldRoot, '.ai/squawk'), { recursive: true });
      coldStore = RunStore.open(join(coldRoot, '.ai/squawk'));
      const coldEntry = await registerProject(coldRoot, 'local', home);

      // Boot (open) store: 1 waiting (needsYou), 1 archived waiting (ignored), 1 owned worker (ignored).
      const bootWaiting = store.createRun({ title: 'Ask user', workflow: 'quick-task', task: 'Ask user', steps: [] });
      store.move(bootWaiting.id, 'park');
      const bootArchived = store.createRun({ title: 'Old archived', workflow: 'quick-task', task: 'Old archived', steps: [] });
      store.move(bootArchived.id, 'park', { archived: true });
      startWorker(store, bootWaiting.id);

      // Cold (disk-only) store: 1 running (inMotion) and 1 unread done (finishedUnread).
      const coldRunning = coldStore.createRun({ title: 'Cold running', workflow: 'quick-task', task: 'Cold running', steps: [] });
      coldStore.move(coldRunning.id, 'start');
      const coldDone = coldStore.createRun({ title: 'Cold done', workflow: 'quick-task', task: 'Cold done', steps: [] });
      coldStore.move(coldDone.id, 'start');
      coldStore.move(coldDone.id, 'succeed', { finishedAt: coldDone.createdAt });
      coldStore.persistence.flush();

      expect((await postHost(app, { sshAlias: 'gpu-box', label: 'GPU Box', port: 4325 })).status).toBe(201);
      process.env.HSQ_REMOTE = '1';

      const res = await apiRequest(app, '/api/v1/hosts/signals');
      expect(res.status).toBe(200);
      const rawJson = await res.json() as Record<string, unknown>;
      const body = hostsSignalsResponseSchema.parse(rawJson);
      expect(body.local.known).toBe(true);
      expect(body.local.inFlight).toBe(1);
      const { replySince } = store.getRun(bootWaiting.id)!;
      expect(replySince).toEqual(expect.any(String));
      expect(body.local.signals[bootEntry.id]).toEqual({ needsYou: 1, failedUnread: 0, inMotion: 0, finishedUnread: 0, needsYouSince: replySince });
      expect(body.local.signals[coldEntry.id]).toEqual({ needsYou: 0, failedUnread: 0, inMotion: 1, finishedUnread: 1 });
      expect(body.hosts).toEqual([{ id: 'gpu-box', state: 'unreachable', known: false, signals: {} }]);
      expect(Object.keys((rawJson.hosts as Record<string, unknown>[])[0]!).sort()).toEqual(['id', 'known', 'signals', 'state']);

      // When an eligible open local project read fails, local.known becomes false rather than falsely reporting idle.
      const spy = vi.spyOn(store.queries, 'listRunSummaries').mockImplementationOnce(() => {
        throw new Error('transient read failure');
      });
      try {
        const failedRes = await apiRequest(app, '/api/v1/hosts/signals');
        expect(failedRes.status).toBe(200);
        const failedBody = hostsSignalsResponseSchema.parse(await failedRes.json());
        expect(failedBody.local).toEqual({ known: false, signals: {} });
      } finally {
        spy.mockRestore();
      }

      // When an unopened registered local project has a corrupt runs.db, local.known also becomes false.
      const corruptColdRoot = mkdtempSync(join(tmpdir(), 'hsq-hosts-corrupt-cold-'));
      try {
        mkdirSync(join(corruptColdRoot, '.ai/squawk'), { recursive: true });
        writeFileSync(join(corruptColdRoot, '.ai/squawk/runs.db'), 'corrupt '.repeat(600), 'utf8');
        await registerProject(corruptColdRoot, 'local', home);

        const corruptRes = await apiRequest(app, '/api/v1/hosts/signals');
        expect(corruptRes.status).toBe(200);
        const corruptBody = hostsSignalsResponseSchema.parse(await corruptRes.json());
        expect(corruptBody.local).toEqual({ known: false, signals: {} });
      } finally {
        rmSync(corruptColdRoot, { recursive: true, force: true });
      }
    } finally {
      coldStore?.persistence.flush();
      rmSync(coldRoot, { recursive: true, force: true });
    }
  });
});
