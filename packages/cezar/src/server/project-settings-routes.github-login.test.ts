import { execFileSync } from 'node:child_process';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Home } from '../home/home.ts';
import { resolveCapabilities } from './capabilities.ts';
import { createGithubLoginRoutes } from './project-settings-routes.ts';
import type { ProjectApiEnv } from './server-types.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'hsq-github-login-route-'));
  roots.push(root);
  execFileSync('git', ['init', '-q', root]);
  return root;
}

describe('GitHub login settings remote safety', () => {
  it('clears the selected login when the explicit clear operation is sent', async () => {
    const root = repo();
    const home = Home.sandbox(join(root, '.home'));
    const routes = createGithubLoginRoutes(home, () => ({ ...resolveCapabilities({}, '0.0.0-test'), settingsAdmin: true }));
    const app = new Hono<ProjectApiEnv>();
    app.use('*', async (c, next) => { c.set('project', { root } as never); await next(); });
    app.route('/', routes);
    const response = await app.request('/github/login', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clear: true }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ login: null });
  });

  it('does not verify a login in dry-run mode', async () => {
    const root = repo();
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git']);
    vi.stubEnv('HSQ_DRY_RUN', '1');
    try {
      const routes = createGithubLoginRoutes(Home.sandbox(join(root, '.home')), () => ({ ...resolveCapabilities({}, '0.0.0-test'), settingsAdmin: true }));
      const app = new Hono<ProjectApiEnv>();
      app.use('*', async (c, next) => { c.set('project', { root } as never); await next(); });
      app.route('/', routes);
      const response = await app.request('/github/login', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ configDir: '/tmp/gh-agent' }),
      });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'GitHub login cannot be verified while HSQ_DRY_RUN=1.' });
    } finally { vi.unstubAllEnvs(); }
  });

  it('rejects credential-bearing push URLs even when the fetch URL is safe', async () => {
    const root = repo();
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git']);
    execFileSync('git', ['-C', root, 'remote', 'set-url', '--push', 'origin', 'https://user:secret@github.com/acme/demo.git']);
    const routes = createGithubLoginRoutes(Home.sandbox(join(root, '.home')), () => ({ ...resolveCapabilities({}, '0.0.0-test'), settingsAdmin: true }));
    const app = new Hono<ProjectApiEnv>();
    app.use('*', async (c, next) => { c.set('project', { root } as never); await next(); });
    app.route('/', routes);
    const response = await app.request('/github/login', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ configDir: '/tmp/gh-agent' }),
    });
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string };
    expect(body.error).toContain('self-authenticating remote');
    expect(body.error).not.toContain('secret');
  });
});
