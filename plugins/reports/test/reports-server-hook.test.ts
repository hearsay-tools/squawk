import { afterEach, expect, it, vi } from 'vitest';
import setup, { reportsServerHook } from '@hearsay-tools/squawk-plugin-reports';
import type { ServerPluginContext } from '@hearsay-tools/squawk/plugin';
import { artifactIndex } from '@hearsay-tools/squawk/plugin/feature';
import { RUN_STATUS, reportsHost } from './reports-host.testkit.ts';

afterEach(() => { vi.restoreAllMocks(); });

/** A host whose settled task got a report that only a backfill finds, and the hook's real server context. */
async function unindexed() {
  let context!: ServerPluginContext;
  const reports = await reportsHost(api => {
    setup(api);
    api.registerServerHook({ id: 'context-probe', onAppCreated: created => { context = created; } });
  });
  const artifacts = artifactIndex(context.projects.boot!.store);
  const run = await reports.task('Settled', { status: RUN_STATUS.done });
  // Let the task's completion scan finish before there is a report for it to find.
  await artifacts.idle();
  const { id } = await reports.publish(run.id);
  const indexed = () => reports.host.indexedArtifactIds();
  expect(indexed()).toEqual([]);
  const settled = async () => { await artifacts.idle(); return indexed(); };
  return { ...reports, id, context, indexed, settled };
}
const running = { stopped: () => false } as Parameters<NonNullable<typeof reportsServerHook.onServerStart>>[1];

it('starts no index for a server without a listener, or for one that stopped before it listened', async () => {
  const { context, settled } = await unindexed();
  expect(await context.cockpitOrigin).toBe('');
  await reportsServerHook.onServerStart!(context, running);
  await reportsServerHook.onServerStart!({ ...context, cockpitOrigin: Promise.resolve('http://127.0.0.1:1') }, { ...running, stopped: () => true });
  expect(await settled()).toEqual([]);
});

it('indexes the boot project after the listener has an address, and does not wait for the backfill', async () => {
  const { context, indexed, settled, id } = await unindexed();
  let listen!: (origin: string) => void;
  const cockpitOrigin = new Promise<string>(resolve => { listen = resolve; });
  const started = Promise.resolve(reportsServerHook.onServerStart!({ ...context, cockpitOrigin }, running));
  expect(await settled()).toEqual([]);
  listen('http://127.0.0.1:1');
  await started;
  expect(indexed()).toEqual([]);
  expect(await settled()).toEqual([id]);
});

it('indexes a project opened later when its context is built, and not the boot project', async () => {
  const { context, settled, id } = await unindexed();
  const project = context.projects.boot!;
  reportsServerHook.onProjectContextBuilt!(project, context);
  expect(await settled()).toEqual([]);
  reportsServerHook.onProjectContextBuilt!(project, { ...context, projects: { ...context.projects, boot: undefined } });
  expect(await settled()).toEqual([id]);
});
