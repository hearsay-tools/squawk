/**
 * The plugin API object and its transactional setup (spec 2026-11-24-plugin-loader-and-runner-kit
 * § 2). A plugin is a setup function. `runPluginSetup` hands it a `SquawkPluginApi` that only
 * stages each call. When setup ends without an error and every staged entry passes the checks
 * its live registry applies, all entries commit. Otherwise nothing commits and the error throws.
 */
import { prepareNewTaskOptions, type CockpitNewTaskOptionDefinition } from '../core/cockpit-new-task-options.ts';
import { prepareTaskBadges, type CockpitTaskBadgeDefinition } from '../core/cockpit-task-badges.ts';
import { prepareTranscriptEvents, type CockpitTranscriptEventDefinition } from '../core/cockpit-transcript-event.ts';
import { prepareTaskActions, type CockpitTaskActionDefinition } from '../core/cockpit-task-actions.ts';
import { checkActivityRequestReaderRegistration, registerActivityRequestReader, type ActivityRequestReaderDefinition } from '../core/activity-requests-registry.ts';
import { checkAgentToolRegistration, registerAgentTool, type AgentToolDefinition } from '../ci-wait/tool-registry.ts';
import { checkCapabilityRegistration, FEATURE_CAPABILITY_OWNERS, registerCapability, type CapabilityDefinition } from '../core/capability-registry.ts';
import { checkCardKindRegistration, registerCardKind, type AnyCardKindDefinition } from '../core/card-kind-registry.ts';
import { checkCliCommandRegistration, registerCliCommand, type CliCommandDefinition } from '../core/cli-registry.ts';
import { prepareCockpitSettings, type CockpitSettingsSectionDefinition, type CockpitSettingsFieldDefinition } from '../core/cockpit-settings.ts';
import { prepareCockpitComponents, type CockpitComponentDefinition } from '../core/cockpit-component-registry.ts';
import { prepareCockpitScreens, type CockpitScreenDefinition } from '../core/cockpit-screen-registry.ts';
import {
  prepareCockpitItems,
  type CockpitNavigationDefinition,
  type CockpitPageActionDefinition,
  type CockpitTaskFilterDefinition,
  type CockpitTaskLineDefinition,
  type CockpitTaskRowLabelDefinition,
  type CockpitTaskTabDefinition,
} from '../core/cockpit-items.ts';
import { checkCompletionObligationRegistration, registerCompletionObligation, type CompletionObligationDefinition } from '../core/completion-obligation-registry.ts';
import { checkFamilyReconcileParticipantRegistration, registerFamilyReconcileParticipant, type FamilyReconcileParticipantDefinition } from '../core/family-reconcile-registry.ts';
import { checkForgeRegistration, registerForge, type ForgeDefinition } from '../core/forge-registry.ts';
import { checkHttpRouteRegistration, isHttpBundleRoute, registerHttpRoute, type HttpRouteDefinition } from '../core/http-route-registry.ts';
import { checkLaunchPartRegistration, registerLaunchPart, type LaunchPartDefinition } from '../core/launch-registry.ts';
import { checkLiveTopicRegistration, liveTopicKey, registerLiveTopic, type LiveTopicDefinition } from '../core/live-topic-registry.ts';
import { checkServerHookRegistration, registerServerHook, type ServerHookDefinition } from '../core/server-hook-registry.ts';
import { checkSessionRouteRegistration, registerSessionRoute, type SessionRouteDefinition } from '../core/session-route-registry.ts';
import { checkTaskSpawnGateRegistration, registerTaskSpawnGate, type TaskSpawnGateDefinition } from '../core/task-spawn-registry.ts';
import type { RunnerDefinition } from '../core/runner-definition.ts';
import { checkRunnerRegistration, registerRunner } from '../core/runner-registry.ts';
import type { RunLifecycleHandlers } from '../runs/lifecycle.ts';
import { checkRunLifecycleListenerRegistration, registerRunLifecycleListener } from '../runs/lifecycle-registry.ts';
import { checkRunSlotsRegistration, registerRunSlots, type RunSlots } from '../runs/removal-slots.ts';
import { checkWaitKindRegistration, registerWaitKind, type WaitKindRow } from '../workflows/run/wait-kind-registry.ts';
import { checkStepKindRegistration, registerStepKind, type StepKindDefinition } from '../workflows/step-kind-registry.ts';

