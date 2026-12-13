import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActivitySnapshot } from '@open-mercato/cezar-contract';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { CiProgressRegistry } from '../../ci-wait/progress.ts';
import { projectPaths } from '../../project-paths.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { RunStore } from '../../runs/store.ts';
import { ProjectContextError } from '../../server/project-context.ts';
import type { ProjectEvent } from './project-topic.ts';
import { ACTIVITY_COALESCE_MS, createActivityPublisher } from './publisher.ts';
import { createActivityRoutes } from './routes.ts';
import { createActivityService } from './service.ts';
import type { ActivityProjects, LoadedProject } from './sources.ts';
import { ToolActivityTracker } from './tool-activity.ts';
import { projectActivityPublisher, workspaceActivityPublisher } from './topic.ts';

/**
 * Activity and a disposed store (spec 2026-12-12-empty-layer-baseline, S2). A store closes at any
 * await: before a topic starts, while a source is prepared, while a read waits on the registry,
 * while a topic is bound. Nothing is committed for a closed store (no CI plug, store listener,
 * demand mark or watch, binding), and what was committed is released on its close. A topic then
 * follows the project's current context: an open replacement binds, a gone project reads 404.
 */

const roots: string[] = [];
const stores: RunStore[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A project context over a real run store with one running task titled `title`. */
function project(id: string, title: string, ciProgress = new CiProgressRegistry()): LoadedProject & { store: RunStore } {
  const root = mkdtempSync(join(tmpdir(), `cez-activity-close-${id}-`));
  roots.push(root);
  const store = RunStore.open(projectPaths(root).write);
  stores.push(store);
  const run = store.createRun({ title, workflow: 'build', task: 't', steps: [] });
  setRunStatus(store, run.id, RUN_STATUS.running);
  return { id, root, store, manager: { isActive: () => true, ciProgress } } as unknown as LoadedProject & { store: RunStore };
}

const BUS: Record<ProjectEvent, (id: string) => [string, unknown]> = {
  added: (id) => ['project-added', { project: { id, name: id } }],
  removed: (id) => ['project-removed', { id }],
  ready: (id) => ['project-ready', { project: id }],
};

/** One server's activity service over a workspace of `boot` and `docs`, whose contexts a test swaps. */
function wire(docs: LoadedProject & { store: RunStore }) {
  const boot = project('boot', 'Boot task');
  const live = new Map<string, LoadedProject>([['docs', docs]]);
  let gate: Promise<void> | undefined;
  /** Resolves when a read reaches the held registry list. */
  let listed: () => void = () => undefined;
  const reached = () => new Promise<void>((resolve) => { listed = resolve; });
  const hold = () => {
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    return () => { gate = undefined; release(); };
  };
  const listeners = new Set<(event: string, data: unknown) => void>();
  /** Resolution may build a context and recover its runs: the tests count every call. */
  const resolves = vi.fn(async (id: string) => {
    if (id === 'boot') return boot;
    const found = live.get(id);
    if (!found) throw new ProjectContextError('unknown-project', id);
    return found;
  });
  const removedFailure = (id: string) => ({ error: `unknown project ${id}`, status: 404 as const });
  const projects = {
    boot,
    peek: (id: string) => live.get(id),
    list: async () => { listed(); await gate; return [{ id: 'boot', name: 'Boot', root: boot.root, status: 'ok' }, { id: 'docs', name: 'Docs', root: docs.root, status: 'ok' }]; },
    bootId: async () => 'boot',
    resolveLive: resolves,
    failure: (error: unknown, id: string) => (error instanceof ProjectContextError ? removedFailure(id) : { error: 'unavailable', status: 503 as const }),
    removedFailure,
  } as unknown as ActivityProjects;
  const service = createActivityService({
    projects,
    tools: new ToolActivityTracker(),
    workspaceEvents: { on: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } },
  });
  const emit = (event: ProjectEvent, id: string) => {
    const [name, data] = BUS[event](id);
    for (const listener of [...listeners]) listener(name, data);
  };
  /** Remove docs as the registry does: dispose its store, forget it, announce it. */
  const removeDocs = (announce = true) => {
    const current = live.get('docs') as (LoadedProject & { store: RunStore }) | undefined;
    live.delete('docs');
    current?.store.close();
    if (announce) emit('removed', 'docs');
  };
  return { service, live, hold, reached, emit, removeDocs, resolves, boot, app: createActivityRoutes(service) };
}

/** A subscriber's frames; `until` resolves on the first frame that reads `expected`, when the
 *  topic publishes it. */
function subscriber() {
  const frames: unknown[] = [];
  const waiters: Array<{ expected: string; resolve: () => void }> = [];
  const publish = (data: unknown) => {
    frames.push(data);
    const seen = JSON.stringify(titles(data));
    for (const waiter of waiters.filter((entry) => entry.expected === seen)) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  };
  const until = (expected: string[]): Promise<void> => {
    const wanted = JSON.stringify(expected);
    if (frames.some((frame) => JSON.stringify(titles(frame)) === wanted)) return Promise.resolve();
    return new Promise((resolve) => { waiters.push({ expected: wanted, resolve }); });
  };
  return { frames, publish, until };
}

const titles = (snapshot: unknown) => (snapshot as ActivitySnapshot).projects.map((entry) => entry.unavailable ? `${entry.projectId}:${entry.unavailable.status}` : entry.tasks.map((task) => task.title).join(','));

