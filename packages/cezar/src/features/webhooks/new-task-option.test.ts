import { afterEach, expect, it } from 'vitest';
import { openWebhookHost, type WebhookHost } from './host.testkit.ts';
import { destination, notifyOption, summaryOf } from './new-task-option.ts';
import { NO_WEBHOOK_ERROR, WEBHOOKS_LOCATION } from './saved.ts';

let kit: WebhookHost;
afterEach(() => kit?.close());

it('names the settings location, and refuses a project without a destination or with an unreadable config', async () => {
  expect(WEBHOOKS_LOCATION).toBe('Settings → General → Webhooks');
  expect(NO_WEBHOOK_ERROR).toBe('this project has no task webhook — add a webhook with Task notifications on in Settings → General → Webhooks, or start without notify');
  kit = await openWebhookHost();
  const { project } = kit;
  expect(await notifyOption.validate!(project, false, {})).toBeUndefined();
  expect(await notifyOption.describe(project, {})).toBeNull();
  expect(await notifyOption.validate!(project, true, {})).toEqual({ error: NO_WEBHOOK_ERROR });
  expect(await notifyOption.validate!({ ...project, id: 'unknown', root: '/nowhere' }, true, {})).toEqual({ error: NO_WEBHOOK_ERROR });
  await kit.host.setProjectKeys({ webhook: { url: 'https://bot.example/hook' } });
  expect(await notifyOption.validate!(project, true, {})).toBeUndefined();
});

const team = { id: 'w1', name: 'Team bot', url: 'https://bot.example/hooks/cez?key=secret', token: 'secret-token', tasks: true, agent: false };
const reports = { id: 'w2', name: 'Reports', url: 'https://agent.example/reports', tasks: false, agent: true };
const pager = { id: 'w3', name: 'Ops pager', url: 'https://ops.example/page', tasks: true, agent: true };

it.each([
  ['no option for agent webhooks only', { webhooks: [reports] }, undefined],
  ['one task webhook', { webhooks: [team] }, 'Team bot (bot.example/hooks/cez)'],
  ['every task webhook in order', { webhooks: [team, reports, pager] }, 'Team bot and Ops pager (bot.example/hooks/cez, ops.example/page)'],
  ['the single saved key', { webhook: { url: 'https://bot.example/legacy?token=secret' } }, 'Task webhook (bot.example/legacy)'],
])('shows %s, without an address query or a token', async (_name, keys, destinations) => {
  kit = await openWebhookHost(keys);
  const options = await kit.host.newTaskOptions();
  expect(options).toEqual(destinations === undefined ? [] : [expect.objectContaining({
    id: 'webhooks',
    kind: 'toggle',
    defaultValue: false,
    label: 'Notify webhook',
    hint: 'Send status changes',
    slot: 'notify-webhook-toggle',
    hintSlot: 'notify-webhook-subtitle',
    title: `Turn on to send this task's status changes to ${destinations}`,
    titleOn: `Status changes go to ${destinations}`,
  })]);
  expect(JSON.stringify(options)).not.toMatch(/secret|Reports/);
});

it('uses only host and path and never echoes a malformed address', () => {
  expect(destination('https://bot.example/hooks/cez')).toBe('bot.example/hooks/cez');
  expect(destination('https://user:pw@bot.example/hooks/?key=secret')).toBe('bot.example/hooks');
  expect(destination('http://127.0.0.1:9000/')).toBe('127.0.0.1:9000');
  expect(destination('not a url')).toBe('');
  expect([1, 2, 3, 4].map(count => summaryOf(['A', 'B', 'C', 'D'].slice(0, count))))
    .toEqual(['A', 'A and B', 'A, B and C', 'A, B and 2 more']);
});
