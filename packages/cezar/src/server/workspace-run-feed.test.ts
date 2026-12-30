import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceReadyEventSchema, workspaceRunDeletedEventSchema, workspaceRunSummaryEventSchema } from '@open-mercato/cezar-contract/workspace-events';
import { toRunSummary, type ProcessUsage, type RunSummary } from '@open-mercato/cezar-contract/runs';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeTimerWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { describe, expect, it, vi } from 'vitest';
import type { CockpitTaskListBatch, CockpitTaskRowLabelProject } from '../core/cockpit-places/index.ts';
import { publishRunWrite, RunLifecycle, snapshotRun } from '../runs/lifecycle.ts';
import { lifecycleListeners } from '../runs/lifecycle-listeners.testkit.ts';
import { seedRuns } from '../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import type { ProjectContext } from './project-context.ts';
import { createWorkspaceRunFeed, relationshipsDigest, type WorkspaceRunFeedDeps } from './workspace-run-feed.ts';

/** A store's run lifecycle: `put` publishes `run.created` for a new id, else `run.updated`. */
class FakeStore {
  readonly runs = new Map<string, RunRecord>();
  readonly queries = { readableRunIds: ({ ids }: { ids: readonly string[] }) => ids.filter(id => this.runs.has(id)) };
  readonly lifecycle = new RunLifecycle();
  readonly listeners = lifecycleListeners(this.lifecycle);
  getRun(id: string): RunRecord | undefined { return this.runs.get(id); }
  put(run: RunRecord): void {
    const before = snapshotRun(this.runs.get(run.id));
    this.runs.set(run.id, run);
    publishRunWrite(this.lifecycle, run, before);
  }
  remove(id: string): void { this.runs.delete(id); this.lifecycle.publish('run.deleted', { runId: id }); }
}

const record = (id: string, over: Partial<RunRecord> = {}): RunRecord => ({
  id, title: id, workflow: 'quick-task', task: 't', status: RUN_STATUS.running, createdAt: '2026-11-06T10:00:00.000Z',
  tokensUsed: 0, archived: false, steps: [], ...over,
} as RunRecord);

const SAMPLE: ProcessUsage = { cpuPct: 5, rssBytes: 1024, procCount: 1 };

function harness() {
  const boot = new FakeStore();
  const built = new Map<string, FakeStore>();
  const builtListeners = new Set<(ctx: ProjectContext) => void>();
  const busListeners = new Set<(event: string, data: unknown) => void>();
  const usageListeners = new Set<(usage: Record<string, ProcessUsage>) => void>();
  let sampled: Record<string, ProcessUsage> = {};
  const deps: WorkspaceRunFeedDeps = {
    bootStore: boot,
    contexts: {
      ids: () => [...built.keys()],
      peek: (id) => (built.has(id) ? { id, store: built.get(id) } as unknown as ProjectContext : undefined),
      onContextBuilt: (listener) => { builtListeners.add(listener); return () => builtListeners.delete(listener); },
    },
    onWorkspaceEvent: (listener) => { busListeners.add(listener); return () => busListeners.delete(listener); },
    onUsage: (listener) => { usageListeners.add(listener); return () => usageListeners.delete(listener); },
    allUsage: () => sampled,
    withLiveUsage: (summary: RunSummary) => (sampled[summary.id] ? { ...summary, usage: sampled[summary.id] } : summary),
  };
  const feed = createWorkspaceRunFeed(deps);
  const open = (mode: 'full' | 'summary', bootProject = 'boot') => {
    const frames: Array<{ event: string; data: string }> = [];
    const detach = feed.connect(bootProject, mode, (event, data) => frames.push({ event, data }));
    return { frames, detach, ready: feed.seq() };
  };
  return {
    feed, boot, open, usageListeners, builtListeners, busListeners,
    build(id: string): FakeStore {
      const store = new FakeStore();
      built.set(id, store);
      for (const listener of builtListeners) listener({ id, store } as unknown as ProjectContext);
      return store;
    },
    remove(id: string): void { for (const listener of busListeners) listener('project-removed', { id }); },
    tick(usage: Record<string, ProcessUsage>): void {
      sampled = usage;
      for (const listener of usageListeners) listener(usage);
    },
    stopSampling(): void { sampled = {}; },
  };
}

