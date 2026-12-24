import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z as zod } from 'zod';
import type { SquawkPlugin, SquawkPluginApi } from './api.ts';
import type {
  ActivityRequestReaderDefinition,
  AgentToolDefinition,
  AnyCardKindDefinition,
  CapabilityDefinition,
  CliCommandDefinition,
  CompletionObligationDefinition,
  ExecutionProviderDefinition,
  FamilyReconcileParticipantDefinition,
  ForgeDefinition,
  HttpRouteDefinition,
  LaunchPartDefinition,
  LiveTopicDefinition,
  RunnerDefinition,
  ServerHookDefinition,
  SessionRouteDefinition,
  StepKindDefinition,
  TaskSpawnGateDefinition,
  WaitKindRow,
} from './index.ts';

let assetDir = '';
let entryPath = '';

beforeAll(() => {
  assetDir = mkdtempSync(join(tmpdir(), 'hsq-plugin-api-test-'));
  entryPath = join(assetDir, 'entry.mjs');
  writeFileSync(entryPath, 'export default {};\n');
});

afterAll(() => {
  if (assetDir) rmSync(assetDir, { recursive: true, force: true });
});

/** Fresh process-wide registries and the api that writes them. */
async function fresh() {
  vi.resetModules();
  const api = await import('./api.ts');
  const runners = await import('../core/runner-registry.ts');
  const tools = await import('../ci-wait/tool-registry.ts');
  const waits = await import('../workflows/run/wait-kind-registry.ts');
  const steps = await import('../workflows/step-kind-registry.ts');
  const cli = await import('../core/cli-registry.ts');
  const httpRoutes = await import('../core/http-route-registry.ts');
  const liveTopics = await import('../core/live-topic-registry.ts');
  const serverHooks = await import('../core/server-hook-registry.ts');
  const capabilities = await import('../core/capability-registry.ts');
  const forges = await import('../core/forge-registry.ts');
  const slots = await import('../runs/removal-slots.ts');
  const lifecycle = await import('../runs/lifecycle-registry.ts');
  const launch = await import('../core/launch-registry.ts');
  const completionObligations = await import('../core/completion-obligation-registry.ts');
  const executionProviders = await import('../core/execution-policy-registry.ts');
  const taskSpawnGates = await import('../core/task-spawn-registry.ts');
  const activityRequestReaders = await import('../core/activity-requests-registry.ts');
  const sessionRoutes = await import('../core/session-route-registry.ts');
  const familyReconcileParticipants = await import('../core/family-reconcile-registry.ts');
  const cardKinds = await import('../core/card-kind-registry.ts');
  const cockpitPlaces = await import('../core/cockpit-places/index.ts');
  const hostedAssets = await import('../core/cockpit-places/hosted-assets.ts');
  const settings = await import('../core/cockpit-places/settings.ts');
  const navAndActions = await import('../core/cockpit-places/navigation-and-actions.ts');
  const taskDetail = await import('../core/cockpit-places/task-detail.ts');
  const taskList = await import('../core/cockpit-places/task-list.ts');
  const runOptions = await import('../core/cockpit-places/run-options.ts');
  const transcript = await import('../core/cockpit-places/transcript.ts');
  /** Seal every registry and read what it holds. */
  const committed = () => {
    runners.sealRunners(); tools.sealAgentTools(); waits.sealWaitKinds(); steps.sealStepKinds();
    cli.sealCliCommands(); httpRoutes.sealHttpRoutes(); liveTopics.sealLiveTopics(); serverHooks.sealServerHooks();
    capabilities.sealCapabilities(); forges.sealForges(); slots.sealRunSlots(); lifecycle.sealRunLifecycleListeners();
    executionProviders.sealExecutionProviders();
    launch.sealLaunchParts(); completionObligations.sealCompletionObligations(); taskSpawnGates.sealTaskSpawnGates();
    activityRequestReaders.sealActivityRequestReaders(); sessionRoutes.sealSessionRoutes();
    familyReconcileParticipants.sealFamilyReconcileParticipants(); cardKinds.sealCardKinds();
    cockpitPlaces.sealCockpitPlaces();
    return {
      runners: runners.knownRunnerIds(),
      tools: tools.agentToolNames(),
      waits: waits.registeredWaitKinds().map(row => row.kind),
      steps: steps.knownStepKinds(),
      cli: cli.registeredCliCommands().map(command => command.name),
      httpRoutes: httpRoutes.registeredHttpRoutes().map(route => route.id),
      cockpitSettingsSections: settings.cockpitSettingsSectionsRegistry.keys(),
      cockpitSettingsFields: settings.cockpitSettingsFieldsRegistry.keys(),
      cockpitScreens: hostedAssets.cockpitScreensRegistry.keys(),
      cockpitComponents: hostedAssets.cockpitComponentsRegistry.keys(),
      cockpitNavigation: navAndActions.cockpitItemsRegistry.values().flatMap(entry => 'item' in entry ? [entry.item.id] : []),
      cockpitTaskLines: navAndActions.cockpitItemsRegistry.values().flatMap(entry => 'provider' in entry ? [entry.provider.id] : []),
      cockpitTaskBadges: taskDetail.cockpitTaskBadgesRegistry.keys(),
      cockpitTranscriptEvents: transcript.transcriptEventsById.keys(),
      cockpitTaskActions: taskDetail.cockpitTaskActionsRegistry.keys(),
      cockpitNewTaskOptions: runOptions.newTaskOptionProviders.keys(),
      cockpitTaskTabs: taskDetail.cockpitTaskTabsRegistry.keys(),
      cockpitTaskFilters: taskList.cockpitTaskFiltersRegistry.keys(),
      cockpitTaskRowLabels: taskList.cockpitTaskRowLabelsRegistry.keys(),
      cockpitPageActions: navAndActions.cockpitPageActionsRegistry.keys(),
      liveTopics: liveTopics.registeredLiveTopics().map(topic => topic.id),
      serverHooks: serverHooks.registeredServerHooks().map(hook => hook.id),
      capabilities: capabilities.registeredCapabilities().map(cap => cap.name),
      forges: forges.registeredForges().map(forge => forge.id),
      gates: slots.deletionRefusal('run', 'history', '/data'),
      lifecycle: lifecycle.registeredRunLifecycleListeners().length,
      launch: launch.registeredLaunchParts().map(part => part.id),
      executionProviders: executionProviders.hasExecutionProvider('fixture-provider') ? ['fixture-provider'] : [],
      completionObligations: completionObligations.registeredCompletionObligations().map(obligation => obligation.id),
      taskSpawnGates: taskSpawnGates.registeredTaskSpawnGates().map(gate => gate.id),
      activityRequestReaders: activityRequestReaders.registeredActivityRequestReaders().map(reader => reader.id),
      sessionRoutes: sessionRoutes.registeredSessionRoutes().map(route => route.id),
      familyReconcileParticipants: familyReconcileParticipants.registeredFamilyReconcileParticipants().map(part => part.id),
      cardKinds: cardKinds.registeredCardKinds().map(kind => kind.kind),
    };
  };
  return {
    ...api,
    runners, tools, waits, steps, cli, httpRoutes, liveTopics, serverHooks, capabilities, forges,
    slots, lifecycle, launch, executionProviders, completionObligations, taskSpawnGates,
    activityRequestReaders, sessionRoutes, familyReconcileParticipants, cardKinds,
    committed,
  };
}

