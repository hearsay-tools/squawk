import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { expect, it } from 'vitest';
import { destination, summaryOf } from './new-task-option.ts';
import { notifyMark } from './task-badges.ts';

it('uses only host and path and never echoes a malformed address', () => {
  expect(destination('https://bot.example/hooks/cez')).toBe('bot.example/hooks/cez');
  expect(destination('https://user:pw@bot.example/hooks/?key=secret')).toBe('bot.example/hooks');
  expect(destination('http://127.0.0.1:9000/')).toBe('127.0.0.1:9000');
  expect(destination('not a url')).toBe('');
  expect([1, 2, 3, 4].map(count => summaryOf(['A', 'B', 'C', 'D'].slice(0, count))))
    .toEqual(['A', 'A and B', 'A, B and C', 'A, B and 2 more']);
});

it('marks only opted-in runs without adding a searchable label', () => {
  const resolve = notifyMark.prepare({ id: 'p', root: '/', dataDir: '/' }, {})!;
  const run = { id: 'r', status: RUN_STATUS.done, archived: true };
  expect(resolve(run)).toBeNull();
  expect(resolve({ ...run, pluginOptions: { webhooks: true } })).toEqual({ text: 'Notifying the task webhook', icon: 'send', sidebarMark: true, sidebarOnly: true });
  expect(resolve({ ...run, pluginOptions: { webhooks: false } })).toBeNull();
});