/** The register calls a plugin's setup function receives. Each call stages; nothing is live until setup ends. */
export interface SquawkPluginApi {
  registerRunner(definition: RunnerDefinition): void;
  registerAgentTool(tool: AgentToolDefinition): void;
  registerWaitKind(row: WaitKindRow): void;
  registerStepKind(step: StepKindDefinition): void;
  registerCliCommand(command: CliCommandDefinition): void;
  registerCockpitSettingsSection(section: CockpitSettingsSectionDefinition): void;
  registerCockpitSettingsField(field: CockpitSettingsFieldDefinition): void;
  registerHttpRoute(route: HttpRouteDefinition): void;
  registerCockpitScreen(screen: CockpitScreenDefinition): void;
  registerCockpitComponent(component: CockpitComponentDefinition): void;
  /** Link to a built-in page, your own screen or a literal GET handler from this setup. */
  registerCockpitNavigation(item: CockpitNavigationDefinition): void;
  /** Return text with an optional link to a page or your own GET handler, or null to omit the line. */
  registerCockpitTaskLine(provider: CockpitTaskLineDefinition): void;
  /** Add a bounded, noninteractive task-header badge. */
  registerCockpitTaskBadge(provider: CockpitTaskBadgeDefinition): void;
  registerCockpitTranscriptEvent(provider: CockpitTranscriptEventDefinition): void;
  /** Add task menu rows for your own dialogs and server request handlers. */
  registerCockpitTaskAction(provider: CockpitTaskActionDefinition): void;
  registerCockpitNewTaskOption(provider: CockpitNewTaskOptionDefinition): void;
  /** Add a per-task tab group provider served on `GET /runs/:id/cockpit-items`. */
  registerCockpitTaskTab(provider: CockpitTaskTabDefinition): void;
  /** Add a server-applied task-list filter chip and bulk-route filter predicate. */
  registerCockpitTaskFilter(filter: CockpitTaskFilterDefinition): void;
  /** Add a per-project batch task-row label provider projected onto outgoing `RunSummary` rows. */
  registerCockpitTaskRowLabel(provider: CockpitTaskRowLabelDefinition): void;
  /** Add a page-level action link targeting your own project screen or literal GET handler. */
  registerCockpitPageAction(action: CockpitPageActionDefinition): void;
  registerLiveTopic(topic: LiveTopicDefinition): void;
  registerServerHook(hook: ServerHookDefinition): void;
  registerCapability(capability: CapabilityDefinition): void;
  /** Add a git forge. A project's forge is the first registered forge whose `matchRemote` accepts its remote. */
  registerForge(definition: ForgeDefinition): void;
  registerRemovalSlots(slots: Partial<RunSlots>): void;
  /** Add env entries and a system-prompt part to every agent launch. */
  registerLaunchPart(part: LaunchPartDefinition): void;
  /** Add a completion obligation checked by `squawk_done` and human Finish. */
  registerCompletionObligation(obligation: CompletionObligationDefinition): void;
  /** Add a task-spawn gate checked when a task actor calls `POST /runs`. */
  registerTaskSpawnGate(gate: TaskSpawnGateDefinition): void;
  /** Add an Activity request reader (open/closed requests shown in the live Activity view). */
  registerActivityRequestReader(reader: ActivityRequestReaderDefinition): void;
  /** Mount a loopback-only feature route group on `CoreSessionController`. */
  registerSessionRoute(route: SessionRouteDefinition): void;
  /** Attach a per-project participant to `FamilyReconciler`. */
  registerFamilyReconcileParticipant(participant: FamilyReconcileParticipantDefinition): void;
  /** Add a Supervisor Card kind. */
  registerCardKind(definition: AnyCardKindDefinition): void;
  onRunLifecycle(handlers: RunLifecycleHandlers): void;
}

/** Who runs a setup: a bundled feature folder may register the capabilities it owns (`FEATURE_CAPABILITY_OWNERS`). */
export interface PluginSetupOwner {
  readonly bundledFeature?: string | undefined;
  readonly pluginName?: string | undefined;
}