const executionProvider = (id: string): ExecutionProviderDefinition => ({ id, wrap: (file, args) => ({ file, argv: [...args] }) });
const emptyCardSchema = zod.object({});
const runner = (id: string) => ({ id }) as unknown as RunnerDefinition;
const tool = (name: string) => ({ name }) as unknown as AgentToolDefinition;
const wait = (kind: string, requestKinds = [kind]) => ({ kind, requestKinds, isPlugin: true }) as unknown as WaitKindRow;
const step = (kind: string): StepKindDefinition => ({ kind, requiresRunner: false, execute: async () => ({ kind: 'next' }) });
const command = (name: string) => ({ name }) as unknown as CliCommandDefinition;
const httpRoute = (id: string, path = `/api/v1/${id}`): HttpRouteDefinition => ({ id, method: 'POST', path, handle: () => new Response('ok') });
const liveTopic = (id: string): LiveTopicDefinition => ({ id, scope: 'project', publisher: () => ({ snapshot: async () => ({}), start: () => () => undefined }) });
const serverHook = (id: string): ServerHookDefinition => ({ id, onAppCreated: () => {} });
const capability = (name: string): CapabilityDefinition => ({ name, evaluate: () => true });
const forge = (id: string): ForgeDefinition => ({
  id, label: id, matchRemote: () => false, parsePullRequestUrl: () => null, pullRequestUrl: () => '',
  readPullRequest: async () => ({ state: 'open', headSha: '', headRef: '', baseRef: '' }), mergedPullRequests: async () => [],
  open: () => ({ detect: async () => ({ available: false }), webUrl: () => null, createPullRequest: async () => ({ ok: false, error: '' }), pullRequestComments: async () => ({ available: true, comments: [] }) }),
});
const gate = { name: 'plugin-gate', refuse: () => 'held by the plugin' };
const launchPart = (id: string, order?: unknown) => ({ id, order, contribute: () => undefined }) as unknown as LaunchPartDefinition;
const completionObligation = (id: string): CompletionObligationDefinition => ({ id, evaluate: () => undefined });
const taskSpawnGate = (id: string): TaskSpawnGateDefinition => ({ id, authorize: () => undefined });
const activityRequestReader = (id: string): ActivityRequestReaderDefinition => ({
  id, read: () => ({ requests: [], closed: [], openLedgers: new Set() }),
});
const sessionRoute = (id: string, prefix = `/api/v1/${id}`): SessionRouteDefinition => ({
  id, prefix, createRoutes: () => ({}) as ReturnType<SessionRouteDefinition['createRoutes']>,
});
const familyReconcileParticipant = (id: string): FamilyReconcileParticipantDefinition => ({
  id, create: () => ({ participant: { reconcile: () => {} } }) as unknown as ReturnType<FamilyReconcileParticipantDefinition['create']>,
});
const cardKind = (kind: string): AnyCardKindDefinition => ({
  kind,
  authority: 'operator',
  defaultBlocking: false,
  defaultNotify: 'never',
  inputSchema: emptyCardSchema,
  submitSchema: emptyCardSchema,
  describeUi: () => ({ fields: [], submitLabel: 'OK' }),
  execute: async () => ({ outcomeSummary: 'ok' }),
});

