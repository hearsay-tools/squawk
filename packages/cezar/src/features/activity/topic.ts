import type { ProjectLiveTopicDefinition, ServerProjectFailure, WorkspaceLiveTopicDefinition } from '@hearsay-tools/squawk/plugin';
import { createProjectTopicPublisher, type ProjectTopicStart } from './project-topic.ts';
import { createActivityPublisher } from './publisher.ts';
import { activityServiceFor, type ActivityService } from './service.ts';

/** Every project's activity, for the global view. */
export const ACTIVITY_WORKSPACE_TOPIC = 'activity:workspace';
/** The topic family of one project's activity: `activity:project:<projectId>`. */
export const ACTIVITY_PROJECT_TOPIC_PREFIX = 'activity:project:';

/** The publisher of `activity:workspace`: every project, re-listed on every build. */
export function workspaceActivityPublisher(service: ActivityService) {
  return createActivityPublisher({
    sources: () => service.sources.workspace(),
    onScopeChange: service.onProjectsChange,
    watch: () => service.demand.watch(),
  }, service.publisher);
}

/** The publisher of `activity:project:<id>`, bound to the project or unbound for a known project that cannot open now. */
export function projectActivityPublisher(service: ActivityService, start: ProjectTopicStart) {
  return createProjectTopicPublisher(start, {
    sources: service.sources,
    demand: service.demand,
    publisher: service.publisher,
    resolve: (id) => service.projects.resolveLive(id),
    peek: (id) => service.projects.peek(id) ?? (service.projects.boot?.id === id ? service.projects.boot : undefined),
    stopped: () => service.stopped(),
    failure: (error, id) => unavailableOf(service.projects.failure(error, id)),
    removedError: (id) => unavailableOf(service.projects.removedFailure(id)),
    onProjectEvent: service.onProjectEvent,
  });
}

const unavailableOf = ({ status, error }: ServerProjectFailure) => ({ status, error });

/**
 * `activity:workspace` (spec 2026-11-05-live-activity-view, Live transport). Not loopback-readable:
 * it carries run titles, tool titles and request text.
 */
export const activityWorkspaceTopic: WorkspaceLiveTopicDefinition = {
  id: 'activity',
  scope: 'workspace',
  loopbackReadable: false,
  publisher: (context) => workspaceActivityPublisher(activityServiceFor(context)),
};

/**
 * `activity:project:<id>`. A project id the registry does not know answers the unknown-topic
 * error. A known project whose context cannot build yet gets a topic that sends that failure and
 * binds once the project resolves. A removed project sends one unavailable frame and stops its
 * work; a re-added one binds to its new context. Not loopback-readable.
 */
export const activityProjectTopic: ProjectLiveTopicDefinition = {
  id: 'activity',
  scope: 'project',
  loopbackReadable: false,
  publisher: (project, context) => projectActivityPublisher(activityServiceFor(context), { project }),
  unavailable: (projectId, failure, context) => projectActivityPublisher(activityServiceFor(context), { projectId, unavailable: unavailableOf(failure) }),
};
