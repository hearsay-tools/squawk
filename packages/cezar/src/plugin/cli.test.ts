import { describe, expect, it, vi } from 'vitest';
import type { PluginLoadReport } from './loader.ts';

const none = { runners: [], agentTools: [], waitKinds: [], stepKinds: [], cliCommands: [], httpRoutes: [], cockpitScreens: [], cockpitComponents: [], cockpitSettingsSections: [], cockpitSettingsFields: [], cockpitNavigation: [], cockpitTaskLines: [], cockpitTaskTabs: [], cockpitTaskFilters: [], cockpitTaskRowLabels: [], cockpitPageActions: [], liveTopics: [], serverHooks: [], capabilities: [], forges: [], removalSlots: 0, runLifecycleListeners: 0, launchParts: [], completionObligations: [], taskSpawnGates: [], activityRequestReaders: [], sessionRoutes: [], familyReconcileParticipants: [], cardKinds: [] };
const report: PluginLoadReport = {
  folders: ['/squawk/dist/runners/', '/cfg/plugins'],
  loaded: [
    { name: 'claude', source: 'bundled', path: '/squawk/dist/runners/claude', contributions: { ...none, runners: ['claude'] } },
    { name: 'github', source: 'bundled', path: '/squawk/dist/features/github', contributions: { ...none, forges: ['github'] } },
    { name: 'reports', source: 'bundled', path: '/squawk/dist/features/reports', contributions: { ...none, httpRoutes: ['reports'], liveTopics: ['reports'], serverHooks: ['reports'], capabilities: ['reports'] } },
    { name: 'webhooks', source: 'bundled', path: '/squawk/dist/features/webhooks', contributions: { ...none, cliCommands: ['webhook'], launchParts: ['webhooks'], httpRoutes: ['agent-webhooks', 'project-webhooks'], serverHooks: ['webhooks'], capabilities: ['webhooks'] } },
    { name: 'greeter', source: 'host', path: '/cfg/plugins/greeter', contributions: { ...none, cliCommands: ['greet'], cockpitNavigation: ['hello'], cockpitTaskLines: ['greeting'], cockpitTaskTabs: ['notes'], cockpitTaskFilters: ['nightly'], cockpitTaskRowLabels: ['badge'], cockpitPageActions: ['greet-action'], runners: ['echo'], cardKinds: ['manual'], removalSlots: 1, launchParts: ['greeting', 'motd'] } },
  ],
  failed: [{ name: 'broken', source: 'host', path: '/cfg/plugins/broken', reason: 'missing-entry', error: 'missing index.mjs or index.js' }],
};

vi.mock('./loader.ts', () => ({ pluginLoadReport: () => report }));

function out() {
  return { log: vi.fn(), error: vi.fn() } as unknown as Console & { log: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
}

describe('hsq plugins', () => {
  it('lists loaded plugins with what they add and skipped plugins with the reason', async () => {
    const { runPluginsCommand } = await import('./cli.ts');
    const console = out();
    expect(await runPluginsCommand([], {}, console)).toBe(0);
    expect(console.log.mock.calls[0]![0]).toBe([
      'Plugin folder: /squawk/dist/runners/',
      'Plugin folder: /cfg/plugins',
      '',
      'Loaded (5):',
      '  claude  bundled  /squawk/dist/runners/claude',
      '    runners: claude',
      '  github  bundled  /squawk/dist/features/github',
      '    forges: github',
      '  reports  bundled  /squawk/dist/features/reports',
      '    HTTP routes: reports',
      '    live topics: reports',
      '    server hooks: reports',
      '    capabilities: reports',
      '  webhooks  bundled  /squawk/dist/features/webhooks',
      '    commands: webhook',
      '    HTTP routes: agent-webhooks, project-webhooks',
      '    server hooks: webhooks',
      '    capabilities: webhooks',
      '    launch parts: webhooks',
      '  greeter  host  /cfg/plugins/greeter',
      '    commands: greet',
      '    cockpit navigation: hello',
      '    cockpit task lines: greeting',
      '    cockpit task tabs: notes',
      '    cockpit task filters: nightly',
      '    cockpit task row labels: badge',
      '    cockpit page actions: greet-action',
      '    runners: echo',
      '    card kinds: manual',
      '    removal slots: 1',
      '    launch parts: greeting, motd',
      '',
      'Skipped (1):',
      '  broken  host  /cfg/plugins/broken',
      '    error: missing index.mjs or index.js',
    ].join('\n'));
  });

  it('prints the report as JSON', async () => {
    const { runPluginsCommand } = await import('./cli.ts');
    const console = out();
    expect(await runPluginsCommand(['--json'], {}, console)).toBe(0);
    const printed = JSON.parse(console.log.mock.calls[0]![0] as string) as PluginLoadReport;
    expect(printed).toEqual(report);
    expect(printed.loaded[1]?.contributions.forges).toEqual(['github']);
  });

  it('says when no folder was read and nothing loaded', async () => {
    const { formatPluginReport } = await import('./cli.ts');
    expect(formatPluginReport({ folders: [], loaded: [], failed: [] })).toBe('No plugin folder was read.\n\nLoaded (0):\n  none\n\nSkipped (0):\n  none');
  });

  it('prints usage for --help and refuses an unknown argument', async () => {
    const { runPluginsCommand } = await import('./cli.ts');
    const help = out();
    expect(await runPluginsCommand(['--help'], {}, help)).toBe(0);
    expect(help.log.mock.calls[0]![0]).toMatch(/^usage: \S+ plugins \[--json\]/);
    const wrong = out();
    expect(await runPluginsCommand(['--yaml'], {}, wrong)).toBe(1);
    expect(wrong.error.mock.calls[0]![0]).toMatch(/^unknown argument: --yaml/);
  });
});
