/**
 * Live WebSocket topic registry for bundled features and plugins (spec
 * 2026-11-30-task-file-store-and-bundled-webhooks-reports, Decision 3,
 * hearsay-tools/squawk#4568; spec 2026-12-12-empty-layer-baseline, S2). Follows the register ->
 * seal -> read lifecycle of `core/registry.ts`. One id may hold one topic per scope:
 * `server/plugin-live-topics.ts` mounts a `project` topic as the family
 * `<id>:project:<project id>` and a `workspace` topic as `<id>:workspace`. A plugin never receives
 * the socket hub.
 */
import { createKeyedRegistry } from './registry.ts';
import type { ServerPluginContext, ServerProjectFailure, ServerProjectHandle } from './server-hook-registry.ts';

/** Demand-driven publisher for one concrete topic name (structurally matches `server/ws.ts` `TopicPublisher`). */
export interface LiveTopicPublisher {
  snapshot(): Promise<unknown>;
  start(publish: (data: unknown) => void): () => void;
}

export const LIVE_TOPIC_SCOPES = ['project', 'workspace'] as const;
export type LiveTopicScope = typeof LIVE_TOPIC_SCOPES[number];

/** Core topic prefixes reserved by `server/ws.ts`, `server/home-recovery-routes.ts` and `server/server.ts`. */
export const RESERVED_LIVE_TOPIC_IDS: ReadonlySet<string> = new Set([
  'health',
  'home',
]);

interface LiveTopicBase {
  /** Lowercase slug, shared by the id's topics of each scope. */
  readonly id: string;
  /** Whether an untrusted loopback connection may subscribe. Defaults to `false`. */
  readonly loopbackReadable?: boolean | undefined;
}

/** `<id>:project:<project id>`: one publisher per subscribed project. */
export interface ProjectLiveTopicDefinition extends LiveTopicBase {
  readonly scope: 'project';
  /** The publisher of a project whose context resolved. */
  publisher(
    project: ServerProjectHandle,
    context: ServerPluginContext,
  ): LiveTopicPublisher | undefined | Promise<LiveTopicPublisher | undefined>;
  /**
   * The publisher of a project the registry knows but whose context cannot open now (`failure`
   * is what the project routes answer, never a 404). Without it, or when it returns undefined,
   * the topic answers the unknown-topic error, as it does for an id the registry does not know.
   */
  unavailable?(
    projectId: string,
    failure: ServerProjectFailure,
    context: ServerPluginContext,
  ): LiveTopicPublisher | undefined | Promise<LiveTopicPublisher | undefined>;
}

/** `<id>:workspace`: one publisher for the whole workspace, built once per server. */
export interface WorkspaceLiveTopicDefinition extends LiveTopicBase {
  readonly scope: 'workspace';
  publisher(context: ServerPluginContext): LiveTopicPublisher;
}

export type LiveTopicDefinition = ProjectLiveTopicDefinition | WorkspaceLiveTopicDefinition;

const LIVE_TOPIC_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
// Keeps `<id>:project:<projectId>` within the 128-character WebSocket topic limit (`ws.ts`)
// for the longest 64-character project slug (`workspace/projects.ts` `SLUG_MAX`): 55 + 9 + 64 = 128.
export const MAX_LIVE_TOPIC_ID_LENGTH = 55;

/** The registry key of a topic: its id and scope, so an id holds at most one topic per scope. */
export function liveTopicKey(topic: Pick<LiveTopicDefinition, 'id' | 'scope'>): string {
  return `${topic.id}:${topic.scope}`;
}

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
  if (topic.scope === 'project' && topic.unavailable !== undefined && typeof topic.unavailable !== 'function') {
    throw new Error(`Live topics: '${topic.id}' unavailable must be a function.`);
  }
  if (topic.scope === 'workspace' && topic.publisher.constructor?.name === 'AsyncFunction') {
    throw new Error(`Live topics: '${topic.id}' workspace publisher must be synchronous.`);
  }
}

/** Throws what `registerLiveTopic` would throw, without writing. */
export function checkLiveTopicRegistration(topic: LiveTopicDefinition): void {
  checkShape(topic);
  topics.check(liveTopicKey(topic), topic);
}

export function registerLiveTopic(topic: LiveTopicDefinition): void {
  checkLiveTopicRegistration(topic);
  topics.register(liveTopicKey(topic), topic);
}

export function sealLiveTopics(): void { topics.seal(); }

/** Whether the registry is sealed. Never throws. */
export function liveTopicsSealed(): boolean { return topics.isSealed(); }

/** Registered live topics in registration order. Throws until sealed. */
export function registeredLiveTopics(): LiveTopicDefinition[] {
  return topics.values();
}

/** Look up one registered live topic by id and scope. Throws until sealed. */
export function liveTopic(id: string, scope: LiveTopicScope = 'project'): LiveTopicDefinition | undefined {
  return topics.get(liveTopicKey({ id, scope }));
}
