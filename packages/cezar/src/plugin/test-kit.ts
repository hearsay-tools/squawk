/**
 * The server test kit for plugins, `@hearsay-tools/squawk/plugin/test` (spec
 * 2026-12-21-installable-plugins § 6.1, ADR 0087). `createPluginTestHost` runs one plugin's setup
 * against a private staging api and serves what it registered from an isolated cockpit app: a
 * sandbox Home and project in a new temp directory, its own run store with the plugin's run
 * lifecycle handlers, and route, live topic, server-hook and capability lists passed to
 * `createApp`. It never registers into, compares with or seals the process-wide registries, and
 * never reads or writes the real Squawk home.
 *
 * The host has no HTTP listener of its own: `cockpitOrigin` resolves to `''` and `onServerStart`
 * does not run. Only `runCommand` opens a loopback listener, for the time of the command.
 * Server hooks, route bundles, topic publishers and capabilities run as they run for an installed
 * plugin. The kit itself evaluates navigation, task tabs, badges, row labels, task actions, new-task
 * options, transcript events, launch parts, screens and components from the staged definitions.
 * `setTaskOption` accepts the staged options. Everything reads `process.env`, as the product does. A
 * host serves one project.
 *
 * Core's routes that read saved tasks answer too: `/runs`, `/runs/:id`, `/runs/:id/resolve`,
 * `/runs/:id/history` and `/run-summaries`. A task has no `cliResumeCommand` and no `cliHandoff`,
 * because the host has no runners. It has no run engine either, so core's routes that need one, such
 * as `/runs/:id/result`, `/runs/:id/finish` and `/runs/:id/cancel`, answer 500, and no task starts.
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
import { byOrderAndId, DEFAULT_COCKPIT_TIMEOUT_MS, freezeTaskSummary, isPlaceEnabled } from '../core/cockpit-places/primitives.ts';
import type {
  CockpitComponentDefinition,
  CockpitNavigationDefinition,
  CockpitScreenDefinition,
} from '../core/cockpit-places/index.ts';
import { listNewTaskOptions, validateNewTaskOptions } from '../core/cockpit-places/run-hooks-staging.ts';
import {
  COCKPIT_TASK_TAB_TIMEOUT_MS,
  dispatchTaskAction,
  evaluateTaskActions,
  evaluateTaskBadges,
  evaluateTaskTabEntries,
  taskTabEntry,
  type TaskActionEntry,
} from '../core/cockpit-places/task-detail.ts';
import { evaluateTaskRowLabels } from '../core/cockpit-places/task-list.ts';
import { resolveLaunchParts } from '../core/launch-registry.ts';
import type { LiveTopicDefinition, LiveTopicPublisher } from '../core/live-topic-registry.ts';
import { productEnvEntries } from '../core/product-env.ts';
import { withDetachedChecks } from '../core/registry.ts';
import type { ServerHookDefinition, ServerPluginContext, ServerProjectHandle } from '../core/server-hook-registry.ts';
import { listenOnLoopback } from '../core/session-transport.ts';
import { Home } from '../home/home.ts';
import { projectPaths } from '../project-paths.ts';
import { RunStore, type RunEvent, type RunRecord } from '../runs/store.ts';
import { acceptTaskOptions } from '../runs/task-options.ts';
import { resolveCapabilities } from '../server/capabilities.ts';
import { serverAppLifecycle } from '../server/plugin-server-hooks.ts';
import type { ProjectRunManager } from '../server/project-context.ts';
import { appServesCockpitLink, createApp } from '../server/server.ts';
import { artifactDirectory, publishArtifact as publishTaskArtifact } from '../task-files/artifact-kind.ts';
import { launchRunSnapshot } from '../workflows/run/launch-context.ts';
import { composeSystemPrompt } from '../workflows/run/prompts.ts';
import { registerProject } from '../workspace/projects.ts';
import { validatePluginSetup, type SquawkPlugin } from './api.ts';
import type { CockpitTaskAction, CockpitTaskTabGroup } from './index.ts';
import { commandEnv, runCapturedCommand, runnableCommand, type PluginTestCommandResult } from './test-kit-command.ts';
import { startPluginTestCockpit, type PluginTestCockpit, type PluginTestCockpitOptions } from './test-kit-cockpit.ts';
import { createWorker, openQuestion, readProjectKeys, writeProjectKeys, type AskQuestionInput, type PluginTestQuestion } from './test-kit-task.ts';

/** A navigation item as the cockpit receives it. */
export type CockpitNavigationItem = Omit<CockpitNavigationDefinition, 'enabled'>;
export { startPluginTestCockpit };
export type { PluginTestCockpit, PluginTestCockpitOptions };
export type { AskQuestionInput, CockpitTaskAction, CockpitTaskTabGroup, PluginTestCommandResult, PluginTestQuestion };
export type PluginTestTaskBadge = Awaited<ReturnType<typeof evaluateTaskBadges>>[number];
export type PluginTestTaskRowLabel = ReturnType<typeof evaluateTaskRowLabels>[number];
export type PluginTestNewTaskOption = Awaited<ReturnType<typeof listNewTaskOptions>>[number];
/** One line of a task's saved transcript. */
export type PluginTestRunEvent = RunEvent;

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
  /** The plugin's new-task options of the task. As in the product, an option the plugin does not register is refused. */
  readonly options?: Readonly<Record<string, boolean>> | undefined;
  /** Seeds a worker of this task, which must not be a worker itself. The worker shares the project folder. */
  readonly workerOf?: string | undefined;
}

