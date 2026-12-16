import { expect, expectTypeOf, it, vi, afterEach } from 'vitest';
import { AUTOMATION_EVENTS, AUTOMATION_LOG_RESULTS, writableAutomationTask } from './automation-constants.ts';
import { type AutomationSchedule, nextOccurrence, onceInstant } from './automation-schedule-math.ts';
import { storedAutomationTaskSchema } from './automation-storage.ts';
import { automationScheduleSchema } from './automation-schedule.ts';
import { automationEventSchema, automationLogResultSchema } from './automations.ts';
import { findReportById, REPORTS_QUERY_MAX } from './reports-constants.ts';
import { reportsQuerySchema } from './reports.ts';

afterEach(() => { vi.useRealTimers() })

it('keeps browser choices, schedule shape and search bounds in sync with server validation', () => {
  expect(automationEventSchema.options).toEqual(AUTOMATION_EVENTS);
  expect(automationLogResultSchema.options).toEqual(AUTOMATION_LOG_RESULTS);
  expectTypeOf<AutomationSchedule>().toEqualTypeOf<typeof automationScheduleSchema._output>();
  vi.useFakeTimers({ now: 0 })
  const once = { type: 'once', at: '2026-03-08T12:00', timeZone: 'America/New_York' } as const;
  expect(onceInstant(once)).toBe(1_772_985_600_000);
  expect(nextOccurrence(once, 0, 'UTC')).toBe(onceInstant(once));
  const q = 'x'.repeat(REPORTS_QUERY_MAX);
  expect(reportsQuerySchema.safeParse({ q }).success).toBe(true);
  expect(reportsQuerySchema.safeParse({ q: `${q}x` }).success).toBe(false);
  const row = { id: 'latest', versionIds: ['older'] };
  expect(findReportById([row], 'older')).toBe(row);
});

it('keeps only writable task fields in browser edits of stored automations', () => {
  const { variants, ...writable } = storedAutomationTaskSchema.shape;
  expect(writableAutomationTask({ ...writable, variants, generateFollowups: true, unknown: true })).toEqual(writable);
});
