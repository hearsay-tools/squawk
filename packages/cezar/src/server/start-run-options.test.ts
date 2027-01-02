import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { proveCrossing } from '../core/maintenance-admission.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { startOperatorRun } from './start-run-options.ts';
import { describe, expect, it, vi } from 'vitest';
import { createCockpitPlaces } from '../core/cockpit-places/index.ts';
import { resolveStartWorkflow, startRunInput, agentProfileRefusal } from './start-run-options.ts';

it.each([true, false])('refuses an absent option before any project lookup (%s)', async pager => {
  const project = { id: 'p1', root: '/repo', get home(): never { throw Error('unexpected lookup'); } };
  expect(await createCockpitPlaces({ env: {} }).validateNewTaskOptions(project, { pager })).toEqual({ error: 'Unknown task option: pager', status: 400 });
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

it('excludes a second process through HTTP task preparation before manager admission', async () => {
  const home = testHome();
  const project = { id: 'p', root: home.root, manager: {}, store: {} } as unknown as Parameters<typeof startOperatorRun>[0];
  const deps = { home } as Parameters<typeof startOperatorRun>[2];
  const pending = startOperatorRun(project, { task: 'work', workflow: 'absent-workflow' }, deps);
  proveCrossing(home);
  expect(await pending).toHaveProperty('error');
});

it('rejects malformed operator options before preparing maintenance state', async () => {
  const home = testHome({ HSQ_HOME: join(testHome().root, 'unused') });
  const project = { store: {} } as unknown as Parameters<typeof startOperatorRun>[0];
  const deps = { home } as Parameters<typeof startOperatorRun>[2];
  expect(await startOperatorRun(project, { task: 'work', workspace: 'shared' }, deps)).toMatchObject({ status: 400 });
  expect(existsSync(join(home.state, '.maintenance'))).toBe(false);
  expect(existsSync(join(home.state, '.maintenance-initialized'))).toBe(false);
});
