import type {
  CockpitTaskActionDefinition,
  CockpitTaskBadgeDefinition,
  ServerProjectHandle,
  SquawkPluginApi,
} from '@hearsay-tools/squawk/plugin';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testHome } from '../../home/test-home.testkit.ts';
import { taskWebhooks } from '../../workspace/webhooks.ts';
import setup from './index.ts';
import { notifyingBadge } from './task-badges.ts';
import * as webhook from './webhook.ts';

afterEach(() => { vi.restoreAllMocks(); });

const projectHandle = () => ({ id: 'p1', root: '/repo', dataDir: '/repo/.ai/squawk', home: testHome() }) as unknown as ServerProjectHandle;
const entry = (extra: Record<string, unknown> = {}) => ({
  id: 'p1', name: 'p1', root: '/repo', source: 'local' as const, addedAt: '', lastOpenedAt: '', ...extra,
});
const run = (notify?: boolean) => ({
  id: 'r1',
  status: RUN_STATUS.running,
  archived: false,
  ...(notify === undefined ? {} : { pluginOptions: { webhooks: notify } }),
});

function registeredPlaces() {
  const actions: CockpitTaskActionDefinition[] = [];
  const badges: CockpitTaskBadgeDefinition[] = [];
  const rowLabels: unknown[] = [];
  const newTaskOptions: unknown[] = [];
  const settingsFields: unknown[] = [];
  const components: unknown[] = [];
  const transcriptEvents: unknown[] = [];
  const api = {
    registerCliCommand: vi.fn(),
    registerLaunchPart: vi.fn(),
    registerHttpRoute: vi.fn(),
    registerServerHook: vi.fn(),
    registerCapability: vi.fn(),
    registerCockpitTranscriptEvent: (def: unknown) => { transcriptEvents.push(def); },
    registerCockpitTaskBadge: (def: CockpitTaskBadgeDefinition) => { badges.push(def); },
    registerCockpitTaskRowLabel: (def: unknown) => { rowLabels.push(def); },
    registerCockpitNewTaskOption: (def: unknown) => { newTaskOptions.push(def); },
    registerCockpitComponent: (def: unknown) => { components.push(def); },
    registerCockpitTaskAction: (def: CockpitTaskActionDefinition) => { actions.push(def); },
    registerCockpitSettingsField: (def: unknown) => { settingsFields.push(def); },
  } as unknown as SquawkPluginApi;
  setup(api);
  return { actions: actions[0]!, badge: badges[0]!, rowLabels, newTaskOptions, settingsFields, components, transcriptEvents };
}

describe('taskWebhooks', () => {
  const hook = (id: string, tasks: boolean) => ({
    id, name: id.toUpperCase(), url: `https://bot.example/${id}`, tasks, agent: !tasks,
  });

  it('keeps the webhooks with task notifications on, in order', () => {
    expect(taskWebhooks(entry({ webhooks: [hook('a', true), hook('b', false), hook('c', true)] })).map(target => target.id))
      .toEqual(['a', 'c']);
  });

  it('reads the single legacy webhook as one task webhook and ignores empty entries', () => {
    expect(taskWebhooks(entry({ webhook: { url: 'https://bot.example/x', token: 'tok' } }))).toEqual([{
      id: 'task-webhook',
      name: 'Task webhook',
      url: 'https://bot.example/x',
      token: 'tok',
      tasks: true,
      agent: false,
    }]);
    expect(taskWebhooks(entry())).toEqual([]);
    expect(taskWebhooks(undefined)).toEqual([]);
  });
});

