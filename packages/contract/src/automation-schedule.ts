import { z } from 'zod';
import { isValidTimeZone } from './zoned-time.ts';
import {
  SCHEDULE_TYPES, ONCE_MIN_LATEST_START_MINUTES, ONCE_MAX_LATEST_START_MINUTES,
  ONCE_AT_PATTERN, isRealOnceAt, unknownTimeZoneMessage,
} from './automation-schedule-math.ts';

export * from './automation-schedule-math.ts';

const REPEATING_KEYS = ['hour', 'minute', 'day', 'every'] as const;
const ONCE_KEYS = ['at', 'timeZone', 'latestStartMinutes'] as const;

/** Where a one-time schedule stands, derived by the server so clients never re-derive it. */
export const onceStatusSchema = z.enum(['paused', 'waiting', 'failed', 'missed', 'archived']);
export type OnceStatus = z.infer<typeof onceStatusSchema>;

export const automationScheduleSchema = z.object({
  type: z.enum(SCHEDULE_TYPES),
  /** 0–23; `daily`, `weekdays`, `weekly`. Default 4. */
  hour: z.number().int().min(0).max(23).optional(),
  /** 0–59; `daily`, `weekdays`, `weekly`. Default 0. */
  minute: z.number().int().min(0).max(59).optional(),
  /** ISO weekday, Monday = 1 … Sunday = 7; `weekly`. Default 1. */
  day: z.number().int().min(1).max(7).optional(),
  /** Hours between runs, from 00:00; `hours`. Default 6. */
  every: z.union([
    z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(6), z.literal(8), z.literal(12),
  ]).optional(),
  /** `once`: the local wall time `YYYY-MM-DDTHH:MM` in `timeZone`. */
  at: z.string().regex(ONCE_AT_PATTERN, 'at must be YYYY-MM-DDTHH:MM').optional(),
  /** `once`: the IANA zone `at` is read in. Required there, refused on the repeating shapes. */
  timeZone: z.string().optional(),
  /** `once`: how late after `at` a start may still launch. Absent = no limit. */
  latestStartMinutes: z.number().int().min(ONCE_MIN_LATEST_START_MINUTES).max(ONCE_MAX_LATEST_START_MINUTES).optional(),
}).superRefine((schedule, ctx) => {
  const present = (key: string) => (schedule as Record<string, unknown>)[key] !== undefined;
  const refuse = (key: string, message: string) => ctx.addIssue({ code: 'custom', path: [key], message });
  if (schedule.type !== 'once') {
    for (const key of ONCE_KEYS) if (present(key)) refuse(key, `${key} applies only to a once schedule`);
    return;
  }
  for (const key of REPEATING_KEYS) if (present(key)) refuse(key, `${key} does not apply to a once schedule`);
  if (schedule.at === undefined) refuse('at', 'a once schedule needs at (YYYY-MM-DDTHH:MM)');
  else if (ONCE_AT_PATTERN.test(schedule.at) && !isRealOnceAt(schedule.at)) refuse('at', 'at is not a real date and time');
  if (schedule.timeZone === undefined) refuse('timeZone', 'a once schedule needs a timeZone');
  else if (!isValidTimeZone(schedule.timeZone)) refuse('timeZone', unknownTimeZoneMessage(schedule.timeZone));
});
