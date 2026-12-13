import {
  liveTopicsSealed,
  registeredLiveTopics,
  type LiveTopicDefinition,
  type LiveTopicPublisher,
  type ProjectLiveTopicDefinition,
} from '../core/live-topic-registry.ts';
import type { ServerPluginContext } from '../core/server-hook-registry.ts';
import type { WorkspaceProjects } from './workspace-projects.ts';
import type { SocketHub } from './ws.ts';

export interface MountPluginLiveTopicsInput {
  socketHub?: SocketHub | undefined;
  workspaceProjects: Pick<WorkspaceProjects, 'resolveLiveProject'>;
  server: ServerPluginContext;
  liveTopics?: readonly LiveTopicDefinition[] | undefined;
  warn?: ((line: string) => void) | undefined;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return 'a thrown value with no string form';
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as PromiseLike<unknown>).then === 'function';
}

function isLiveTopicPublisher(value: unknown): value is LiveTopicPublisher {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<PropertyKey, unknown>;
  return typeof candidate.snapshot === 'function' && typeof candidate.start === 'function';
}

function sanitizePayload(data: unknown): unknown {
  const encoded = JSON.stringify(data);
  return encoded === undefined ? undefined : JSON.parse(encoded);
}

function guardPublisher(
  topicId: string,
  publisher: LiveTopicPublisher,
  warnOnce: (id: string, error: unknown) => void,
): LiveTopicPublisher {
  return {
    async snapshot(): Promise<unknown> {
      try {
        return sanitizePayload(await publisher.snapshot());
      } catch (error) {
        warnOnce(topicId, error);
        throw error;
      }
    },
    start(publish: (data: unknown) => void): () => void {
      const safePublish = (data: unknown): void => {
        let safe: unknown;
        try {
          safe = sanitizePayload(data);
        } catch (error) {
          warnOnce(topicId, error);
          return;
        }
        publish(safe);
      };
      let stop: unknown;
      try {
        stop = publisher.start(safePublish);
      } catch (error) {
        warnOnce(topicId, error);
        return () => undefined;
      }
      if (typeof stop !== 'function') {
        if (isThenable(stop)) void Promise.resolve(stop).catch(() => undefined);
        warnOnce(topicId, new Error(`live topic '${topicId}' publisher.start() must return a stop function.`));
        return () => undefined;
      }
      return () => {
        try {
          const cleanup: unknown = (stop as () => unknown)();
          if (isThenable(cleanup)) {
            void Promise.resolve(cleanup).catch((error: unknown) => {
              warnOnce(topicId, error);
            });
          }
        } catch (error) {
          warnOnce(topicId, error);
        }
      };
    },
  };
}

/** A factory's answer as a guarded publisher, or undefined; a non-publisher answer throws. */
function checkedPublisher(
  topicId: string,
  publisher: unknown,
  warnOnce: (id: string, error: unknown) => void,
): LiveTopicPublisher | undefined {
  if (publisher === undefined) return undefined;
  if (!isLiveTopicPublisher(publisher)) {
    throw new Error(`live topic '${topicId}' publisher must return an object with snapshot() and start() functions.`);
  }
  return guardPublisher(topicId, publisher, warnOnce);
}

/**
 * The publisher of one project topic name. A project whose context resolves gets `publisher`. A
 * rejection answers the unknown-topic error, unless the topic has `unavailable` and the registry
 * knows the project: then that factory gets what the project routes answer (409 or 503).
 */
async function projectPublisher(
  topic: ProjectLiveTopicDefinition,
  projectId: string,
  input: MountPluginLiveTopicsInput,
  warnOnce: (id: string, error: unknown) => void,
): Promise<LiveTopicPublisher | undefined> {
  let project: Awaited<ReturnType<MountPluginLiveTopicsInput['workspaceProjects']['resolveLiveProject']>>;
  try {
    project = await input.workspaceProjects.resolveLiveProject(projectId);
  } catch (error) {
    if (!topic.unavailable) throw error;
    const failure = input.server.projects.failure(error, projectId);
    if (failure.status === 404) return undefined;
    try {
      return checkedPublisher(topic.id, await topic.unavailable(projectId, failure, input.server), warnOnce);
    } catch (factoryError) {
      warnOnce(topic.id, factoryError);
      return undefined;
    }
  }
  try {
    return checkedPublisher(topic.id, await topic.publisher(project, input.server), warnOnce);
  } catch (error) {
    warnOnce(topic.id, error);
    return undefined;
  }
}

/**
 * Mount registered plugin live topics onto `socketHub` (spec
 * 2026-11-30-task-file-store-and-bundled-webhooks-reports, Decision 3; spec
 * 2026-12-12-empty-layer-baseline, S2): a `project` topic as the family `<id>:project:`, whose
 * subscribers' projects resolve through `resolveLiveProject`, and a `workspace` topic as the one
 * topic `<id>:workspace`, whose publisher is built here once. Publisher factory and lifecycle
 * callback errors are isolated with one logged warning per topic id. Plugins never receive the hub.
 */
export function mountPluginLiveTopics(input: MountPluginLiveTopicsInput): void {
  const { socketHub } = input;
  if (!socketHub) return;
  const topics = input.liveTopics ?? (liveTopicsSealed() ? registeredLiveTopics() : []);
  if (topics.length === 0) return;
  const warn = input.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const warned = new Set<string>();
  const warnOnce = (id: string, error: unknown): void => {
    if (warned.has(id)) return;
    warned.add(id);
    warn(`[hsq] plugin live topic "${id}" failed: ${errorText(error)}`);
  };

  for (const topic of topics) {
    const options = { loopbackReadable: topic.loopbackReadable ?? false };
    if (topic.scope === 'workspace') {
      let publisher: LiveTopicPublisher | undefined;
      try {
        const built: unknown = topic.publisher(input.server);
        if (isThenable(built)) {
          // A factory that returns a promise is refused; consume its settlement so a rejection is not unhandled.
          void Promise.resolve(built).catch(() => undefined);
          throw new Error(`live topic '${topic.id}' workspace publisher must return a publisher, not a promise.`);
        }
        publisher = checkedPublisher(topic.id, built, warnOnce);
      } catch (error) {
        warnOnce(topic.id, error);
      }
      if (publisher) socketHub.registerTopic(`${topic.id}:workspace`, publisher, options);
      continue;
    }
    socketHub.registerTopicFamily(`${topic.id}:project:`, (projectId) => projectPublisher(topic, projectId, input, warnOnce), options);
  }
}
