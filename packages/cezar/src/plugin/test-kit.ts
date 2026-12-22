/**
 * The server test kit for plugins, `@hearsay-tools/squawk/plugin/test` (spec
 * 2026-12-21-installable-plugins § 6.1, ADR 0087). `createPluginTestHost` runs one plugin's setup
 * against a private staging api and serves what it registered from an isolated cockpit app: a
 * sandbox Home and project in a new temp directory, its own run store, and route, live topic,
 * server-hook and capability lists passed to `createApp`. It never registers into, checks or
 * seals the process-wide registries, and never reads or writes the real Squawk home.
 *
 * The host has no HTTP listener: `cockpitOrigin` resolves to `''` and `onServerStart` does not run.
 * Server hooks, route bundles, topic publishers and capabilities run as they run for an installed
 * plugin; the kit itself evaluates navigation, task tabs, screens and components from the staged
 * definitions. Everything reads `process.env`, as the product does. A host serves one project.
 *
 * The kit does not yet run the product's registration validation, so a definition the product
 * rejects can pass in the kit (hearsay-tools/squawk#5673).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CapabilityDefinition } from '../core/capability-registry.ts';
import { byOrderAndId, freezeTaskSummary, isPlaceEnabled } from '../core/cockpit-places/primitives.ts';
import type {
  CockpitComponentDefinition,
  CockpitNavigationDefinition,
  CockpitScreenDefinition,
} from '../core/cockpit-places/index.ts';
import { COCKPIT_TASK_TAB_TIMEOUT_MS, evaluateTaskTabEntries, taskTabEntry } from '../core/cockpit-places/task-detail.ts';
import type { HttpRouteDefinition } from '../core/http-route-registry.ts';
import type { LiveTopicDefinition, LiveTopicPublisher } from '../core/live-topic-registry.ts';
import type { ServerHookDefinition, ServerPluginContext, ServerProjectHandle } from '../core/server-hook-registry.ts';
import { Home } from '../home/home.ts';
import { projectPaths } from '../project-paths.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { resolveCapabilities } from '../server/capabilities.ts';
import { serverAppLifecycle } from '../server/plugin-server-hooks.ts';
import type { ProjectRunManager } from '../server/project-context.ts';
import { createApp } from '../server/server.ts';
import { artifactDirectory, publishArtifact as publishTaskArtifact } from '../task-files/artifact-kind.ts';
import { registerProject } from '../workspace/projects.ts';
import type { SquawkPlugin, SquawkPluginApi } from './api.ts';
import type { CockpitTaskTabGroup } from './index.ts';

/** A navigation item as the cockpit receives it. */
export type CockpitNavigationItem = Omit<CockpitNavigationDefinition, 'enabled'>;
export type { CockpitTaskTabGroup };

/** Options of `createPluginTestHost`. */
export interface PluginTestHostOptions {
  /** The Squawk version route bundles see. Defaults to `'0.0.0-test'`. */
  readonly version?: string | undefined;
}

/** The host's project: its registry id, its root folder and its Squawk data folder. */
export interface PluginTestProject {
  readonly id: string;
  readonly root: string;
  readonly dataDir: string;
}

export type PluginTestRunStatus = RunRecord['status'];

/** A task the host wrote to its project's run store. */
export interface PluginTestRun {
  readonly id: string;
  readonly title: string;
  readonly status: PluginTestRunStatus;
}

export interface SeedRunInput {
  readonly title?: string | undefined;
  readonly task?: string | undefined;
  readonly status?: PluginTestRunStatus | undefined;
}

export interface PublishArtifactInput {
  /** The file name. Publishing one name twice for a run adds a version of the same report. */
  readonly name: string;
  readonly content: string | Uint8Array;
  /** Groups versions under this key instead of the source file. */
  readonly key?: string | undefined;
}

export type PluginTestArtifact = Awaited<ReturnType<typeof publishTaskArtifact>>;

/** The frames one subscription received: the snapshot first, then each publish in order. */
export interface PluginTestLiveTopic {
  readonly frames: readonly unknown[];
  /** The next frame this subscription has not returned yet; waits for it when none is held. */
  next(): Promise<unknown>;
  /** Detaches this subscription; the last one to close stops the topic's shared publisher. Further frames are dropped. */
  close(): void;
}