describe('activity and a store that closes', () => {
  it('flips isClosed on a real run store when it closes', () => {
    const docs = project('docs', 'Docs task');
    expect(docs.store.isClosed).toBe(false);
    docs.store.close();
    expect(docs.store.isClosed).toBe(true);
  });

  it('binds nothing when the store closes between the topic publisher creation and its start, and binds the re-added context', async () => {
    const docs = project('docs', 'Docs task');
    const { service, live, emit, removeDocs } = wire(docs);
    const publisher = projectActivityPublisher(service, { project: docs });
    removeDocs();
    const { publish, until } = subscriber();
    const stop = publisher.start(publish);
    expect(titles(await publisher.snapshot())).toEqual(['docs:404']);
    expect(service.demand.has('docs')).toBe(false);

    const replacement = project('docs', 'Docs again');
    live.set('docs', replacement);
    emit('added', 'docs');
    await until(['Docs again']);
    expect(service.demand.has('docs')).toBe(true);
    stop();
    expect(service.demand.has('docs')).toBe(false);
  });

  it('rebinds a bound topic to the replacement context when its store closes, and follows the new store', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const docs = project('docs', 'Docs task');
    const { service, live } = wire(docs);
    const publisher = projectActivityPublisher(service, { project: docs });
    const { frames, publish, until } = subscriber();
    const stop = publisher.start(publish);
    expect(titles(await publisher.snapshot())).toEqual(['Docs task']);

    const replacement = project('docs', 'Replaced task');
    live.set('docs', replacement);
    docs.store.close(); // no registry event: the context was replaced
    await until(['Replaced task']);
    expect(service.demand.has('docs')).toBe(true);

    const later = replacement.store.createRun({ title: 'Later task', workflow: 'build', task: 't', steps: [] });
    setRunStatus(replacement.store, later.id, RUN_STATUS.running);
    await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);
    expect(String(frames.map(titles).at(-1))).toContain('Later task');
    stop();
    expect(service.demand.has('docs')).toBe(false);
  });

  it('sends the removal once when the bound store closes with its project, and releases demand', async () => {
    const docs = project('docs', 'Docs task');
    const { service, removeDocs } = wire(docs);
    const publisher = projectActivityPublisher(service, { project: docs });
    const { frames, publish, until } = subscriber();
    const stop = publisher.start(publish);
    await publisher.snapshot();
    expect(service.demand.has('docs')).toBe(true);

    removeDocs(false); // the store closes before the registry event
    await until(['docs:404']);
    docs.store.close(); // a repeated close publishes again; it finds no binding
    expect(frames.map(titles)).toEqual([['docs:404']]);
    expect(service.demand.has('docs')).toBe(false);
    removeDocs();
    expect(frames).toHaveLength(1);
    stop();
  });

  it('listens to no store and builds the removed project for a source prepared before its store closed', async () => {
    const docs = project('docs', 'Docs task');
    const { service } = wire(docs);
    const subscribe = vi.spyOn(docs.store.lifecycle, 'subscribe');
    const publisher = createActivityPublisher({
      sources: async () => {
        const prepared = await service.sources.project(docs);
        docs.store.close(); // between preparation and the build's listen
        return [prepared];
      },
      watch: () => () => undefined,
    }, service.publisher);
    const stop = publisher.start(() => undefined);
    expect(titles(await publisher.snapshot())).toEqual(['docs:404']);
    expect(subscribe).not.toHaveBeenCalled();
    stop();
  });

  it('marks no demand for an HTTP read whose prepared source closed before the snapshot', async () => {
    const docs = project('docs', 'Docs task');
    const { service } = wire(docs);
    const prepared = await service.sources.project(docs);
    docs.store.close();
    expect(titles(service.snapshot([prepared]))).toEqual(['docs:404']);
    expect(service.demand.has('docs')).toBe(false);
  });

  it('plugs no independent CI registry and marks no demand for an HTTP read whose store closed while it waited on the registry', async () => {
    const docs = project('docs', 'Docs task');
    const { service, hold, reached, removeDocs, app } = wire(docs);
    const plugs = vi.spyOn(docs.manager.ciProgress!, 'onChange');
    const release = hold();
    const waiting = reached();
    const answer = app.request('/workspace/activity?project=docs');
    await waiting;
    removeDocs();
    release();
    expect(titles(await (await answer).json())).toEqual(['docs:404']);
    expect(plugs).not.toHaveBeenCalled();
    expect(service.demand.has('docs')).toBe(false);
  });

  it('builds a peeked project whose store closed as removed in the workspace topic, and follows no listener of it', async () => {
    const docs = project('docs', 'Docs task');
    const { service } = wire(docs);
    const subscribe = vi.spyOn(docs.store.lifecycle, 'subscribe');
    docs.store.close(); // the registry still peeks it
    const publisher = workspaceActivityPublisher(service);
    const stop = publisher.start(() => undefined);
    expect(titles(await publisher.snapshot())).toEqual(['Boot task', 'docs:404']);
    expect(subscribe).not.toHaveBeenCalled();
    stop();
  });

  it('resolves and builds no project during server stop: release, store close, unsubscribe', async () => {
    const docs = project('docs', 'Docs task');
    const { service, resolves, boot } = wire(docs);
    const publisher = projectActivityPublisher(service, { project: docs });
    const { frames, publish } = subscriber();
    const stop = publisher.start(publish);
    await publisher.snapshot();
    const before = resolves.mock.calls.length;

    // The order of `start-server.ts` stop: the server hooks (service release), then every
    // project context's disposal (store close), then the socket hub (unsubscribe).
    service.release();
    docs.store.close();
    docs.store.close();
    boot.store.close();
    expect(titles(await publisher.snapshot())).toEqual(['docs:404']);
    stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(resolves.mock.calls.length).toBe(before);
    expect(frames).toEqual([]);
    expect(service.demand.has('docs')).toBe(false);
  });
});
