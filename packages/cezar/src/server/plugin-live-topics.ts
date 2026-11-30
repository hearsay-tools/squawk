import {
  liveTopicsSealed,
  registeredLiveTopics,
  type LiveTopicDefinition,
  type LiveTopicPublisher,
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

/**
 * Mount registered plugin live topics onto `socketHub` as `<id>:project:` topic families
 * (spec 2026-11-30-task-file-store-and-bundled-webhooks-reports, Decision 3). Resolves each
 * subscriber's project through `resolveLiveProject` and isolates publisher factory and lifecycle
 * callback errors with one logged warning per topic id. Plugins never receive the hub.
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
    socketHub.registerTopicFamily(`${topic.id}:project:`, async (projectId) => {
      const project = await input.workspaceProjects.resolveLiveProject(projectId);
      try {
        const publisher = await topic.publisher(project, input.server);
        if (publisher === undefined) return undefined;
        if (!isLiveTopicPublisher(publisher)) {
          throw new Error(`live topic '${topic.id}' publisher must return an object with snapshot() and start() functions.`);
        }
        return guardPublisher(topic.id, publisher, warnOnce);
      } catch (error) {
        warnOnce(topic.id, error);
        return undefined;
      }
    }, { loopbackReadable: topic.loopbackReadable ?? false });
  }
}
