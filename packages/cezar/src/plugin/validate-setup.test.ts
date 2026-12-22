import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SquawkPlugin, SquawkPluginApi } from './api.ts';
import type { AgentToolDefinition, HttpRouteDefinition, SessionRouteDefinition, WaitKindRow } from './index.ts';

let dir = '';
let entryPath = '';
let sourceEntryPath = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'hsq-validate-setup-'));
  entryPath = join(dir, 'entry.mjs');
  sourceEntryPath = join(dir, 'entry.tsx');
  writeFileSync(entryPath, 'export default {};\n');
  writeFileSync(sourceEntryPath, 'export default {};\n');
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

const HOSTED_ASSETS = '../core/cockpit-places/hosted-assets.ts';
/** The published package runs `hosted-assets.js`, where `sourceCheckout` defaults to false. */
function publishedHostedAssets(): void {
  vi.doMock(HOSTED_ASSETS, async original => {
    const actual = await original<typeof import('../core/cockpit-places/hosted-assets.ts')>();
    const prepareHostedAssets: typeof actual.prepareHostedAssets = (screens, components, feature, _sourceCheckout, name) =>
      actual.prepareHostedAssets(screens, components, feature, false, name);
    return { ...actual, prepareHostedAssets };
  });
}

/** Fresh process-wide registries, with the product's setup, the validation and the kit over them. */
async function fresh() {
  vi.resetModules();
  const { runPluginSetup, validatePluginSetup } = await import('./api.ts');
  const { createPluginTestHost } = await import('./test-kit.ts');
  const { detachedChecksActive } = await import('../core/registry.ts');
  return { runPluginSetup, validatePluginSetup, createPluginTestHost, detachedChecksActive };
}

async function refusal(setup: Promise<unknown>): Promise<string> {
  try { await setup; } catch (error) { return error instanceof Error ? `${error.name}: ${error.message}` : String(error); }
  throw new Error('The setup was accepted.');
}

const tool = (name: string) => ({ name }) as unknown as AgentToolDefinition;
const wait = (kind: string, requestKinds: unknown = [kind]) => ({ kind, requestKinds, isPlugin: true }) as unknown as WaitKindRow;
const route = (id: string, path = `/api/v1/${id}`, method: 'GET' | 'PATCH' = 'GET'): HttpRouteDefinition => ({ id, method, path, handle: () => new Response('ok') });
const sessionRoute = (id: string, prefix = `/api/v1/${id}`): SessionRouteDefinition => ({
  id, prefix, createRoutes: () => ({}) as ReturnType<SessionRouteDefinition['createRoutes']>,
});
const screen = (id: string, path = `/${id}`, entry = entryPath) => ({ id, scope: 'project' as const, title: id, route: path, entryPath: entry });
const navigation = (id: string, path: string) => ({ id, scope: 'project' as const, label: id, icon: 'Bell' as const, order: 1, target: { kind: 'page' as const, path } });
const filter = (id: string) => ({ id, label: id, order: 1, matches: () => false });
const section = (id: string) => ({
  id, scope: 'project' as const, order: 1, title: id, description: id, icon: 'Sliders' as const, kind: 'component' as const, componentId: 'panel',
});
const field = (id: string) => ({ id, section: 'project-general' as const, order: 1, kind: 'component' as const, componentId: 'inline' });
const times = (count: number, register: (id: string) => void) => { for (let index = 0; index < count; index++) register(`item-${index}`); };

type Refused = [string, (api: SquawkPluginApi) => void, RegExp];

