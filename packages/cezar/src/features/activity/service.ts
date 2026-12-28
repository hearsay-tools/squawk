import type { ActivitySnapshot } from '@hearsay-tools/squawk/plugin/contract';
import type { CiProgressRegistry } from '../../ci-wait/progress.ts';
import type { ServerPluginContext } from '@hearsay-tools/squawk/plugin';
import { StageRefresh } from './stage-refresh.ts';
import { ActivityDemand } from './demand.ts';
import { projectEventOf, type ProjectEvent } from './project-topic.ts';
import type { ActivityChangeSource, ActivityPublisherDeps } from './publisher.ts';
import { buildActivitySnapshot, unreadableLogger, type ActivityDeps, type ActivityProjectSource, type CiProgressSource, type ToolActivitySource } from './read-model.ts';
import { createActivitySources, type ActivityProjects, type LoadedProject } from './sources.ts';
import { activityTracker } from './tracker.ts';

/**
 * The CI progress registries the activity view reads (spec 2026-11-05-live-activity-view, CI check
 * progress). A project's registry is its own manager's, read on demand, which need not be the boot
 * manager's (each workspace semaphore has its own). The first read of a project plugs its registry
 * in once: its changes wake the topics' publishers. `release` undoes every plug; the server's stop
 * calls it. After it, a read that was still in flight then plugs nothing: no listener outlives the
 * server.
 */
export function ciProgressPlugs() {
  let closed = false;
  const plugged = new WeakSet<CiProgressRegistry>();
  const releases: Array<() => void> = [];
  const listeners = new Set<() => void>();
  const changes: ActivityChangeSource = {
    onChange: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const progressOf = (project: LoadedProject): CiProgressSource | undefined => {
    // A manager test double may carry no registry.
    const registry = project.manager.ciProgress;
    if (registry && !closed && !plugged.has(registry)) {
      plugged.add(registry);
      releases.push(registry.onChange(() => { for (const listener of [...listeners]) listener(); }));
    }
    return registry;
  };
  const release = () => {
    closed = true;
    for (const undo of releases.splice(0)) undo();
  };
  return { progressOf, changes, release, closed: () => closed };
}

export interface ActivityServiceDeps {
  projects: ActivityProjects;
  resolveCachedProjectForge?: ServerPluginContext['resolveCachedProjectForge'];
  /** Project added, removed or built (the workspace event bus). */
  workspaceEvents?: { on(listener: (event: string, data: unknown) => void): () => void } | undefined;
  /** The tool activity of every run; the process's tracker by default. */
  tools?: (ToolActivitySource & ActivityChangeSource) | undefined;
  /** The projects activity readers watch: the HTTP route and both topics share this one instance. */
  demand?: ActivityDemand | undefined;
  /** The clock and an explicit CI progress source, which replaces every project's registry. */
  activity?: Pick<ActivityDeps, 'now' | 'ci'> | undefined;
  /** More change signals that wake the topics' publishers. */
  changes?: readonly ActivityChangeSource[] | undefined;
}

/** What one server's activity route and topics share. */
export interface ActivityService {
  readonly sources: ReturnType<typeof createActivitySources>;
  readonly demand: ActivityDemand;
  readonly publisher: ActivityPublisherDeps;
  readonly projects: ActivityProjects;
  /** One HTTP snapshot of `projects`; it marks each loaded project read, unless the server stopped. */
  snapshot(projects: ActivityProjectSource[]): ActivitySnapshot;
  /** The scope changes of the workspace topic: a project built, added or removed. */
  onProjectsChange(listener: () => void): () => void;
  /** The registry's project-added, project-removed and project-ready events, for the project topics. */
  onProjectEvent(listener: (event: ProjectEvent, projectId: string) => void): () => void;
  /** The server stopped: release what the service plugged into the CI registries. */
  release(): void;
  /** True from `release` on: the topics resolve no project context any more. */
  stopped(): boolean;
}

/**
 * The activity view of one server (spec 2026-11-05-live-activity-view, Live transport). The HTTP
 * route and the topics `activity:workspace` and `activity:project:<id>` read the same sources, hold
 * the same demand, wake on the same changes (the tool tracker, every plugged CI registry, store run
 * changes) and coalesce and tear down in the same publisher. A separate timer refreshes created PRs only while there is demand.
 */
export function createActivityService(deps: ActivityServiceDeps): ActivityService {
  const tools = deps.tools ?? activityTracker();
  const demand = deps.demand ?? new ActivityDemand();
  const base: ActivityDeps = { ...deps.activity, tools, onUnreadable: unreadableLogger() };
  // An explicit `activity.ci` replaces every project's registry.
  const ci = ciProgressPlugs();
  const refresh = deps.resolveCachedProjectForge && new StageRefresh(demand, deps.resolveCachedProjectForge);
  const sources = createActivitySources({ projects: deps.projects, ciOf: (project) => {
    refresh?.loaded(project);
    return deps.activity?.ci ? undefined : ci.progressOf(project);
  } });
  const changes: ActivityChangeSource[] = [...(deps.changes ?? []), tools, ci.changes];
  const events = deps.workspaceEvents;
  return {
    sources,
    demand,
    projects: deps.projects,
    publisher: { ...base, changes, current: sources.current, onBuildError: (error) => console.warn(`[hsq] activity snapshot failed; the next change retries it:`, error) },
    snapshot(projects) {
      const body = buildActivitySnapshot(projects.map(sources.current), base);
      // A read that answers after the server stopped marks no demand.
      if (!ci.closed()) for (const project of body.projects) if (project.loaded && !project.unavailable) demand.markRead(project.projectId);
      return body;
    },
    onProjectsChange: (listener) => events?.on((event) => {
      if (event === 'project-added' || event === 'project-removed' || event === 'project-ready') listener();
    }) ?? (() => undefined),
    onProjectEvent: (listener) => events?.on((event, data) => {
      const change = projectEventOf(event, data);
      if (change) listener(change.event, change.projectId);
    }) ?? (() => undefined),
    release() { refresh?.release(); ci.release(); },
    stopped: ci.closed,
  };
}

const services = new WeakMap<ServerPluginContext, ActivityService>();

/** The activity service of the server `context` belongs to, built on first use. */
export function activityServiceFor(context: ServerPluginContext): ActivityService {
  let service = services.get(context);
  if (!service) {
    service = createActivityService({ projects: context.projects, workspaceEvents: context.workspaceEvents, resolveCachedProjectForge: context.resolveCachedProjectForge });
    services.set(context, service);
  }
  return service;
}

/** The server of `context` stopped: release its service, if one was built. */
export function releaseActivityService(context: ServerPluginContext): void {
  services.get(context)?.release();
}
