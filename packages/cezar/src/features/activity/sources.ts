import { basename } from 'node:path';
import type { ServerPluginContext, ServerProjectHandle } from '@hearsay-tools/squawk/plugin';
import { projectPaths } from '../../project-paths.ts';
import { projectAdmissionRefusal } from '../../server/cockpit-ownership.ts';
import type { LiveActivitySource } from './publisher.ts';
import type { ActivityProjectSource, CiProgressSource } from './read-model.ts';

export type LoadedProject = Pick<ServerProjectHandle, 'id' | 'root' | 'store' | 'manager'>;

/** The workspace's projects as the activity reads see them: `ServerPluginContext['projects']`. */
export type ActivityProjects = Pick<ServerPluginContext['projects'], 'boot' | 'peek' | 'list' | 'bootId' | 'failure' | 'removedFailure' | 'resolveLive'>;

export interface ActivitySourceDeps {
  projects: ActivityProjects;
  /** The check progress of a loaded project's own CI watchers. */
  ciOf?: (project: LoadedProject) => CiProgressSource | undefined;
}

/**
 * The projects an activity read covers (spec 2026-11-05-live-activity-view), shared by the HTTP
 * route and the topics so both answer the same snapshot. The workspace read never builds a project
 * context, which would recover its runs: a project this process has not loaded has no store.
 */
export function createActivitySources({ projects: workspace, ciOf }: ActivitySourceDeps) {
  /** The source of a project whose store was disposed: it reads as removed (404). */
  const removedSource = (projectId: string, name: string): LiveActivitySource => {
    const removed = workspace.removedFailure(projectId);
    return { projectId, name, unavailable: { status: removed.status, error: removed.error } };
  };
  /**
   * A prepared source at a commit point (a publisher's build and listen, an HTTP read's demand
   * mark). A store closes at any await: a source prepared before that reads as removed, so no
   * listener, demand or snapshot is committed for a disposed store.
   */
  const current = <Source extends ActivityProjectSource>(source: Source): Source | LiveActivitySource =>
    source.loaded?.store.isClosed ? removedSource(source.projectId, source.name) : source;
  /** A store that cannot open, or a project under a migration fence, never reads as empty:
   *  it carries the failure. */
  const loadedSource = (project: LoadedProject, name: string): LiveActivitySource => {
    // A disposed store never plugs its CI registry: the check and the plug are one step.
    if (project.store.isClosed) return removedSource(project.id, name);
    const failure = project.store.unavailable ?? projectAdmissionRefusal(projectPaths(project.root).write);
    const unavailable = failure ? workspace.failure(failure, project.id) : undefined;
    const isActive = (runId: string) => project.manager.isActive?.(runId) ?? false;
    return {
      projectId: project.id,
      name,
      ...(unavailable
        ? { unavailable: { status: unavailable.status, error: unavailable.error } }
        : { loaded: { store: project.store, isActive, ci: ciOf?.(project), dataDir: projectPaths(project.root).write } }),
    };
  };
  /** The registry, or undefined when it cannot be read. */
  const registeredProjects = () => workspace.list().catch(() => undefined);
  const projectName = (projects: readonly { id: string; name?: string | undefined }[] | undefined, id: string, root: string) =>
    projects?.find((project) => project.id === id)?.name ?? basename(root);
  return {
    loadedSource,
    current,
    /** One loaded project, named from the registry. */
    project: async (project: LoadedProject): Promise<LiveActivitySource> =>
      loadedSource(project, projectName(await registeredProjects(), project.id, project.root)),
    /** Every registered project; the ones this process has not loaded answer `loaded: false`. */
    workspace: async (): Promise<LiveActivitySource[]> => {
      const projects = await registeredProjects();
      const bootId = await workspace.bootId(projects);
      const boot = workspace.boot;
      const sources = (projects ?? []).map((entry): LiveActivitySource => {
        const name = entry.name ?? basename(entry.root);
        const owned = boot && bootId !== null && entry.id === bootId ? { ...boot, id: bootId } : workspace.peek(entry.id);
        return owned ? loadedSource(owned, name) : { projectId: entry.id, name };
      });
      // The boot project this process runs is always in the snapshot, loaded or unavailable: also
      // when it is not registered, or when the registry cannot be read. It comes first.
      if (boot && bootId !== null && !projects?.some((entry) => entry.id === bootId)) {
        sources.unshift(loadedSource({ ...boot, id: bootId }, projectName(undefined, bootId, boot.root)));
      }
      return sources;
    },
  };
}
