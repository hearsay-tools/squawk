import { describe, expect, it, vi } from 'vitest';
import type { AutomationToolService } from './tool-adapter.ts';
import { automationSessionHandlers } from './tool-session.ts';

const signal = new AbortController().signal;
const schedule = { name: 'Check', prompt: 'Check it', delay: '7d' };

function handlers(executionPolicy?: { provider: string }) {
  const tools = { automation: vi.fn(async () => 'automation'), scheduleTask: vi.fn(async () => 'schedule'), scheduledTasks: vi.fn(async () => 'schedules') };
  const session = automationSessionHandlers({
    awaitToolService: async <T>() => tools as unknown as T,
    run: { read: () => ({ executionPolicy }) as never },
  });
  return { tools: tools as unknown as AutomationToolService, session };
}

describe('the automation tools of a task under an execution policy', () => {
  it('refuse every action that starts work outside the policy', async () => {
    const { tools, session } = handlers({ provider: 'box' });
    const answers = [
      await session.automation!({ action: 'create' } as never, signal),
      await session.automation!({ action: 'enable', id: 'a', explicit: true }, signal),
      await session.scheduleTask!(schedule as never, signal),
      await session.scheduledTasks!({ action: 'update', id: 'a' } as never, signal),
      await session.scheduledTasks!({ action: 'enable', id: 'a' } as never, signal),
    ];
    for (const answer of answers) expect(answer).toMatchObject({ ok: false, code: 'conflict', message: expect.stringContaining('execution policy') });
    for (const tool of [tools.automation, tools.scheduleTask, tools.scheduledTasks]) expect(tool).not.toHaveBeenCalled();
  });

  it('still read and stop', async () => {
    const { session } = handlers({ provider: 'box' });
    expect(await session.automation!({ action: 'show', id: 'a' }, signal)).toBe('automation');
    expect(await session.scheduledTasks!({ action: 'list' } as never, signal)).toBe('schedules');
    expect(await session.scheduledTasks!({ action: 'pause', id: 'a' } as never, signal)).toBe('schedules');
  });

  it('work as before for a task without a policy', async () => {
    const { session } = handlers();
    expect(await session.automation!({ action: 'create' } as never, signal)).toBe('automation');
    expect(await session.scheduleTask!(schedule as never, signal)).toBe('schedule');
  });
});
