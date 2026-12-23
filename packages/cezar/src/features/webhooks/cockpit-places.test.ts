import { afterEach, expect, it } from 'vitest';
import { RUN_STATUS } from './deliveries.testkit.ts';
import { openWebhookHost, type WebhookHost } from './host.testkit.ts';

/** The menu, badge and row label of a task. */
let kit: WebhookHost;
afterEach(() => kit?.close());

const reports = { id: 'w0', name: 'Reports', url: 'https://agent.example/reports', tasks: false, agent: true };
const team = { id: 'w1', name: 'Team bot', url: 'https://bot.example/hooks/cez?key=secret', token: 'secret-token', tasks: true, agent: false };
const pager = { id: 'w2', name: 'Ops pager', url: 'https://ops.example/page', tasks: true, agent: true };
const legacy = { webhook: { url: 'https://bot.example/hooks/cez?key=secret', token: 'secret-token' } };
const NAMES = 'Team bot and Ops pager';
const DESTINATIONS = 'Team bot: bot.example/hooks/cez; Ops pager: ops.example/page';

async function task(keys: Record<string, unknown>, on: boolean) {
  kit = await openWebhookHost(keys);
  const { id } = await kit.host.seedRun({ status: RUN_STATUS.running });
  kit.write(id, { pluginOptions: { webhooks: on } });
  return id;
}
const actions = async (id: string) => {
  const items = await kit.host.taskActions(id);
  expect(JSON.stringify(items)).not.toMatch(/secret|Reports/);
  return items;
};

it('offers no hand-off when every webhook is for agents only', async () => {
  const id = await task({ webhooks: [reports] }, false);
  expect(await actions(id)).toEqual([]);
  kit.write(id, { pluginOptions: { webhooks: true } });
  expect((await actions(id)).map(({ label }) => label)).toEqual(['Stop notifying']);
});

it('names every task webhook it reaches in order', async () => {
  const id = await task({ webhooks: [reports, team, pager] }, false);
  expect(await actions(id)).toEqual([expect.objectContaining({
    order: 10,
    icon: 'send',
    meta: NAMES,
    metaTitle: DESTINATIONS,
    label: 'Hand off to webhook…',
    action: expect.objectContaining({
      kind: 'dialog',
      dialogSlot: 'handoff-dialog',
      title: 'Hand off to webhook',
      payload: { mode: 'handoff', names: NAMES, multiple: true, destinations: DESTINATIONS.replace('; ', '\n') },
    }),
  })]);
  expect(await kit.host.taskBadges(id)).toEqual([]);
  expect(kit.host.taskRowLabels(id)).toEqual([]);

  kit.write(id, { pluginOptions: { webhooks: true } });
  expect(await actions(id)).toEqual([
    expect.objectContaining({
      label: 'Send a note…', meta: NAMES, metaTitle: DESTINATIONS,
      action: expect.objectContaining({ title: 'Send a note to the webhooks', payload: expect.objectContaining({ mode: 'note', multiple: true }) }),
    }),
    expect.objectContaining({ label: 'Stop notifying' }),
  ]);
  const badges = await kit.host.taskBadges(id);
  expect(badges).toEqual([expect.objectContaining({ icon: 'send', tone: 'success', label: `Notifying ${NAMES}`, title: DESTINATIONS })]);
  expect(JSON.stringify(badges)).not.toMatch(/secret|Reports/);
  expect(kit.host.taskRowLabels(id)).toEqual([expect.objectContaining({ text: 'Notifying the task webhook', icon: 'send', sidebarMark: true, sidebarOnly: true })]);
});

it('supports the single saved key and keeps Stop notifying after the webhook goes', async () => {
  const id = await task(legacy, true);
  expect(await kit.host.taskBadges(id)).toEqual([expect.objectContaining({ label: 'Notifying Task webhook', title: 'Task webhook: bot.example/hooks/cez' })]);
  expect((await actions(id))[0]).toMatchObject({ meta: 'Task webhook', metaTitle: 'Task webhook: bot.example/hooks/cez' });

  await kit.host.setProjectKeys({ webhook: undefined });
  const [badge] = await kit.host.taskBadges(id);
  expect(badge).toMatchObject({ label: 'Notifying' });
  expect(badge).not.toHaveProperty('title');
  const [stop, ...rest] = await actions(id);
  expect(rest).toEqual([]);
  const { action } = stop!;
  if (action.kind !== 'request') throw new Error('Stop notifying is not a request.');
  expect(await kit.host.runTaskAction(id, action)).toBe('ok');
  expect(kit.host.taskOptions(id)).toEqual({ webhooks: false });
  expect(kit.host.runEvents(id).at(-1)).toMatchObject({ text: 'Stopped notifying the webhook' });
  expect(await actions(id)).toEqual([]);
});

it('offers the settings field and the hand-off dialog', async () => {
  kit = await openWebhookHost();
  expect(kit.host.components().map(({ id, place, title }) => ({ id, place, title }))).toEqual([
    { id: 'webhooks', place: 'settings-field', title: 'Webhooks' },
    { id: 'webhooks-handoff', place: 'task-dialog', title: 'Hand off' },
  ]);
  expect(kit.host.capabilities()).toEqual({ webhooks: true });
});