const families: Record<string, Refused[]> = {
  shape: [
    ['an HTTP route outside /api/v1/', api => api.registerHttpRoute(route('bad', '/mcp')), /path must start with/],
    ['a wait kind without request kinds', api => api.registerWaitKind(wait('bad', null)), /needs a requestKinds array/],
    ['an empty tool name', api => api.registerAgentTool(tool('')), /invalid key/],
    ['an async capability', api => api.registerCapability({ name: 'bad', evaluate: (async () => true) as never }), /evaluate must be synchronous/],
    ['removal slots that are not arrays', api => api.registerRemovalSlots({ gates: 'x' as never }), /must be an array/],
    ['lifecycle handlers that are no object', api => api.onRunLifecycle(null as never), /handlers must be an object/],
    ['a definition that is no object', api => api.registerRunner(null as never), /null/],
  ],
  'reserved ids': [
    ['the legacy tool ci-wait', api => api.registerAgentTool(tool('ci-wait')), /reserved legacy key 'ci-wait'/],
    ['a built-in wait kind', api => api.registerWaitKind(wait('timer')), /reserved or invalid kind 'timer'/],
    ['a core capability', api => api.registerCapability({ name: 'settingsAdmin', evaluate: () => true }), /reserved for core/],
    ['a capability of a bundled feature', api => api.registerCapability({ name: 'preview', evaluate: () => true }), /reserved for the bundled preview feature/],
    ['a core live topic', api => api.registerLiveTopic({ id: 'health', scope: 'workspace', publisher: () => ({ snapshot: async () => 1, start: () => () => undefined }) }), /reserved for core/],
    ['a core session prefix', api => api.registerSessionRoute(sessionRoute('bad', '/api/v1/runs/x')), /invalid prefix/],
    ['the legacy notify option', api => api.registerCockpitNewTaskOption({ id: 'notify', group: 'run', order: 1, describe: () => null }), /reserved id 'notify'/],
    ['a webhook transcript event', api => api.registerCockpitTranscriptEvent({ id: 'bad', eventTypes: ['webhook.sent'], createTranslator: () => () => null }), /reserved or invalid event 'webhook.sent'/],
  ],
  'duplicates within the plugin': [
    ['a tool name', api => { api.registerAgentTool(tool('same')); api.registerAgentTool(tool('same')); }, /registers 'same' twice/],
    ['a screen id', api => { api.registerCockpitScreen(screen('same', '/a')); api.registerCockpitScreen(screen('same', '/b')); }, /duplicate id 'same'/],
    ['a screen route', api => { api.registerCockpitScreen(screen('a', '/same')); api.registerCockpitScreen(screen('b', '/same')); }, /conflicting route 'project:\/same'/],
    ['a navigation destination', api => {
      api.registerCockpitScreen(screen('own'));
      api.registerCockpitNavigation(navigation('a', '/own'));
      api.registerCockpitNavigation(navigation('b', '/own'));
    }, /conflicting destination 'project:\/own'/],
    ['a transcript event', api => {
      for (const id of ['a', 'b']) api.registerCockpitTranscriptEvent({ id, eventTypes: ['own.note'], createTranslator: () => () => null });
    }, /duplicate event 'own.note'/],
  ],
  'batch checks': [
    ['a request kind', api => { api.registerWaitKind(wait('a', ['same'])); api.registerWaitKind(wait('b', ['same'])); }, /request kind 'same' twice/],
    ['an HTTP path', api => { api.registerHttpRoute(route('a', '/api/v1/same')); api.registerHttpRoute(route('b', '/api/v1/same')); }, /path '\/api\/v1\/same' twice/],
    ['a session prefix', api => { api.registerSessionRoute(sessionRoute('a', '/api/v1/same')); api.registerSessionRoute(sessionRoute('b', '/api/v1/same')); }, /prefix '\/api\/v1\/same' twice/],
    ['too many task filters', api => times(17, id => api.registerCockpitTaskFilter(filter(id))), /at most 16 filters/],
    ['too many settings sections', api => times(17, id => api.registerCockpitSettingsSection(section(id))), /Too many cockpit settings entries/],
    ['too many settings fields', api => times(9, id => api.registerCockpitSettingsField(field(id))), /Too many cockpit settings entries/],
  ],
  'place schemas': [
    ['a screen with a missing entry file', api => api.registerCockpitScreen(screen('bad', '/bad', '/missing/entry.mjs')), /expected an absolute regular file/],
    ['a navigation item without a label', api => api.registerCockpitNavigation({ ...navigation('bad', '/bad'), label: '' }), /Cockpit navigation:/],
    ['an async task line', api => api.registerCockpitTaskLine({ id: 'bad', render: (async () => null) as never }), /expected synchronous render function/],
    ['a task tab without a tabs function', api => api.registerCockpitTaskTab({ id: 'bad', order: 1 } as never), /Cockpit task tab:/],
    ['a task action without an actions function', api => api.registerCockpitTaskAction({ id: 'bad', order: 1 } as never), /actions/],
    ['a page action on an unknown page', api => api.registerCockpitPageAction({ ...navigation('bad', '/bad'), page: 'nowhere' } as never), /Cockpit page action:/],
  ],
  'cross-place checks': [
    ['navigation to a page without its screen', api => api.registerCockpitNavigation(navigation('bad', '/missing')), /needs its own project screen/],
    ['navigation to a route without its handler', api => api.registerCockpitNavigation({ ...navigation('bad', '/x'), target: { kind: 'route', path: '/api/v1/missing' } }), /needs its own GET handler/],
    ['a settings section without its component', api => api.registerCockpitSettingsSection(section('bad')), /needs its own matching component/],
    ['a page action without its screen', api => api.registerCockpitPageAction({ id: 'bad', page: '/tasks', label: 'Bad', order: 1, target: { kind: 'page', path: '/missing' } }), /needs its own project screen/],
  ],
};