/** A plugin module's default export. */
export type SquawkPlugin = (api: SquawkPluginApi) => void | Promise<void>;

function checkKey(registry: string, key: unknown): void {
  if (typeof key !== 'string' || key.length === 0) throw new Error(`${registry}: invalid key ${JSON.stringify(key)}.`);
}

/** One keyed registry as staging sees it: the key of an entry, its live check and its commit. */
interface KeyedTable<V> {
  name: string;
  key(value: V): unknown;
  shape?(value: V): void;
  check(value: V): void;
  commit(value: V): void;
}

const runners: KeyedTable<RunnerDefinition> = {
  name: 'Runner registry', key: value => value.id, check: checkRunnerRegistration, commit: registerRunner,
};
const tools: KeyedTable<AgentToolDefinition> = {
  name: 'Agent tool registry', key: value => value.name, check: checkAgentToolRegistration, commit: registerAgentTool,
};
const waitKinds: KeyedTable<WaitKindRow> = {
  name: 'wait-kind registry', key: value => value.kind,
  shape: value => { if (!Array.isArray(value.requestKinds)) throw new Error(`wait-kind registry: '${String(value.kind)}' needs a requestKinds array.`); },
  check: checkWaitKindRegistration, commit: registerWaitKind,
};
const stepKinds: KeyedTable<StepKindDefinition> = {
  name: 'Workflow step kinds', key: value => value.kind, check: checkStepKindRegistration, commit: registerStepKind,
};
const cliCommands: KeyedTable<CliCommandDefinition> = {
  name: 'CLI commands', key: value => value.name, check: checkCliCommandRegistration, commit: registerCliCommand,
};
const httpRoutes: KeyedTable<HttpRouteDefinition> = {
  name: 'HTTP routes', key: value => value.id, check: checkHttpRouteRegistration, commit: registerHttpRoute,
};
const liveTopics: KeyedTable<LiveTopicDefinition> = {
  // One id may hold one topic per scope.
  name: 'Live topics', key: value => liveTopicKey(value), check: checkLiveTopicRegistration, commit: registerLiveTopic,
};
const serverHooks: KeyedTable<ServerHookDefinition> = {
  name: 'Server hooks', key: value => value.id, check: checkServerHookRegistration, commit: registerServerHook,
};
const capabilities: KeyedTable<CapabilityDefinition> = {
  // The owner check runs in `checkStaged`, which knows which folder runs the setup.
  name: 'Capabilities', key: value => value.name, check: value => checkCapabilityRegistration(value, FEATURE_CAPABILITY_OWNERS.get(value.name)), commit: registerCapability,
};
const forges: KeyedTable<ForgeDefinition> = {
  name: 'Forges', key: value => value.id, check: checkForgeRegistration, commit: registerForge,
};
const launchParts: KeyedTable<LaunchPartDefinition> = {
  name: 'Launch parts', key: value => value.id, check: checkLaunchPartRegistration, commit: registerLaunchPart,
};
const completionObligations: KeyedTable<CompletionObligationDefinition> = {
  name: 'Completion obligations', key: value => value.id, check: checkCompletionObligationRegistration, commit: registerCompletionObligation,
};
const taskSpawnGates: KeyedTable<TaskSpawnGateDefinition> = {
  name: 'Task spawn gates', key: value => value.id, check: checkTaskSpawnGateRegistration, commit: registerTaskSpawnGate,
};
const activityRequestReaders: KeyedTable<ActivityRequestReaderDefinition> = {
  name: 'Activity request readers', key: value => value.id, check: checkActivityRequestReaderRegistration, commit: registerActivityRequestReader,
};
const sessionRoutes: KeyedTable<SessionRouteDefinition> = {
  name: 'Session routes', key: value => value.id, check: checkSessionRouteRegistration, commit: registerSessionRoute,
};
const familyReconcileParticipants: KeyedTable<FamilyReconcileParticipantDefinition> = {
  name: 'Family reconcile participants', key: value => value.id, check: checkFamilyReconcileParticipantRegistration, commit: registerFamilyReconcileParticipant,
};
const cardKinds: KeyedTable<AnyCardKindDefinition> = {
  name: 'Card kinds', key: value => value.kind, check: checkCardKindRegistration, commit: registerCardKind,
};