/** One entry in every registry (all 33 methods), then `last` runs inside setup. */
function everywhere(last: (api: SquawkPluginApi) => void | Promise<void> = () => {}): SquawkPlugin {
  return async (api) => {
    api.registerRunner(runner('fixture'));
    api.registerAgentTool(tool('fixture_tool'));
    api.registerWaitKind(wait('fixture-wait'));
    api.registerStepKind(step('fixture-step'));
    api.registerCliCommand(command('fixture-cmd'));
    api.registerHttpRoute(httpRoute('fixture-route'));
    api.registerCockpitScreen({ id: 'fixture-screen', scope: 'project', title: 'Fixture Screen', route: '/fixture-screen', entryPath });
    api.registerCockpitComponent({ id: 'fixture-section-comp', place: 'settings-section', title: 'Fixture Section', exportName: 'default', entryPath });
    api.registerCockpitComponent({ id: 'fixture-field-comp', place: 'settings-field', title: 'Fixture Field', exportName: 'default', entryPath });
    api.registerCockpitSettingsSection({ id: 'fixture-section', scope: 'project', order: 10, title: 'Fixture', description: 'Fixture section', icon: 'Sliders', kind: 'component', componentId: 'fixture-section-comp' });
    api.registerCockpitSettingsField({ id: 'fixture-field', section: 'project-general', order: 10, kind: 'component', componentId: 'fixture-field-comp' });
    api.registerCockpitNavigation({ id: 'fixture-nav', scope: 'project', label: 'Fixture', icon: 'Bell', order: 10, target: { kind: 'page', path: '/fixture-screen' } });
    api.registerCockpitTaskLine({ id: 'fixture-task-line', render: () => null });
    api.registerCockpitTaskBadge({ id: 'fixture-badge', order: 10, describe: () => null });
    api.registerCockpitTranscriptEvent({ id: 'fixture-transcript', eventTypes: ['fixture.note'], createTranslator: () => () => null });
    api.registerCockpitTaskAction({ id: 'fixture-action', order: 10, actions: () => [] });
    api.registerCockpitNewTaskOption({ id: 'fixture-option', group: 'run', order: 10, describe: () => null });
    api.registerCockpitTaskTab({ id: 'fixture-tab', order: 10, tabs: () => [] });
    api.registerCockpitTaskFilter({ id: 'fixture-filter', label: 'Fixture', order: 10, matches: () => false });
    api.registerCockpitTaskRowLabel({ id: 'fixture-row-label', order: 10, prepare: () => null });
    api.registerCockpitPageAction({ id: 'fixture-page-action', page: '/tasks', label: 'Fixture Action', order: 10, target: { kind: 'page', path: '/fixture-screen' } });
    api.registerLiveTopic(liveTopic('fixture-topic'));
    api.registerServerHook(serverHook('fixture-hook'));
    api.registerCapability(capability('fixture-cap'));
    api.registerForge(forge('fixture-forge'));
    api.registerRemovalSlots({ gates: [gate] });
    api.onRunLifecycle({ 'store.closed': () => {} });
    api.registerLaunchPart(launchPart('fixture-part'));
    api.registerExecutionProvider(executionProvider('fixture-provider'));
    api.registerCompletionObligation(completionObligation('fixture-obligation'));
    api.registerTaskSpawnGate(taskSpawnGate('fixture-spawn-gate'));
    api.registerActivityRequestReader(activityRequestReader('fixture-reader'));
    api.registerSessionRoute(sessionRoute('fixture-session-route'));
    api.registerFamilyReconcileParticipant(familyReconcileParticipant('fixture-participant'));
    api.registerCardKind(cardKind('fixture-card'));
    await last(api);
  };
}

