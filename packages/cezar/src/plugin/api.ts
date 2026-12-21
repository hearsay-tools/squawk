/**
 * The plugin API object and its transactional setup (spec 2026-11-24-plugin-loader-and-runner-kit
 * § 2). A plugin is a setup function. `runPluginSetup` hands it a `SquawkPluginApi` that only
 * stages each call. When setup ends without an error and every staged entry passes the checks
 * its live registry applies, all entries commit. Otherwise nothing commits and the error throws.
 */
import { checkActivityRequestReaderRegistration, registerActivityRequestReader, type ActivityRequestReaderDefinition } from '../core/activity-requests-registry.ts';
import { checkAgentToolRegistration, registerAgentTool, type AgentToolDefinition } from '../ci-wait/tool-registry.ts';
import { checkCapabilityRegistration, registerCapability, type CapabilityDefinition } from '../core/capability-registry.ts';
import { checkCardKindRegistration, registerCardKind, type AnyCardKindDefinition } from '../core/card-kind-registry.ts';
import { checkCliCommandRegistration, registerCliCommand, type CliCommandDefinition } from '../core/cli-registry.ts';
import {
  prepareCockpitPlaces,
  type CockpitComponentDefinition,
  type CockpitNavigationDefinition,
  type CockpitNewTaskOptionDefinition,
  type CockpitPageActionDefinition,
  type CockpitScreenDefinition,
  type CockpitSettingsFieldDefinition,
  type CockpitSettingsSectionDefinition,
  type CockpitTaskActionDefinition,
  type CockpitTaskBadgeDefinition,
  type CockpitTaskFilterDefinition,
  type CockpitTaskLineDefinition,
  type CockpitTaskRowLabelDefinition,
  type CockpitTaskTabDefinition,
  type CockpitTranscriptEventDefinition,
  type StagedCockpitPlaces,
} from '../core/cockpit-places/index.ts';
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

function checkKey(registry: string, key: unknown): void {
  if (typeof key !== 'string' || key.length === 0) throw new Error(`${registry}: invalid key ${JSON.stringify(key)}.`);
}

