import { describe, expect, it, vi } from 'vitest';
import { createCockpitPlaces } from '../core/cockpit-places/index.ts';
import { resolveStartWorkflow, startRunInput, agentProfileRefusal } from './start-run-options.ts';

it.each([true, false])('refuses an absent option before any project lookup (%s)', async webhooks => {
  const project = { id: 'p1', root: '/repo', get home(): never { throw Error('unexpected lookup'); } };
  expect(await createCockpitPlaces({ env: {} }).validateNewTaskOptions(project, { webhooks })).toEqual({ error: 'Unknown task option: webhooks', status: 400 });
});

describe('agentProfileRefusal', () => {
  it('resolves no account when the body names none', async () => {
    const resolve = vi.fn(async () => ({ error: 'unreachable' }));
    expect(await agentProfileRefusal(resolve, 'claude', undefined)).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('asks the picked runner for the named account and refuses a dangling id', async () => {
    const resolve = vi.fn(async (provider: string, id?: string) => ({ error: `unknown ${provider} account: ${id}` }));
    expect(await agentProfileRefusal(resolve, 'codex', 'gone')).toEqual({
      error: 'unknown codex account: gone',
      status: 400,
    });
    expect(resolve).toHaveBeenCalledWith('codex', 'gone');
  });

  it('lets a resolved account through', async () => {
    expect(await agentProfileRefusal(async () => ({ profile: {} }), 'claude', 'work')).toBeUndefined();
  });
});


it('separates inline selected paths from the portable workflow', async () => {
  const body = { task: 'work', steps: [{ id: 'task', skill: 'review', prompt: '{{task}}', skillPath: '.agents/skills/review/SKILL.md' }] };
  expect(startRunInput(body).skillPaths).toEqual({ task: '.agents/skills/review/SKILL.md' });
  const result = await resolveStartWorkflow('/unused', body);
  if ('error' in result) throw new Error(result.error);
  expect(result.workflow.steps[0]).not.toHaveProperty('skillPath');
});