/** One request to a task action. The `action` of a listed `request` item is one. */
export interface RunTaskActionInput {
  readonly providerId: string;
  readonly actionId: string;
  readonly payload?: Parameters<typeof dispatchTaskAction>[3]['payload'];
}

export interface LaunchPromptOptions {
  /** `false` asks for the prompt of a launch without a cockpit, such as `hsq run`. Defaults to `true`. */
  readonly cockpit?: boolean | undefined;
}

export interface RunCommandOptions {
  /** Runs the command as an agent of this task does: `HSQ_TASK_ID` names it. */
  readonly runId?: string | undefined;
  /** Entries set over the command's environment. An undefined value removes the key. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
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
  /** The new-task options saved on a task, by option id. */
  taskOptions(runId: string): Record<string, boolean>;
  /**
   * Opens a question on a task with what `squawk_ask` saves: the transcript events, the question
   * card and the wait. It does not change the task status; set one with `setRunStatus`.
   */
  askQuestion(runId: string, input: AskQuestionInput): PluginTestQuestion;
  /** Appends one event to a task's transcript and publishes it to the plugin's run lifecycle handlers. `synthetic` marks an event Squawk wrote, not the agent. */
  appendRunEvent(runId: string, event: { readonly type: string; readonly [key: string]: unknown }, options?: { readonly synthetic?: boolean | undefined }): PluginTestRunEvent;
  /** A task's transcript as it is saved. */
  runEvents(runId: string): PluginTestRunEvent[];
  /** A task's transcript as the cockpit shows it: the plugin translates the event types it registers. */
  publicTranscript(runId: string): Promise<PluginTestRunEvent[]>;
  /**
   * Saves keys on the project's entry in the workspace config, as an earlier version of the plugin
   * left them. An undefined value removes the key. `id` and `root` are refused.
   */
  setProjectKeys(keys: Readonly<Record<string, unknown>>): Promise<void>;
  /** The project's saved entry, with core's keys and the plugin's. */
  projectKeys(): Promise<Record<string, unknown>>;
  /** Calls the cockpit app as a loopback client, for example `/api/v1/p/<project id>/reports`. */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** Subscribes to `<id>:project:<project id or default>` or `<id>:workspace`. Subscriptions to one name share one publisher. */
  subscribeLiveTopic(topic: string): Promise<PluginTestLiveTopic>;
  taskTabs(runId: string): Promise<CockpitTaskTabGroup[]>;
  taskBadges(runId: string): Promise<PluginTestTaskBadge[]>;
  /** The labels of a task's row in the task list. */
  taskRowLabels(runId: string): PluginTestTaskRowLabel[];
  taskActions(runId: string): Promise<CockpitTaskAction[]>;
  /** Runs one task action. `missing`: no enabled provider has it. `failed`: its handler threw or took too long. */
  runTaskAction(runId: string, input: RunTaskActionInput): Promise<'ok' | 'missing' | 'failed'>;
  /** The options the New task form shows for the project. */
  newTaskOptions(): Promise<PluginTestNewTaskOption[]>;
  /** The text a new task with these options is refused with, or undefined when it can start. */
  checkNewTaskOptions(options: Readonly<Record<string, boolean>>): Promise<string | undefined>;
  /**
   * The text the plugin's launch parts add to an agent's system prompt when a session of the task
   * starts, joined as the product joins them; `''` when they add none. The parts get a cockpit address that nothing serves. What they
   * must revoke is revoked before the call returns.
   */
  launchPrompt(runId: string, options?: LaunchPromptOptions): Promise<string>;
  /**
   * Runs one of the plugin's commands: `runCommand(['notes', 'list'])` is `hsq notes list`. The
   * command runs in the test process and reaches this host over HTTP: the environment it gets as an
   * argument is `process.env` with this host's address, project and home. The address, task and
   * credentials of a session the test itself runs in are left out. A command that reads
   * `process.env` instead of that argument does not see this host.
   *
   * `stdout` and `stderr` hold what the command writes through `process.stdout`, `process.stderr`
   * and `console`. A command that throws writes its message to `stderr` and exits with 1, as in
   * `hsq`. The host does not run a command with parseMode `root`, and does not boot the runtime for one that needs it.
   */
  runCommand(argv: readonly string[], options?: RunCommandOptions): Promise<PluginTestCommandResult>;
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

/** An address for a launch part to read. Port 0 never answers, so nothing reaches a real cockpit. */
const UNSERVED_ORIGIN = 'http://127.0.0.1:0';

/** The run engine is out of scope: a hook or route that starts a run gets a clear error. Nothing blocks a finish, so core's task reads answer. */
function noRunEngine(): ProjectRunManager {
  const refuse = (name: string) => () => {
    throw new Error(`The plugin test host has no run engine: manager.${name}() is not available.`);
  };
  return { finishBlockedReason: () => undefined, startRun: refuse('startRun'), cockpitAddress: refuse('cockpitAddress') } as unknown as ProjectRunManager;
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
  readonly #actions: readonly TaskActionEntry[];
  /** The loopback listeners of the commands that run now. */
  readonly #listeners = new Set<() => Promise<void>>();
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
    this.#actions = staged.cockpitTaskActions.map(definition => ({ ...definition, ownsDialog: id => registered.ownsComponent(id, 'task-dialog') }));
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
    const store = RunStore.open(dataDir, {
      listeners: this.#staged.lifecycle,
      transcriptEvents: this.#staged.cockpitTranscriptEvents,
      newTaskOptions: this.#staged.cockpitNewTaskOptions,
    });
    acceptTaskOptions(store, this.#staged.cockpitNewTaskOptions);
    this.#project = { id, root, dataDir, store };
    this.#serve();
    return { id, root, dataDir };
  }

  async seedRun(input: SeedRunInput = {}): Promise<PluginTestRun> {
    const { store, root } = this.#openProject();
    const task = input.task ?? 'Plugin test task';
    const seed = { title: input.title ?? task, workflow: 'quick-task', task, steps: [], ...(input.options ? { pluginOptions: { ...input.options } } : {}) };
    const run = input.workerOf === undefined ? store.createRun(seed) : createWorker(store, seed, this.#record(input.workerOf), root, this.#staged.cockpitNewTaskOptions);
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

  taskOptions(runId: string): Record<string, boolean> {
    return { ...this.#record(runId).pluginOptions };
  }

  askQuestion(runId: string, input: AskQuestionInput): PluginTestQuestion {
    const { store } = this.#openProject();
    const question = openQuestion(store, this.#record(runId), input);
    store.persistence.flush();
    return question;
  }

  appendRunEvent(runId: string, event: { readonly type: string; readonly [key: string]: unknown }, options: { readonly synthetic?: boolean | undefined } = {}): PluginTestRunEvent {
    return this.#openProject().store.eventLog.appendEvent(runId, event, options.synthetic ? { synthetic: true } : undefined);
  }

  runEvents(runId: string): PluginTestRunEvent[] {
    this.#record(runId);
    return this.#openProject().store.eventLog.readEvents(runId);
  }

  publicTranscript(runId: string): Promise<PluginTestRunEvent[]> {
    return this.#openProject().store.eventLog.transcript.events(runId, this.runEvents(runId));
  }

  async setProjectKeys(keys: Readonly<Record<string, unknown>>): Promise<void> {
    await writeProjectKeys(this.#home, this.#openProject().id, keys);
  }

  async projectKeys(): Promise<Record<string, unknown>> {
    return readProjectKeys(this.#home, this.#openProject().id);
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
    const run = this.#record(runId);
    const pages = this.#screens.flatMap(screen => screen.scope === 'project' ? [screen.route] : []);
    const paths = new Set(this.#staged.httpRoutes.flatMap(route => route.kind !== 'bundle' && route.method === 'GET' ? [route.path] : []));
    const entries = this.#staged.cockpitTaskTabs.map(definition => taskTabEntry(definition, paths, pages));
    return evaluateTaskTabEntries(entries, this.#bootHandle(), freezeTaskSummary(run), process.env, path => this.#servesCockpitLink(path), COCKPIT_TASK_TAB_TIMEOUT_MS);
  }

  async taskBadges(runId: string): Promise<PluginTestTaskBadge[]> {
    return evaluateTaskBadges(this.#bootHandle(), freezeTaskSummary(this.#record(runId)), process.env, DEFAULT_COCKPIT_TIMEOUT_MS, this.#staged.cockpitTaskBadges);
  }

  taskRowLabels(runId: string): PluginTestTaskRowLabel[] {
    return evaluateTaskRowLabels(this.#staged.cockpitTaskRowLabels, this.#openProject(), this.#record(runId), process.env);
  }

  async taskActions(runId: string): Promise<CockpitTaskAction[]> {
    return evaluateTaskActions(this.#bootHandle(), freezeTaskSummary(this.#record(runId)), process.env, DEFAULT_COCKPIT_TIMEOUT_MS, this.#actions);
  }

  async runTaskAction(runId: string, { providerId, actionId, payload }: RunTaskActionInput): Promise<'ok' | 'missing' | 'failed'> {
    const summary = freezeTaskSummary(this.#record(runId));
    return dispatchTaskAction(this.#bootHandle(), summary, actionId, { providerId, payload }, process.env, DEFAULT_COCKPIT_TIMEOUT_MS, this.#actions);
  }

  async newTaskOptions(): Promise<PluginTestNewTaskOption[]> {
    return listNewTaskOptions(this.#bootHandle(), process.env, DEFAULT_COCKPIT_TIMEOUT_MS, this.#staged.cockpitNewTaskOptions);
  }

  async checkNewTaskOptions(options: Readonly<Record<string, boolean>>): Promise<string | undefined> {
    const refused = await validateNewTaskOptions(this.#bootHandle(), options, process.env, DEFAULT_COCKPIT_TIMEOUT_MS, this.#staged.cockpitNewTaskOptions);
    return refused?.error;
  }

  async launchPrompt(runId: string, { cockpit = true }: LaunchPromptOptions = {}): Promise<string> {
    const { id: projectId, root, dataDir, store } = this.#openProject();
    this.#record(runId);
    // Obligations stay with the process that boots Squawk; a seeded task owes none.
    const run = launchRunSnapshot(store, runId, root, () => false);
    const launch = await resolveLaunchParts({
      runId, dataDir, repoRoot: root, home: this.#home, store,
      cockpit: cockpit ? { origin: UNSERVED_ORIGIN, projectId } : undefined,
      env: { ...productEnvEntries('TASK_ID', runId), ...(cockpit ? this.#address(UNSERVED_ORIGIN, projectId) : {}) },
      ...(cockpit ? { projectId } : {}),
      ...(run ? { run } : {}),
    }, { parts: this.#staged.launchParts });
    launch.revokeAll();
    return composeSystemPrompt(...launch.prompts);
  }

  async runCommand(argv: readonly string[], { runId, env }: RunCommandOptions = {}): Promise<PluginTestCommandResult> {
    const { id: projectId } = this.#openProject();
    const command = runnableCommand(this.#staged.cliCommands, argv[0]);
    if (runId !== undefined) this.#record(runId);
    const { app } = this.#serve();
    const listener = await listenOnLoopback(request => app.fetch(request));
    let closing: Promise<void> | undefined;
    const stop = () => closing ??= listener.close();
    this.#listeners.add(stop);
    try {
      this.#assertOpen();
      return await runCapturedCommand(command, argv.slice(1), this.#home, commandEnv({
        ...this.#address(listener.origin, projectId),
        ...productEnvEntries('HOME', this.#home.rootOverride ?? this.#home.root),
        ...(runId === undefined ? {} : productEnvEntries('TASK_ID', runId)),
      }, env));
    } finally {
      this.#listeners.delete(stop);
      await stop();
    }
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
      for (const outcome of await Promise.allSettled([...this.#listeners].map(stop => stop()))) {
        if (outcome.status === 'rejected') errors.push(outcome.reason);
      }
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

  #record(runId: string): RunRecord {
    const run = this.#openProject().store.getRun(runId);
    if (!run) throw new Error(`Unknown task ${runId}.`);
    return run;
  }

  #address(origin: string, projectId: string): Record<string, string> {
    return { ...productEnvEntries('COCKPIT_URL', origin), ...productEnvEntries('PROJECT_ID', projectId) };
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
