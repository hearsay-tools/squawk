import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { SessionRouteEnv } from './session-route-registry.ts';

describe('E6 S5 plugin seams (activity requests, session routes, family reconcile)', () => {
  it('stages, validates, and commits all three seams atomically through runPluginSetup', async () => {
    vi.resetModules();
    const { runPluginSetup } = await import('../plugin/api.ts');
    const activity = await import('./activity-requests-registry.ts');
    const sessionRoutes = await import('./session-route-registry.ts');
    const reconcilers = await import('./family-reconcile-registry.ts');

    const contributions = await runPluginSetup(api => {
      api.registerActivityRequestReader({
        id: 'test:activity',
        read: () => ({ requests: [], closed: [], openLedgers: new Set() }),
      });
      api.registerSessionRoute({
        id: 'test:session',
        prefix: '/api/v1/test-feature',
        createRoutes: () => new Hono<SessionRouteEnv>().get('/ping', c => c.json({ ok: true })),
      });
      api.registerFamilyReconcileParticipant({
        id: 'test:reconcile',
        create: () => ({
          participant: {
            beforeFamilyPass: () => {},
            familiesAwaiting: () => [],
          },
        }),
      });
    });

    expect(contributions.activityRequestReaders).toEqual(['test:activity']);
    expect(contributions.sessionRoutes).toEqual(['test:session']);
    expect(contributions.familyReconcileParticipants).toEqual(['test:reconcile']);

    activity.sealActivityRequestReaders();
    sessionRoutes.sealSessionRoutes();
    reconcilers.sealFamilyReconcileParticipants();

    expect(activity.registeredActivityRequestReaders().map(entry => entry.id)).toEqual(['test:activity']);
    expect(sessionRoutes.registeredSessionRoutes().map(entry => entry.prefix)).toEqual(['/api/v1/test-feature']);
    expect(reconcilers.registeredFamilyReconcileParticipants().map(entry => entry.id)).toEqual(['test:reconcile']);
  });

  it('rejects reserved or colliding session route prefixes without committing anything', async () => {
    vi.resetModules();
    const { runPluginSetup } = await import('../plugin/api.ts');
    const sessionRoutes = await import('./session-route-registry.ts');

    for (const prefix of ['/api/v1', '/api/v1/runs', '/api/v1/discover', '/api/v1/p/foo', '/other']) {
      await expect(runPluginSetup(api => {
        api.registerSessionRoute({
          id: 'bad',
          prefix,
          createRoutes: () => new Hono<SessionRouteEnv>(),
        });
      })).rejects.toThrow(/invalid prefix/);
    }

    await expect(runPluginSetup(api => {
      api.registerSessionRoute({ id: 'first', prefix: '/api/v1/dup', createRoutes: () => new Hono<SessionRouteEnv>() });
      api.registerSessionRoute({ id: 'second', prefix: '/api/v1/dup', createRoutes: () => new Hono<SessionRouteEnv>() });
    })).rejects.toThrow(/registers prefix '\/api\/v1\/dup' twice/);

    sessionRoutes.sealSessionRoutes();
    expect(sessionRoutes.registeredSessionRoutes()).toEqual([]);
  });

  it('throws on reads before seal and returns empty lists when sealed with zero registrations', async () => {
    vi.resetModules();
    const activity = await import('./activity-requests-registry.ts');
    const sessionRoutes = await import('./session-route-registry.ts');
    const reconcilers = await import('./family-reconcile-registry.ts');

    expect(() => activity.registeredActivityRequestReaders()).toThrow();
    expect(() => sessionRoutes.registeredSessionRoutes()).toThrow();
    expect(() => reconcilers.registeredFamilyReconcileParticipants()).toThrow();

    activity.sealActivityRequestReaders();
    sessionRoutes.sealSessionRoutes();
    reconcilers.sealFamilyReconcileParticipants();

    expect(activity.registeredActivityRequestReaders()).toEqual([]);
    expect(sessionRoutes.registeredSessionRoutes()).toEqual([]);
    expect(reconcilers.registeredFamilyReconcileParticipants()).toEqual([]);
  });

  it('isolates throwing session-route builders so sibling routes and core task routes still mount', async () => {
    const { CoreSessionController } = await import('./session-controller.ts');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const taskRoutes = new Hono<import('./session-controller.ts').TaskActorRouteEnv>();
    taskRoutes.get('/runs', c => c.json([]));
    const controller = await CoreSessionController.start({
      sessionRoutes: [
        { id: 'broken', prefix: '/api/v1/broken', createRoutes: () => { throw new Error('boom'); } },
        { id: 'ok', prefix: '/api/v1/ok', createRoutes: () => new Hono<SessionRouteEnv>().get('/ping', c => c.json({ ok: true })) },
      ],
      buildTaskRoutes: () => taskRoutes,
    });
    try {
      controller.attachProject({ id: 'p', root: '/tmp', dataDir: '/tmp', store: {}, manager: {} } as never, { installLaunchSession: false });
      const token = controller.credentials.issue('p', 'run-1', 'gen-1');
      const headers = { host: new URL(controller.origin!).host, authorization: `Bearer ${token}` };
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Session route 'broken'"));
      expect((await controller.fetch(new Request(`${controller.origin}/api/v1/runs`, { headers }))).status).toBe(200);
      expect((await controller.fetch(new Request(`${controller.origin}/api/v1/ok/ping`, { headers }))).status).toBe(200);
      expect((await controller.fetch(new Request(`${controller.origin}/api/v1/broken/ping`, { headers }))).status).toBe(403);
    } finally { warn.mockRestore(); await controller.close(); }
  });
});
