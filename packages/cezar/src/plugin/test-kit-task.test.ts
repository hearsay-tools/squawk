import { afterEach, describe, expect, it, vi } from 'vitest';
import { CARD_OPEN_LIMIT } from '@open-mercato/cezar-contract/cards';
import { CARD_BARRIER_OUTCOMES_MAX } from '@open-mercato/cezar-contract/waits';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import {
  prepareCockpitPlaces,
  sealCockpitPlaces,
  type CockpitNewTaskOptionDefinition,
  type CockpitTaskActionDefinition,
  type CockpitTaskBadgeDefinition,
  type CockpitTaskRowLabelDefinition,
  type CockpitTranscriptEventDefinition,
} from '../core/cockpit-places/index.ts';
import { registerLaunchPart, sealLaunchParts, type LaunchPartContext } from '../core/launch-registry.ts';
import { sealRunLifecycleListeners } from '../runs/lifecycle-registry.ts';
import type { RunRecord } from '../runs/store.ts';
import type { SquawkPlugin } from './api.ts';
import { createProjectRoutes, setTaskOption } from './feature.ts';
import { createPluginTestHost, type PluginTestHost } from './test-kit.ts';

/** A plugin's definition for each place the kit evaluates. `name` tells its output from another plugin's. */
const filled = (name: string) => ({
  badge: { id: `${name}-badge`, order: 1, describe: (_project, run) => ({ icon: 'bell', label: `${name} ${run.status}` }) } satisfies CockpitTaskBadgeDefinition,
  label: { id: `${name}-label`, order: 1, prepare: project => run => ({ text: `${name} ${run.status} ${project.id}`, icon: 'bell' }) } satisfies CockpitTaskRowLabelDefinition,
  actions: {
    id: `${name}-actions`, order: 1,
    // oxlint-disable-next-line cez/test-enum-literal -- a cockpit action kind, not a wait kind
    actions: () => [{ id: `${name}-act`, order: 1, label: 'Act', icon: 'bell', action: { kind: 'request', actionId: 'act' } }],
    handlers: { act: async () => undefined },
  } satisfies CockpitTaskActionDefinition,
  option: { id: `${name}-option`, order: 1, group: 'run', describe: () => ({ kind: 'toggle', label: name, defaultValue: false }) } satisfies CockpitNewTaskOptionDefinition,
  events: { id: `${name}-events`, eventTypes: [`${name}.sent`], createTranslator: () => event => ({ icon: 'bell', tone: 'dim', text: `${name} ${String(event.to)}` }) } satisfies CockpitTranscriptEventDefinition,
});
const own = filled('own');

// The process itself runs another plugin, as in a file that also boots Squawk. The kit shows none of it.
const other = filled('other');
prepareCockpitPlaces({
  cockpitTaskBadges: [other.badge], cockpitTaskRowLabels: [other.label], cockpitTaskActions: [other.actions],
  cockpitNewTaskOptions: [other.option], cockpitTranscriptEvents: [other.events],
})();
sealCockpitPlaces();
registerLaunchPart({ id: 'other', contribute: () => ({ prompt: 'other prompt' }) });
sealLaunchParts();
sealRunLifecycleListeners();

const hosts: PluginTestHost[] = [];
async function host(plugin: SquawkPlugin): Promise<PluginTestHost> {
  const kit = await createPluginTestHost(plugin);
  hosts.push(kit);
  await kit.createProject();
  return kit;
}
afterEach(async () => { vi.restoreAllMocks(); for (const kit of hosts.splice(0)) await kit.close(); });

