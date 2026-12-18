import { afterEach, expect, it, vi } from 'vitest';
import { testHome } from '../../home/test-home.testkit.ts';
import { notifyOption } from './new-task-option.ts';
import { NO_WEBHOOK_ERROR, WEBHOOKS_LOCATION } from './routes.ts';
import * as webhook from './webhook.ts';

afterEach(() => { vi.restoreAllMocks(); });

it('keeps the General location, skips lookup when off and refuses missing or unreadable destinations', async () => {
  expect(WEBHOOKS_LOCATION).toBe('Settings → General → Webhooks');
  expect(NO_WEBHOOK_ERROR).toBe('this project has no task webhook — add a webhook with Task notifications on in Settings → General → Webhooks, or start without notify');
  const project = { id: 'p1', root: '/repo', home: testHome() };
  const lookup = vi.spyOn(webhook, 'registryEntry').mockResolvedValue(undefined);
  expect(await notifyOption.validate!(project, false, {})).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  expect(await notifyOption.describe(project, {})).toBeNull();
  expect(await notifyOption.validate!(project, true, {})).toEqual({ error: NO_WEBHOOK_ERROR });
  lookup.mockRejectedValue(new Error('registry unreadable'));
  expect(await notifyOption.validate!(project, true, {})).toEqual({ error: NO_WEBHOOK_ERROR });
  expect(lookup).toHaveBeenLastCalledWith('p1', project.root, project.home);
  lookup.mockResolvedValue({ ...project, name: 'p1', source: 'local', addedAt: '', lastOpenedAt: '', webhook: { url: 'https://bot.example/hook' } });
  expect(await notifyOption.validate!(project, true, {})).toBeUndefined();
});
