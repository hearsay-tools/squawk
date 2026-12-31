import { createHash } from 'node:crypto';
import { toRunSummary, type ProcessUsage, type RunSummary } from '@open-mercato/cezar-contract/runs';
import type { CockpitTaskListBatch, CockpitTaskRowLabelProject } from '../core/cockpit-places/index.ts';
import type { RunLifecycleSource, RunUpdateSource } from '../runs/lifecycle.ts';
import type { RunQueries } from '../runs/ports.ts';
import { RunIdBatch } from '../runs/run-queries.ts';
import type { RunRecord } from '../runs/store.ts';
import { isFamilyRecord, receiptsOf, supervisorIdOf } from '../runs/task-rights.ts';
import type { ProjectContext } from './project-context.ts';
import { publicRun } from './task-projections.ts';

/**
 * The one run feed behind every `GET /api/v1/workspace/events` connection
 * (hearsay-tools/cezarion#2730).
 *
 * It subscribes once to each project store instead of once per connection, numbers every run
 * change and deletion with one process-wide `seq`, and builds each frame's text at most once per
 * mode: the legacy full record for connections without `?runs=summary`, the list row for the
 * others. Connections only write the cached text.
 *
 * Attachment follows the rules the stream had per connection: the boot store under the registry
 * id the connection resolved, every context already built, and each context built later. A
 * removed project is detached, so a project removed and re-added on the same slug attaches its
 * fresh context instead of the disposed one. When the last connection closes, the feed releases
 * every subscription, as the per-connection stream did, and attaches again on the next one.
 */
export type WorkspaceRunFeedMode = 'full' | 'summary';

/** Writes one SSE frame. The caller owns the stream; the feed never awaits it. */
export type WorkspaceFrameWriter = (event: string, data: string) => void;

/** A `run.created` or `run.updated` payload, as a record feed reads it. */
export type RunWrite = { run: RunRecord; source?: RunUpdateSource };

/**
 * The record a feed sends for a run write: the store's current record, as the emitter's live
 * record was. A listener that ran before the feed may have written the run again inside this
 * publish, and the payload's `run` does not show that write. A `conflict` sends the payload, which
 * is the record the conflict installed: reading a run the store does not hold would load it.
 */
export function currentRecord(store: Pick<FeedStore, 'getRun'>, { run, source }: RunWrite): RunRecord {
  return source === 'conflict' ? run : store.getRun(run.id) ?? run;
}

/** What the feed reads off a project store: its run writes and deletes, and run ownership. */
export interface FeedStore {
  readonly queries: Pick<RunQueries, 'readableRunIds'>;
  readonly lifecycle: RunLifecycleSource;
  getRun(id: string): RunRecord | undefined;
}

export interface WorkspaceRunFeedDeps {
  bootStore?: FeedStore | undefined;
  bootProject?: { readonly root: string; readonly dataDir: string } | undefined;
  contexts: {
    ids(): string[];
    peek(projectId: string): { id: string; store: FeedStore; root?: string | undefined; dataDir?: string | undefined } | undefined;
    onContextBuilt(listener: (ctx: Pick<ProjectContext, 'id' | 'store'> & { root?: string | undefined; dataDir?: string | undefined }) => void): () => void;
  };
  /** Subscribes to workspace bus events; the feed reacts to `project-removed` and `cockpit-row-labels-changed`. */
  onWorkspaceEvent(listener: (event: string, data: unknown) => void): () => void;
  onUsage(listener: (usage: Record<string, ProcessUsage>) => void): () => void;
  /** The latest sample of every sampled run (`allUsage`). */
  allUsage(): Record<string, ProcessUsage>;
  /** Prepare per-project row labels lazily on the first summary-mode frame for each attached project. */
  prepareRowLabels?: ((project: CockpitTaskRowLabelProject) => CockpitTaskListBatch) | undefined;
  /** A list row with its live usage sample and plugin projections, exactly as `/workspace/runs-index` returns it. */
  withLiveUsage(
    summary: RunSummary,
    project?: CockpitTaskRowLabelProject,
    preparedLabels?: CockpitTaskListBatch,
  ): RunSummary;
}