/** One keyed registry as staging sees it: the key of an entry, its live check and its commit. */
interface KeyedTable<V> {
  name: string;
  key(value: V): string;
  reportId?(value: V): string;
  dedupeReport?: boolean;
  shape?(value: V): void;
  check(value: V, owner: PluginSetupOwner): void;
  checkBatch?(values: readonly V[], owner: PluginSetupOwner): void;
  commit(value: V, owner: PluginSetupOwner): void;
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

function checkSlots(slots: Partial<RunSlots>): void {
  for (const name of ['gates', 'preparations', 'cleanups', 'releases'] as const) {
    const list = slots[name];
    if (list !== undefined && !Array.isArray(list)) throw new Error(`The removal slots: '${name}' must be an array.`);
  }
  checkRunSlotsRegistration(slots);
}

function checkLifecycleHandlers(handlers: RunLifecycleHandlers): void {
  if (typeof handlers !== 'object' || handlers === null) throw new Error('Run lifecycle listeners: handlers must be an object.');
  checkRunLifecycleListenerRegistration(handlers);
}

const runners: KeyedTable<RunnerDefinition> = {
  name: 'Runner registry', key: value => value.id, check: checkRunnerRegistration, commit: registerRunner,
};
const tools: KeyedTable<AgentToolDefinition> = {
  name: 'Agent tool registry', key: value => value.name, check: checkAgentToolRegistration, commit: registerAgentTool,
};
const waitKinds: KeyedTable<WaitKindRow> = {
  name: 'wait-kind registry',
  key: value => value.kind,
  shape: value => { if (!Array.isArray(value.requestKinds)) throw new Error(`wait-kind registry: '${String(value.kind)}' needs a requestKinds array.`); },
  check: checkWaitKindRegistration,
  checkBatch: checkStagedRequestKinds,
  commit: registerWaitKind,
};
const stepKinds: KeyedTable<StepKindDefinition> = {
  name: 'Workflow step kinds', key: value => value.kind, check: checkStepKindRegistration, commit: registerStepKind,
};
const cliCommands: KeyedTable<CliCommandDefinition> = {
  name: 'CLI commands', key: value => value.name, check: checkCliCommandRegistration, commit: registerCliCommand,
};
const httpRoutes: KeyedTable<HttpRouteDefinition> = {
  name: 'HTTP routes',
  key: value => value.id,
  check: checkHttpRouteRegistration,
  checkBatch: checkStagedHttpPaths,
  commit: registerHttpRoute,
};
const liveTopics: KeyedTable<LiveTopicDefinition> = {
  // One id may hold one topic per scope; contributions report each id once.
  name: 'Live topics',
  key: value => liveTopicKey(value),
  reportId: value => value.id,
  dedupeReport: true,
  check: checkLiveTopicRegistration,
  commit: registerLiveTopic,
};
const serverHooks: KeyedTable<ServerHookDefinition> = {
  name: 'Server hooks', key: value => value.id, check: checkServerHookRegistration, commit: registerServerHook,
};
const capabilities: KeyedTable<CapabilityDefinition> = {
  name: 'Capabilities',
  key: value => value.name,
  check: (value, owner) => checkCapabilityRegistration(value, owner.bundledFeature),
  commit: (value, owner) => registerCapability(value, owner.bundledFeature),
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
  name: 'Session routes',
  key: value => value.id,
  check: checkSessionRouteRegistration,
  checkBatch: checkStagedSessionPrefixes,
  commit: registerSessionRoute,
};
const familyReconcileParticipants: KeyedTable<FamilyReconcileParticipantDefinition> = {
  name: 'Family reconcile participants', key: value => value.id, check: checkFamilyReconcileParticipantRegistration, commit: registerFamilyReconcileParticipant,
};
const cardKinds: KeyedTable<AnyCardKindDefinition> = {
  name: 'Card kinds', key: value => value.kind, check: checkCardKindRegistration, commit: registerCardKind,
};

function checkKeyed<V>(table: KeyedTable<V>, values: readonly V[], owner: PluginSetupOwner): void {
  const staged = new Map<unknown, V>();
  for (const value of values) {
    const key = table.key(value);
    table.shape?.(value);
    table.check(value, owner);
    checkKey(table.name, key);
    const earlier = staged.get(key);
    if (earlier !== undefined && earlier !== value) throw new Error(`${table.name}: the plugin registers '${String(key)}' twice.`);
    staged.set(key, value);
  }
}

/** One non-cockpit staged slot: owns its staged entries, register closure, validation, commit and report projection. */
interface StagedSlot<V, R> {
  readonly entries: readonly V[];
  readonly register: (value: V) => void;
  check(owner: PluginSetupOwner): void;
  commit(owner: PluginSetupOwner): void;
  report(): R;
}

/** One Cockpit Place staged slot; cross-place validation and commit belong to `prepareCockpitPlaces`. */
interface CockpitPlaceSlot<V extends { readonly id: string }> {
  readonly entries: readonly V[];
  readonly register: (value: V) => void;
  ids(): string[];
}

function createRegistrar<V>(entries: V[], isOpen: () => boolean): (value: V) => void {
  return (value: V): void => {
    if (!isOpen()) throw new Error('A plugin may register only while its setup function runs.');
    entries.push(value);
  };
}

function keyedSlot<V>(table: KeyedTable<V>, isOpen: () => boolean): StagedSlot<V, string[]> {
  const entries: V[] = [];
  const reportId = table.reportId ?? table.key;
  return {
    entries,
    register: createRegistrar(entries, isOpen),
    check(owner) {
      checkKeyed(table, entries, owner);
      table.checkBatch?.(entries, owner);
    },
    commit(owner) {
      for (const value of entries) table.commit(value, owner);
    },
    report() {
      const ids = entries.map(reportId);
      return table.dedupeReport ? [...new Set(ids)] : ids;
    },
  };
}

function listSlot<V>(
  checkEntry: (value: V) => void,
  commitEntry: (value: V) => void,
  isOpen: () => boolean,
): StagedSlot<V, number> {
  const entries: V[] = [];
  return {
    entries,
    register: createRegistrar(entries, isOpen),
    check() {
      for (const value of entries) checkEntry(value);
    },
    commit() {
      for (const value of entries) commitEntry(value);
    },
    report: () => entries.length,
  };
}

function cockpitPlaceSlot<V extends { readonly id: string }>(isOpen: () => boolean): CockpitPlaceSlot<V> {
  const entries: V[] = [];
  return {
    entries,
    register: createRegistrar(entries, isOpen),
    ids: () => entries.map(value => value.id),
  };
}

function createCoreSlots(isOpen: () => boolean) {
  return {
    runners: keyedSlot(runners, isOpen),
    tools: keyedSlot(tools, isOpen),
    waitKinds: keyedSlot(waitKinds, isOpen),
    stepKinds: keyedSlot(stepKinds, isOpen),
    cliCommands: keyedSlot(cliCommands, isOpen),
    httpRoutes: keyedSlot(httpRoutes, isOpen),
    liveTopics: keyedSlot(liveTopics, isOpen),
    serverHooks: keyedSlot(serverHooks, isOpen),
    capabilities: keyedSlot(capabilities, isOpen),
    forges: keyedSlot(forges, isOpen),
    launchParts: keyedSlot(launchParts, isOpen),
    completionObligations: keyedSlot(completionObligations, isOpen),
    taskSpawnGates: keyedSlot(taskSpawnGates, isOpen),
    activityRequestReaders: keyedSlot(activityRequestReaders, isOpen),
    sessionRoutes: keyedSlot(sessionRoutes, isOpen),
    familyReconcileParticipants: keyedSlot(familyReconcileParticipants, isOpen),
    cardKinds: keyedSlot(cardKinds, isOpen),
    removalSlots: listSlot(checkSlots, registerRunSlots, isOpen),
    lifecycle: listSlot(checkLifecycleHandlers, registerRunLifecycleListener, isOpen),
  };
}

function createCockpitSlots(isOpen: () => boolean) {
  return {
    cockpitSettingsSections: cockpitPlaceSlot<CockpitSettingsSectionDefinition>(isOpen),
    cockpitSettingsFields: cockpitPlaceSlot<CockpitSettingsFieldDefinition>(isOpen),
    cockpitScreens: cockpitPlaceSlot<CockpitScreenDefinition>(isOpen),
    cockpitComponents: cockpitPlaceSlot<CockpitComponentDefinition>(isOpen),
    cockpitNavigation: cockpitPlaceSlot<CockpitNavigationDefinition>(isOpen),
    cockpitTaskLines: cockpitPlaceSlot<CockpitTaskLineDefinition>(isOpen),
    cockpitTaskBadges: cockpitPlaceSlot<CockpitTaskBadgeDefinition>(isOpen),
    cockpitTranscriptEvents: cockpitPlaceSlot<CockpitTranscriptEventDefinition>(isOpen),
    cockpitTaskActions: cockpitPlaceSlot<CockpitTaskActionDefinition>(isOpen),
    cockpitNewTaskOptions: cockpitPlaceSlot<CockpitNewTaskOptionDefinition>(isOpen),
    cockpitTaskTabs: cockpitPlaceSlot<CockpitTaskTabDefinition>(isOpen),
    cockpitTaskFilters: cockpitPlaceSlot<CockpitTaskFilterDefinition>(isOpen),
    cockpitTaskRowLabels: cockpitPlaceSlot<CockpitTaskRowLabelDefinition>(isOpen),
    cockpitPageActions: cockpitPlaceSlot<CockpitPageActionDefinition>(isOpen),
  };
}

type CoreSlots = ReturnType<typeof createCoreSlots>;
type CockpitSlots = ReturnType<typeof createCockpitSlots>;

function stagingApi(core: CoreSlots, cockpit: CockpitSlots): SquawkPluginApi {
  return {
    registerRunner: core.runners.register,
    registerAgentTool: core.tools.register,
    registerWaitKind: core.waitKinds.register,
    registerStepKind: core.stepKinds.register,
    registerCliCommand: core.cliCommands.register,
    registerCockpitSettingsSection: cockpit.cockpitSettingsSections.register,
    registerCockpitSettingsField: cockpit.cockpitSettingsFields.register,
    registerHttpRoute: core.httpRoutes.register,
    registerCockpitScreen: cockpit.cockpitScreens.register,
    registerCockpitComponent: cockpit.cockpitComponents.register,
    registerCockpitNavigation: cockpit.cockpitNavigation.register,
    registerCockpitTaskLine: cockpit.cockpitTaskLines.register,
    registerCockpitTaskBadge: cockpit.cockpitTaskBadges.register,
    registerCockpitTranscriptEvent: cockpit.cockpitTranscriptEvents.register,
    registerCockpitTaskAction: cockpit.cockpitTaskActions.register,
    registerCockpitNewTaskOption: cockpit.cockpitNewTaskOptions.register,
    registerCockpitTaskTab: cockpit.cockpitTaskTabs.register,
    registerCockpitTaskFilter: cockpit.cockpitTaskFilters.register,
    registerCockpitTaskRowLabel: cockpit.cockpitTaskRowLabels.register,
    registerCockpitPageAction: cockpit.cockpitPageActions.register,
    registerLiveTopic: core.liveTopics.register,
    registerServerHook: core.serverHooks.register,
    registerCapability: core.capabilities.register,
    registerForge: core.forges.register,
    registerRemovalSlots: core.removalSlots.register,
    registerLaunchPart: core.launchParts.register,
    registerCompletionObligation: core.completionObligations.register,
    registerTaskSpawnGate: core.taskSpawnGates.register,
    registerActivityRequestReader: core.activityRequestReaders.register,
    registerSessionRoute: core.sessionRoutes.register,
    registerFamilyReconcileParticipant: core.familyReconcileParticipants.register,
    registerCardKind: core.cardKinds.register,
    onRunLifecycle: core.lifecycle.register,
  };
}

function stagedCockpitPlaces(
  stagedHttpRoutes: readonly HttpRouteDefinition[],
  cockpit: CockpitSlots,
): Required<StagedCockpitPlaces> {
  return {
    httpRoutes: stagedHttpRoutes,
    cockpitScreens: cockpit.cockpitScreens.entries,
    cockpitComponents: cockpit.cockpitComponents.entries,
    cockpitSettingsSections: cockpit.cockpitSettingsSections.entries,
    cockpitSettingsFields: cockpit.cockpitSettingsFields.entries,
    cockpitNavigation: cockpit.cockpitNavigation.entries,
    cockpitTaskLines: cockpit.cockpitTaskLines.entries,
    cockpitTaskBadges: cockpit.cockpitTaskBadges.entries,
    cockpitTranscriptEvents: cockpit.cockpitTranscriptEvents.entries,
    cockpitTaskActions: cockpit.cockpitTaskActions.entries,
    cockpitNewTaskOptions: cockpit.cockpitNewTaskOptions.entries,
    cockpitTaskTabs: cockpit.cockpitTaskTabs.entries,
    cockpitTaskFilters: cockpit.cockpitTaskFilters.entries,
    cockpitTaskRowLabels: cockpit.cockpitTaskRowLabels.entries,
    cockpitPageActions: cockpit.cockpitPageActions.entries,
  };
}

function contributions(core: CoreSlots, cockpit: CockpitSlots): PluginContributions {
  const badges = cockpit.cockpitTaskBadges.ids();
  const transcriptEvents = cockpit.cockpitTranscriptEvents.ids();
  const taskActions = cockpit.cockpitTaskActions.ids();
  const newTaskOptions = cockpit.cockpitNewTaskOptions.ids();
  return {
    runners: core.runners.report(),
    agentTools: core.tools.report(),
    waitKinds: core.waitKinds.report(),
    stepKinds: core.stepKinds.report(),
    cliCommands: core.cliCommands.report(),
    httpRoutes: core.httpRoutes.report(),
    cockpitSettingsSections: cockpit.cockpitSettingsSections.ids(),
    cockpitSettingsFields: cockpit.cockpitSettingsFields.ids(),
    cockpitScreens: cockpit.cockpitScreens.ids(),
    cockpitComponents: cockpit.cockpitComponents.ids(),
    cockpitNavigation: cockpit.cockpitNavigation.ids(),
    cockpitTaskLines: cockpit.cockpitTaskLines.ids(),
    ...(badges.length > 0 ? { cockpitTaskBadges: badges } : {}),
    ...(transcriptEvents.length > 0 ? { cockpitTranscriptEvents: transcriptEvents } : {}),
    ...(taskActions.length > 0 ? { cockpitTaskActions: taskActions } : {}),
    ...(newTaskOptions.length > 0 ? { cockpitNewTaskOptions: newTaskOptions } : {}),
    cockpitTaskTabs: cockpit.cockpitTaskTabs.ids(),
    cockpitTaskFilters: cockpit.cockpitTaskFilters.ids(),
    cockpitTaskRowLabels: cockpit.cockpitTaskRowLabels.ids(),
    cockpitPageActions: cockpit.cockpitPageActions.ids(),
    liveTopics: core.liveTopics.report(),
    serverHooks: core.serverHooks.report(),
    capabilities: core.capabilities.report(),
    forges: core.forges.report(),
    removalSlots: core.removalSlots.report(),
    runLifecycleListeners: core.lifecycle.report(),
    launchParts: core.launchParts.report(),
    completionObligations: core.completionObligations.report(),
    taskSpawnGates: core.taskSpawnGates.report(),
    activityRequestReaders: core.activityRequestReaders.report(),
    sessionRoutes: core.sessionRoutes.report(),
    familyReconcileParticipants: core.familyReconcileParticipants.report(),
    cardKinds: core.cardKinds.report(),
  };
}

/**
 * Run one plugin's setup and commit what it registered, all or nothing. A setup that throws or
 * rejects, or a staged entry that a live registry would refuse (a taken or reserved key, a
 * duplicate within the plugin, an invalid shape, a sealed registry), commits no entry anywhere and
 * rethrows that error. The api refuses calls once setup has ended. Returns what it committed.
 */
export async function runPluginSetup(plugin: SquawkPlugin, owner: PluginSetupOwner = {}): Promise<PluginContributions> {
  let open = true;
  const isOpen = () => open;
  const core = createCoreSlots(isOpen);
  const cockpit = createCockpitSlots(isOpen);
  try {
    await plugin(stagingApi(core, cockpit));
  } finally {
    open = false;
  }
  const coreSlots = Object.values(core);
  for (const slot of coreSlots) slot.check(owner);
  const commitCockpitPlaces = prepareCockpitPlaces(stagedCockpitPlaces(core.httpRoutes.entries, cockpit), owner);
  const report = contributions(core, cockpit);
  for (const slot of coreSlots) slot.commit(owner);
  commitCockpitPlaces();
  return report;
}