describe('plugin test host task places', () => {
  it("evaluates only the staged plugin's badges, row labels, actions and options", async () => {
    const kit = await createPluginTestHost(api => {
      api.registerCockpitTaskBadge(own.badge);
      api.registerCockpitTaskRowLabel(own.label);
      api.registerCockpitTaskAction(own.actions);
      api.registerCockpitNewTaskOption(own.option);
    });
    hosts.push(kit);
    const project = await kit.createProject();
    const run = await kit.seedRun();
    expect(await kit.taskBadges(run.id)).toEqual([{ id: 'own-badge', order: 1, icon: 'bell', label: 'own queued' }]);
    expect(kit.taskRowLabels(run.id)).toEqual([{ id: 'own-label', icon: 'bell', text: `own queued ${project.id}` }]);
    expect((await kit.taskActions(run.id)).map(item => item.id)).toEqual(['own-act']);
    expect((await kit.newTaskOptions()).map(item => item.id)).toEqual(['own-option']);
    for (const call of [kit.taskBadges('none'), kit.taskActions('none'), kit.launchPrompt('none')]) await expect(call).rejects.toThrow('Unknown task none');
    expect(() => kit.taskRowLabels('none')).toThrow('Unknown task none');
  });

  it('runs a listed task action with its payload and reports a missing and a failed one', async () => {
    const calls: unknown[] = [];
    const kit = await host(api => api.registerCockpitTaskAction({
      id: 'notes', order: 1,
      // oxlint-disable-next-line cez/test-enum-literal -- a cockpit action kind, not a wait kind
      actions: (_project, run) => [{ id: 'add', order: 1, label: 'Add note', icon: 'bell', action: { kind: 'request', actionId: 'add', payload: { status: run.status } } }],
      handlers: {
        add: async (project, run, payload) => { calls.push([project.id, run.id, payload]); },
        break: async () => { throw new Error('broken action'); },
      },
    }));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const run = await kit.seedRun();
    const { action } = (await kit.taskActions(run.id))[0]!;
    if (!('actionId' in action)) throw new Error('expected a request action');
    expect(await kit.runTaskAction(run.id, action)).toBe('ok');
    expect(calls).toEqual([[expect.any(String), run.id, { status: RUN_STATUS.queued }]]);
    expect(await kit.runTaskAction(run.id, { providerId: 'notes', actionId: 'none' })).toBe('missing');
    expect(await kit.runTaskAction(run.id, { providerId: 'other-actions', actionId: 'act' })).toBe('missing');
    expect(await kit.runTaskAction(run.id, { providerId: 'notes', actionId: 'break' })).toBe('failed');
  });
});

describe('plugin test host seeded options', () => {
  const plugin: SquawkPlugin = api => {
    api.registerCockpitNewTaskOption({
      ...own.option,
      validate: (_project, value) => value ? { error: 'no address saved' } : undefined,
    });
  };

  it('saves the options on the created task and refuses one the plugin does not register', async () => {
    const created: unknown[] = [];
    const kit = await host(api => { plugin(api); api.onRunLifecycle({ 'run.created': ({ run }) => { created.push(run.pluginOptions); } }); });
    const run = await kit.seedRun({ options: { 'own-option': true } });
    expect(created).toEqual([{ 'own-option': true }]);
    expect(kit.taskOptions(run.id)).toEqual({ 'own-option': true });
    expect(kit.taskOptions((await kit.seedRun()).id)).toEqual({});
    await expect(kit.seedRun({ options: { 'other-option': true } })).rejects.toThrow('Invalid task option: other-option');
  });

  it.each([
    ['that has no worker', false],
    ['that has a worker', true],
  ])('leaves a task %s unchanged when it refuses a worker of it', async (_case, hasWorker) => {
    const updated: string[] = [];
    const saved = new Map<string, RunRecord>();
    const kit = await host(api => {
      plugin(api);
      api.onRunLifecycle({ 'run.created': ({ run }) => { saved.set(run.id, run); }, 'run.updated': ({ run }) => { updated.push(run.id); saved.set(run.id, run); } });
    });
    const parent = await kit.seedRun();
    if (hasWorker) await kit.seedRun({ workerOf: parent.id });
    const before = structuredClone(saved.get(parent.id));
    updated.length = 0;
    await expect(kit.seedRun({ workerOf: parent.id, options: { 'other-option': true } })).rejects.toThrow('Invalid task option: other-option');
    expect(updated).toEqual([]);
    expect(saved.get(parent.id)).toEqual(before);
    const rows = await (await kit.request('/api/v1/p/default/runs')).json() as Array<{ id: string; delegation?: { receipts?: unknown[] } }>;
    expect(rows).toHaveLength(hasWorker ? 2 : 1);
    expect(rows.find(row => row.id === parent.id)?.delegation?.receipts?.length).toBe(hasWorker ? 1 : undefined);
    await kit.seedRun({ workerOf: parent.id, options: { 'own-option': true } });
  });

  it('answers with the refusal the New task form shows', async () => {
    const kit = await host(plugin);
    expect(await kit.checkNewTaskOptions({ 'own-option': true })).toBe('no address saved');
    expect(await kit.checkNewTaskOptions({ 'own-option': false })).toBeUndefined();
    expect(await kit.checkNewTaskOptions({ 'other-option': false })).toBe('Unknown task option: other-option');
  });
});

