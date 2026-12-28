import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivitySnapshot } from '@open-mercato/cezar-contract';
import { ACTIVITY_RATE_SECONDS, activityToolSchema } from '@open-mercato/cezar-contract/activity';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makePrWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { fakeStore, iso, makeRoot, makeWorker, NOW } from './activity.testkit.ts';
import { ACTIVITY_COALESCE_MS } from './publisher.ts';
import { createActivityRoutes } from './routes.ts';
import { createActivityService } from './service.ts';
import type { ActivityProjects, LoadedProject } from './sources.ts';
import { ToolActivityTracker } from './tool-activity.ts';
import { projectActivityPublisher } from './topic.ts';
import { CiProgressRegistry } from '../../ci-wait/progress.ts';
import type { UiEvent, UiToolItem } from '../../core/ui-events.ts';
import type { RunRecord } from '../../runs/store.ts';
import { ProjectContextError } from '../../server/project-context.ts';

/**
 * The activity service's wiring (spec 2026-11-05-live-activity-view, Live transport): one activity
 * demand per server, the tool tracker's and the CI registries' changes as publisher triggers, and
 * the release of every CI registry plug when the server stops.
 */

const TOOL_STATUS = activityToolSchema.shape.status.enum;
const tool = (id: string): UiToolItem => ({ kind: 'tool', id, name: 'Bash', toolKind: 'execute', title: `Ran ${id}`, status: TOOL_STATUS.running });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

function project(id: string, runs: RunRecord[], ciProgress: CiProgressRegistry): LoadedProject {
  const store = fakeStore(runs);
  return { id, root: `/repos/${id}`, store, manager: { isActive: () => false, ciProgress } } as unknown as LoadedProject;
}

function wire(options: { boot: RunRecord[]; docs?: RunRecord[]; sharedCi?: boolean }) {
  const shared = new CiProgressRegistry();
  const registries = options.sharedCi ? { boot: shared, docs: shared } : { boot: new CiProgressRegistry(), docs: new CiProgressRegistry() };
  const boot = project('boot', options.boot, registries.boot);
  const docs = project('docs', options.docs ?? [], registries.docs);
  const toolActivity = new ToolActivityTracker({ now: () => Date.now() });
  toolActivity.attach(boot.store as never);
  let seq = 0;
  /** One run event as the boot store publishes it. */
  const see = (runId: string, event: UiEvent) => {
    (boot.store as unknown as ReturnType<typeof fakeStore>).lifecycle.publish('run.event', { runId, event: { ...event, seq: ++seq, ts: new Date().toISOString() } as never });
  };
  // While held, every source read waits: a test can stop the server in the middle of one.
  let gate: Promise<void> | undefined;
  const hold = () => {
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    return () => { gate = undefined; release(); };
  };
  const resolveLive = async (id: string): Promise<LoadedProject> => {
    if (id === 'boot' || id === 'default') return boot;
    if (id === 'docs') return docs;
    throw new ProjectContextError('unknown-project', id);
  };
  const projects = {
    boot,
    peek: (id: string) => (id === 'docs' ? docs : undefined),
    list: async () => { await gate; return [{ id: 'boot', name: 'Boot', root: boot.root, status: 'ok' }, { id: 'docs', name: 'Docs', root: docs.root, status: 'ok' }]; },
    bootId: async () => 'boot',
    resolveLive,
    failure: () => ({ error: 'unavailable', status: 503 }),
    removedFailure: (id: string) => ({ error: `unknown project ${id}`, status: 404 }),
  } as unknown as ActivityProjects;
  const service = createActivityService({ projects, tools: toolActivity });
  const app = createActivityRoutes(service);
  /** Subscribe as the hub does: start, then the subscriber's own snapshot. */
  const subscribe = async (projectId: string) => {
    const publisher = projectActivityPublisher(service, { project: await resolveLive(projectId) });
    const frames: ActivitySnapshot[] = [];
    const stop = publisher.start((data) => frames.push(data as ActivitySnapshot));
    await publisher.snapshot();
    return { frames, stop, publisher };
  };
  /** Dispose the docs store, as removing the docs project does. */
  const closeDocs = () => {
    Object.assign(docs.store, { isClosed: true });
    (docs.store as unknown as ReturnType<typeof fakeStore>).lifecycle.publish('store.closed', {});
  };
  return { registries, see, service, subscribe, hold, demand: service.demand, app, resolveLive, closeDocs, docs };
}

