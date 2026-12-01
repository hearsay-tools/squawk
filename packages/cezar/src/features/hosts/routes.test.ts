import '../../built-in-wait-kinds.testkit.ts';
import '../../core/runner-registry.testkit.ts';
import './http-routes.testkit.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HOST_NOT_CONNECTED_REASON,
  hostResponseSchema,
  hostsListResponseSchema,
  removeHostResponseSchema,
} from '@open-mercato/cezar-contract/hosts';
import { Home } from '../../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import { disableRemoteSettings, enableRemoteSettings } from '../../remote-settings.ts';
import { RunStore } from '../../runs/store.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { createApp } from '../../server/server.ts';
import type { RunManager } from '../../workflows/run.ts';
import { runHostCommand } from './cli.ts';

describe('hosts HTTP routes and ADR 0055 trust rules (hearsay-tools/squawk#4537)', () => {
  let repoRoot: string;
  let sshHome: string;
  let store: RunStore;
  let home: Home;
  let app: Hono;
  const prevHome = process.env.HOME;
  const prevCezRemote = process.env.CEZ_REMOTE;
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
    delete process.env.CEZ_REMOTE;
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
    if (prevCezRemote === undefined) delete process.env.CEZ_REMOTE;
    else process.env.CEZ_REMOTE = prevCezRemote;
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
});
