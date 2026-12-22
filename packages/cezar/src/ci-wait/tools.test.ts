import '../features/pull-requests/boot.testkit.ts';
import '../features/preview/agent-tools.testkit.ts';
import './tools.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { describe, expect, it, vi } from 'vitest';
import { WAIT_KIND } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { scheduleTaskRequestSchema, scheduledTaskSchema, type ScheduleTaskAnswer } from '@open-mercato/cezar-contract/scheduled-tasks';
import { squawkDoneRequestSchema, squawkWaitRequestSchema, type SquawkDoneAnswer, type SquawkWaitAnswer } from '@open-mercato/cezar-contract/wait-tools';
import type { SquawkReportAnswer } from '@open-mercato/cezar-contract/task-report';
import { callSquawkDone, callSquawkReport, callSquawkWait } from './client.ts';
import { callScheduleTask } from '../features/automations/tool-client.ts';
import { squawkToolDefinitions } from './tool-catalog.ts';
import { squawkToolNames } from './tool-names.ts';
import { invokeDoneTool, invokeReportTool, invokeWaitTool } from './tools.ts';
import { invokeScheduleTaskTool } from '../features/automations/tools.ts';

vi.mock('./client.ts', () => ({
  callSquawkAsk: vi.fn(), callSquawkCancelWait: vi.fn(), callSquawkDone: vi.fn(), callSquawkReport: vi.fn(), callSquawkWait: vi.fn(),
}));

vi.mock('../features/automations/tool-client.ts', () => ({ callScheduleTask: vi.fn(), callScheduledTasks: vi.fn(), callAutomation: vi.fn() }));

/** What the agent reads: Squawk's answer as JSON on the first line, then the hint it acts on. */
function shown(result: { content: Array<{ type: string; text: string }>; isError?: boolean; details: unknown }) {
  const text = result.content[0]!.text;
  const newline = text.indexOf('\n');
  return { parts: result.content.length, type: result.content[0]!.type, answer: JSON.parse(text.slice(0, newline)) as unknown,
    hint: text.slice(newline + 1), isError: result.isError, details: result.details };
}

describe('Squawk tool answers', () => {
  // Requests the tool server accepts.
  const done = squawkDoneRequestSchema.parse({ summary: 'Tests pass.' });
  const wait = squawkWaitRequestSchema.parse({ kind: WAIT_KIND.timer, seconds: 600, note: 'deploy' });
  const schedule = scheduleTaskRequestSchema.parse({ name: 'Check the rollout', prompt: 'Check it', delay: '7d' });
  const accepted = { ok: true as const, finishes: 'at_turn_end' as const, open_waits: [] };
  it.each<[string, SquawkDoneAnswer, string]>([
    ['a refused finish', { ok: false, code: 'workers_outstanding', message: 'One worker still runs.' }, 'Not finished. Do what the message says'],
    ['an accepted step', { ...accepted, completes: 'step', next_step: 'review' }, `Squawk completes this step at its end and starts "review".`],
    ['an accepted task', { ...accepted, completes: 'task' }, `Squawk finishes the task at its end.`],
    ['an accepted task with no report', { ...accepted, completes: 'task', reminder: 'Call squawk_report.' }, 'Accepted. Call squawk_report first, then end your turn'],
  ])('squawk_done answers %s with the hint for it', async (_name, answer, hint) => {
    vi.mocked(callSquawkDone).mockResolvedValue(answer);
    expect(shown(await invokeDoneTool(done))).toEqual({ parts: 1, type: 'text', answer, hint: expect.stringContaining(hint), isError: !answer.ok, details: answer });
  });

  it.each<[string, SquawkReportAnswer, string]>([
    ['a stored report', { ok: true, updatedAt: new Date(0).toISOString() }, 'Report stored.'],
    ['a repeat', { ok: true, unchanged: true }, 'already says this'],
    ['an invalid report', { ok: false, code: 'invalid_report', issues: [{ path: 'headline', message: 'Too long' }] }, 'Fix each issue'],
    ['a failed write', { ok: false, code: 'unavailable' }, 'Retry once with the same fields'],
  ])('squawk_report answers %s with a hint that does not end the turn', async (_name, answer, hint) => {
    vi.mocked(callSquawkReport).mockResolvedValue(answer);
    const result = shown(await invokeReportTool({ headline: 'h' }));
    expect(result).toEqual({ parts: 1, type: 'text', answer, hint: expect.stringContaining(hint), isError: !answer.ok, details: answer });
    expect(result.hint).not.toMatch(/end your turn/i);
  });

  it.each<[string, SquawkWaitAnswer, string]>([
    ['a new registration', { ok: true, wait_id: '4a6b6bf4-798c-4dc7-aede-e583428f667a', kind: WAIT_KIND.timer, deadline: '2026-11-05T14:00:00.000Z',
      open_waits: [], effect: 'applied', wait_phase: 'open' }, 'Registered. End your turn to wait'],
    ['a known refusal', { ok: false, effect: 'refused', code: 'capacity', message: 'full' }, 'Not registered by this call'],
  ])('squawk_wait answers %s with the hint for it', async (_name, answer, hint) => {
    vi.mocked(callSquawkWait).mockResolvedValue(answer);
    expect(shown(await invokeWaitTool(wait))).toEqual({ parts: 1, type: 'text', answer, hint: expect.stringContaining(hint), isError: !answer.ok, details: answer });
  });

  const task = { id: 'a1', name: 'Check the rollout', status: scheduledTaskSchema.shape.status.enum.waiting, due_at: '2026-10-29T08:00Z', autonomous: true };
  it.each<[string, ScheduleTaskAnswer, string]>([
    ['a scheduled task', { ok: true, task, note: 'n' }, 'due_at is UTC'],
    ['automations switched off', { ok: false, code: 'automations_off', message: 'off' }, 'Not scheduled. Tell the user'],
    ['an unreachable scheduler', { ok: false, code: 'unavailable', message: 'closed' }, 'Not scheduled. Tell the user'],
    ['an invalid call', { ok: false, code: 'invalid_request', message: 'delay: required' }, 'Not changed. Fix the call'],
  ])('squawk_schedule_task answers %s with the hint for it', async (_name, answer, hint) => {
    vi.mocked(callScheduleTask).mockResolvedValue(answer);
    expect(shown(await invokeScheduleTaskTool(schedule))).toEqual({ parts: 1, type: 'text', answer, hint: expect.stringContaining(hint), isError: !answer.ok, details: answer });
  });
});

describe('squawkToolNames', () => {
  it.each([
    {},
    { HSQ_PREVIEW: '1' },
    { HSQ_AUTOMATIONS: '0' },
    { HSQ_PREVIEW: '1', HSQ_AUTOMATIONS: '0' },
  ])('lists the names of the advertised definitions in order for %j', env => {
    expect(squawkToolNames(env)).toEqual(squawkToolDefinitions(env).map(tool => tool.name));
  });
});