export interface PluginTestHost {
  /** Creates and registers the host's project, then builds its cockpit app. Call it once, before `request`. */
  createProject(): Promise<PluginTestProject>;
  seedRun(input?: SeedRunInput): Promise<PluginTestRun>;
  publishArtifact(runId: string, input: PublishArtifactInput): Promise<PluginTestArtifact>;
  setRunStatus(runId: string, status: PluginTestRunStatus): Promise<PluginTestRun>;
  updateRunTitle(runId: string, title: string): Promise<PluginTestRun>;
  /** Calls the cockpit app as a loopback client, for example `/api/v1/p/<project id>/reports`. */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** Subscribes to `<id>:project:<project id or default>` or `<id>:workspace`. Subscriptions to one name share one publisher. */
  subscribeLiveTopic(topic: string): Promise<PluginTestLiveTopic>;
  taskTabs(runId: string): Promise<CockpitTaskTabGroup[]>;
  navigation(): CockpitNavigationItem[];
  /** The plugin's capabilities as the cockpit server evaluates them from `process.env`. */
  capabilities(): Record<string, boolean>;
  screens(): readonly CockpitScreenDefinition[];
  components(): readonly CockpitComponentDefinition[];
  /**
   * Closes every subscription, stops the server hooks, closes the run store and removes every
   * temp folder. Each step runs even when an earlier one throws; the errors reject the call after
   * cleanup. Safe to call twice.
   */
  close(): Promise<void>;
}

type ApiMethod = keyof SquawkPluginApi;
type Staged = { readonly [K in ApiMethod]: Parameters<SquawkPluginApi[K]>[0][] };

const API_METHODS = [
  'registerRunner', 'registerAgentTool', 'registerWaitKind', 'registerStepKind', 'registerCliCommand',
  'registerCockpitSettingsSection', 'registerCockpitSettingsField', 'registerHttpRoute', 'registerCockpitScreen',
  'registerCockpitComponent', 'registerCockpitNavigation', 'registerCockpitTaskLine', 'registerCockpitTaskBadge',
  'registerCockpitTranscriptEvent', 'registerCockpitTaskAction', 'registerCockpitNewTaskOption', 'registerCockpitTaskTab',
  'registerCockpitTaskFilter', 'registerCockpitTaskRowLabel', 'registerCockpitPageAction', 'registerLiveTopic',
  'registerServerHook', 'registerCapability', 'registerForge', 'registerRemovalSlots', 'registerLaunchPart',
  'registerCompletionObligation', 'registerTaskSpawnGate', 'registerActivityRequestReader', 'registerSessionRoute',
  'registerFamilyReconcileParticipant', 'registerCardKind', 'onRunLifecycle',
] as const satisfies readonly ApiMethod[];
// Fails to compile when `SquawkPluginApi` gains a method this list does not stage.
const everyMethodStaged: Exclude<ApiMethod, typeof API_METHODS[number]> extends never ? true : never = true;
void everyMethodStaged;

/** Runs `plugin` against a staging api; register calls after setup ends throw, as in the product. */
async function stagePlugin(plugin: SquawkPlugin): Promise<Staged> {
  let open = true;
  const staged = Object.fromEntries(API_METHODS.map(name => [name, [] as unknown[]])) as Record<ApiMethod, unknown[]>;
  const api = Object.fromEntries(API_METHODS.map(name => [name, (value: unknown) => {
    if (!open) throw new Error('A plugin may register only while its setup function runs.');
    staged[name].push(value);
  }])) as unknown as SquawkPluginApi;
  try {
    await plugin(api);
  } finally {
    open = false;
  }
  return staged as unknown as Staged;
}

/** The run engine is out of scope: a hook or route that starts a run gets a clear error. */
function noRunEngine(): ProjectRunManager {
  const refuse = (name: string) => () => {
    throw new Error(`The plugin test host has no run engine: manager.${name}() is not available.`);
  };
  return { startRun: refuse('startRun'), cockpitAddress: refuse('cockpitAddress') } as unknown as ProjectRunManager;
}