export interface WorkspaceRunFeed {
  /** The last `seq` assigned. `/workspace/runs-index` answers it as `eventSeq`. The feed numbers
   *  only the events it hears while a connection is open; with none, it holds no subscription. */
  seq(): number;
  /** True when at least one `?runs=summary` connection is open. */
  hasSummarySubscribers(): boolean;
  /** Write one pre-serialized SSE frame to `?runs=summary` connections only; never touches `seq`. */
  emitSummary(event: string, data: string): void;
  /**
   * Attach one connection, synchronously, so the caller can write `ready` with `seq()` before any
   * later frame. `bootProject` is the boot project's registry id as this connection resolved it,
   * or `null` when the server started with no boot project. Returns the detach.
   */
  connect(bootProject: string | null, mode: WorkspaceRunFeedMode, write: WorkspaceFrameWriter): () => void;
}

/**
 * The fields the relationships route renders for a run and for its parent: status, current step,
 * supervisor, delegation role, parent, worker workspace, destroy state and its retries, execution
 * revision, the root's receipt count (its capacity) and the run's wait phases. Equal digests mean
 * that a refetch of `/runs/:id/relationships` would answer the same.
 */
export function relationshipsDigest(run: RunRecord): string {
  const delegation = run.delegation;
  const shape = [
    run.status,
    run.currentStepId ?? null,
    supervisorIdOf(run) ?? null,
    delegation?.role ?? null,
    delegation?.role === 'worker' ? [
      delegation.parentRunId, delegation.workspace, delegation.destroy ?? null,
      delegation.executionRevision ?? null, run.destroyRetry ?? null,
    ] : null,
    isFamilyRecord(run) ? receiptsOf(run).length : null,
    (Array.isArray(run.waits) ? run.waits : []).map((wait) => [wait.id, wait.phase]),
  ];
  return createHash('sha1').update(JSON.stringify(shape)).digest('base64url').slice(0, 16);
}