/** What one plugin's setup staged, in call order per registry. */
interface StagedPlugin {
  runners: RunnerDefinition[];
  tools: AgentToolDefinition[];
  waitKinds: WaitKindRow[];
  stepKinds: StepKindDefinition[];
  cliCommands: CliCommandDefinition[];
  httpRoutes: HttpRouteDefinition[];
  cockpitSettingsSections: CockpitSettingsSectionDefinition[];
  cockpitSettingsFields: CockpitSettingsFieldDefinition[];
  cockpitScreens: CockpitScreenDefinition[];
  cockpitComponents: CockpitComponentDefinition[];
  cockpitNavigation: CockpitNavigationDefinition[];
  cockpitTaskLines: CockpitTaskLineDefinition[];
  cockpitTaskBadges: CockpitTaskBadgeDefinition[];
  cockpitTranscriptEvents: CockpitTranscriptEventDefinition[];
  cockpitTaskActions: CockpitTaskActionDefinition[];
  cockpitNewTaskOptions: CockpitNewTaskOptionDefinition[];
  cockpitTaskTabs: CockpitTaskTabDefinition[];
  cockpitTaskFilters: CockpitTaskFilterDefinition[];
  cockpitTaskRowLabels: CockpitTaskRowLabelDefinition[];
  cockpitPageActions: CockpitPageActionDefinition[];
  liveTopics: LiveTopicDefinition[];
  serverHooks: ServerHookDefinition[];
  capabilities: CapabilityDefinition[];
  forges: ForgeDefinition[];
  launchParts: LaunchPartDefinition[];
  completionObligations: CompletionObligationDefinition[];
  taskSpawnGates: TaskSpawnGateDefinition[];
  activityRequestReaders: ActivityRequestReaderDefinition[];
  sessionRoutes: SessionRouteDefinition[];
  familyReconcileParticipants: FamilyReconcileParticipantDefinition[];
  cardKinds: AnyCardKindDefinition[];
  removalSlots: Array<Partial<RunSlots>>;
  lifecycle: RunLifecycleHandlers[];
}

function checkKeyed<V>(table: KeyedTable<V>, values: readonly V[]): void {
  const staged = new Map<unknown, V>();
  for (const value of values) {
    const key = table.key(value);
    table.shape?.(value);
    table.check(value);
    checkKey(table.name, key);
    const earlier = staged.get(key);
    if (earlier !== undefined && earlier !== value) throw new Error(`${table.name}: the plugin registers '${String(key)}' twice.`);
    staged.set(key, value);
  }
}

/** Two staged wait kinds may not answer the same request kind. The live owners are `checkWaitKindRegistration`'s. */
function checkStagedRequestKinds(rows: readonly WaitKindRow[]): void {
  const owners = new Map<string, WaitKindRow>();
  for (const row of rows) {
    for (const kind of row.requestKinds) {
      const owner = owners.get(kind);
      if (owner && owner !== row) throw new Error(`wait-kind registry: the plugin registers request kind '${kind}' twice.`);
      owners.set(kind, row);
    }
  }
}

function checkSlots(slots: Partial<RunSlots>): void {
  for (const name of ['gates', 'preparations', 'cleanups', 'releases'] as const) {
    const list = slots[name];
    if (list !== undefined && !Array.isArray(list)) throw new Error(`The removal slots: '${name}' must be an array.`);
  }
  checkRunSlotsRegistration(slots);
}

function checkStagedHttpPaths(routes: readonly HttpRouteDefinition[]): void {
  const owners = new Map<string, HttpRouteDefinition>();
  for (const route of routes) {
    if (isHttpBundleRoute(route)) continue;
    const owner = owners.get(route.path);
    if (owner && owner !== route) throw new Error(`HTTP routes: the plugin registers path '${route.path}' twice.`);
    owners.set(route.path, route);
  }
}

function checkStagedSessionPrefixes(routes: readonly SessionRouteDefinition[]): void {
  const owners = new Map<string, SessionRouteDefinition>();
  for (const route of routes) {
    const owner = owners.get(route.prefix);
    if (owner && owner !== route) throw new Error(`Session routes: the plugin registers prefix '${route.prefix}' twice.`);
    owners.set(route.prefix, route);
  }
}

