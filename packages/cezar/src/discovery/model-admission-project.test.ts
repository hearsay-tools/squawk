import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { expect, it, vi } from 'vitest';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { missingModelChoices } from './choices.ts';

sealTestRunners(claudeRunner, codexRunner);

it('checks the catalogs of the project the task runs in', async () => {
  const get = vi.fn(async (runner: string) => ({ runner, models: [{ id: `${runner}-only`, label: 'Only', description: '' }], source: 'live' as const, stale: false }));
  const source = { models: { get }, providers: async () => ({ providers: [] }) };
  expect(await missingModelChoices(source, 'claude', 'codex-only', { cwd: '/projects/a' })).toMatchObject({ otherRunners: ['codex'] });
  expect(get.mock.calls).toEqual([['claude', { cwd: '/projects/a' }], ['codex', { cwd: '/projects/a' }]]);
});