describe('workspace run feed (hearsay-tools/cezarion#2730)', () => {
  it('numbers run and delete frames contiguously across projects, from the ready seq on', () => {
    const h = harness();
    const early = h.build('early');
    const first = h.open('summary');
    expect(first.ready).toBe(0);
    const late = h.build('late');
    h.boot.put(record('a'));
    early.put(record('b'));
    late.put(record('c'));
    late.remove('c');

    const second = h.open('summary');
    expect(second.ready).toBe(4);
    h.boot.put(record('a', { status: RUN_STATUS.done }));

    const seqs = first.frames.map((frame) => (JSON.parse(frame.data) as { seq: number }).seq);
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
    expect(first.frames.map((frame) => (JSON.parse(frame.data) as { project: string }).project)).toEqual(['boot', 'early', 'late', 'late', 'boot']);
    expect(second.frames.map((frame) => (JSON.parse(frame.data) as { seq: number }).seq)).toEqual([5]);
    expect(workspaceRunDeletedEventSchema.parse(JSON.parse(first.frames[3]!.data))).toEqual({ project: 'late', seq: 4, id: 'c' });
  });

  it('sends exactly the index row: the live usage sample laid over toRunSummary, validated by the contract', () => {
    const h = harness();
    const connection = h.open('summary');
    h.tick({ a: SAMPLE });
    const run = record('a', { delegation: undefined, title: 'With usage' });
    h.boot.put(run);
    const frame = connection.frames.find((entry) => entry.event === 'run-summary');
    const payload = workspaceRunSummaryEventSchema.parse(JSON.parse(frame!.data));
    expect(payload).toEqual({ project: 'boot', seq: 1, run: { ...toRunSummary(run), usage: SAMPLE }, relationships: relationshipsDigest(run) });
    expect(frame!.data).not.toContain('"task"');
  });

  it('sends a worker with its root, its archive flag and its deletion: what the open workers of the index need', () => {
    const h = harness();
    const { frames } = h.open('summary');
    const [id, parentRunId, resourceId] = [randomUUID(), randomUUID(), randomUUID()];
    const delegation: NonNullable<RunRecord['delegation']> = {
      role: 'worker', parentRunId, permissions: [],
      workspace: { ownerRunId: id, resourceId, kind: 'owned-isolated', path: `/managed/${id}`, branch: `cez/${id}`, baselineSha: '0'.repeat(40) },
    };
    h.boot.put(record(id, { delegation, status: RUN_STATUS.review }));
    h.boot.put(record(id, { delegation, status: RUN_STATUS.review, archived: true }));
    h.boot.remove(id);
    const sent = frames.slice(0, 2).map((frame) => workspaceRunSummaryEventSchema.parse(JSON.parse(frame.data)).run);
    expect(sent).toMatchObject([
      { id, status: RUN_STATUS.review, archived: false, delegation: { role: 'worker', parentRunId } },
      { id, archived: true, delegation: { role: 'worker', parentRunId } },
    ]);
    expect(frames.map((frame) => frame.event)).toEqual(['run-summary', 'run-summary', 'run-deleted']);
  });

  it('builds each frame once per mode and keeps the legacy frames unchanged', () => {
    const h = harness();
    const full = h.open('full');
    const summary = h.open('summary');
    const other = h.open('summary');
    const run = record('a');
    h.boot.put(run);
    h.boot.remove('a');
    expect(full.frames).toEqual([
      { event: 'run', data: JSON.stringify({ ...run, project: 'boot' }) },
      { event: 'run-deleted', data: JSON.stringify({ id: 'a', project: 'boot' }) },
    ]);
    expect(summary.frames.map((frame) => frame.event)).toEqual(['run-summary', 'run-deleted']);
    expect(other.frames[0]!.data).toBe(summary.frames[0]!.data);
  });

  it("sends the store's current record when an earlier listener wrote the run again inside the publish", () => {
    const h = harness();
    h.boot.runs.set('a', record('a'));
    // Subscribed before the feed, as the run manager's reconciler is: a run that failed loses its
    // open waits in a nested write.
    h.boot.lifecycle.subscribe({
      'run.updated': ({ run }) => { if (run.status === RUN_STATUS.failed && run.waits?.length) h.boot.put({ ...run, waits: [] }); },
    });
    const full = h.open('full');
    h.boot.put(record('a', { status: RUN_STATUS.failed, waits: [makeTimerWait()] }));
    const reconciled = JSON.stringify({ ...record('a', { status: RUN_STATUS.failed, waits: [] }), project: 'boot' });
    expect(full.frames).toEqual([{ event: 'run', data: reconciled }, { event: 'run', data: reconciled }]);
  });

  it('sends the record a conflict installed, not a read of the store', () => {
    const h = harness();
    h.boot.runs.set('a', record('a', { title: 'held' }));
    const full = h.open('full');
    const installed = record('a', { title: 'installed' });
    h.boot.lifecycle.publish('run.updated', { run: installed, before: record('a'), source: 'conflict' });
    expect(full.frames).toEqual([{ event: 'run', data: JSON.stringify({ ...installed, project: 'boot' }) }]);
  });

  it('routes pinned and cold copies of one ID without reading foreign samples or waiting for writers', () => {
    const root = mkdtempSync(join(tmpdir(), 'feed-usage-'));
    const coldDir = join(root, 'cold');
    const shared = record('shared', { status: RUN_STATUS.done });
    seedRuns(root, [shared]);
    seedRuns(coldDir, [shared, { id: 'broken', status: RUN_STATUS.done }]);
    const boot = RunStore.open(root);
    const cold = RunStore.open(coldDir);
    try {
      expect(boot.runPins.pin(shared.id, 'active')).toBeDefined();
      const bootReads = vi.spyOn(boot, 'getRun');
      const coldReads = vi.spyOn(cold, 'getRun');
      let tick!: (usage: Record<string, ProcessUsage>) => void;
      const feed = createWorkspaceRunFeed({
        bootStore: boot,
        contexts: { ids: () => ['other'], peek: id => ({ id, store: cold }), onContextBuilt: () => () => {} },
        onWorkspaceEvent: () => () => {},
        onUsage: listener => { tick = listener; return () => {}; },
        allUsage: () => ({}),
        withLiveUsage: summary => summary,
      });
      const slow = feed.connect('boot', 'summary', () => new Promise<void>(() => {}));
      const full: string[] = [];
      const summary: string[] = [];
      const drop = feed.connect('boot', 'full', (_, data) => full.push(data));
      const close = feed.connect('boot', 'summary', (_, data) => summary.push(data));
      tick({ shared: SAMPLE, broken: SAMPLE, foreign: SAMPLE });
      const expected = ['boot', 'other'].map(project => JSON.stringify({ project, usage: { shared: SAMPLE } }));
      expect(full).toEqual(expected);
      expect(summary).toEqual(expected);
      expect(bootReads).not.toHaveBeenCalled();
      expect(coldReads.mock.calls.flat()).toEqual(['shared', 'broken']);
      slow();
      drop();
      tick({ foreign: SAMPLE });
      tick({});
      expect(summary.slice(2)).toEqual(['boot', 'other'].map(project => JSON.stringify({ project, usage: {} })));
      expect(full).toEqual(expected);
      close();
    } finally {
      boot.close();
      cold.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('clears a stopped project once in summary mode and never in legacy mode', () => {
    const h = harness();
    const full = h.open('full');
    const summary = h.open('summary');
    h.boot.runs.set('a', record('a'));
    h.tick({ a: SAMPLE });
    h.tick({});
    h.tick({});
    expect(full.frames).toEqual([{ event: 'usage', data: JSON.stringify({ project: 'boot', usage: { a: SAMPLE } }) }]);
    expect(summary.frames).toEqual([
      { event: 'usage', data: JSON.stringify({ project: 'boot', usage: { a: SAMPLE } }) },
      { event: 'usage', data: JSON.stringify({ project: 'boot', usage: {} }) },
    ]);
  });

  it('clears usage on the run event when the sampler stopped with the last run, without waiting for a tick', () => {
    const h = harness();
    const summary = h.open('summary');
    h.boot.runs.set('a', record('a'));
    h.tick({ a: SAMPLE });
    // The last process ended: the sampler stops ticking, and the run's record update follows.
    h.stopSampling();
    h.boot.put(record('a', { status: RUN_STATUS.done }));
    expect(summary.frames.map((frame) => [frame.event, JSON.parse(frame.data).usage])).toEqual([
      ['usage', { a: SAMPLE }], ['run-summary', undefined], ['usage', {}],
    ]);
  });

  it('holds every subscription only while a connection is open, and keeps numbering after a gap', () => {
    const h = harness();
    const other = h.build('other');
    const held = () => [h.boot.listeners('run.updated'), h.boot.listeners('run.deleted'), other.listeners('run.updated'), h.usageListeners.size, h.builtListeners.size, h.busListeners.size];
    expect(held()).toEqual([0, 0, 0, 0, 0, 0]);
    const a = h.open('summary');
    const b = h.open('full');
    expect(held()).toEqual([1, 1, 1, 1, 1, 1]);
    h.boot.put(record('a'));
    a.detach();
    expect(held()).toEqual([1, 1, 1, 1, 1, 1]);
    b.detach();
    b.detach();
    // The last tab is gone: the server holds no listener for it (tab-coordination e2e).
    expect(held()).toEqual([0, 0, 0, 0, 0, 0]);
    // Unheard while closed, so unnumbered; numbers never repeat within a generation.
    h.boot.put(record('b'));
    const c = h.open('summary');
    expect(c.ready).toBe(1);
    other.put(record('c'));
    expect(JSON.parse(c.frames[0]!.data)).toMatchObject({ project: 'other', seq: 2 });
  });

  it('detaches a removed project and attaches its rebuilt store under the same id', () => {
    const h = harness();
    const old = h.build('other');
    const connection = h.open('summary');
    h.remove('other');
    old.put(record('stale'));
    const rebuilt = h.build('other');
    rebuilt.put(record('fresh'));
    expect(connection.frames.map((frame) => JSON.parse(frame.data).run.id)).toEqual(['fresh']);
  });

  it('keeps the boot store under one id when a later connection resolves its registered id', () => {
    const h = harness();
    const first = h.open('full', 'boot-slug');
    h.open('full', 'boot');
    h.boot.put(record('a'));
    expect(first.frames.map((frame) => JSON.parse(frame.data).project)).toEqual(['boot']);
  });

  it('digests only what the relationships route renders', () => {
    const worker = record('w', {
      delegation: {
        role: 'worker', parentRunId: '0f1cbcbf-84b2-4978-8381-c9dfbe9339b5', permissions: [],
        workspace: {
          ownerRunId: '0f1cbcbf-84b2-4978-8381-c9dfbe9339b5', resourceId: 'a45eb6fd-be26-4ebc-9b96-8f1c4b7607cb',
          kind: 'owned-isolated', path: '/tmp/w', branch: 'cez/w', baselineSha: 'a'.repeat(40),
        },
      },
    } as Partial<RunRecord>);
    const digest = relationshipsDigest(worker);
    expect(relationshipsDigest({ ...worker, tokensUsed: 99, title: 'renamed' })).toBe(digest);
    expect(relationshipsDigest({ ...worker, status: RUN_STATUS.done })).not.toBe(digest);
    expect(relationshipsDigest({ ...worker, currentStepId: 'review' })).not.toBe(digest);
    expect(relationshipsDigest({ ...worker, destroyRetry: { attempts: 1, nextAt: '2026-11-06T10:00:00.000Z' } })).not.toBe(digest);
    // Top-level supervisorRunId matching parentRunId yields the same effective supervisor digest; changing it moves the digest.
    expect(relationshipsDigest({ ...worker, supervisorRunId: '0f1cbcbf-84b2-4978-8381-c9dfbe9339b5' })).toBe(digest);
    expect(relationshipsDigest({ ...worker, supervisorRunId: '11111111-1111-4111-8111-111111111111' })).not.toBe(digest);
    const plain = record('p');
    expect(relationshipsDigest({ ...plain, supervisorRunId: '0f1cbcbf-84b2-4978-8381-c9dfbe9339b5' })).not.toBe(relationshipsDigest(plain));
    expect(workspaceReadyEventSchema.safeParse({ generation: 'g', seq: 0 }).success).toBe(true);
  });

  it('emitSummary reaches only ?runs=summary connections and never advances local seq', () => {
    const h = harness();
    expect(h.feed.hasSummarySubscribers()).toBe(false);
    const full = h.open('full');
    expect(h.feed.hasSummarySubscribers()).toBe(false);
    const summary = h.open('summary');
    expect(h.feed.hasSummarySubscribers()).toBe(true);
    h.boot.put(record('a'));
    h.feed.emitSummary('host-run-summary', JSON.stringify({ hostId: 'h1', seq: 1 }));
    h.feed.emitSummary('host-usage', JSON.stringify({ hostId: 'h1', project: 'p', usage: {} }));
    h.boot.put(record('b'));
    expect(full.frames.map((f) => f.event)).toEqual(['run', 'run']);
    expect(summary.frames.map((f) => f.event)).toEqual(['run-summary', 'host-run-summary', 'host-usage', 'run-summary']);
    const localSeqs = summary.frames
      .filter((f) => f.event === 'run-summary')
      .map((f) => (JSON.parse(f.data) as { seq: number }).seq);
    expect(localSeqs).toEqual([1, 2]);
    expect(h.feed.seq()).toBe(2);
    summary.detach();
    expect(h.feed.hasSummarySubscribers()).toBe(false);
  });

  it('prepares row labels once per project across 100 live updates, skips full-only connections, and clears on invalidation or reconnect', () => {
    const boot = new FakeStore();
    const other = new FakeStore();
    const built = new Map<string, { id: string; store: FakeStore; root: string; dataDir: string }>([
      ['other', { id: 'other', store: other, root: '/repo/other', dataDir: '/repo/other/.ai/squawk' }],
    ]);
    const busListeners = new Set<(event: string, data: unknown) => void>();
    const versions = new Map<string, string>([['boot-slug', 'v1'], ['other', 'v1']]);
    const prepareRowLabels = vi.fn((project: CockpitTaskRowLabelProject): CockpitTaskListBatch => {
      const version = versions.get(project.id) ?? 'v0';
      const projectRowLabels = () => [{ id: 'tier', text: `${project.id}:${version}` }];
      return {
        hasProviders: true,
        projectRun: () => ({ cockpitRowLabels: projectRowLabels() }),
        applyToSummary: (summary) => ({ ...summary, cockpitRowLabels: projectRowLabels() }) as never,
        projectRowLabels,
        searchTerms: () => [`${project.id}:${version}`],
        filterPredicate: () => undefined,
      };
    });
    const feed = createWorkspaceRunFeed({
      bootStore: boot,
      bootProject: { root: '/repo/boot', dataDir: '/repo/boot/.ai/squawk' },
      contexts: {
        ids: () => [...built.keys()],
        peek: (id) => built.get(id),
        onContextBuilt: () => () => {},
      },
      onWorkspaceEvent: (listener) => { busListeners.add(listener); return () => busListeners.delete(listener); },
      onUsage: () => () => {},
      allUsage: () => ({}),
      prepareRowLabels,
      withLiveUsage: (summary, _project, preparedLabels) => {
        const cockpitRowLabels = preparedLabels?.projectRowLabels(summary);
        return cockpitRowLabels ? { ...summary, cockpitRowLabels } : summary;
      },
    });
    const emitBus = (event: string, data: unknown) => {
      for (const listener of busListeners) listener(event, data);
    };

    // 1. full-only connection never invokes prepareRowLabels.
    const fullFrames: Array<{ event: string; data: string }> = [];
    const detachFull = feed.connect('boot-slug', 'full', (event, data) => fullFrames.push({ event, data }));
    boot.put(record('r-boot'));
    other.put(record('r-other'));
    expect(prepareRowLabels).not.toHaveBeenCalled();
    detachFull();

    // 2. 100 live run.updated events across 2 projects prepare once per project.
    const summaryFrames: Array<{ event: string; data: string }> = [];
    const detachSummary = feed.connect('boot-slug', 'summary', (event, data) => summaryFrames.push({ event, data }));
    for (let i = 1; i <= 100; i++) {
      boot.put(record('r-boot', { title: `boot-${i}` }));
      other.put(record('r-other', { title: `other-${i}` }));
    }
    expect(prepareRowLabels).toHaveBeenCalledTimes(2);
    expect(prepareRowLabels.mock.calls.map(([project]) => project.id)).toEqual(['boot-slug', 'other']);
    const lastBoot = JSON.parse(summaryFrames.at(-2)!.data) as { run: RunSummary };
    const lastOther = JSON.parse(summaryFrames.at(-1)!.data) as { run: RunSummary };
    expect(lastBoot.run.cockpitRowLabels).toEqual([{ id: 'tier', text: 'boot-slug:v1' }]);
    expect(lastOther.run.cockpitRowLabels).toEqual([{ id: 'tier', text: 'other:v1' }]);

    // 3. cockpit-row-labels-changed with 'default' invalidates the boot project only.
    versions.set('boot-slug', 'v2');
    versions.set('other', 'v2');
    emitBus('cockpit-row-labels-changed', { projectId: 'default' });
    boot.put(record('r-boot', { title: 'boot-after-default' }));
    other.put(record('r-other', { title: 'other-still-cached' }));
    expect(prepareRowLabels).toHaveBeenCalledTimes(3);
    expect((JSON.parse(summaryFrames.at(-2)!.data) as { run: RunSummary }).run.cockpitRowLabels).toEqual([{ id: 'tier', text: 'boot-slug:v2' }]);
    expect((JSON.parse(summaryFrames.at(-1)!.data) as { run: RunSummary }).run.cockpitRowLabels).toEqual([{ id: 'tier', text: 'other:v1' }]);

    // 4. cockpit-row-labels-changed with a missing projectId clears all attached projects.
    versions.set('boot-slug', 'v3');
    versions.set('other', 'v3');
    emitBus('cockpit-row-labels-changed', {});
    boot.put(record('r-boot', { title: 'boot-after-wildcard' }));
    other.put(record('r-other', { title: 'other-after-wildcard' }));
    expect(prepareRowLabels).toHaveBeenCalledTimes(5);
    expect((JSON.parse(summaryFrames.at(-2)!.data) as { run: RunSummary }).run.cockpitRowLabels).toEqual([{ id: 'tier', text: 'boot-slug:v3' }]);
    expect((JSON.parse(summaryFrames.at(-1)!.data) as { run: RunSummary }).run.cockpitRowLabels).toEqual([{ id: 'tier', text: 'other:v3' }]);

    // 5. Disconnect + reconnect clears cached preparedLabels and prepares fresh.
    detachSummary();
    versions.set('boot-slug', 'v4');
    const reconnectFrames: Array<{ event: string; data: string }> = [];
    const detachReconnect = feed.connect('boot-slug', 'summary', (event, data) => reconnectFrames.push({ event, data }));
    boot.put(record('r-boot', { title: 'boot-after-reconnect' }));
    expect(prepareRowLabels).toHaveBeenCalledTimes(6);
    expect((JSON.parse(reconnectFrames.at(-1)!.data) as { run: RunSummary }).run.cockpitRowLabels).toEqual([{ id: 'tier', text: 'boot-slug:v4' }]);
    detachReconnect();
  });
});