function checkStaged(staged: StagedPlugin, owner: PluginSetupOwner): void {
  checkKeyed(runners, staged.runners);
  checkKeyed(tools, staged.tools);
  checkKeyed(waitKinds, staged.waitKinds);
  checkStagedRequestKinds(staged.waitKinds);
  checkKeyed(stepKinds, staged.stepKinds);
  checkKeyed(cliCommands, staged.cliCommands);
  checkKeyed(httpRoutes, staged.httpRoutes);
  checkStagedHttpPaths(staged.httpRoutes);
  checkKeyed(liveTopics, staged.liveTopics);
  checkKeyed(serverHooks, staged.serverHooks);
  checkKeyed(capabilities, staged.capabilities);
  for (const capability of staged.capabilities) checkCapabilityRegistration(capability, owner.bundledFeature);
  checkKeyed(forges, staged.forges);
  checkKeyed(launchParts, staged.launchParts);
  checkKeyed(completionObligations, staged.completionObligations);
  checkKeyed(taskSpawnGates, staged.taskSpawnGates);
  checkKeyed(activityRequestReaders, staged.activityRequestReaders);
  checkKeyed(sessionRoutes, staged.sessionRoutes);
  checkStagedSessionPrefixes(staged.sessionRoutes);
  checkKeyed(familyReconcileParticipants, staged.familyReconcileParticipants);
  checkKeyed(cardKinds, staged.cardKinds);
  for (const slots of staged.removalSlots) checkSlots(slots);
  for (const handlers of staged.lifecycle) {
    if (typeof handlers !== 'object' || handlers === null) throw new Error('Run lifecycle listeners: handlers must be an object.');
    checkRunLifecycleListenerRegistration(handlers);
  }
}

function commitStaged(staged: StagedPlugin, owner: PluginSetupOwner): void {
  for (const value of staged.runners) runners.commit(value);
  for (const value of staged.tools) tools.commit(value);
  for (const value of staged.waitKinds) waitKinds.commit(value);
  for (const value of staged.stepKinds) stepKinds.commit(value);
  for (const value of staged.cliCommands) cliCommands.commit(value);
  for (const value of staged.httpRoutes) httpRoutes.commit(value);
  for (const value of staged.liveTopics) liveTopics.commit(value);
  for (const value of staged.serverHooks) serverHooks.commit(value);
  for (const value of staged.capabilities) registerCapability(value, owner.bundledFeature);
  for (const value of staged.forges) forges.commit(value);
  for (const value of staged.launchParts) launchParts.commit(value);
  for (const value of staged.completionObligations) completionObligations.commit(value);
  for (const value of staged.taskSpawnGates) taskSpawnGates.commit(value);
  for (const value of staged.activityRequestReaders) activityRequestReaders.commit(value);
  for (const value of staged.sessionRoutes) sessionRoutes.commit(value);
  for (const value of staged.familyReconcileParticipants) familyReconcileParticipants.commit(value);
  for (const value of staged.cardKinds) cardKinds.commit(value);
  for (const slots of staged.removalSlots) registerRunSlots(slots);
  for (const handlers of staged.lifecycle) registerRunLifecycleListener(handlers);
}