describe('the kit refuses what runPluginSetup refuses, with the same error', () => {
  for (const [family, cases] of Object.entries(families)) {
    it.each(cases)(`${family}: %s`, async (_name, setup, expected) => {
      const env = await fresh();
      const product = await refusal(env.runPluginSetup(setup, { pluginName: 'fixture' }));
      expect(product).toMatch(expected);
      expect(await refusal(env.createPluginTestHost(setup))).toBe(product);
      expect(await refusal(env.validatePluginSetup(setup, { pluginName: 'fixture' }))).toBe(product);
      expect(env.detachedChecksActive()).toBe(false);
    });
  }

  it('refuses a .tsx screen or component entry outside a source checkout, as the product does', async () => {
    const withScreen: SquawkPlugin = api => api.registerCockpitScreen(screen('source', '/source', sourceEntryPath));
    const withComponent: SquawkPlugin = api => api.registerCockpitComponent({ id: 'source', place: 'settings-section', title: 'Source', entryPath: sourceEntryPath });
    await (await (await fresh()).createPluginTestHost(withScreen)).close();

    publishedHostedAssets();
    try {
      const env = await fresh();
      for (const setup of [withScreen, withComponent]) {
        const product = await refusal(env.runPluginSetup(setup, { pluginName: 'fixture' }));
        expect(product).toMatch(/'source' requires a \.js or \.mjs entry/);
        expect(await refusal(env.createPluginTestHost(setup))).toBe(product);
      }
    } finally {
      vi.doUnmock(HOSTED_ASSETS);
    }
  });

  it('leaves no temp folder behind after a refusal', async () => {
    const env = await fresh();
    const temp = mkdtempSync(join(dir, 'tmp-'));
    vi.stubEnv('TMPDIR', temp);
    try {
      await refusal(env.createPluginTestHost(api => api.registerAgentTool(tool('ci-wait'))));
      expect(readdirSync(temp)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('validatePluginSetup beside live registrations', () => {
  /** Two plugins that differ only in the claim under test. */
  const claims: Array<[string, SquawkPlugin, SquawkPlugin, RegExp]> = [
    ['a keyed entry', api => api.registerAgentTool(tool('taken')), api => api.registerAgentTool(tool('taken')), /conflicting registration for 'taken'/],
    ['an HTTP path', api => api.registerHttpRoute(route('a', '/api/v1/taken')), api => api.registerHttpRoute(route('b', '/api/v1/taken')), /path '\/api\/v1\/taken' is already registered by 'a'/],
    ['a session prefix', api => api.registerSessionRoute(sessionRoute('a', '/api/v1/taken')), api => api.registerSessionRoute(sessionRoute('b', '/api/v1/taken')), /prefix '\/api\/v1\/taken' is already registered by 'a'/],
    ['a request kind', api => api.registerWaitKind(wait('a', ['taken'])), api => api.registerWaitKind(wait('b', ['taken'])), /conflicting request kind 'taken'/],
    ['a capability', api => api.registerCapability({ name: 'taken', evaluate: () => true }), api => api.registerCapability({ name: 'taken', evaluate: () => true }), /Capabilities: conflicting registration for 'taken'/],
    ['a screen route', api => api.registerCockpitScreen(screen('a', '/taken')), api => api.registerCockpitScreen(screen('b', '/taken')), /conflicting route 'project:\/taken'/],
    ['a handler that covers a settings route', api => api.registerHttpRoute(route('a', '/api/v1/p/:projectId/:any')), api => {
      api.registerHttpRoute(route('read', '/api/v1/p/:projectId/own'));
      api.registerHttpRoute(route('write', '/api/v1/p/:projectId/own/save', 'PATCH'));
      api.registerCockpitSettingsSection({
        id: 'own', kind: 'fields', scope: 'project', order: 1, title: 'Own', description: 'Own settings.', icon: 'Bell',
        readRoute: '/api/v1/p/:projectId/own', writeRoute: '/api/v1/p/:projectId/own/save',
        fields: [{ id: 'active', type: 'toggle', label: 'Active', hint: 'Use this option.' }],
      });
    }, /needs exclusive ownership of '\/api\/v1\/p\/:projectId\/own'/],
  ];
  it.each(claims)('accepts the plugin alone, and the product still refuses a second claim on %s', async (_name, first, second, conflict) => {
    const env = await fresh();
    await env.runPluginSetup(first);
    await env.validatePluginSetup(second);
    await (await env.createPluginTestHost(second)).close();
    await expect(env.runPluginSetup(second)).rejects.toThrow(conflict);
  });

  // In a full setup the route or screen behind a destination conflicts first, so this calls the place directly.
  it('skips the claimed navigation destinations of other plugins', async () => {
    const env = await fresh();
    const navigationAndActions = await import('../core/cockpit-places/navigation-and-actions.ts');
    const { withDetachedChecks } = await import('../core/registry.ts');
    const item = (id: string) => ({ ...navigation(id, '/x'), target: { kind: 'route' as const, path: '/api/v1/taken' } });
    const prepare = (id: string) => navigationAndActions.prepareNavigationAndActions([item(id)], [], [], new Set(['/api/v1/taken']), [], []);
    prepare('a')();
    withDetachedChecks(() => prepare('b'));
    expect(() => prepare('b')).toThrow(/conflicting destination 'project:\/api\/v1\/taken'/);
    expect(env.detachedChecksActive()).toBe(false);
  });

  const limits: Array<[string, number, (api: SquawkPluginApi, id: string) => void, RegExp]> = [
    ['task filters', 16, (api, id) => api.registerCockpitTaskFilter(filter(id)), /at most 16 filters per host/],
    ['settings sections', 16, (api, id) => api.registerCockpitSettingsSection(section(id)), /Too many cockpit settings entries/],
    ['settings fields', 8, (api, id) => api.registerCockpitSettingsField(field(id)), /Too many cockpit settings entries/],
  ];
  it.each(limits)('counts only the plugin\'s own %s, and the product still counts every plugin\'s', async (_name, limit, register, refused) => {
    const env = await fresh();
    await env.runPluginSetup(api => {
      api.registerCockpitComponent({ id: 'panel', place: 'settings-section', title: 'Panel', entryPath });
      api.registerCockpitComponent({ id: 'inline', place: 'settings-field', title: 'Inline', entryPath });
      times(limit, id => register(api, id));
    });
    const one: SquawkPlugin = api => {
      api.registerCockpitComponent({ id: 'panel', place: 'settings-section', title: 'Panel', entryPath });
      api.registerCockpitComponent({ id: 'inline', place: 'settings-field', title: 'Inline', entryPath });
      register(api, 'one-more');
    };
    await env.validatePluginSetup(one);
    // Without the component ids, which are taken too, the limit is the first refusal.
    await expect(env.runPluginSetup(api => register(api, 'one-more'))).rejects.toThrow(refused);
  });

  it('commits nothing and returns the staged definitions per slot in call order', async () => {
    const env = await fresh();
    const [first, second] = [tool('b'), tool('a')];
    const own = screen('own');
    const setup: SquawkPlugin = async api => {
      api.registerAgentTool(first);
      await Promise.resolve();
      api.registerAgentTool(second);
      api.registerCockpitScreen(own);
    };
    const staged = await env.validatePluginSetup(setup);
    expect(staged.tools).toEqual([first, second]);
    expect(staged.tools[0]).toBe(first);
    expect(staged.cockpitScreens).toEqual([own]);
    expect(staged.httpRoutes).toEqual([]);
    const other: SquawkPlugin = api => { api.registerAgentTool(tool('a')); api.registerCockpitScreen(screen('own')); };
    await expect(env.runPluginSetup(other)).resolves.toMatchObject({ agentTools: ['a'], cockpitScreens: ['own'] });
  });
});