describe('plugin test host setTaskOption', () => {
  /** Turns `option` on for the task in the path, as a plugin's own route does. */
  const turnsOn = (option: CockpitNewTaskOptionDefinition): SquawkPlugin => api => {
    api.registerCockpitNewTaskOption(own.option);
    api.registerHttpRoute({
      kind: 'bundle', id: 'turn-on', scope: 'project',
      createRoutes: () => createProjectRoutes().post('/turn-on/:id', c => {
        try {
          return c.json(setTaskOption(c.get('project').store, c.req.param('id'), option, true).ok);
        } catch (error) {
          return c.json((error as Error).message, 409);
        }
      }),
    });
  };
  const turnOn = async (kit: PluginTestHost, runId: string) =>
    (await kit.request(`/api/v1/p/default/turn-on/${runId}`, { method: 'POST' })).json();

  it("changes the staged plugin's option on a task that already exists", async () => {
    const kit = await host(turnsOn(own.option));
    const run = await kit.seedRun({ status: RUN_STATUS.running });
    expect(await turnOn(kit, run.id)).toBe(true);
    expect(kit.taskOptions(run.id)).toEqual({ 'own-option': true });
  });

  it.each([
    ['that this process registered for another plugin', other.option, "Task option 'other-option' is not registered."],
    ['of another plugin with the same id', filled('own').option, "Task option 'own-option' belongs to another plugin."],
  ])('refuses an option %s', async (_case, option, message) => {
    const kit = await host(turnsOn(option));
    const run = await kit.seedRun();
    expect(await turnOn(kit, run.id)).toBe(message);
    expect(kit.taskOptions(run.id)).toEqual({});
  });
});

describe('plugin test host transcript', () => {
  it("appends events, and shows them publicly through the plugin's own translator, also over the history route", async () => {
    const seen: unknown[] = [];
    const kit = await host(api => {
      api.registerCockpitTranscriptEvent(own.events);
      api.onRunLifecycle({ 'run.event': ({ event, synthetic }) => { seen.push([event.type, synthetic]); } });
    });
    const run = await kit.seedRun();
    const saved = kit.appendRunEvent(run.id, { type: 'own.sent', to: 'chat' });
    kit.appendRunEvent(run.id, { type: 'text', text: 'hello' });
    kit.appendRunEvent(run.id, { type: 'other.sent', to: 'mail' }, { synthetic: true });
    expect(saved).toEqual({ type: 'own.sent', to: 'chat', seq: 1, ts: expect.any(String) });
    expect(kit.runEvents(run.id).map(event => event.type)).toEqual(['own.sent', 'text', 'other.sent']);
    expect(seen).toEqual([['own.sent', undefined], ['text', undefined], ['other.sent', true]]);

    // No translator of this plugin claims `other.sent`, so it stays as saved.
    const shown = [{ type: 'cockpit.note', icon: 'bell', tone: 'dim', text: 'own chat', seq: 1 }, { type: 'text', text: 'hello', seq: 2 }, { type: 'other.sent', to: 'mail', seq: 3 }];
    expect(await kit.publicTranscript(run.id)).toMatchObject(shown);
    const history = await (await kit.request(`/api/v1/p/default/runs/${run.id}/history`)).json() as { events: unknown[] };
    expect(history.events).toMatchObject(shown);
    expect(() => kit.runEvents('none')).toThrow('Unknown task none');
  });
});