/** A payload's wire text, taken when it arrives, as the product's publisher guard copies it. */
function wireText(data: unknown): string | undefined {
  return JSON.stringify(data);
}

/** One subscriber of a shared topic: its publishes wait in `held` until its snapshot arrives. */
interface TopicSubscriber {
  held: Array<string | undefined> | undefined;
  deliver(text: string | undefined): void;
}

/** One running publisher per topic name, shared by its subscribers, as in the socket hub. */
interface SharedTopic {
  readonly publisher: LiveTopicPublisher;
  readonly subscribers: Set<TopicSubscriber>;
  stop: (() => void) | undefined;
}

/**
 * Attaches one subscriber in the socket hub's order: the first subscriber starts the publisher,
 * each subscriber reads its own snapshot first, then the publishes held while it resolved, then
 * live publishes. The last close stops the publisher and calls `onEmpty`; the publisher itself
 * stays built, so a later subscriber can start it again.
 */
function attach(shared: SharedTopic, onEmpty: () => void): PluginTestLiveTopic {
  const frames: unknown[] = [];
  const waiters: Array<() => void> = [];
  let cursor = 0;
  let closed = false;
  const subscriber: TopicSubscriber = {
    held: [],
    deliver(text) {
      frames.push(text === undefined ? undefined : JSON.parse(text));
      for (const wake of waiters.splice(0)) wake();
    },
  };
  shared.subscribers.add(subscriber);
  shared.stop ??= shared.publisher.start(data => {
    const text = wireText(data);
    for (const each of shared.subscribers) {
      if (each.held) each.held.push(text);
      else each.deliver(text);
    }
  });
  const release = (snapshot: Array<string | undefined>) => {
    const held = subscriber.held ?? [];
    subscriber.held = undefined;
    if (closed) return;
    for (const text of [...snapshot, ...held]) subscriber.deliver(text);
  };
  // A snapshot that throws synchronously fails like a rejected one, as the product's publisher guard makes it.
  void new Promise<unknown>(resolve => resolve(shared.publisher.snapshot())).then(data => release([wireText(data)]), () => release([]));
  return {
    frames,
    async next() {
      while (cursor >= frames.length) await new Promise<void>(resolve => waiters.push(resolve));
      return frames[cursor++];
    },
    close() {
      if (closed) return;
      closed = true;
      shared.subscribers.delete(subscriber);
      if (shared.subscribers.size > 0) return;
      const stop = shared.stop;
      shared.stop = undefined;
      onEmpty();
      stop?.();
    },
  };
}

function parseTopic(topic: string): { id: string; scope: 'workspace' } | { id: string; scope: 'project'; projectId: string } {
  const workspace = /^([^:]+):workspace$/.exec(topic);
  if (workspace) return { id: workspace[1]!, scope: 'workspace' };
  const project = /^([^:]+):project:(.+)$/.exec(topic);
  if (project) return { id: project[1]!, scope: 'project', projectId: project[2]! };
  throw new Error(`Live topic '${topic}' is not '<id>:project:<project id>' or '<id>:workspace'.`);
}

interface Served {
  readonly app: ReturnType<typeof createApp>;
  readonly context: ServerPluginContext;
}

interface OpenProject extends PluginTestProject {
  readonly store: RunStore;
}

class TestHost implements PluginTestHost {
  readonly #staged: Staged;
  readonly #root: string;
  readonly #home: Home;
  readonly #version: string;
  readonly #topics = new Set<PluginTestLiveTopic>();
  readonly #shared = new Map<string, Promise<SharedTopic>>();
  #project: OpenProject | undefined;
  #served: Served | undefined;
  #closed = false;

  constructor(staged: Staged, options: PluginTestHostOptions) {
    this.#staged = staged;
    this.#root = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-plugin-test-')));
    this.#home = Home.sandbox(join(this.#root, 'home'));
    this.#version = options.version ?? '0.0.0-test';
  }