function stagingApi(staged: StagedPlugin, open: () => boolean): SquawkPluginApi {
  const stage = <V>(list: V[]) => (value: V): void => {
    if (!open()) throw new Error('A plugin may register only while its setup function runs.');
    list.push(value);
  };
  return {
    registerRunner: stage(staged.runners),
    registerAgentTool: stage(staged.tools),
    registerWaitKind: stage(staged.waitKinds),
    registerStepKind: stage(staged.stepKinds),
    registerCliCommand: stage(staged.cliCommands),
    registerHttpRoute: stage(staged.httpRoutes),
    registerCockpitSettingsSection: stage(staged.cockpitSettingsSections),
    registerCockpitSettingsField: stage(staged.cockpitSettingsFields),
    registerCockpitScreen: stage(staged.cockpitScreens),
    registerCockpitComponent: stage(staged.cockpitComponents),
    registerCockpitNavigation: stage(staged.cockpitNavigation),
    registerCockpitTaskLine: stage(staged.cockpitTaskLines),
    registerCockpitTaskBadge: stage(staged.cockpitTaskBadges),
    registerCockpitTranscriptEvent: stage(staged.cockpitTranscriptEvents),
    registerCockpitTaskAction: stage(staged.cockpitTaskActions),
    registerCockpitNewTaskOption: stage(staged.cockpitNewTaskOptions),
    registerCockpitTaskTab: stage(staged.cockpitTaskTabs),
    registerCockpitTaskFilter: stage(staged.cockpitTaskFilters),
    registerCockpitTaskRowLabel: stage(staged.cockpitTaskRowLabels),
    registerCockpitPageAction: stage(staged.cockpitPageActions),
    registerLiveTopic: stage(staged.liveTopics),
    registerServerHook: stage(staged.serverHooks),
    registerCapability: stage(staged.capabilities),
    registerForge: stage(staged.forges),
    registerRemovalSlots: stage(staged.removalSlots),
    registerLaunchPart: stage(staged.launchParts),
    registerCompletionObligation: stage(staged.completionObligations),
    registerTaskSpawnGate: stage(staged.taskSpawnGates),
    registerActivityRequestReader: stage(staged.activityRequestReaders),
    registerSessionRoute: stage(staged.sessionRoutes),
    registerFamilyReconcileParticipant: stage(staged.familyReconcileParticipants),
    registerCardKind: stage(staged.cardKinds),
    onRunLifecycle: stage(staged.lifecycle),
  };
}

/** The keys one plugin committed, per registry, in call order, and its list registration counts. */
export interface PluginContributions {
  runners: string[];
  agentTools: string[];
  waitKinds: string[];
  stepKinds: string[];
  cliCommands: string[];
  httpRoutes: string[];
  cockpitSettingsSections: string[];
  cockpitSettingsFields: string[];
  cockpitScreens: string[];
  cockpitComponents: string[];
  cockpitNavigation: string[];
  cockpitTaskLines: string[];
  cockpitTaskBadges?: string[];
  cockpitTranscriptEvents?: string[];
  cockpitTaskActions?: string[];
  cockpitNewTaskOptions?: string[];
  cockpitTaskTabs: string[];
  cockpitTaskFilters: string[];
  cockpitTaskRowLabels: string[];
  cockpitPageActions: string[];
  liveTopics: string[];
  serverHooks: string[];
  capabilities: string[];
  forges: string[];
  removalSlots: number;
  runLifecycleListeners: number;
  launchParts: string[];
  completionObligations: string[];
  taskSpawnGates: string[];
  activityRequestReaders: string[];
  sessionRoutes: string[];
  familyReconcileParticipants: string[];
  cardKinds: string[];
}

