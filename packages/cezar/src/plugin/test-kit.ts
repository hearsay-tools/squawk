/**
 * The server test kit for plugins, `@hearsay-tools/squawk/plugin/test` (spec
 * 2026-12-21-installable-plugins § 6.1, ADR 0087). `createPluginTestHost` runs one plugin's setup
 * against a private staging api and serves what it registered from an isolated cockpit app: a
 * sandbox Home and project in a new temp directory, its own run store with the plugin's run
 * lifecycle handlers, and route, live topic, server-hook and capability lists passed to
 * `createApp`. It never registers into, compares with or seals the process-wide registries, and
 * never reads or writes the real Squawk home.
 *
 * The host has no HTTP listener: `cockpitOrigin` resolves to `''` and `onServerStart` does not run.
 * Server hooks, route bundles, topic publishers and capabilities run as they run for an installed
 * plugin; the kit itself evaluates navigation, task tabs, screens and components from the staged
 * definitions. Everything reads `process.env`, as the product does. A host serves one project.
 *
 * The kit refuses a plugin that takes a name core registers, as the product does. It does not
 * compare the plugin with other plugins, bundled ones included. It does not apply the
 * `settingsAdmin` gate to a settings write route, so a write that passes in `request()` does not
 * show that the product allows it.
 *
 * The kit is stricter than the product with a faulty topic publisher. A `start()` that throws
 * rejects `subscribeLiveTopic()`, and a publish that cannot be encoded throws to the publisher.
 * The product logs a warning for each and keeps the subscription.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { registerBuiltInCliCommands } from '../built-in-cli-commands.ts';
import { registerCoreEntries } from '../built-in-registrations.ts';
import { prepareHostedAssets } from '../core/cockpit-places/hosted-assets.ts';
import { byOrderAndId, freezeTaskSummary, isPlaceEnabled } from '../core/cockpit-places/primitives.ts';
import type {
  CockpitComponentDefinition,
  CockpitNavigationDefinition,
  CockpitScreenDefinition,
} from '../core/cockpit-places/index.ts';
import { COCKPIT_TASK_TAB_TIMEOUT_MS, evaluateTaskTabEntries, taskTabEntry } from '../core/cockpit-places/task-detail.ts';
import type { LiveTopicDefinition, LiveTopicPublisher } from '../core/live-topic-registry.ts';
import { withDetachedChecks } from '../core/registry.ts';
import type { ServerHookDefinition, ServerPluginContext, ServerProjectHandle } from '../core/server-hook-registry.ts';
import { Home } from '../home/home.ts';
import { projectPaths } from '../project-paths.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { resolveCapabilities } from '../server/capabilities.ts';
import { serverAppLifecycle } from '../server/plugin-server-hooks.ts';
import type { ProjectRunManager } from '../server/project-context.ts';
import { appServesCockpitLink, createApp } from '../server/server.ts';
import { artifactDirectory, publishArtifact as publishTaskArtifact } from '../task-files/artifact-kind.ts';
import { registerProject } from '../workspace/projects.ts';
import { validatePluginSetup, type SquawkPlugin } from './api.ts';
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
  /** Optional ISO timestamp to record as `createdAt` on the published artifact snapshot. */
  readonly createdAt?: string | undefined;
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
  /** Deletes the `content` file of a published artifact to test missing-content handling. */
  removeArtifactContent(runId: string, artifactId: string): void;
  /** Replaces a published artifact's `content` file with a symlink; call the returned function to restore it. */
  redirectArtifactContent(runId: string, artifactId: string): () => void;
  /** Replaces a task's artifacts folder with a symlink to an empty folder; returns handles to remove the link or restore it. */
  redirectArtifactsDir(runId: string): { removeLink(): void; restore(): void };
  /** Corrupts the stored summary JSON of a run so index readers treat it as unreadable; call the returned function to restore it. */
  corruptRunSummary(runId: string): () => void;
  /** The artifact IDs currently cached in the project's artifact index without running a backfill. */
  indexedArtifactIds(): string[];
  setRunStatus(runId: string, status: PluginTestRunStatus): Promise<PluginTestRun>;
  updateRunTitle(runId: string, title: string): Promise<PluginTestRun>;
  /** Calls the cockpit app as a loopback client, for example `/api/v1/p/<project id>/reports`. */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** Subscribes to `<id>:project:<project id or default>` or `<id>:workspace`. Subscriptions to one name share one publisher. */
  subscribeLiveTopic(topic: string): Promise<PluginTestLiveTopic>;
  taskTabs(runId: string): Promise<CockpitTaskTabGroup[]>;
  /**
   * The plugin's visible navigation. Before `createProject()`, a link to a route is checked against
   * an app of its own, which builds the plugin's route bundles and runs no server hook.
   */
  navigation(): CockpitNavigationItem[];
  /** The plugin's capabilities as the cockpit server evaluates them from `process.env`. */
  capabilities(): Record<string, boolean>;
  /** The plugin's screens, each with the scope the cockpit registers it with. */
  screens(): readonly CockpitScreenDefinition[];
  /** The plugin's components, each with the `exportName` the cockpit registers it with. */
  components(): readonly CockpitComponentDefinition[];
  /**
   * Closes every subscription, stops the server hooks, closes the run store and removes every
   * temp folder. Each step runs even when an earlier one throws; the errors reject the call after
   * cleanup. Safe to call twice.
   */
  close(): Promise<void>;
}