export function createWorkspaceRunFeed(deps: WorkspaceRunFeedDeps): WorkspaceRunFeed {
  const attached = new Map<string, {
    store: FeedStore;
    detach: () => void;
    preparedLabels?: CockpitTaskListBatch | undefined;
  }>();
  const connections = new Set<{ mode: WorkspaceRunFeedMode; write: WorkspaceFrameWriter }>();
  /** Projects whose last usage frame carried rows. Summary mode clears each one once. */
  let liveProjects = new Set<string>();
  let bootAttachedAs: string | undefined;
  /** Every subscription the feed holds while a connection is open: store listeners stay with
   *  `attached`; these are the context hook, the bus and the module-global usage sampler. */
  let subscriptions: Array<() => void> | undefined;
  let seq = 0;

  const broadcast = (frames: Record<WorkspaceRunFeedMode, () => [string, string] | undefined>): void => {
    const text: Partial<Record<WorkspaceRunFeedMode, [string, string] | undefined>> = {};
    for (const connection of connections) {
      if (!(connection.mode in text)) text[connection.mode] = frames[connection.mode]();
      const frame = text[connection.mode];
      if (frame) connection.write(frame[0], frame[1]);
    }
  };

  /** Summary mode: a project whose last sampled run just stopped gets one empty `usage`. */
  const clearStoppedUsage = (project: string, store: FeedStore): void => {
    if (!liveProjects.has(project)) return;
    if (store.queries.readableRunIds(new RunIdBatch(Object.keys(deps.allUsage()))).length > 0) return;
    liveProjects.delete(project);
    const data = JSON.stringify({ project, usage: {} });
    broadcast({ full: () => undefined, summary: () => ['usage', data] });
  };

  const attach = (
    project: string,
    store: FeedStore,
    projectMeta?: { readonly root?: string | undefined; readonly dataDir?: string | undefined },
  ): void => {
    if (attached.has(project)) return;
    const labelProject: CockpitTaskRowLabelProject | undefined = projectMeta?.root && projectMeta?.dataDir
      ? { id: project, root: projectMeta.root, dataDir: projectMeta.dataDir }
      : undefined;
    const entry: {
      store: FeedStore;
      detach: () => void;
      preparedLabels?: CockpitTaskListBatch | undefined;
    } = { store, detach: () => {} };
    const getPreparedLabels = (): CockpitTaskListBatch | undefined => {
      if (!labelProject || !deps.prepareRowLabels) return undefined;
      entry.preparedLabels ??= deps.prepareRowLabels(labelProject);
      return entry.preparedLabels;
    };
    const onRun = (write: RunWrite): void => {
      const run = currentRecord(store, write);
      seq += 1;
      const current = seq;
      broadcast({
        full: () => ['run', JSON.stringify({ ...publicRun(run), project })],
        summary: () => ['run-summary', JSON.stringify({
          project,
          seq: current,
          run: deps.withLiveUsage(toRunSummary(run), labelProject, getPreparedLabels()),
          relationships: relationshipsDigest(run),
        })],
      });
      clearStoppedUsage(project, store);
    };
    const onDeleted = ({ runId: id }: { runId: string }): void => {
      seq += 1;
      const current = seq;
      broadcast({
        full: () => ['run-deleted', JSON.stringify({ id, project })],
        summary: () => ['run-deleted', JSON.stringify({ project, seq: current, id })],
      });
    };
    entry.detach = store.lifecycle.subscribe({ 'run.created': onRun, 'run.updated': onRun, 'run.deleted': onDeleted });
    attached.set(project, entry);
  };

  const detach = (project: string): void => {
    attached.get(project)?.detach();
    attached.delete(project);
    liveProjects.delete(project);
  };

  // `usage` is split per attached project, never a stamped whole. The legacy mode sends one frame
  // per project with live rows and nothing for the others; the summary mode also sends one empty
  // frame when a project's rows stop.
  const onUsageTick = (usage: Record<string, ProcessUsage>): void => {
    const batch = new RunIdBatch(Object.keys(usage));
    const next = new Set<string>();
    for (const [project, { store }] of attached) {
      const ids = store.queries.readableRunIds(batch);
      const live = ids.length > 0;
      if (live) next.add(project);
      else if (!liveProjects.has(project)) continue;
      const owned: Record<string, ProcessUsage> = {};
      for (const id of ids) owned[id] = usage[id]!;
      const data = JSON.stringify({ project, usage: owned });
      broadcast({ full: () => (live ? ['usage', data] : undefined), summary: () => ['usage', data] });
    }
    liveProjects = next;
  };

  const start = (): void => {
    for (const id of deps.contexts.ids()) {
      const ctx = deps.contexts.peek(id);
      if (ctx) attach(ctx.id, ctx.store, ctx);
    }
    subscriptions = [
      deps.contexts.onContextBuilt((ctx) => attach(ctx.id, ctx.store, ctx)),
      deps.onWorkspaceEvent((event, data) => {
        if (event === 'project-removed') {
          const removed = (data as { id?: unknown } | null)?.id;
          if (typeof removed === 'string') detach(removed);
          return;
        }
        if (event === 'cockpit-row-labels-changed') {
          const projectId = (data as { projectId?: unknown } | null)?.projectId;
          if (typeof projectId === 'string') {
            const target = attached.get(projectId);
            if (target) target.preparedLabels = undefined;
            if (bootAttachedAs !== undefined && (projectId === 'default' || projectId === bootAttachedAs)) {
              const bootEntry = attached.get(bootAttachedAs);
              if (bootEntry) bootEntry.preparedLabels = undefined;
            }
          } else {
            for (const entry of attached.values()) entry.preparedLabels = undefined;
          }
        }
      }),
      deps.onUsage(onUsageTick),
    ];
  };

  /** The last connection closed: hold nothing, as the per-connection stream held nothing. The
   *  `seq` keeps its value, so numbers never repeat within a generation. */
  const stop = (): void => {
    for (const off of subscriptions ?? []) off();
    subscriptions = undefined;
    for (const project of [...attached.keys()]) {
      attached.get(project)?.detach();
      attached.delete(project);
    }
    bootAttachedAs = undefined;
  };

  /** The boot store lives under the registry id its connection resolved, and under one id only. */
  const attachBoot = (bootProject: string | null): void => {
    if (!deps.bootStore || bootProject === null) return;
    if (bootAttachedAs !== undefined && bootAttachedAs !== bootProject && attached.get(bootAttachedAs)?.store === deps.bootStore) {
      detach(bootAttachedAs);
    }
    bootAttachedAs = bootProject;
    attach(bootProject, deps.bootStore, deps.bootProject);
  };

  return {
    seq: () => seq,
    hasSummarySubscribers: () => {
      for (const connection of connections) {
        if (connection.mode === 'summary') return true;
      }
      return false;
    },
    emitSummary(event, data) {
      for (const connection of connections) {
        if (connection.mode === 'summary') connection.write(event, data);
      }
    },
    connect(bootProject, mode, write) {
      // Boot first, as the stream always attached it, then every context already built.
      attachBoot(bootProject);
      if (subscriptions === undefined) start();
      const connection = { mode, write };
      connections.add(connection);
      return () => {
        if (!connections.delete(connection) || connections.size > 0) return;
        stop();
      };
    },
  };
}