  async createProject(): Promise<PluginTestProject> {
    this.#assertOpen();
    if (this.#project) throw new Error('A plugin test host serves one project; create a second host for another project.');
    if (this.#served) throw new Error('Call createProject() before the first request.');
    const root = join(this.#root, 'project');
    const dataDir = projectPaths(root).write;
    mkdirSync(dataDir, { recursive: true });
    const { id } = await registerProject(root, 'local', this.#home);
    const store = RunStore.open(dataDir);
    this.#project = { id, root, dataDir, store };
    this.#serve();
    return { id, root, dataDir };
  }

  async seedRun(input: SeedRunInput = {}): Promise<PluginTestRun> {
    const { store } = this.#openProject();
    const task = input.task ?? 'Plugin test task';
    const run = store.createRun({ title: input.title ?? task, workflow: 'quick-task', task, steps: [] });
    store.persistence.flush();
    return input.status === undefined ? this.#summary(run) : this.setRunStatus(run.id, input.status);
  }

  async publishArtifact(runId: string, input: PublishArtifactInput): Promise<PluginTestArtifact> {
    const { dataDir } = this.#openProject();
    const sources = join(this.#root, 'sources', runId);
    mkdirSync(sources, { recursive: true });
    const source = join(sources, input.name);
    writeFileSync(source, input.content);
    return publishTaskArtifact(artifactDirectory(dataDir, runId), runId, source, input.key === undefined ? undefined : { key: input.key });
  }

  async setRunStatus(runId: string, status: PluginTestRunStatus): Promise<PluginTestRun> {
    return this.#update(runId, { status });
  }

  async updateRunTitle(runId: string, title: string): Promise<PluginTestRun> {
    return this.#update(runId, { title });
  }

  async request(path: string, init?: RequestInit): Promise<Response> {
    this.#assertOpen();
    const headers = new Headers(init?.headers);
    if (!headers.has('host')) headers.set('host', '127.0.0.1');
    return this.#serve().app.request(path, { ...init, headers });
  }

  async subscribeLiveTopic(topic: string): Promise<PluginTestLiveTopic> {
    this.#assertOpen();
    const name = parseTopic(topic);
    const definition = this.#staged.registerLiveTopic.find(item => item.id === name.id && item.scope === name.scope);
    if (!definition) throw new Error(`The plugin registers no live topic for '${topic}'.`);
    const { context } = this.#serve();
    let pending = this.#shared.get(topic);
    if (!pending) {
      pending = this.#sharedTopic(topic, definition, name.scope === 'project' ? name.projectId : '', context);
      this.#shared.set(topic, pending);
      pending.catch(() => { if (this.#shared.get(topic) === pending) this.#shared.delete(topic); });
    }
    const shared = await pending;
    this.#assertOpen();
    // As in the socket hub: a workspace publisher is built once per app; an idle project topic is resolved again.
    const subscription = attach(shared, () => { if (name.scope === 'project' && this.#shared.get(topic) === pending) this.#shared.delete(topic); });
    this.#topics.add(subscription);
    return subscription;
  }

  async taskTabs(runId: string): Promise<CockpitTaskTabGroup[]> {
    const { store } = this.#openProject();
    const run = store.getRun(runId);
    if (!run) throw new Error(`Unknown task ${runId}.`);
    const pages = this.#staged.registerCockpitScreen.flatMap(screen => screen.scope === 'project' ? [screen.route] : []);
    const paths = new Set(this.#staged.registerHttpRoute.flatMap(route => route.kind !== 'bundle' && route.method === 'GET' ? [route.path] : []));
    const entries = this.#staged.registerCockpitTaskTab.map(definition => taskTabEntry(definition, paths, pages));
    return evaluateTaskTabEntries(entries, this.#bootHandle(), freezeTaskSummary(run), process.env, undefined, COCKPIT_TASK_TAB_TIMEOUT_MS);
  }

  navigation(): CockpitNavigationItem[] {
    return this.#staged.registerCockpitNavigation
      .filter((item: CockpitNavigationDefinition) => isPlaceEnabled('Cockpit navigation', item.id, item.enabled, process.env))
      .map(({ enabled: _enabled, ...item }) => structuredClone(item))
      .sort(byOrderAndId);
  }

  capabilities(): Record<string, boolean> {
    this.#assertOpen();
    // createApp's own call for this host, so building no app leaves createProject() available.
    const served = resolveCapabilities(process.env, undefined, undefined, this.#home, this.#stagedCapabilities());
    return Object.fromEntries(this.#staged.registerCapability.map(({ name }) => {
      const value = served[name];
      if (value === undefined) throw new Error(`Capability '${name}' failed in the cockpit server; it has no value.`);
      return [name, value];
    }));
  }

  screens(): readonly CockpitScreenDefinition[] {
    return [...this.#staged.registerCockpitScreen];
  }

  components(): readonly CockpitComponentDefinition[] {
    return [...this.#staged.registerCockpitComponent];
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const errors: unknown[] = [];
    const attempt = (step: () => void) => {
      try { step(); } catch (error) { errors.push(error); }
    };
    try {
      for (const topic of this.#topics) attempt(() => topic.close());
      const served = this.#served;
      if (served) attempt(() => serverAppLifecycle(served.app)?.onServerStop());
      const project = this.#project;
      if (project) attempt(() => project.store.close());
    } finally {
      rmSync(this.#root, { recursive: true, force: true });
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'The plugin test host closed with errors.');
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('The plugin test host is closed.');
  }

  #openProject(): OpenProject {
    this.#assertOpen();
    if (!this.#project) throw new Error('Call createProject() first.');
    return this.#project;
  }

  #bootHandle(): ServerProjectHandle {
    const boot = this.#serve().context.projects.boot;
    if (!boot) throw new Error('Call createProject() first.');
    return boot;
  }

  async #sharedTopic(topic: string, definition: LiveTopicDefinition, projectId: string, context: ServerPluginContext): Promise<SharedTopic> {
    const publisher = definition.scope === 'workspace'
      ? definition.publisher(context)
      : await definition.publisher(this.#topicProject(topic, projectId), context);
    if (!publisher) throw new Error(`Live topic '${topic}' has no publisher for this project.`);
    return { publisher, subscribers: new Set(), stop: undefined };
  }

  #stagedCapabilities(): readonly CapabilityDefinition[] {
    return this.#staged.registerCapability as readonly CapabilityDefinition[];
  }

  #topicProject(topic: string, projectId: string): ServerProjectHandle {
    const boot = this.#bootHandle();
    if (projectId !== 'default' && projectId !== boot.id) throw new Error(`Live topic '${topic}' names a project this host does not serve.`);
    return boot;
  }

  #serve(): Served {
    if (this.#served) return this.#served;
    let context: ServerPluginContext | undefined;
    const capture: ServerHookDefinition = { id: 'plugin-test-host', onAppCreated: created => { context = created; } };
    const project = this.#project;
    const app = createApp({
      home: this.#home,
      version: this.#version,
      ...(project ? { repoRoot: project.root, bootProjectId: project.id, store: project.store, manager: noRunEngine() } : {}),
      httpRoutes: this.#staged.registerHttpRoute as readonly HttpRouteDefinition[],
      liveTopics: this.#staged.registerLiveTopic as readonly LiveTopicDefinition[],
      serverHooks: [capture, ...this.#staged.registerServerHook],
      capabilities: this.#stagedCapabilities(),
    });
    if (!context) throw new Error('The cockpit app ran no server hooks.');
    this.#served = { app, context };
    return this.#served;
  }

  #update(runId: string, patch: Partial<Pick<RunRecord, 'status' | 'title'>>): PluginTestRun {
    const { store } = this.#openProject();
    // Fixtures write a status directly, as the run store test fixtures do; production writes exits.
    const update = store.updateRun as (id: string, value: Partial<Pick<RunRecord, 'status' | 'title'>>) => RunRecord | undefined;
    const run = update.call(store, runId, patch);
    if (!run) throw new Error(`Unknown task ${runId}.`);
    store.persistence.flush();
    return this.#summary(run);
  }

  #summary(run: RunRecord): PluginTestRun {
    return { id: run.id, title: run.title, status: run.status };
  }
}

/**
 * Runs `plugin`'s setup in an isolated host. A setup that throws rejects with its error and
 * leaves no temp folder behind. Call `close()` when the test ends.
 */
export async function createPluginTestHost(plugin: SquawkPlugin, options: PluginTestHostOptions = {}): Promise<PluginTestHost> {
  const staged = await stagePlugin(plugin);
  return new TestHost(staged, options);
}
