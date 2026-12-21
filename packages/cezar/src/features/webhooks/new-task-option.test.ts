import { afterEach, expect, it, vi } from 'vitest';
import { testHome } from '../../home/test-home.testkit.ts';
import { notifyOption } from './new-task-option.ts';
import { NO_WEBHOOK_ERROR, WEBHOOKS_LOCATION } from './routes.ts';
import * as webhook from './webhook.ts';

afterEach(() => { vi.restoreAllMocks(); });

const project = () => ({ id: 'p1', root: '/repo', home: testHome() });
const entry = (extra: Record<string, unknown> = {}) => ({
  id: 'p1', name: 'p1', root: '/repo', source: 'local' as const, addedAt: '', lastOpenedAt: '', ...extra,
});

it('keeps the General location, skips lookup when off and refuses missing or unreadable destinations', async () => {
  expect(WEBHOOKS_LOCATION).toBe('Settings → General → Webhooks');
  expect(NO_WEBHOOK_ERROR).toBe('this project has no task webhook — add a webhook with Task notifications on in Settings → General → Webhooks, or start without notify');
  const current = project();
  const lookup = vi.spyOn(webhook, 'registryEntry').mockResolvedValue(undefined);
  expect(await notifyOption.validate!(current, false, {})).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  expect(await notifyOption.describe(current, {})).toBeNull();
  expect(await notifyOption.validate!(current, true, {})).toEqual({ error: NO_WEBHOOK_ERROR });
  lookup.mockRejectedValue(new Error('registry unreadable'));
  expect(await notifyOption.validate!(current, true, {})).toEqual({ error: NO_WEBHOOK_ERROR });
  expect(lookup).toHaveBeenLastCalledWith('p1', current.root, current.home);
  lookup.mockResolvedValue(entry({ webhook: { url: 'https://bot.example/hook' } }));
  expect(await notifyOption.validate!(current, true, {})).toBeUndefined();
});

it('describes the Notify option for task webhooks, strips credentials and query strings, and ignores agent-only webhooks', async () => {
  const current = project();
  const lookup = vi.spyOn(webhook, 'registryEntry');

  lookup.mockResolvedValueOnce(entry({
    webhooks: [{ id: 'a1', name: 'Reports', url: 'https://agent.example/hook', tasks: false, agent: true }],
  }));
  expect(await notifyOption.describe(current, {})).toBeNull();

  lookup.mockResolvedValueOnce(entry({
    webhooks: [{ id: 'w1', name: 'Team bot', url: 'https://user:pw@bot.example/hooks/cez?key=secret', tasks: true, agent: false }],
  }));
  const single = await notifyOption.describe(current, {});
  expect(single).toEqual({
    kind: 'toggle',
    defaultValue: false,
    label: 'Notify webhook',
    hint: 'Send status changes',
    slot: 'notify-webhook-toggle',
    hintSlot: 'notify-webhook-subtitle',
    title: "Turn on to send this task's status changes to Team bot (bot.example/hooks/cez)",
    titleOn: 'Status changes go to Team bot (bot.example/hooks/cez)',
  });
  expect(JSON.stringify(single)).not.toContain('secret');
  expect(JSON.stringify(single)).not.toContain('user:pw');

  lookup.mockResolvedValueOnce(entry({
    webhooks: [
      { id: 'w1', name: 'Team bot', url: 'https://bot.example/hooks/cez?key=secret', tasks: true, agent: false },
      { id: 'w2', name: 'Reports', url: 'https://agent.example/reports', tasks: false, agent: true },
      { id: 'w3', name: 'Ops pager', url: 'https://ops.example/page', tasks: true, agent: true },
    ],
  }));
  const multiple = await notifyOption.describe(current, {});
  expect(multiple?.title).toBe("Turn on to send this task's status changes to Team bot and Ops pager (bot.example/hooks/cez, ops.example/page)");
  expect(multiple?.titleOn).toBe('Status changes go to Team bot and Ops pager (bot.example/hooks/cez, ops.example/page)');
  expect(JSON.stringify(multiple)).not.toContain('Reports');
  expect(JSON.stringify(multiple)).not.toContain('secret');

  lookup.mockResolvedValueOnce(entry({ webhook: { url: 'https://bot.example/legacy?token=secret' } }));
  const legacy = await notifyOption.describe(current, {});
  expect(legacy?.title).toBe("Turn on to send this task's status changes to Task webhook (bot.example/legacy)");
  expect(legacy?.titleOn).toBe('Status changes go to Task webhook (bot.example/legacy)');
  expect(JSON.stringify(legacy)).not.toContain('secret');

  expect(notifyOption.onRunStart!(true)).toEqual({ notify: true });
  expect(notifyOption.onRunStart!(false)).toEqual({});
});
