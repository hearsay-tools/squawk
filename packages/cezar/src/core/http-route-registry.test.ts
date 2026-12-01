import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { HttpBundleRouteDefinition, HttpHandlerRouteDefinition } from './http-route-registry.ts';

async function freshRegistry() {
  vi.resetModules();
  return import('./http-route-registry.ts');
}

const handlerRoute = (id: string, path = `/api/v1/${id}`): HttpHandlerRouteDefinition => ({
  id,
  method: 'POST',
  path,
  handle: () => new Response('ok'),
});

const bundleRoute = (id: string, scope: 'project' | 'workspace' = 'project'): HttpBundleRouteDefinition => ({
  kind: 'bundle',
  id,
  scope,
  createRoutes: () => new Hono().get(`/${id}`, (c) => c.json({ ok: true })),
});

describe('HTTP route registry', () => {
  it('registers single-path handlers and project/workspace bundles in order, then seals', async () => {
    const registry = await freshRegistry();
    expect(registry.httpRoutesSealed()).toBe(false);
    expect(() => registry.registeredHttpRoutes()).toThrow(/HTTP routes/);

    const h = handlerRoute('mcp', '/api/v1/mcp');
    const p = bundleRoute('automations', 'project');
    const w = bundleRoute('automation-checks', 'workspace');
    registry.registerHttpRoute(h);
    registry.registerHttpRoute(p);
    registry.registerHttpRoute(w);
    // Re-registering the exact same object reference is idempotent.
    registry.registerHttpRoute(h);
    registry.registerHttpRoute(p);

    registry.sealHttpRoutes();
    expect(registry.httpRoutesSealed()).toBe(true);
    expect(registry.registeredHttpRoutes()).toEqual([h, p, w]);
    expect(registry.isHttpBundleRoute(h)).toBe(false);
    expect(registry.isHttpBundleRoute(p)).toBe(true);
  });

  it('rejects duplicate ids across handlers and bundles, and duplicate handler paths', async () => {
    const registry = await freshRegistry();
    registry.registerHttpRoute(handlerRoute('shared-id', '/api/v1/one'));
    expect(() => registry.registerHttpRoute(bundleRoute('shared-id', 'project'))).toThrow(/conflicting registration for 'shared-id'/);
    expect(() => registry.registerHttpRoute(handlerRoute('other-id', '/api/v1/one'))).toThrow(/path '\/api\/v1\/one' is already registered/);
  });

  it('rejects malformed bundle and handler shapes', async () => {
    const registry = await freshRegistry();
    expect(() => registry.registerHttpRoute({ kind: 'bundle', id: 'bad-scope', scope: 'global', createRoutes: () => new Hono() } as never))
      .toThrow(/unsupported scope/);
    expect(() => registry.registerHttpRoute({ kind: 'bundle', id: 'no-fn', scope: 'project' } as never))
      .toThrow(/needs a createRoutes function/);
    expect(() => registry.registerHttpRoute({ kind: 'bundle', id: 'async-fn', scope: 'project', createRoutes: async () => new Hono() } as never))
      .toThrow(/must be synchronous/);
    expect(() => registry.registerHttpRoute({ kind: 'unknown', id: 'bad-kind' } as never))
      .toThrow(/unsupported kind/);
    expect(() => registry.registerHttpRoute(handlerRoute('bad-path', '/outside'))).toThrow(/path must start with '\/api\/v1\/'/);
    expect(() => registry.registerHttpRoute(handlerRoute('root-wild', '/api/v1/*'))).toThrow(/root wildcard path/);
    expect(() => registry.registerHttpRoute({ ...handlerRoute('bad-compress', '/api/v1/x'), skipCompression: 'yes' as never }))
      .toThrow(/skipCompression must be a boolean/);
    const gateway = handlerRoute('hosts-gateway', '/api/v1/hosts/:hostId/api/v1/*');
    registry.registerHttpRoute(gateway);
    registry.sealHttpRoutes();
    expect(registry.registeredHttpRoutes()).toContain(gateway);
  });
});