const empty = {
  runners: [], tools: [], waits: [], steps: [], cli: [], httpRoutes: [],
  cockpitSettingsSections: [], cockpitSettingsFields: [], cockpitScreens: [], cockpitComponents: [],
  cockpitNavigation: [], cockpitTaskLines: [], cockpitTaskBadges: [], cockpitTranscriptEvents: [],
  cockpitTaskActions: [], cockpitNewTaskOptions: [], cockpitTaskTabs: [], cockpitTaskFilters: [],
  cockpitTaskRowLabels: [], cockpitPageActions: [],
  liveTopics: [], serverHooks: [], capabilities: [], forges: [], gates: undefined, lifecycle: 0,
  launch: [], executionProviders: [], completionObligations: [], taskSpawnGates: [],
  activityRequestReaders: [], sessionRoutes: [], familyReconcileParticipants: [], cardKinds: [],
};

describe('runPluginSetup', () => {
  it('commits every staged entry across all 34 methods once setup ends cleanly', async () => {
    const env = await fresh();
    // A different definition under a live id would conflict; during setup nothing is live yet.
    const liveDuringSetup = () => {
      env.runners.checkRunnerRegistration(runner('fixture'));
      env.steps.checkStepKindRegistration(step('fixture-step'));
      env.cli.checkCliCommandRegistration(command('fixture-cmd'));
      env.httpRoutes.checkHttpRouteRegistration(httpRoute('fixture-route'));
      env.liveTopics.checkLiveTopicRegistration(liveTopic('fixture-topic'));
      env.serverHooks.checkServerHookRegistration(serverHook('fixture-hook'));
      env.capabilities.checkCapabilityRegistration(capability('fixture-cap'));
      env.forges.checkForgeRegistration(forge('fixture-forge'));
      env.launch.checkLaunchPartRegistration(launchPart('fixture-part'));
      env.executionProviders.checkExecutionProviderRegistration(executionProvider('fixture-provider'));
      env.completionObligations.checkCompletionObligationRegistration(completionObligation('fixture-obligation'));
      env.taskSpawnGates.checkTaskSpawnGateRegistration(taskSpawnGate('fixture-spawn-gate'));
      env.activityRequestReaders.checkActivityRequestReaderRegistration(activityRequestReader('fixture-reader'));
      env.sessionRoutes.checkSessionRouteRegistration(sessionRoute('fixture-session-route'));
      env.familyReconcileParticipants.checkFamilyReconcileParticipantRegistration(familyReconcileParticipant('fixture-participant'));
      env.cardKinds.checkCardKindRegistration(cardKind('fixture-card'));
    };
    const report = await env.runPluginSetup(everywhere(liveDuringSetup));
    expect(env.committed()).toEqual({
      runners: ['fixture'], tools: ['fixture_tool'], waits: ['fixture-wait'], steps: ['fixture-step'],
      cli: ['fixture-cmd'], httpRoutes: ['fixture-route'],
      cockpitSettingsSections: ['fixture-section'], cockpitSettingsFields: ['fixture-field'],
      cockpitScreens: ['fixture-screen'], cockpitComponents: ['fixture-section-comp', 'fixture-field-comp'],
      cockpitNavigation: ['fixture-nav'], cockpitTaskLines: ['fixture-task-line'],
      cockpitTaskBadges: ['fixture-badge'], cockpitTranscriptEvents: ['fixture-transcript'],
      cockpitTaskActions: ['fixture-action'], cockpitNewTaskOptions: ['fixture-option'],
      cockpitTaskTabs: ['fixture-tab'], cockpitTaskFilters: ['fixture-filter'],
      cockpitTaskRowLabels: ['fixture-row-label'], cockpitPageActions: ['fixture-page-action'],
      liveTopics: ['fixture-topic'], serverHooks: ['fixture-hook'], capabilities: ['fixture-cap'],
      forges: ['fixture-forge'], gates: 'held by the plugin', lifecycle: 1, launch: ['fixture-part'],
      executionProviders: ['fixture-provider'], completionObligations: ['fixture-obligation'], taskSpawnGates: ['fixture-spawn-gate'],
      activityRequestReaders: ['fixture-reader'], sessionRoutes: ['fixture-session-route'],
      familyReconcileParticipants: ['fixture-participant'], cardKinds: ['fixture-card'],
    });
    expect(report).toEqual({
      runners: ['fixture'], agentTools: ['fixture_tool'], waitKinds: ['fixture-wait'], stepKinds: ['fixture-step'],
      cliCommands: ['fixture-cmd'], httpRoutes: ['fixture-route'],
      cockpitSettingsSections: ['fixture-section'], cockpitSettingsFields: ['fixture-field'],
      cockpitScreens: ['fixture-screen'], cockpitComponents: ['fixture-section-comp', 'fixture-field-comp'],
      cockpitNavigation: ['fixture-nav'], cockpitTaskLines: ['fixture-task-line'],
      cockpitTaskBadges: ['fixture-badge'], cockpitTranscriptEvents: ['fixture-transcript'],
      cockpitTaskActions: ['fixture-action'], cockpitNewTaskOptions: ['fixture-option'],
      cockpitTaskTabs: ['fixture-tab'], cockpitTaskFilters: ['fixture-filter'],
      cockpitTaskRowLabels: ['fixture-row-label'], cockpitPageActions: ['fixture-page-action'],
      liveTopics: ['fixture-topic'], serverHooks: ['fixture-hook'], capabilities: ['fixture-cap'],
      forges: ['fixture-forge'], removalSlots: 1, runLifecycleListeners: 1, launchParts: ['fixture-part'],
      executionProviders: ['fixture-provider'], completionObligations: ['fixture-obligation'], taskSpawnGates: ['fixture-spawn-gate'],
      activityRequestReaders: ['fixture-reader'], sessionRoutes: ['fixture-session-route'],
      familyReconcileParticipants: ['fixture-participant'], cardKinds: ['fixture-card'],
    });
  });

  const rollbacks: Array<[string, (api: SquawkPluginApi) => void | Promise<void>, RegExp]> = [
    ['a synchronous throw', () => { throw new Error('setup broke'); }, /setup broke/],
    ['an async rejection', async () => { await Promise.resolve(); throw new Error('setup rejected'); }, /setup rejected/],
    ['a duplicate runner id in the plugin', api => api.registerRunner(runner('fixture')), /registers 'fixture' twice/],
    ['a duplicate CLI command in the plugin', api => api.registerCliCommand(command('fixture-cmd')), /registers 'fixture-cmd' twice/],
    ['a duplicate request kind in the plugin', api => api.registerWaitKind(wait('other-wait', ['fixture-wait'])), /request kind 'fixture-wait' twice/],
    ['the reserved runner id claude-cli', api => api.registerRunner(runner('claude-cli')), /reserved legacy key 'claude-cli'/],
    ['the reserved tool name ci-wait', api => api.registerAgentTool(tool('ci-wait')), /reserved legacy key 'ci-wait'/],
    ['an empty runner id', api => api.registerRunner(runner('')), /is not a stored runner id/],
    ['an untrimmed runner id', api => api.registerRunner(runner(' pad')), /is not a stored runner id/],
    ['a runner id over 64 characters', api => api.registerRunner(runner('r'.repeat(65))), /is not a stored runner id/],
    ['a runner id with a control character', api => api.registerRunner(runner('bad\u0007id')), /is not a stored runner id/],
    ['the step kind plugin', api => api.registerStepKind(step('plugin')), /Invalid workflow step kind 'plugin'/],
    ['an empty step kind', api => api.registerStepKind(step('')), /Invalid workflow step kind/],
    ['a step kind over 64 characters', api => api.registerStepKind(step('s'.repeat(65))), /Invalid workflow step kind/],
    ['a plugin wait kind with a built-in name', api => api.registerWaitKind(wait('timer')), /reserved or invalid kind 'timer'/],
    ['an empty tool name', api => api.registerAgentTool(tool('')), /invalid key/],
    ['a duplicate launch part id in the plugin', api => api.registerLaunchPart(launchPart('fixture-part')), /registers 'fixture-part' twice/],
    ['a duplicate execution provider id in the plugin', api => api.registerExecutionProvider(executionProvider('fixture-provider')), /registers 'fixture-provider' twice/],
    ['an execution provider id with a control character', api => api.registerExecutionProvider(executionProvider('bad\u0007id')), /Execution providers: invalid id/],
    ['an execution provider without wrap', api => api.registerExecutionProvider({ id: 'no-wrap' } as unknown as ExecutionProviderDefinition), /needs a wrap function/],
    ['a duplicate completion obligation id in the plugin', api => api.registerCompletionObligation(completionObligation('fixture-obligation')), /registers 'fixture-obligation' twice/],
    ['an empty completion obligation id', api => api.registerCompletionObligation(completionObligation('')), /Completion obligations: invalid id/],
    ['a completion obligation without evaluate', api => api.registerCompletionObligation({ id: 'no-eval' } as unknown as CompletionObligationDefinition), /evaluate function/],
    ['a duplicate HTTP route id in the plugin', api => api.registerHttpRoute(httpRoute('fixture-route', '/api/v1/other')), /registers 'fixture-route' twice/],
    ['a duplicate HTTP route path in the plugin', api => api.registerHttpRoute(httpRoute('other-route', '/api/v1/fixture-route')), /registers path '\/api\/v1\/fixture-route' twice/],
    ['an HTTP route outside /api/v1/', api => api.registerHttpRoute(httpRoute('bad-path', '/mcp')), /path must start with '\/api\/v1\/'/],
    ['an HTTP bundle with an invalid scope', api => api.registerHttpRoute({ kind: 'bundle', id: 'bad-bundle', scope: 'global', createRoutes: () => ({}) } as unknown as HttpRouteDefinition), /unsupported scope/],
    ['an HTTP bundle without createRoutes', api => api.registerHttpRoute({ kind: 'bundle', id: 'bad-bundle', scope: 'project' } as unknown as HttpRouteDefinition), /createRoutes function/],
    ['a duplicate live topic scope in the plugin', api => api.registerLiveTopic(liveTopic('fixture-topic')), /registers 'fixture-topic:project' twice/],
    ['a live topic id that is not a lowercase slug', api => api.registerLiveTopic(liveTopic('Bad:Topic')), /lowercase slug/],
    ['a reserved live topic id (health)', api => api.registerLiveTopic(liveTopic('health')), /reserved for core/],
    ['a reserved live topic id (home)', api => api.registerLiveTopic(liveTopic('home')), /reserved for core/],
    ['a live topic with an invalid scope', api => api.registerLiveTopic({ ...liveTopic('bad-scope'), scope: 'global' } as unknown as LiveTopicDefinition), /unsupported scope/],
    ['a live topic without a publisher', api => api.registerLiveTopic({ id: 'no-pub', scope: 'project' } as unknown as LiveTopicDefinition), /publisher function/],
    ['a duplicate server hook id in the plugin', api => api.registerServerHook(serverHook('fixture-hook')), /registers 'fixture-hook' twice/],
    ['an async onAppCreated server hook', api => api.registerServerHook({ id: 'async-hook', onAppCreated: async () => {} } as unknown as ServerHookDefinition), /must be synchronous/],
    ['an empty launch part id', api => api.registerLaunchPart(launchPart('')), /Launch parts: invalid id/],
    ['a launch part with a non-finite order', api => api.registerLaunchPart(launchPart('bad-order', Infinity)), /finite number order/],
    ['a launch part without contribute', api => api.registerLaunchPart({ id: 'no-contribute' } as unknown as LaunchPartDefinition), /contribute function/],
    ['a duplicate forge id in the plugin', api => api.registerForge(forge('fixture-forge')), /registers 'fixture-forge' twice/],
    ['a forge without a required member', api => api.registerForge({ ...forge('no-open'), open: undefined } as unknown as ForgeDefinition), /'no-open' open must be a function/],
    ['a duplicate activity request reader id in the plugin', api => api.registerActivityRequestReader(activityRequestReader('fixture-reader')), /registers 'fixture-reader' twice/],
    ['a duplicate session route id in the plugin', api => api.registerSessionRoute(sessionRoute('fixture-session-route', '/api/v1/other-session')), /registers 'fixture-session-route' twice/],
    ['a duplicate session route prefix in the plugin', api => api.registerSessionRoute(sessionRoute('other-session', '/api/v1/fixture-session-route')), /registers prefix '\/api\/v1\/fixture-session-route' twice/],
    ['a duplicate family reconcile participant id in the plugin', api => api.registerFamilyReconcileParticipant(familyReconcileParticipant('fixture-participant')), /registers 'fixture-participant' twice/],
    ['a duplicate card kind in the plugin', api => api.registerCardKind(cardKind('fixture-card')), /registers 'fixture-card' twice/],
    ['removal slots that are not arrays', api => api.registerRemovalSlots({ gates: 'x' as never }), /must be an array/],
    ['non-object lifecycle handlers', api => api.onRunLifecycle(null as never), /handlers must be an object/],
    ['a Cockpit Place validation failure', api => api.registerCockpitNavigation({ id: 'broken-nav', scope: 'project', label: 'Broken', icon: 'Bell', order: 20, target: { kind: 'route', path: '/api/v1/missing' } }), /needs its own GET handler/],
  ];
  it.each(rollbacks)('commits nothing in any registry after %s', async (_name, last, error) => {
    const env = await fresh();
    await expect(env.runPluginSetup(everywhere(last))).rejects.toThrow(error);
    expect(env.committed()).toEqual(empty);
  });

  it('enforces bundledFeature ownership for reserved capabilities and rolls back all 33 slots on mismatch', async () => {
    for (const owner of [{}, { bundledFeature: 'other' }]) {
      const env = await fresh();
      await expect(env.runPluginSetup(everywhere(api => api.registerCapability(capability('preview'))), owner))
        .rejects.toThrow(/reserved for the bundled preview feature/);
      expect(env.committed()).toEqual(empty);
    }
    const owned = await fresh();
    const report = await owned.runPluginSetup(api => api.registerCapability(capability('preview')), { bundledFeature: 'preview' });
    expect(report.capabilities).toEqual(['preview']);
    expect(owned.committed().capabilities).toEqual(['preview']);
  });

  it('omits the four optional cockpit contribution fields when empty', async () => {
    const env = await fresh();
    const report = await env.runPluginSetup(() => {});
    expect('cockpitTaskBadges' in report).toBe(false);
    expect('cockpitTranscriptEvents' in report).toBe(false);
    expect('cockpitTaskActions' in report).toBe(false);
    expect('cockpitNewTaskOptions' in report).toBe(false);
    expect(report).toEqual({
      runners: [], agentTools: [], waitKinds: [], stepKinds: [], cliCommands: [], httpRoutes: [],
      cockpitSettingsSections: [], cockpitSettingsFields: [], cockpitScreens: [], cockpitComponents: [],
      cockpitNavigation: [], cockpitTaskLines: [], cockpitTaskTabs: [], cockpitTaskFilters: [],
      cockpitTaskRowLabels: [], cockpitPageActions: [],
      liveTopics: [], serverHooks: [], capabilities: [], forges: [], removalSlots: 0, runLifecycleListeners: 0,
      launchParts: [], executionProviders: [], completionObligations: [], taskSpawnGates: [],
      activityRequestReaders: [], sessionRoutes: [], familyReconcileParticipants: [], cardKinds: [],
    });
  });

  it('commits nothing when a key is already live, and keeps the live entry', async () => {
    const env = await fresh();
    const live = step('fixture-step');
    env.steps.registerStepKind(live);
    await expect(env.runPluginSetup(everywhere())).rejects.toThrow(/conflicting registration for 'fixture-step'/);
    expect(env.committed()).toEqual({ ...empty, steps: ['fixture-step'] });
    expect(env.steps.stepKindDefinition('fixture-step')).toBe(live);
  });

  it('commits nothing when a live launch part holds the id, and reports committed parts', async () => {
    const env = await fresh();
    const live = launchPart('fixture-part');
    env.launch.registerLaunchPart(live);
    await expect(env.runPluginSetup(everywhere())).rejects.toThrow(/Launch parts: conflicting registration for 'fixture-part'/);
    expect(env.committed()).toEqual({ ...empty, launch: ['fixture-part'] });
    const other = await fresh();
    const contributions = await other.runPluginSetup(api => { api.registerLaunchPart(launchPart('b')); api.registerLaunchPart(launchPart('a', 5)); });
    expect(contributions.launchParts).toEqual(['b', 'a']);
    expect(other.committed().launch).toEqual(['a', 'b']);
  });

  it('commits nothing when a live forge holds the id, and reports committed forges', async () => {
    const env = await fresh();
    env.forges.registerForge(forge('fixture-forge'));
    await expect(env.runPluginSetup(everywhere())).rejects.toThrow(/Forges: conflicting registration for 'fixture-forge'/);
    expect(env.committed()).toEqual({ ...empty, forges: ['fixture-forge'] });
    const other = await fresh();
    const contributions = await other.runPluginSetup(api => { api.registerForge(forge('b')); api.registerForge(forge('a')); });
    expect(contributions.forges).toEqual(['b', 'a']);
    expect(other.committed().forges).toEqual(['b', 'a']);
  });

  it('commits nothing when a live topic already holds the id, and reports committed live topics', async () => {
    const env = await fresh();
    env.liveTopics.registerLiveTopic(liveTopic('fixture-topic'));
    await expect(env.runPluginSetup(everywhere())).rejects.toThrow(/Live topics: conflicting registration for 'fixture-topic:project'/);
    expect(env.committed()).toEqual({ ...empty, liveTopics: ['fixture-topic'] });
    const other = await fresh();
    const contributions = await other.runPluginSetup(api => { api.registerLiveTopic(liveTopic('b-topic')); api.registerLiveTopic(liveTopic('a-topic')); });
    expect(contributions.liveTopics).toEqual(['b-topic', 'a-topic']);
    expect(other.committed().liveTopics).toEqual(['b-topic', 'a-topic']);
    // One id under both scopes is one contribution, and two committed topics.
    const both = await fresh();
    const scoped = await both.runPluginSetup(api => { api.registerLiveTopic(liveTopic('activity')); api.registerLiveTopic({ ...liveTopic('activity'), scope: 'workspace' } as LiveTopicDefinition); });
    expect(scoped.liveTopics).toEqual(['activity']);
    expect(both.committed().liveTopics).toEqual(['activity', 'activity']);
  });

  it('commits nothing when a live wait kind owns a staged request kind', async () => {
    const env = await fresh();
    env.waits.registerWaitKind(wait('live-wait', ['shared']));
    await expect(env.runPluginSetup(everywhere(api => api.registerWaitKind(wait('other', ['shared']))))).rejects.toThrow(/conflicting request kind 'shared'/);
    expect(env.committed()).toEqual({ ...empty, waits: ['live-wait'] });
  });

  it('commits nothing into a sealed registry', async () => {
    const env = await fresh();
    env.lifecycle.sealRunLifecycleListeners();
    await expect(env.runPluginSetup(everywhere())).rejects.toThrow(/Run lifecycle listeners is sealed/);
    expect(env.committed()).toEqual(empty);
  });

  it('accepts the same reference twice, as the live registries do', async () => {
    const env = await fresh();
    const definition = runner('fixture');
    await env.runPluginSetup(api => { api.registerRunner(definition); api.registerRunner(definition); });
    expect(env.committed().runners).toEqual(['fixture']);
  });

  it('refuses a register call after setup has ended', async () => {
    const env = await fresh();
    let kept: SquawkPluginApi | undefined;
    await env.runPluginSetup(api => { kept = api; });
    expect(() => kept?.registerRunner(runner('late'))).toThrow(/only while its setup function runs/);
    expect(env.committed()).toEqual(empty);
  });
});

describe('@hearsay-tools/squawk/plugin', () => {
  it('resolves to the plugin entry in tests and re-exports z', async () => {
    const plugin = await import('@hearsay-tools/squawk/plugin');
    expect(plugin.z).toBe(zod);
    expect(plugin.z.object({ ok: plugin.z.boolean() }).parse({ ok: true })).toEqual({ ok: true });
  });
});