describe('webhooks cockpit places', () => {
  it('registers all Webhooks cockpit places through setup', () => {
    const places = registeredPlaces();
    expect(places.actions.id).toBe('webhooks');
    expect(places.badge).toBe(notifyingBadge);
    expect(places.rowLabels).toHaveLength(1);
    expect(places.newTaskOptions).toHaveLength(1);
    expect(places.settingsFields).toHaveLength(1);
    expect(places.components).toHaveLength(2);
    expect(places.transcriptEvents).toHaveLength(1);
  });

  it('offers no hand-off action when every project webhook is agent-only', async () => {
    const { actions } = registeredPlaces();
    const project = projectHandle();
    vi.spyOn(webhook, 'registryEntry').mockResolvedValue(entry({
      webhooks: [{ id: 'w2', name: 'Reports', url: 'https://agent.example/reports', tasks: false, agent: true }],
    }));

    expect(await actions.actions(project, run(), {})).toEqual([]);
    expect((await actions.actions(project, run(true), {})).map(item => item.id)).toEqual(['handoff-stop']);
  });

  it('names every task webhook it reaches in order, strips secrets, and omits agent-only webhooks', async () => {
    const { actions, badge } = registeredPlaces();
    const project = projectHandle();
    vi.spyOn(webhook, 'registryEntry').mockResolvedValue(entry({
      webhooks: [
        { id: 'w0', name: 'Reports', url: 'https://agent.example/reports', tasks: false, agent: true },
        { id: 'w1', name: 'Team bot', url: 'https://user:pw@bot.example/hooks/cez?key=secret', tasks: true, agent: false },
        { id: 'w2', name: 'Ops pager', url: 'https://ops.example/page', tasks: true, agent: true },
      ],
    }));

    const handoff = await actions.actions(project, run(), {});
    expect(handoff).toEqual([{
      id: 'handoff',
      order: 10,
      icon: 'send',
      meta: 'Team bot and Ops pager',
      metaTitle: 'Team bot: bot.example/hooks/cez; Ops pager: ops.example/page',
      label: 'Hand off to webhook…',
      action: {
        kind: 'dialog',
        componentId: 'webhooks-handoff',
        dialogSlot: 'handoff-dialog',
        title: 'Hand off to webhook',
        payload: {
          mode: 'handoff',
          names: 'Team bot and Ops pager',
          multiple: true,
          destinations: 'Team bot: bot.example/hooks/cez\nOps pager: ops.example/page',
        },
      },
    }]);
    expect(JSON.stringify(handoff)).not.toContain('Reports');
    expect(JSON.stringify(handoff)).not.toContain('secret');

    const noteActions = await actions.actions(project, run(true), {});
    expect(noteActions.map(item => item.id)).toEqual(['handoff-note', 'handoff-stop']);
    expect(noteActions[0]).toMatchObject({
      meta: 'Team bot and Ops pager',
      metaTitle: 'Team bot: bot.example/hooks/cez; Ops pager: ops.example/page',
      action: { title: 'Send a note to the webhooks', payload: { mode: 'note', multiple: true } },
    });
    expect(JSON.stringify(noteActions)).not.toContain('Reports');
    expect(JSON.stringify(noteActions)).not.toContain('secret');

    const renderedBadge = await badge.describe(project, run(true), {});
    expect(renderedBadge).toEqual({
      icon: 'send',
      tone: 'success',
      label: 'Notifying Team bot and Ops pager',
      title: 'Team bot: bot.example/hooks/cez; Ops pager: ops.example/page',
    });
    expect(JSON.stringify(renderedBadge)).not.toContain('Reports');
    expect(JSON.stringify(renderedBadge)).not.toContain('secret');
  });

  it('supports the single legacy webhook and keeps Stop notifying after removal', async () => {
    const { actions, badge } = registeredPlaces();
    const project = projectHandle();
    const lookup = vi.spyOn(webhook, 'registryEntry').mockResolvedValue(entry({
      webhook: { url: 'https://bot.example/hooks/cez?key=secret' },
    }));

    expect(await badge.describe(project, run(), {})).toBeNull();
    expect(await badge.describe(project, run(true), {})).toEqual({
      icon: 'send',
      tone: 'success',
      label: 'Notifying Task webhook',
      title: 'Task webhook: bot.example/hooks/cez',
    });
    const handoff = await actions.actions(project, run(), {});
    expect(handoff[0]).toMatchObject({ meta: 'Task webhook', metaTitle: 'Task webhook: bot.example/hooks/cez' });
    expect(JSON.stringify(handoff)).not.toContain('secret');

    lookup.mockResolvedValue(entry());
    expect(await badge.describe(project, run(true), {})).toEqual({
      icon: 'send',
      tone: 'success',
      label: 'Notifying',
    });
    expect((await actions.actions(project, run(true), {})).map(item => item.id)).toEqual(['handoff-stop']);
  });
});
