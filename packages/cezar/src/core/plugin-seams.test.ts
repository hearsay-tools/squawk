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

  it('routes every plugin seam through runPluginSeam with secret redaction so healthy siblings still run', async () => {
    vi.resetModules();
    const { runPluginSetup } = await import('../plugin/api.ts');
    const activity = await import('./activity-requests-registry.ts');
    const reconcilers = await import('./family-reconcile-registry.ts');
    const { readActivityRequests } = await import('../features/activity/requests.ts');
    const { FamilyReconciler } = await import('../workflows/run/family-reconciler.ts');
    let passRan = false;
    let disposedHealthy = false;
    const secret = 'Bearer super-secret-session-token-1234567890';
    await runPluginSetup(api => {
      api.registerFamilyReconcileParticipant({ id: 'broken:create', create: () => { throw new Error(`create ${secret}`); } });
      api.registerFamilyReconcileParticipant({
        id: 'broken:callbacks',
        create: () => ({
          participant: {
            beforeFamilyPass: () => { throw new Error(`pass ${secret}`); },
            familiesAwaiting: () => { throw new Error(`awaiting ${secret}`); },
          },
          dispose: () => { throw new Error(`dispose ${secret}`); },
        }),
      });
      api.registerFamilyReconcileParticipant({
        id: 'ok:reconcile',
        create: () => ({
          participant: {
            beforeFamilyPass: () => { passRan = true; },
            familiesAwaiting: () => ['peer-root-1'],
          },
          dispose: () => { disposedHealthy = true; },
        }),
      });
      api.registerActivityRequestReader({ id: 'broken:reader', read: () => { throw new Error(`read ${secret}`); } });
      api.registerActivityRequestReader({ id: 'ok:reader', read: () => ({ requests: [], closed: [], openLedgers: new Set(['root-1']) }) });
    });
    reconcilers.sealFamilyReconcileParticipants();
    activity.sealActivityRequestReaders();
    (await import('../workflows/run/wait-kind-registry.ts')).sealWaitKinds();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = {
        getRun: () => undefined,
        claims: { writeRefusal: () => undefined },
        queries: { listRuns: () => [], listWorkersOf: () => [], withReadCache: <T>(fn: () => T) => fn() },
      };
      const reconciler = new FamilyReconciler(
        { store: store as never, disposed: () => false } as never,
        { reconcileWorkerWaits: () => {}, recoveringRun: () => false, active: () => undefined, isActive: () => false, retireSettledQuestions: () => {} } as never,
      );
      reconciler.attachRegisteredParticipants();
      reconciler.reconcileWorkerWaits();
      expect(passRan).toBe(true);
      // Exercise familiesAwaiting through settled-run routing (via onRunStatusChanged/settledRunFamilies).
      const reconciled: string[] = [];
      const peerReconciler = new FamilyReconciler(
        { store: store as never, disposed: () => false } as never,
        { reconcileWorkerWaits: (id?: string) => { if (id) reconciled.push(id); }, recoveringRun: () => false, active: () => undefined, isActive: () => false, retireSettledQuestions: () => {}, reapTerminalScratch: () => {}, waitEngine: { resolvePeerWaits: () => {} } } as never,
      );
      peerReconciler.attachRegisteredParticipants();
      peerReconciler.onRunDeleted('root-done');
      expect(reconciled).toContain('peer-root-1');
      reconciler.dispose();
      peerReconciler.dispose();
      expect(disposedHealthy).toBe(true);
      const read = readActivityRequests({} as never, { now: 0, isActive: () => false });
      expect([...read.openLedgers]).toEqual(['root-1']);
      const warnings = warn.mock.calls.map(args => String(args[0]));
      expect(warnings.some(msg => msg.includes("Family reconcile participant attach 'broken:create'"))).toBe(true);
      expect(warnings.some(msg => msg.includes("Family reconcile participant beforeFamilyPass 'broken:callbacks'"))).toBe(true);
      expect(warnings.some(msg => msg.includes("Family reconcile participant familiesAwaiting 'broken:callbacks'"))).toBe(true);
      expect(warnings.some(msg => msg.includes("Family reconcile participant dispose 'broken:callbacks'"))).toBe(true);
      expect(warnings.some(msg => msg.includes("Activity request reader 'broken:reader'"))).toBe(true);
      expect(warnings.every(msg => !msg.includes('super-secret-session-token-1234567890'))).toBe(true);
    } finally { warn.mockRestore(); }
  });

  it('rejects session routes under reserved core prefixes', async () => {
    vi.resetModules();
    const { checkSessionRouteRegistration } = await import('./session-route-registry.ts');
    const createRoutes = () => new Hono<SessionRouteEnv>();
    for (const prefix of ['/api/v1/runs', '/api/v1/runs/cancel-wait', '/api/v1/run-summaries/extra', '/api/v1/discover/models', '/api/v1/p/extra']) {
      expect(() => checkSessionRouteRegistration({ id: 'bad:route', prefix, createRoutes })).toThrow(/invalid prefix/);
    }
  });
});