describe('plugin test host questions', () => {
  const questions = [{ header: 'Scope', question: 'Which module?', options: [{ label: 'Parser' }, { label: 'Runner' }] }];

  it('puts a task under Needs you while a question is open, and out of it after the last answer', async () => {
    const attention: unknown[] = [];
    let saved: Pick<RunRecord, 'cards' | 'waits'> = {};
    const kit = await host(api => api.onRunLifecycle({
      'run.updated': ({ run }) => { saved = { cards: run.cards, waits: run.waits }; },
      'run.attention-changed': ({ current }) => { attention.push([current.taskState, current.asksQuestion]); },
    }));
    const run = await kit.seedRun({ status: RUN_STATUS.running });
    attention.length = 0;
    const first = kit.askQuestion(run.id, { questions, context: 'Two modules fit.' });
    const second = kit.askQuestion(run.id, { questions: [{ header: 'Name', question: 'Which name?' }] });
    expect(attention.at(-1)).toEqual(['needs-you', true]);
    expect(kit.runEvents(run.id)).toMatchObject([
      { type: 'ask.requested', cardId: first.id, questions, context: 'Two modules fit.' },
      { type: 'card.created', cardId: first.id, kind: 'question', title: 'Scope' },
      { type: 'ask.requested', cardId: second.id },
      { type: 'card.created', cardId: second.id },
    ]);
    expect(saved.cards).toMatchObject([{ id: first.id, payload: { questions, askSeq: 1 } }, { id: second.id }]);
    expect(saved.waits).toMatchObject([{ kind: WAIT_KIND.card, phase: WAIT_PHASE.open, cardIds: [first.id, second.id] }]);

    first.answer('Parser');
    expect(attention.at(-1)).toEqual(['needs-you', true]);
    second.answer('Alpha');
    expect(attention.at(-1)).toEqual(['running', false]);
    expect(saved.waits).toMatchObject([{ phase: WAIT_PHASE.resolved, cardIds: [], outcomes: [{ cardId: first.id, outcomeSummary: 'Parser' }, { cardId: second.id }] }]);
    expect(kit.runEvents(run.id)).toContainEqual(expect.objectContaining({ type: 'human-input-delivered', askSeq: 1, answer: 'Parser' }));
    expect(() => first.answer('Runner')).toThrow('is not open');
  });

  it('refuses a question the product refuses, and saves nothing for it', async () => {
    const kit = await host(() => undefined);
    const run = await kit.seedRun();
    expect(() => kit.askQuestion(run.id, { questions: [{ header: 'Far too long a header', question: 'Which?' }] })).toThrow('header');
    expect(() => kit.askQuestion('none', { questions })).toThrow('Unknown task none');
    expect(kit.runEvents(run.id)).toEqual([]);
  });

  /** A task to ask on, and what a refused question must not change. */
  const asking = async () => {
    const kit = await host(() => undefined);
    const { id } = await kit.seedRun();
    return {
      kit,
      ask: (n: number) => kit.askQuestion(id, { questions: [{ header: `Q${n}`, question: `Question ${n}?` }] }),
      state: async () => {
        const { cards, waits } = await (await kit.request(`/api/v1/p/default/runs/${id}`)).json() as Pick<RunRecord, 'cards' | 'waits'>;
        return { id, cards, waits, events: kit.runEvents(id) };
      },
    };
  };

  it('keeps at most the open questions the product allows on one task', async () => {
    const { kit, ask, state } = await asking();
    const open = Array.from({ length: CARD_OPEN_LIMIT }, (_, n) => ask(n));
    const before = await state();
    expect(before.cards).toHaveLength(CARD_OPEN_LIMIT);
    expect(() => ask(CARD_OPEN_LIMIT)).toThrow(`At most ${CARD_OPEN_LIMIT} open`);
    expect(await state()).toEqual(before);
    for (const question of open) question.answer('Yes');
    ask(CARD_OPEN_LIMIT).answer('Yes');
    expect(kit.runEvents(before.id).filter(event => event.type === 'ask.requested')).toHaveLength(CARD_OPEN_LIMIT + 1);
  });

  it('refuses a question when the open wait holds as many questions and answers as the product allows', async () => {
    const { ask, state } = await asking();
    const first = ask(0);
    for (let n = 1; n < CARD_BARRIER_OUTCOMES_MAX; n++) ask(n).answer('Yes');
    const before = await state();
    expect(before.waits).toMatchObject([{ phase: WAIT_PHASE.open, cardIds: [first.id], outcomes: { length: CARD_BARRIER_OUTCOMES_MAX - 1 } }]);
    expect(() => ask(CARD_BARRIER_OUTCOMES_MAX)).toThrow(`At most ${CARD_BARRIER_OUTCOMES_MAX} blocking card outcomes`);
    expect(await state()).toEqual(before);
    first.answer('Yes');
    ask(CARD_BARRIER_OUTCOMES_MAX).answer('Yes');
  });
});

