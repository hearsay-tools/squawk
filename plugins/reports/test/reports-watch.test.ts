import { mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReportsWatch, reportMetadataKey } from '@hearsay-tools/squawk-plugin-reports';
import type { RunSummary } from '@hearsay-tools/squawk/plugin/feature';
import { RUN_STATUS, reportsHost } from './reports-host.testkit.ts';

beforeEach(() => {
  // Only the watch's own timers: file and database work stays on the real clock.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const summary = { id: 'source', title: 'Source', workflow: 'quick-task', status: RUN_STATUS.running } as RunSummary;

describe('ReportsWatch', () => {
  function watched() {
    const scan = vi.fn(async (id: string) => watch.scanned(id)), reconcile = vi.fn(async () => {});
    const watch = new ReportsWatch(scan, reconcile);
    const frames: unknown[] = [];
    watch.onChange(frame => frames.push(frame));
    return { watch, scan, reconcile, frames };
  }

  it('keeps finite demand for fifteen seconds from the latest read', async () => {
    const { watch, reconcile } = watched();
    watch.markRead();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reconcile).toHaveBeenCalledTimes(2);
    watch.markRead();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reconcile).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(watch.watching()).toBe(false);
    const count = reconcile.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reconcile).toHaveBeenCalledTimes(count);
  });

  it('scans a burst of live events at most once per second, and only while watched', async () => {
    const { watch, scan } = watched();
    watch.run(summary, true, false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(scan).not.toHaveBeenCalled();
    const release = watch.watch();
    watch.run(summary, true, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(scan).toHaveBeenCalledExactlyOnceWith('source');
    for (let n = 0; n < 10; n++) watch.run(summary, true, false);
    await vi.advanceTimersByTimeAsync(999);
    expect(scan).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(scan).toHaveBeenCalledTimes(2);
    watch.run(summary, true, false);
    release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('leaves the scan of a settlement to the index, also with a live scan pending', async () => {
    const { watch, scan } = watched();
    watch.watch();
    watch.scanned('source');
    watch.run(summary, true, false);
    watch.run({ ...summary, status: RUN_STATUS.done }, false, false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(scan).not.toHaveBeenCalled();
  });

  it('sends content for the deletion of a task with reports, and for no other task', () => {
    const { watch, frames } = watched();
    watch.seed('source', reportMetadataKey(summary));
    watch.deleted('other');
    expect(frames).toEqual([]);
    watch.deleted('source');
    watch.deleted('source');
    expect(frames).toEqual([{ type: 'content', ...watch.state() }]);
    expect(watch.state().generation).toBe(1);
  });

  it('sends metadata only for a task with reports whose listed or searched fields changed', () => {
    const { watch, frames } = watched();
    watch.run(summary, false, true);
    watch.run({ ...summary, pinned: true }, false, true);
    watch.run({ ...summary, id: 'other', title: 'Renamed' }, false, false);
    expect(frames).toEqual([]);
    watch.run({ ...summary, title: 'Renamed' }, false, true);
    expect(frames).toEqual([{ type: 'metadata', ...watch.state(), metadataGeneration: 1, runs: [{ runId: 'source', taskTitle: 'Renamed', taskStatus: RUN_STATUS.running }] }]);
  });

  it('stops every timer and listener on close', async () => {
    const { watch, scan, reconcile, frames } = watched();
    watch.markRead(); watch.run(summary, true, false);
    watch.close();
    watch.watch(); watch.markRead(); watch.content();
    await vi.advanceTimersByTimeAsync(20_000);
    expect([scan.mock.calls, reconcile.mock.calls, frames]).toEqual([[], [], []]);
  });
});

it.each<Partial<RunSummary>>([
  { title: 'Other' }, { status: RUN_STATUS.done }, { titleSummary: 'Summary' }, { branch: 'branch' }, { workflow: 'workflow' }, { workflowLabel: 'Workflow label' },
  { pullRequestUrl: 'https://github.com/owner/repo/pull/1' }, { referencedPullRequestUrl: 'https://github.com/owner/repo/pull/2' },
  { referencedIssueUrl: 'https://github.com/owner/repo/issues/3' }, { prNumber: 4 }, { issueNumber: 5 }, { markerRefs: { pr: 6, issue: 7 } },
  { pullRequests: [{ url: 'https://github.com/owner/repo/pull/8', number: 8, source: 'created' }] },
])('tracks a searched or shown field: %j', change => {
  expect(reportMetadataKey({ ...summary, ...change })).not.toBe(reportMetadataKey(summary));
});
it('does not count a pin or an archive as report metadata', () => {
  expect(reportMetadataKey({ ...summary, pinned: true, archived: true })).toBe(reportMetadataKey(summary));
});

describe('the live topic', () => {
  async function shelf() {
    const reports = await reportsHost();
    const { host, task, publish, page, topic } = reports;
    const idle = await task('Idle', { status: RUN_STATUS.done });
    const run = await task();
    const artifact = await publish(run.id);
    await page();
    const live = await topic();
    const { generation } = await live.next() as { generation: number };
    /** Waits for the index's queue, then lets the topic send its frame. */
    const settle = async (ms = 0) => {
      await vi.advanceTimersByTimeAsync(ms);
      await host.taskTabs(idle.id);
      await vi.advanceTimersByTimeAsync(500);
    };
    return { ...reports, run, artifact, live, generation, settle };
  }

  it('joins changes within half a second into one frame', async () => {
    const { host, run, live } = await shelf();
    await host.updateRunTitle(run.id, 'First');
    await host.updateRunTitle(run.id, 'Second');
    await vi.advanceTimersByTimeAsync(500);
    expect(live.frames.slice(1)).toEqual([expect.objectContaining({ type: 'metadata', metadataGeneration: 2, runs: [{ runId: run.id, taskTitle: 'Second', taskStatus: RUN_STATUS.queued }] })]);
  });

  it('finds a quiet publication of a live task on the watched tick', async () => {
    const { publish, run, live, generation, settle } = await shelf();
    await publish(run.id, 'second.html');
    await settle(5_000);
    expect(live.frames.slice(1)).toEqual([expect.objectContaining({ type: 'content', generation: generation + 1 })]);
  });

  it('indexes a settlement at once, and never scans the settled task again', async () => {
    const { host, publish, run, live, generation, settle } = await shelf();
    await publish(run.id, 'second.html');
    await host.setRunStatus(run.id, RUN_STATUS.done);
    await settle();
    expect(live.frames.at(-1)).toMatchObject({ type: 'content', generation: generation + 1 });
    await publish(run.id, 'late.html');
    await host.updateRunTitle(run.id, 'Renamed');
    await settle(10_000);
    expect(live.frames.at(-1)).toMatchObject({ type: 'metadata', generation: generation + 1 });
  });

  it('stops scanning when the last subscriber leaves, and still indexes the settlement', async () => {
    const { host, publish, run, live, generation, settle, topic } = await shelf();
    live.close();
    await vi.advanceTimersByTimeAsync(15_000);
    await publish(run.id, 'second.html');
    await settle(10_000);
    const unwatched = await topic();
    expect(await unwatched.next()).toMatchObject({ generation });
    unwatched.close();
    await host.setRunStatus(run.id, RUN_STATUS.done);
    await settle();
    expect(await (await topic()).next()).toMatchObject({ generation: generation + 1 });
  });

  it('keeps an unreadable task\'s reports and scans it again on the watched tick after repair', async () => {
    const { host, project, run, artifact, live, generation, settle, page } = await shelf();
    await host.setRunStatus(run.id, RUN_STATUS.done);
    await settle();
    const folder = join(project.dataDir, 'runs', `${run.id}-artifacts`), empty = join(project.root, 'empty');
    mkdirSync(empty); renameSync(folder, `${folder}-saved`); symlinkSync(empty, folder, 'dir');
    await host.taskTabs(run.id);
    await settle(5_000);
    expect((await page()).reports).toMatchObject([{ id: artifact.id }]);
    expect(live.frames.at(-1)).toMatchObject({ generation });
    rmSync(folder);
    await settle(5_000);
    expect(live.frames.at(-1)).toMatchObject({ type: 'content', generation: generation + 1 });
  });

  it('sends content when a list drops a settled report whose content is missing', async () => {
    const { host, run, artifact: { id }, live, generation, settle, page, project } = await shelf();
    await host.setRunStatus(run.id, RUN_STATUS.done);
    await settle();
    rmSync(join(project.dataDir, 'runs', `${run.id}-artifacts`, id, 'content'));
    expect((await page()).reports).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(live.frames.at(-1)).toMatchObject({ type: 'content', generation: generation + 1 });
  });
});