describe('activity route wiring', () => {
  it('sends a tool event to topic subscribers as one coalesced frame', async () => {
    const root = makeRoot({ status: RUN_STATUS.running });
    const { see, subscribe } = wire({ boot: [root] });
    const { frames, stop } = await subscribe('boot');

    for (const id of ['one', 'two', 'three']) see(root.id, { type: 'item.started', item: tool(id) });
    await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);
    expect(frames).toHaveLength(1);
    const card = frames[0]!.projects[0]!.tasks[0]!;
    expect(card.tool?.title).toBe('Ran three');
    expect(card.rate.at(-1)).toBe(3);
    stop();
  });

  it('coalesces a worker’s streaming output at 500 ms and sends no quiet ticks', async () => {
    const root = makeRoot();
    const worker = makeWorker(root);
    const { see, subscribe } = wire({ boot: [root, worker] });
    const { frames, stop } = await subscribe('boot');
    see(worker.id, { type: 'item.started', item: { kind: 'message', role: 'assistant', id: 'm', text: 'Starting' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(frames[0]?.projects[0]?.tasks[0]?.workers[0]).toMatchObject({ outputs: ['Starting'], lastOutputAt: iso(0) });
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(49);
      see(worker.id, { type: 'item.delta', itemId: 'm', field: 'text', delta: 'more' });
    }
    await vi.advanceTimersByTimeAsync(9);
    expect(frames).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(frames[1]?.projects[0]?.tasks[0]?.workers[0]).toMatchObject({ outputs: ['Starting'], lastOutputAt: iso(490) });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(frames).toHaveLength(2);
    stop();
  });

  /** A started tool, then the ring drains to flat and the frames stop: no later tick rebuilds. */
  async function drained(root: RunRecord) {
    const wired = wire({ boot: [root] });
    const subscribed = await wired.subscribe('boot');
    wired.see(root.id, { type: 'item.started', item: tool('spawn') });
    await vi.advanceTimersByTimeAsync((ACTIVITY_RATE_SECONDS + 2) * 1_000);
    expect(subscribed.frames.at(-1)!.projects[0]!.tasks[0]!.rate.every((count) => count === 0)).toBe(true);
    const settled = subscribed.frames.length;
    await vi.advanceTimersByTimeAsync(5 * 1_000);
    expect(subscribed.frames).toHaveLength(settled);
    return { ...wired, ...subscribed, settled };
  }

  it('sends a background transition of the latest tool after the ring drained', async () => {
    const root = makeRoot({ status: RUN_STATUS.running });
    const { see, frames, settled, stop } = await drained(root);

    see(root.id, { type: 'item.updated', item: { ...tool('spawn'), background: true } });
    await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);
    expect(frames).toHaveLength(settled + 1);
    expect(frames.at(-1)!.projects[0]!.tasks[0]!.tool).toMatchObject({ status: TOOL_STATUS.completed, endedAt: expect.any(String) });
    stop();
  });

  it('sends a new title on a repeated completion after the ring drained', async () => {
    const root = makeRoot({ status: RUN_STATUS.running });
    const { see, frames, stop } = await drained(root);
    see(root.id, { type: 'item.completed', item: { ...tool('spawn'), status: TOOL_STATUS.completed } });
    await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);
    const ended = frames.length;

    see(root.id, { type: 'item.completed', item: { ...tool('spawn'), status: TOOL_STATUS.completed, title: 'Edited notes.md' } });
    await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);
    expect(frames).toHaveLength(ended + 1);
    expect(frames.at(-1)!.projects[0]!.tasks[0]!.tool?.title).toBe('Edited notes.md');
    stop();
  });

  it('sends a CI progress update to topic subscribers', async () => {
    const wait = makePrWait();
    const root = makeRoot({ status: RUN_STATUS.waiting, waits: [wait] });
    const { registries, subscribe } = wire({ boot: [root] });
    const { frames, stop } = await subscribe('boot');

    registries.boot.publish(wait.id, [{ name: 'build', state: 'PENDING', link: '', bucket: 'pending' }, { name: 'lint', state: 'SUCCESS', link: '', bucket: 'pass' }]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.projects[0]!.tasks[0]!.wait).toMatchObject({ detail: { counts: { pass: 1, pending: 1 } } });
    stop();
  });

  it('releases every CI registry plug when the server stops', async () => {
    const bootWait = makePrWait();
    const docsWait = makePrWait();
    const { registries, service, subscribe } = wire({
      boot: [makeRoot({ status: RUN_STATUS.waiting, waits: [bootWait] })],
      docs: [makeRoot({ status: RUN_STATUS.waiting, waits: [docsWait] })],
    });
    registries.boot.publish(bootWait.id, [{ name: 'build', state: 'PENDING', link: '', bucket: 'pending' }]);
    registries.docs.publish(docsWait.id, [{ name: 'build', state: 'PENDING', link: '', bucket: 'pending' }]);
    const boot = await subscribe('boot');
    const docs = await subscribe('docs');

    service.release();
    registries.boot.publish(bootWait.id, [{ name: 'build', state: 'SUCCESS', link: '', bucket: 'pass' }]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);
    expect(boot.frames).toEqual([]); // nor wakes a publisher
    boot.stop();
    docs.stop();
  });

  it('plugs nothing for a first read that finishes after the server stopped', async () => {
    const wait = makePrWait();
    const { registries, service, resolveLive, hold } = wire({ boot: [makeRoot({ status: RUN_STATUS.waiting, waits: [wait] })] });
    registries.boot.publish(wait.id, [{ name: 'build', state: 'PENDING', link: '', bucket: 'pending' }]);
    const publisher = projectActivityPublisher(service, { project: await resolveLive('boot') });
    const frames: ActivitySnapshot[] = [];
    const stop = publisher.start((data) => frames.push(data as ActivitySnapshot));

    const release = hold();
    const reading = publisher.snapshot();
    service.release();
    release();
    await reading;
    // The registry never got a listener: its change wakes no publisher.
    registries.boot.publish(wait.id, [{ name: 'build', state: 'SUCCESS', link: '', bucket: 'pass' }]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);
    expect(frames).toEqual([]);
    stop();
  });

  it('marks no demand for an HTTP read that answers after the server stopped', async () => {
    const { service, hold, demand, app } = wire({ boot: [makeRoot({ status: RUN_STATUS.running })] });
    const release = hold();
    const answer = app.request('/workspace/activity?project=boot');
    await vi.advanceTimersByTimeAsync(0);
    service.release();
    release();
    expect((await answer).status).toBe(200);
    expect(demand.has('boot')).toBe(false);
  });

  it('plugs no CI registry and marks no demand for a first read whose store closed while it waited, and keeps a plug another store holds', async () => {
    const bootWait = makePrWait();
    const { registries, subscribe, hold, demand, app, closeDocs } = wire({
      boot: [makeRoot({ status: RUN_STATUS.waiting, waits: [bootWait] })],
      docs: [makeRoot({ status: RUN_STATUS.waiting, waits: [makePrWait()] })],
      sharedCi: true,
    });
    const boot = await subscribe('boot'); // plugs the shared registry through the boot store
    const plugs = vi.spyOn(registries.docs, 'onChange');

    const release = hold();
    const answer = app.request('/workspace/activity?project=docs');
    await vi.advanceTimersByTimeAsync(0);
    closeDocs();
    release();
    const body = await (await answer).json() as ActivitySnapshot;
    expect(body.projects).toEqual([expect.objectContaining({ projectId: 'docs', unavailable: { status: 404, error: 'unknown project docs' } })]);
    expect(plugs).not.toHaveBeenCalled();
    expect(demand.has('docs')).toBe(false);

    // The boot store's plug on the shared registry still wakes its subscriber.
    registries.boot.publish(bootWait.id, [{ name: 'build', state: 'PENDING', link: '', bucket: 'pending' }]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_COALESCE_MS);
    expect(boot.frames).toHaveLength(1);
    boot.stop();
  });

  it('binds no topic publisher to a store that closed before the subscription started', async () => {
    const { service, demand, docs, closeDocs } = wire({ boot: [], docs: [makeRoot({ status: RUN_STATUS.running })] });
    closeDocs();
    const publisher = projectActivityPublisher(service, { project: docs });
    const frames: ActivitySnapshot[] = [];
    const stop = publisher.start((data) => frames.push(data as ActivitySnapshot));
    expect(await publisher.snapshot()).toMatchObject({ projects: [{ projectId: 'docs', unavailable: { status: 404 } }] });
    expect(demand.has('docs')).toBe(false);
    expect((docs.store as unknown as ReturnType<typeof fakeStore>).lifecycle.subscriptions).toBe(0);
    stop();
  });
});
