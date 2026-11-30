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

function isLiveTopicPublisher(value: unknown): value is LiveTopicPublisher {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<PropertyKey, unknown>;
  return typeof candidate.snapshot === 'function' && typeof candidate.start === 'function';
}

/**
 * Mount registered plugin live topics onto `socketHub` as `<id>:project:` topic families
 * (spec 2026-11-30-task-file-store-and-bundled-webhooks-reports, Decision 3). Resolves each
 * subscriber's project through `resolveLiveProject` and isolates publisher errors to the hub's
 * unknown-topic answer with one logged warning per topic id. Plugins never receive the hub.
 */
export function mountPluginLiveTopics(input: MountPluginLiveTopicsInput): void {
  const { socketHub } = input;
  if (!socketHub) return;
  const topics = input.liveTopics ?? (liveTopicsSealed() ? registeredLiveTopics() : []);
  if (topics.length === 0) return;
  const warn = input.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const warned = new Set<string>();

  for (const topic of topics) {
    socketHub.registerTopicFamily(`${topic.id}:project:`, async (projectId) => {
      const project = await input.workspaceProjects.resolveLiveProject(projectId);
      try {
        const publisher = await topic.publisher(project, input.server);
        if (publisher === undefined) return undefined;
        if (!isLiveTopicPublisher(publisher)) {
          throw new Error(`live topic '${topic.id}' publisher must return an object with snapshot() and start() functions.`);
        }
        return publisher;
      } catch (error) {
        if (!warned.has(topic.id)) {
          warned.add(topic.id);
          warn(`[hsq] plugin live topic "${topic.id}" failed: ${errorText(error)}`);
        }
        return undefined;
      }
    }, { loopbackReadable: topic.loopbackReadable ?? false });
  }
}