describe('plugin test host project keys', () => {
  it('saves plugin keys that a hook and a route read from the workspace config, and removes one', async () => {
    const kit = await host(() => undefined);
    await kit.setProjectKeys({ notes: { url: 'https://example.com' }, draft: 1 });
    expect(await kit.projectKeys()).toMatchObject({ id: expect.any(String), notes: { url: 'https://example.com' }, draft: 1 });
    await kit.setProjectKeys({ draft: undefined });
    expect(await kit.projectKeys()).not.toHaveProperty('draft');
    expect(await kit.projectKeys()).toHaveProperty('notes');
    await expect(kit.setProjectKeys({ id: 'another' })).rejects.toThrow("owns the project key 'id'");
  });
});

describe('plugin test host launch prompt', () => {
  it('joins the prompts of the staged launch parts in launch order and revokes what they opened', async () => {
    const contexts: LaunchPartContext[] = [];
    let revoked = 0;
    const kit = await host(api => {
      api.registerLaunchPart({ id: 'late', order: 20, contribute: ({ env }) => ({ prompt: `late ${env.NOTES}` }) });
      api.registerLaunchPart({
        id: 'early', order: 10,
        contribute(context) { contexts.push(context); return context.cockpit && { prompt: 'early', env: { NOTES: 'on' }, revoke: () => { revoked += 1; } }; },
      });
    });
    const project = await kit.projectKeys();
    const run = await kit.seedRun();
    expect(await kit.launchPrompt(run.id)).toBe('early\n\n---\n\nlate on');
    expect(revoked).toBe(1);
    expect(contexts[0]).toMatchObject({ runId: run.id, projectId: project.id, repoRoot: project.root, cockpit: { projectId: project.id }, run: { id: run.id } });
    expect(await kit.launchPrompt(run.id, { cockpit: false })).toBe('late undefined');
    expect(contexts[1]!.cockpit).toBeUndefined();
  });

  it("adds nothing for a plugin without launch parts, and nothing of the process's own parts", async () => {
    const kit = await host(() => undefined);
    expect(await kit.launchPrompt((await kit.seedRun()).id)).toBe('');
  });
});
