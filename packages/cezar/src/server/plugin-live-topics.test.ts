import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveTopicDefinition } from '../core/live-topic-registry.ts';
import type { ServerPluginContext, ServerProjectHandle } from '../core/server-hook-registry.ts';
import { mountPluginLiveTopics } from './plugin-live-topics.ts';
import { ProjectContextError } from './project-context.ts';
import { createSocketHub, WS_PATH, type TopicFamilyResolver } from './ws.ts';

function fakeProject(id: string): ServerProjectHandle {
  return {
    id,
    root: `/repos/${id}`,
    dataDir: `/repos/${id}/.ai/squawk`,
  } as unknown as ServerProjectHandle;
}

const fakeServer = { cockpitOrigin: Promise.resolve('') } as unknown as ServerPluginContext;

async function startHubServer(
  liveTopics: readonly LiveTopicDefinition[],
  resolveLiveProject: (id: string) => Promise<ServerProjectHandle>,
  warn: (line: string) => void,
) {
  const hub = createSocketHub({ heartbeatMs: 60_000 });
  mountPluginLiveTopics({
    socketHub: hub,
    workspaceProjects: { resolveLiveProject: resolveLiveProject as never },
    server: fakeServer,
    liveTopics,
    warn,
  });
  const server: Server = createServer();
  server.on('upgrade', (req, socket, head) => {
    const trusted = req.headers['x-test-trusted'] !== '0';
    hub.handleUpgrade(req, socket, head, { trusted });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const connect = async (trusted = true) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`, {
      headers: { 'x-test-trusted': trusted ? '1' : '0' },
    });
    const frames: unknown[] = [];
    const waiters: Array<(frame: unknown) => void> = [];
    ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw));
      const waiter = waiters.shift();
      if (waiter) waiter(frame);
      else frames.push(frame);
    });
    await once(ws, 'open');
    const nextFrame = () => frames.length > 0
      ? Promise.resolve(frames.shift())
      : new Promise<unknown>((resolve) => waiters.push(resolve));
    return { ws, nextFrame };
  };
  const close = async () => {
    hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { hub, connect, close };
}

describe('mountPluginLiveTopics', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (closers.length > 0) await closers.pop()!();
  });

  it('mounts <id>:project:<projectId>, serves snapshot and frames, and defaults loopbackReadable to false', async () => {
    const seen: Array<{ projectId: string; context: ServerPluginContext }> = [];
    let emit: ((data: unknown) => void) | undefined;
    const stop = vi.fn();
    const warnings: string[] = [];
    const srv = await startHubServer(
      [{
        id: 'metrics',
        scope: 'project',
        publisher(project, context) {
          seen.push({ projectId: project.id, context });
          return {
            snapshot: async () => ({ project: project.id, value: 1 }),
            start(publish) { emit = publish; return stop; },
          };
        },
      }],
      async (id) => {
        if (id === 'demo') return fakeProject('demo');
        throw new ProjectContextError('unknown-project', id);
      },
      (line) => warnings.push(line),
    );
    closers.push(srv.close);

    // Untrusted connection is refused before publisher runs.
    const untrusted = await srv.connect(false);
    untrusted.ws.send(JSON.stringify({ type: 'subscribe', topic: 'metrics:project:demo' }));
    expect(await untrusted.nextFrame()).toEqual({ type: 'error', topic: 'metrics:project:demo', error: 'forbidden topic' });
    expect(seen).toEqual([]);
    untrusted.ws.close();

    // Trusted connection gets snapshot and live frames, and receives no socket hub.
    const client = await srv.connect(true);
    client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'metrics:project:demo' }));
    expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'metrics:project:demo', data: { project: 'demo', value: 1 } });
    expect(seen).toEqual([{ projectId: 'demo', context: fakeServer }]);

    emit!({ project: 'demo', value: 2 });
    expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'metrics:project:demo', data: { project: 'demo', value: 2 } });

    // Unknown project gets unknown topic with no plugin warning.
    client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'metrics:project:missing' }));
    expect(await client.nextFrame()).toEqual({ type: 'error', topic: 'metrics:project:missing', error: 'unknown topic' });
    expect(warnings).toEqual([]);

    client.ws.send(JSON.stringify({ type: 'unsubscribe', topic: 'metrics:project:demo' }));
    client.ws.close();
    await once(client.ws, 'close');
    expect(stop).toHaveBeenCalledOnce();
  });

  it('answers unknown topic and logs once per topic id when a publisher throws or rejects', async () => {
    const warnings: string[] = [];
    const srv = await startHubServer(
      [
        { id: 'throws-sync', scope: 'project', publisher() { throw new Error('sync boom'); } },
        { id: 'throws-async', scope: 'project', async publisher() { throw new Error('async boom'); } },
        { id: 'returns-none', scope: 'project', publisher: () => undefined },
      ],
      async (id) => fakeProject(id),
      (line) => warnings.push(line),
    );
    closers.push(srv.close);

    const client = await srv.connect(true);
    for (const topic of ['throws-sync:project:a', 'throws-sync:project:b', 'throws-async:project:a', 'throws-async:project:b', 'returns-none:project:a']) {
      client.ws.send(JSON.stringify({ type: 'subscribe', topic }));
      expect(await client.nextFrame()).toEqual({ type: 'error', topic, error: 'unknown topic' });
    }
    client.ws.close();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"throws-sync"');
    expect(warnings[0]).toContain('sync boom');
    expect(warnings[1]).toContain('"throws-async"');
    expect(warnings[1]).toContain('async boom');
  });

  it('admits untrusted loopback connections when loopbackReadable is true', async () => {
    const srv = await startHubServer(
      [{
        id: 'public-status',
        scope: 'project',
        loopbackReadable: true,
        publisher: (project) => ({ snapshot: async () => ({ id: project.id }), start: () => () => undefined }),
      }],
      async (id) => fakeProject(id),
      () => undefined,
    );
    closers.push(srv.close);

    const untrusted = await srv.connect(false);
    untrusted.ws.send(JSON.stringify({ type: 'subscribe', topic: 'public-status:project:demo' }));
    expect(await untrusted.nextFrame()).toEqual({ type: 'event', topic: 'public-status:project:demo', data: { id: 'demo' } });
    untrusted.ws.close();
  });

  it('isolates throwing start, snapshot, invalid stop, and cleanup callbacks without unhandled rejections', async () => {
    const warnings: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const srv = await startHubServer(
        [
          {
            id: 'start-throws',
            scope: 'project',
            publisher: () => ({
              snapshot: async () => ({ ok: true }),
              start() { throw new Error('start boom'); },
            }),
          },
          {
            id: 'start-bad-stop',
            scope: 'project',
            publisher: () => ({
              snapshot: async () => ({ ok: true }),
              start: (() => Promise.reject(new Error('async start'))) as unknown as () => () => void,
            }),
          },
          {
            id: 'snapshot-throws',
            scope: 'project',
            publisher: () => ({
              snapshot() { throw new Error('snapshot sync boom'); },
              start: () => () => { throw new Error('cleanup sync boom'); },
            }),
          },
          {
            id: 'cleanup-throws',
            scope: 'project',
            publisher: () => ({
              snapshot: async () => ({ ok: true }),
              start: () => () => { throw new Error('stop boom'); },
            }),
          },
          {
            id: 'cleanup-rejects',
            scope: 'project',
            publisher: () => ({
              snapshot: async () => ({ ok: true }),
              start: () => (() => Promise.reject(new Error('stop async boom'))) as unknown as () => void,
            }),
          },
        ],
        async (id) => fakeProject(id),
        (line) => warnings.push(line),
      );
      closers.push(srv.close);

      const client = await srv.connect(true);
      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'start-throws:project:a' }));
      expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'start-throws:project:a', data: { ok: true } });

      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'start-bad-stop:project:a' }));
      expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'start-bad-stop:project:a', data: { ok: true } });

      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'snapshot-throws:project:a' }));
      expect(await client.nextFrame()).toEqual({ type: 'error', topic: 'snapshot-throws:project:a', error: 'snapshot failed' });
      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'cleanup-throws:project:a' }));
      expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'cleanup-throws:project:a', data: { ok: true } });

      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'cleanup-rejects:project:a' }));
      expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'cleanup-rejects:project:a', data: { ok: true } });

      // Unsubscribe and close to trigger every cleanup path.
      client.ws.close();
      await once(client.ws, 'close');

      // bound: wait for ws disconnect and async stop rejection warning
      await vi.waitFor(() => {
        expect(warnings).toHaveLength(5);
      }, { timeout: 2000 });
      expect(warnings.some((line) => line.includes('"start-throws"') && line.includes('start boom'))).toBe(true);
      expect(warnings.some((line) => line.includes('"start-bad-stop"') && line.includes('must return a stop function'))).toBe(true);
      expect(warnings.some((line) => line.includes('"snapshot-throws"') && line.includes('snapshot sync boom'))).toBe(true);
      expect(warnings.some((line) => line.includes('"cleanup-throws"') && line.includes('stop boom'))).toBe(true);
      expect(warnings.some((line) => line.includes('"cleanup-rejects"') && line.includes('stop async boom'))).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('rejects unserializable snapshot and publish payloads without crashing the hub or healthy topics', async () => {
    const warnings: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    let emitBad: ((data: unknown) => void) | undefined;
    process.on('unhandledRejection', onUnhandled);
    try {
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      const srv = await startHubServer(
        [
          {
            id: 'bad-snapshot',
            scope: 'project',
            publisher: () => ({
              snapshot: async () => ({ count: 1n }),
              start: () => () => undefined,
            }),
          },
          {
            id: 'bad-publish',
            scope: 'project',
            publisher: () => ({
              snapshot: async () => ({ ready: true }),
              start(publish) { emitBad = publish; return () => undefined; },
            }),
          },
          {
            id: 'healthy',
            scope: 'project',
            publisher: () => ({
              snapshot: async () => ({ ok: true }),
              start: () => () => undefined,
            }),
          },
        ],
        async (id) => fakeProject(id),
        (line) => warnings.push(line),
      );
      closers.push(srv.close);

      const client = await srv.connect(true);
      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'bad-snapshot:project:a' }));
      expect(await client.nextFrame()).toEqual({ type: 'error', topic: 'bad-snapshot:project:a', error: 'snapshot failed' });
      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'bad-publish:project:a' }));
      expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'bad-publish:project:a', data: { ready: true } });

      // Both BigInt and cyclic live publishes are dropped without throwing to the caller.
      expect(() => emitBad!({ count: 2n })).not.toThrow();
      expect(() => emitBad!(cyclic)).not.toThrow();
      emitBad!({ recovered: true });
      expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'bad-publish:project:a', data: { recovered: true } });

      // Healthy topic continues serving snapshots normally.
      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'healthy:project:a' }));
      expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'healthy:project:a', data: { ok: true } });

      client.ws.close();
      await once(client.ws, 'close');

      // bound: wait for the dropped snapshot warning to be recorded
      await vi.waitFor(() => {
        expect(warnings).toHaveLength(2);
      }, { timeout: 2000 });
      expect(warnings.some((line) => line.includes('"bad-snapshot"'))).toBe(true);
      expect(warnings.some((line) => line.includes('"bad-publish"'))).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('mountPluginLiveTopics: workspace and unavailable topics', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (closers.length > 0) await closers.pop()!();
  });
  const publisher = (value: unknown) => ({ snapshot: async () => value, start: () => () => undefined });

  it('mounts <id>:workspace beside <id>:project: under one id, building the workspace publisher once', async () => {
    const built = vi.fn(() => publisher({ scope: 'workspace' }));
    const srv = await startHubServer(
      [
        { id: 'pulse', scope: 'workspace', publisher: built },
        { id: 'pulse', scope: 'project', publisher: (project) => publisher({ scope: 'project', project: project.id }) },
      ],
      async (id) => fakeProject(id),
      () => undefined,
    );
    closers.push(srv.close);
    expect(built).toHaveBeenCalledOnce();
    expect(built).toHaveBeenCalledWith(fakeServer);
    const client = await srv.connect(true);
    client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'pulse:workspace' }));
    expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'pulse:workspace', data: { scope: 'workspace' } });
    client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'pulse:project:demo' }));
    expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'pulse:project:demo', data: { scope: 'project', project: 'demo' } });
    const untrusted = await srv.connect(false);
    untrusted.ws.send(JSON.stringify({ type: 'subscribe', topic: 'pulse:workspace' }));
    expect(await untrusted.nextFrame()).toEqual({ type: 'error', topic: 'pulse:workspace', error: 'forbidden topic' });
    client.ws.close();
    untrusted.ws.close();
  });

  it('refuses a non-async workspace factory that returns a rejected promise, with no unhandled rejection, and keeps a healthy topic', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const warnings: string[] = [];
      const srv = await startHubServer(
        [
          { id: 'rejects', scope: 'workspace', publisher: (() => Promise.reject(new Error('late boom'))) as never },
          { id: 'healthy', scope: 'workspace', publisher: () => publisher({ ok: true }) },
        ],
        async (id) => fakeProject(id),
        (line) => warnings.push(line),
      );
      closers.push(srv.close);
      const client = await srv.connect(true);
      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'rejects:workspace' }));
      expect(await client.nextFrame()).toEqual({ type: 'error', topic: 'rejects:workspace', error: 'unknown topic' });
      client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'healthy:workspace' }));
      expect(await client.nextFrame()).toEqual({ type: 'event', topic: 'healthy:workspace', data: { ok: true } });
      client.ws.close();
      // Let the rejection settle: an unconsumed one would reach the process handler by now.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(warnings).toEqual([expect.stringContaining('"rejects"')]);
      expect(warnings[0]).toContain('not a promise');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('answers a missing project the unknown-topic error and a known one that cannot open the unavailable publisher', async () => {
    const unavailable = vi.fn((projectId: string, failure: { status: number; error: string }) => publisher({ projectId, failure }));
    const server = {
      ...fakeServer,
      projects: {
        failure: (error: unknown) => error instanceof ProjectContextError && error.reason === 'unknown-project'
          ? { error: 'unknown project', status: 404 }
          : { error: 'store busy', status: 503 },
      },
    } as unknown as ServerPluginContext;
    const hub = createSocketHub({ heartbeatMs: 60_000 });
    const families = new Map<string, TopicFamilyResolver>();
    mountPluginLiveTopics({
      socketHub: { ...hub, registerTopicFamily: (prefix, resolve) => { families.set(prefix, resolve); } },
      workspaceProjects: {
        resolveLiveProject: (async (id: string) => {
          if (id === 'cold') throw new Error('store cannot open');
          throw new ProjectContextError('unknown-project', id);
        }) as never,
      },
      server,
      liveTopics: [{ id: 'pulse', scope: 'project', publisher: () => publisher({}), unavailable }],
      warn: () => undefined,
    });
    hub.close();
    const resolve = families.get('pulse:project:')!;
    expect(await resolve('missing')).toBeUndefined();
    expect(unavailable).not.toHaveBeenCalled();
    const cold = await resolve('cold') as { snapshot(): Promise<unknown> };
    expect(await cold.snapshot()).toEqual({ projectId: 'cold', failure: { error: 'store busy', status: 503 } });
    expect(unavailable).toHaveBeenCalledOnce();
  });
});