function contributions(staged: StagedPlugin): PluginContributions {
  return {
    runners: staged.runners.map(value => value.id),
    agentTools: staged.tools.map(value => value.name),
    waitKinds: staged.waitKinds.map(value => value.kind),
    stepKinds: staged.stepKinds.map(value => value.kind),
    cliCommands: staged.cliCommands.map(value => value.name),
    httpRoutes: staged.httpRoutes.map(value => value.id),
    cockpitSettingsSections: staged.cockpitSettingsSections.map(value => value.id),
    cockpitSettingsFields: staged.cockpitSettingsFields.map(value => value.id),
    cockpitScreens: staged.cockpitScreens.map(value => value.id),
    cockpitComponents: staged.cockpitComponents.map(value => value.id),
    cockpitNavigation: staged.cockpitNavigation.map(value => value.id),
    cockpitTaskLines: staged.cockpitTaskLines.map(value => value.id),
    ...(staged.cockpitTaskBadges.length ? { cockpitTaskBadges: staged.cockpitTaskBadges.map(value => value.id) } : {}),
    ...(staged.cockpitTranscriptEvents.length ? { cockpitTranscriptEvents: staged.cockpitTranscriptEvents.map(value => value.id) } : {}),
    ...(staged.cockpitTaskActions.length ? { cockpitTaskActions: staged.cockpitTaskActions.map(value => value.id) } : {}),
    ...(staged.cockpitNewTaskOptions.length ? { cockpitNewTaskOptions: staged.cockpitNewTaskOptions.map(value => value.id) } : {}),
    cockpitTaskTabs: staged.cockpitTaskTabs.map(value => value.id),
    cockpitTaskFilters: staged.cockpitTaskFilters.map(value => value.id),
    cockpitTaskRowLabels: staged.cockpitTaskRowLabels.map(value => value.id),
    cockpitPageActions: staged.cockpitPageActions.map(value => value.id),
    liveTopics: [...new Set(staged.liveTopics.map(value => value.id))],
    serverHooks: staged.serverHooks.map(value => value.id),
    capabilities: staged.capabilities.map(value => value.name),
    forges: staged.forges.map(value => value.id),
    removalSlots: staged.removalSlots.length,
    runLifecycleListeners: staged.lifecycle.length,
    launchParts: staged.launchParts.map(value => value.id),
    completionObligations: staged.completionObligations.map(value => value.id),
    taskSpawnGates: staged.taskSpawnGates.map(value => value.id),
    activityRequestReaders: staged.activityRequestReaders.map(value => value.id),
    sessionRoutes: staged.sessionRoutes.map(value => value.id),
    familyReconcileParticipants: staged.familyReconcileParticipants.map(value => value.id),
    cardKinds: staged.cardKinds.map(value => value.kind),
  };
}

/**
 * Run one plugin's setup and commit what it registered, all or nothing. A setup that throws or
 * rejects, or a staged entry that a live registry would refuse (a taken or reserved key, a
 * duplicate within the plugin, an invalid shape, a sealed registry), commits no entry anywhere and
 * rethrows that error. The api refuses calls once setup has ended. Returns what it committed.
 */
export async function runPluginSetup(plugin: SquawkPlugin, owner: PluginSetupOwner = {}): Promise<PluginContributions> {
  const staged: StagedPlugin = { runners: [], tools: [], waitKinds: [], stepKinds: [], cliCommands: [], httpRoutes: [], cockpitScreens: [], cockpitComponents: [], cockpitSettingsSections: [], cockpitSettingsFields: [], cockpitNavigation: [], cockpitTaskLines: [], cockpitTaskBadges: [], cockpitTranscriptEvents: [], cockpitTaskActions: [], cockpitNewTaskOptions: [], cockpitTaskTabs: [], cockpitTaskFilters: [], cockpitTaskRowLabels: [], cockpitPageActions: [], liveTopics: [], serverHooks: [], capabilities: [], forges: [], launchParts: [], completionObligations: [], taskSpawnGates: [], activityRequestReaders: [], sessionRoutes: [], familyReconcileParticipants: [], cardKinds: [], removalSlots: [], lifecycle: [] };
  let open = true;
  try {
    await plugin(stagingApi(staged, () => open));
  } finally {
    open = false;
  }
  checkStaged(staged, owner);
  const screens = prepareCockpitScreens(staged.cockpitScreens, owner.bundledFeature);
  const components = prepareCockpitComponents(staged.cockpitComponents, owner.bundledFeature);
  const commitCockpitItems = prepareCockpitItems(staged, screens.entries, owner.pluginName ?? owner.bundledFeature);
  const commitTaskBadges = prepareTaskBadges(staged.cockpitTaskBadges);
  const commitTranscriptEvents = prepareTranscriptEvents(staged.cockpitTranscriptEvents, owner.bundledFeature);
  const commitActions = prepareTaskActions(staged.cockpitTaskActions, id => components.owns(id, 'task-dialog'));
  const commitOptions = prepareNewTaskOptions(staged.cockpitNewTaskOptions, owner.bundledFeature);
  const commitSettings = prepareCockpitSettings(staged.cockpitSettingsSections, staged.cockpitSettingsFields, staged.httpRoutes, components.owns);
  const report = contributions(staged);
  commitStaged(staged, owner);
  screens.commit();
  components.commit();
  commitCockpitItems();
  commitTaskBadges();
  commitTranscriptEvents();
  commitActions();
  commitOptions();
  commitSettings();
  return report;
}