type StagedPlugin = Awaited<ReturnType<typeof validatePluginSetup>>;

/**
 * A name no reserved capability, option or event belongs to. Only a source checkout of Squawk
 * treats a bundled owner differently: it accepts the TypeScript screen entries of its own features.
 */
const KIT_OWNER = { bundledFeature: 'plugin-test-host' } as const;

/** What boot registers before the first plugin loads. */
function registerCore(): void {
  registerBuiltInCliCommands();
  registerCoreEntries();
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
  const detach = () => {
    shared.subscribers.delete(subscriber);
    return shared.subscribers.size === 0;
  };
  try {
    shared.stop ??= shared.publisher.start(data => {
      const text = wireText(data);
      for (const each of shared.subscribers) {
        if (each.held) each.held.push(text);
        else each.deliver(text);
      }
    });
  } catch (error) {
    if (detach()) onEmpty();
    throw error;
  }
  const release = (snapshot: Array<string | undefined>) => {
    const held = subscriber.held ?? [];
    subscriber.held = undefined;
    if (closed) return;
    for (const text of [...snapshot, ...held]) subscriber.deliver(text);
  };
  // A snapshot that throws synchronously or cannot be encoded fails like a rejected one, as in the product.
  void new Promise<unknown>(resolve => resolve(shared.publisher.snapshot())).then(wireText).then(text => release([text]), () => release([]));
  return {
    frames,
    async next() {
      while (cursor >= frames.length) await new Promise<void>(resolve => waiters.push(resolve));
      return frames[cursor++];
    },
    close() {
      if (closed) return;
      closed = true;
      if (!detach()) return;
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
  readonly #staged: StagedPlugin;
  readonly #screens: readonly CockpitScreenDefinition[];
  readonly #components: readonly CockpitComponentDefinition[];
  readonly #root: string;
  readonly #home: Home;
  readonly #version: string;
  readonly #topics = new Set<PluginTestLiveTopic>();
  readonly #shared = new Map<string, Promise<SharedTopic>>();
  #project: OpenProject | undefined;
  #served: Served | undefined;
  /** Answers `navigation()` before the project exists. Never served, so `createProject()` stays available. */
  #linkApp: Served['app'] | undefined;
  #closed = false;

  constructor(staged: StagedPlugin, options: PluginTestHostOptions) {
    this.#staged = staged;
    const registered = withDetachedChecks(() => prepareHostedAssets(staged.cockpitScreens, staged.cockpitComponents, KIT_OWNER.bundledFeature));
    this.#screens = staged.cockpitScreens.map((screen, index) => ({ ...screen, scope: registered.screens[index]!.scope }));
    this.#components = registered.components;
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
    const store = RunStore.open(dataDir, { listeners: this.#staged.lifecycle });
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
    if (input.createdAt !== undefined && Number.isNaN(Date.parse(input.createdAt))) {
      throw new Error(`Invalid createdAt timestamp: ${input.createdAt}`);
    }
    const sources = join(this.#root, 'sources', runId);
    mkdirSync(sources, { recursive: true });
    const source = join(sources, input.name);
    writeFileSync(source, input.content);
    const published = await publishTaskArtifact(
      artifactDirectory(dataDir, runId),
      runId,
      source,
      input.key === undefined ? undefined : { key: input.key },
    );
    if (input.createdAt === undefined) return published;
    const metadataPath = join(artifactDirectory(dataDir, runId), published.id, 'metadata.json');
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(metadataPath, JSON.stringify({ ...metadata, createdAt: input.createdAt }));
    return { ...published, createdAt: input.createdAt };
  }

  removeArtifactContent(runId: string, artifactId: string): void {
    const { dataDir } = this.#openProject();
    const contentPath = join(artifactDirectory(dataDir, runId), artifactId, 'content');
    if (!existsSync(contentPath)) throw new Error(`Unknown artifact content ${runId}/${artifactId}.`);
    rmSync(contentPath);
  }

  redirectArtifactContent(runId: string, artifactId: string): () => void {
    const { dataDir } = this.#openProject();
    const contentPath = join(artifactDirectory(dataDir, runId), artifactId, 'content');
    if (!existsSync(contentPath)) throw new Error(`Unknown artifact content ${runId}/${artifactId}.`);
    const saved = `${contentPath}-saved`;
    renameSync(contentPath, saved);
    symlinkSync(saved, contentPath);
    let restored = false;
    return () => {
      if (restored || this.#closed) return;
      restored = true;
      rmSync(contentPath, { force: true });
      if (existsSync(saved)) renameSync(saved, contentPath);
    };
  }

  redirectArtifactsDir(runId: string): { removeLink(): void; restore(): void } {
    const { dataDir } = this.#openProject();
    const folder = artifactDirectory(dataDir, runId);
    if (!existsSync(folder)) throw new Error(`Unknown artifacts directory for task ${runId}.`);
    const saved = `${folder}-saved`;
    const empty = join(this.#root, 'empty-artifacts', runId);
    mkdirSync(empty, { recursive: true });
    renameSync(folder, saved);
    symlinkSync(empty, folder, 'dir');
    let linkRemoved = false;
    let restored = false;
    return {
      removeLink: () => {
        if (linkRemoved || restored || this.#closed) return;
        linkRemoved = true;
        rmSync(folder, { force: true });
      },
      restore: () => {
        if (restored || this.#closed) return;
        restored = true;
        if (!linkRemoved) rmSync(folder, { force: true });
        if (existsSync(saved)) renameSync(saved, folder);
      },
    };
  }

  corruptRunSummary(runId: string): () => void {
    const { dataDir, store } = this.#openProject();
    store.persistence.flush();
    const dbPath = join(dataDir, 'runs.db');
    const runQuery = (value?: string): string => {
      const db = new DatabaseSync(dbPath);
      try {
        if (value === undefined) {
          const row = db.prepare('SELECT summary FROM runs WHERE id = ?').get(runId) as { summary?: string } | undefined;
          if (!row || typeof row.summary !== 'string') throw new Error(`Unknown task ${runId}.`);
          db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run('{broken', runId);
          return row.summary;
        }
        db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run(value, runId);
        return value;
      } finally {
        db.close();
      }
    };
    const original = runQuery();
    let restored = false;
    return () => {
      if (restored || this.#closed) return;
      restored = true;
      runQuery(original);
    };
  }

  indexedArtifactIds(): string[] {
    const { store } = this.#openProject();
    const { db } = store.persistence.artifactSource();
    return db ? db.artifacts.list().map(row => row.id) : [];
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
    const definition = this.#staged.liveTopics.find(item => item.id === name.id && item.scope === name.scope);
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
    const pages = this.#screens.flatMap(screen => screen.scope === 'project' ? [screen.route] : []);
    const paths = new Set(this.#staged.httpRoutes.flatMap(route => route.kind !== 'bundle' && route.method === 'GET' ? [route.path] : []));
    const entries = this.#staged.cockpitTaskTabs.map(definition => taskTabEntry(definition, paths, pages));
    return evaluateTaskTabEntries(entries, this.#bootHandle(), freezeTaskSummary(run), process.env, path => this.#servesCockpitLink(path), COCKPIT_TASK_TAB_TIMEOUT_MS);
  }

  navigation(): CockpitNavigationItem[] {
    this.#assertOpen();
    return this.#staged.cockpitNavigation
      .filter(item => item.target.kind !== 'route' || this.#servesCockpitLink(item.target.path))
      .filter(item => isPlaceEnabled('Cockpit navigation', item.id, item.enabled, process.env))
      .map(({ enabled: _enabled, ...item }) => structuredClone(item))
      .sort(byOrderAndId);
  }

  capabilities(): Record<string, boolean> {
    this.#assertOpen();
    // createApp's own call for this host, so building no app leaves createProject() available.
    const served = resolveCapabilities(process.env, undefined, undefined, this.#home, this.#staged.capabilities);
    return Object.fromEntries(this.#staged.capabilities.map(({ name }) => {
      const value = served[name];
      if (value === undefined) throw new Error(`Capability '${name}' failed in the cockpit server; it has no value.`);
      return [name, value];
    }));
  }

  screens(): readonly CockpitScreenDefinition[] {
    return [...this.#screens];
  }

  components(): readonly CockpitComponentDefinition[] {
    return [...this.#components];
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
      for (const app of [this.#served?.app, this.#linkApp]) {
        if (app) attempt(() => serverAppLifecycle(app)?.onServerStop());
      }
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

  #topicProject(topic: string, projectId: string): ServerProjectHandle {
    const boot = this.#bootHandle();
    if (projectId !== 'default' && projectId !== boot.id) throw new Error(`Live topic '${topic}' names a project this host does not serve.`);
    return boot;
  }

  #servesCockpitLink(path: string): boolean {
    const app = this.#served?.app ?? (this.#linkApp ??= createApp({
      home: this.#home,
      version: this.#version,
      httpRoutes: this.#staged.httpRoutes,
      liveTopics: [],
      serverHooks: [],
      capabilities: this.#staged.capabilities,
    }));
    const servesCockpitLink = appServesCockpitLink(app);
    if (!servesCockpitLink) throw new Error('The cockpit app has no link checker.');
    return servesCockpitLink(path);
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
      httpRoutes: this.#staged.httpRoutes,
      liveTopics: this.#staged.liveTopics,
      serverHooks: [capture, ...this.#staged.serverHooks],
      capabilities: this.#staged.capabilities,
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
 * Runs `plugin`'s setup in an isolated host. A setup that throws, or that registers a definition
 * the product refuses, rejects with that error and leaves no temp folder behind. Call `close()` when the test ends.
 */
export async function createPluginTestHost(plugin: SquawkPlugin, options: PluginTestHostOptions = {}): Promise<PluginTestHost> {
  const staged = await validatePluginSetup(plugin, KIT_OWNER, registerCore);
  return new TestHost(staged, options);
}
