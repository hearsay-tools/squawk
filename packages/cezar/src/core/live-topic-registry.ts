/**
 * Live WebSocket topic registry for bundled features and plugins (spec
 * 2026-11-30-task-file-store-and-bundled-webhooks-reports, Decision 3,
 * hearsay-tools/squawk#4568). Follows the register -> seal -> read lifecycle of
 * `core/registry.ts`. Each registered topic is mounted as a topic family
 * `<id>:project:<project id>` by `server/plugin-live-topics.ts`; a plugin never
 * receives the socket hub.
 */
import { createKeyedRegistry } from './registry.ts';
import type { ServerPluginContext, ServerProjectHandle } from './server-hook-registry.ts';

/** Demand-driven publisher for one concrete topic name (structurally matches `server/ws.ts` `TopicPublisher`). */
export interface LiveTopicPublisher {
  snapshot(): Promise<unknown>;
  start(publish: (data: unknown) => void): () => void;
}

export const LIVE_TOPIC_SCOPES = ['project'] as const;
export type LiveTopicScope = typeof LIVE_TOPIC_SCOPES[number];

/** Core topic prefixes reserved by `server/ws.ts`, `server/activity-topic.ts`, `server/home-recovery-routes.ts` and `server/server.ts`. */
export const RESERVED_LIVE_TOPIC_IDS: ReadonlySet<string> = new Set([
  'activity',
  'health',
  'home',
]);

export interface LiveTopicDefinition {
  /** Lowercase slug; project-scoped topics mount as `<id>:project:<project id>`. */
  readonly id: string;
  readonly scope: LiveTopicScope;
  /** Whether an untrusted loopback connection may subscribe. Defaults to `false`. */
  readonly loopbackReadable?: boolean | undefined;
  publisher(
    project: ServerProjectHandle,
    context: ServerPluginContext,
  ): LiveTopicPublisher | undefined | Promise<LiveTopicPublisher | undefined>;
}

const LIVE_TOPIC_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
// Keeps `<id>:project:<projectId>` within the 128-character WebSocket topic limit (`ws.ts`)
// for the longest 64-character project slug (`workspace/projects.ts` `SLUG_MAX`): 55 + 9 + 64 = 128.
export const MAX_LIVE_TOPIC_ID_LENGTH = 55;

const topics = createKeyedRegistry<string, LiveTopicDefinition>({
  name: 'Live topics',
  bootHint: 'register every live topic, then call sealLiveTopics() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function checkShape(topic: LiveTopicDefinition): void {
  if (typeof topic !== 'object' || topic === null) {
    throw new Error('Live topics: a live topic definition must be an object.');
  }
  if (
    typeof topic.id !== 'string'
    || topic.id.length === 0
    || topic.id.length > MAX_LIVE_TOPIC_ID_LENGTH
    || !LIVE_TOPIC_ID.test(topic.id)
  ) {
    throw new Error(`Live topics: invalid id ${JSON.stringify(topic.id)} (must be a lowercase slug).`);
  }
  if (RESERVED_LIVE_TOPIC_IDS.has(topic.id)) {
    throw new Error(`Live topics: '${topic.id}' is reserved for core.`);
  }
  if (!(LIVE_TOPIC_SCOPES as readonly string[]).includes(topic.scope)) {
    throw new Error(`Live topics: '${topic.id}' has unsupported scope ${JSON.stringify(topic.scope)}.`);
  }
  if (topic.loopbackReadable !== undefined && typeof topic.loopbackReadable !== 'boolean') {
    throw new Error(`Live topics: '${topic.id}' loopbackReadable must be a boolean.`);
  }
  if (typeof topic.publisher !== 'function') {
    throw new Error(`Live topics: '${topic.id}' needs a publisher function.`);
  }
}

/** Throws what `registerLiveTopic` would throw, without writing. */
export function checkLiveTopicRegistration(topic: LiveTopicDefinition): void {
  checkShape(topic);
  topics.check(topic.id, topic);
}

export function registerLiveTopic(topic: LiveTopicDefinition): void {
  checkLiveTopicRegistration(topic);
  topics.register(topic.id, topic);
}

export function sealLiveTopics(): void { topics.seal(); }

/** Whether the registry is sealed. Never throws. */
export function liveTopicsSealed(): boolean { return topics.isSealed(); }

/** Registered live topics in registration order. Throws until sealed. */
export function registeredLiveTopics(): LiveTopicDefinition[] {
  return topics.values();
}

/** Look up one registered live topic by id. Throws until sealed. */
export function liveTopic(id: string): LiveTopicDefinition | undefined {
  return topics.get(id);
}
