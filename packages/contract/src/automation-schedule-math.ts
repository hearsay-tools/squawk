import { isoWeekday, zonedParts, zonedWallTimeToUtc } from './zoned-time.ts';

/**
 * Bounded schedule shapes and shared occurrence math for server and editor. Repeating cron
 * strings are derived display/input forms, never stored or evaluated. once uses its own timezone
 * and latest-start bound, with no cron form.
 */

export const SCHEDULE_TYPES = ['daily', 'weekdays', 'weekly', 'hours', 'once'] as const;
export type ScheduleType = (typeof SCHEDULE_TYPES)[number];

/** The `every` choices for the `hours` shape — the ones that divide a day evenly. */
export const SCHEDULE_HOURS_OPTIONS = [1, 2, 3, 4, 6, 8, 12] as const;
export type ScheduleEvery = (typeof SCHEDULE_HOURS_OPTIONS)[number];

export const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const WEEKDAY_LONG = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

/** The shortest late-start window: the runner's grace window, so jitter never misses a once. */
export const ONCE_MIN_LATEST_START_MINUTES = 10;
export const ONCE_MAX_LATEST_START_MINUTES = 43_200;
export const ONCE_AT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/** The refusal of a one-time schedule whose time has passed: the server's 400 and the editor's field message. */
export const ONCE_PAST_DUE_MESSAGE = 'the due time has passed; choose a later time or use Run now';

export function unknownTimeZoneMessage(zone: string): string {
  return `unknown time zone "${zone}"; use an IANA name such as Europe/Warsaw`;
}

export type AutomationSchedule = {
  type: ScheduleType;
  hour?: number | undefined;
  minute?: number | undefined;
  day?: number | undefined;
  every?: ScheduleEvery | undefined;
  at?: string | undefined;
  timeZone?: string | undefined;
  latestStartMinutes?: number | undefined;
};

/** The same shape with every default filled — what the math and the labels read. */
export interface NormalizedSchedule {
  type: ScheduleType;
  hour: number;
  minute: number;
  day: number;
  every: ScheduleEvery;
  at?: string;
  timeZone?: string;
  latestStartMinutes?: number;
}

export function normalizeSchedule(schedule: AutomationSchedule): NormalizedSchedule {
  return {
    type: schedule.type,
    hour: schedule.hour ?? 4,
    minute: schedule.minute ?? 0,
    day: schedule.day ?? 1,
    every: schedule.every ?? 6,
    ...(schedule.at !== undefined ? { at: schedule.at } : {}),
    ...(schedule.timeZone !== undefined ? { timeZone: schedule.timeZone } : {}),
    ...(schedule.latestStartMinutes !== undefined ? { latestStartMinutes: schedule.latestStartMinutes } : {}),
  };
}

/** A `once` schedule's instant (UTC ms), read in its own zone; `null` for other shapes or a bad zone. */
export function onceInstant(schedule: AutomationSchedule): number | null {
  if (schedule.type !== 'once' || !schedule.at || !schedule.timeZone) return null;
  const parts = onceWallParts(schedule.at);
  return parts && zonedWallTimeToUtc(parts.year, parts.month, parts.day, parts.hour, parts.minute, schedule.timeZone);
}

/** `at`'s calendar fields, or `null` when it is not `YYYY-MM-DDTHH:MM`. */
export function onceWallParts(at: string): { year: number; month: number; day: number; hour: number; minute: number } | null {
  const match = ONCE_AT_PATTERN.exec(at);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  // A real calendar day and clock time (#1465 review): `2027-02-30` or `25:99` would otherwise
  // roll over into another day. A DST gap is a different case: the day and time exist, the zone skips them.
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59) return null;
  return { year, month, day, hour, minute };
}

/** `at` names a real calendar day and clock time. Shared by the schedule, the CLI and the agent tools. */
export const isRealOnceAt = (at: string): boolean => onceWallParts(at) !== null;

/**
 * The last instant a `once` may still start: `latestStartMinutes` after it, never less than the
 * runner's 10-minute grace window. `null` when there is no limit (or no instant).
 */
export function onceCutoff(schedule: AutomationSchedule): number | null {
  const instant = onceInstant(schedule);
  if (instant === null || schedule.latestStartMinutes === undefined) return null;
  return instant + Math.max(schedule.latestStartMinutes, ONCE_MIN_LATEST_START_MINUTES) * 60_000;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** `HH:MM`. */
export function hm(hour: number, minute = 0): string {
  return `${pad(hour)}:${pad(minute)}`;
}

/** The trigger cell's text: `every day at 04:00`, `weekdays at 07:30`, `every 6 hours`, `Tuesdays at 02:00`,
 *  `once on Thu 29 Oct 2026 at 09:00 (Europe/Warsaw)`. */
export function scheduleLabel(schedule: AutomationSchedule): string {
  const s = normalizeSchedule(schedule);
  switch (s.type) {
    case 'once': return onceLabel(s);
    case 'daily': return `every day at ${hm(s.hour, s.minute)}`;
    case 'weekdays': return `weekdays at ${hm(s.hour, s.minute)}`;
    case 'hours': return s.every === 1 ? 'every hour' : `every ${s.every} hours`;
    case 'weekly': return `${WEEKDAY_LONG[s.day - 1]}s at ${hm(s.hour, s.minute)}`;
  }
}

function onceLabel(s: NormalizedSchedule): string {
  const parts = s.at ? onceWallParts(s.at) : null;
  if (!parts) return 'once';
  const { year, month, day, hour, minute } = parts;
  const weekday = WEEKDAY_NAMES[isoWeekday(year, month, day) - 1];
  const monthName = MONTH_NAMES[month - 1];
  return `once on ${weekday} ${day} ${monthName} ${year} at ${hm(hour, minute)} (${s.timeZone ?? 'UTC'})`;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** The derived five-field cron string (cron's Sunday is 0). A `once` has none: cron has no year. */
export function cronOf(schedule: AutomationSchedule): string {
  const s = normalizeSchedule(schedule);
  switch (s.type) {
    case 'once': throw new Error('a once schedule has no cron form');
    case 'daily': return `${s.minute} ${s.hour} * * *`;
    case 'weekdays': return `${s.minute} ${s.hour} * * 1-5`;
    case 'hours': return `0 */${s.every} * * *`;
    case 'weekly': return `${s.minute} ${s.hour} * * ${s.day % 7}`;
  }
}

/**
 * The inverse of `cronOf` for the four shapes it emits — and ONLY those. Anything else (a
 * minute step, day-of-month, lists, ranges other than `1-5`) answers `null`; the caller names the
 * supported shapes.
 */
export function parseCron(expression: string): AutomationSchedule | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minuteField, hourField, dom, month, dow] = fields as [string, string, string, string, string];
  if (dom !== '*' || month !== '*') return null;
  const hoursEvery = /^\*\/(\d+)$/.exec(hourField);
  if (hoursEvery && minuteField === '0' && dow === '*') {
    const every = Number(hoursEvery[1]);
    return (SCHEDULE_HOURS_OPTIONS as readonly number[]).includes(every)
      ? { type: 'hours', every: every as ScheduleEvery }
      : null;
  }
  if (!/^\d{1,2}$/.test(minuteField) || !/^\d{1,2}$/.test(hourField)) return null;
  const minute = Number(minuteField);
  const hour = Number(hourField);
  if (minute > 59 || hour > 23) return null;
  if (dow === '*') return { type: 'daily', hour, minute };
  if (dow === '1-5') return { type: 'weekdays', hour, minute };
  if (/^[0-7]$/.test(dow)) {
    const cronDay = Number(dow);
    // cron: 0 and 7 are both Sunday; ISO: Sunday is 7.
    const day = cronDay === 0 ? 7 : cronDay;
    return { type: 'weekly', hour, minute, day };
  }
  return null;
}

/** The wall times (hour, minute) a repeating shape fires at on one calendar day, given that day's weekday. */
function wallTimesOn(s: NormalizedSchedule, weekday: number): Array<[number, number]> {
  switch (s.type) {
    case 'once': return [];
    case 'daily': return [[s.hour, s.minute]];
    case 'weekdays': return weekday <= 5 ? [[s.hour, s.minute]] : [];
    case 'weekly': return weekday === s.day ? [[s.hour, s.minute]] : [];
    case 'hours': {
      const out: Array<[number, number]> = [];
      for (let h = 0; h < 24; h += s.every) out.push([h, 0]);
      return out;
    }
  }
}

/**
 * Every instant the schedule fires in `[fromMs, toMs)`, ascending, in the zone. Bounded by
 * `limit` so a caller asking for a year of hourly runs gets the first `limit`, not a stall.
 * Each (day, wall time) yields at most one instant, and no instant is yielded twice, which is
 * what makes a DST fall-back hour fire once and a spring-forward gap fire once.
 *
 * A `once` yields its single instant when it lies in the range, read in its own zone: `timeZone`
 * is ignored for it.
 */
export function occurrencesBetween(
  schedule: AutomationSchedule,
  fromMs: number,
  toMs: number,
  timeZone: string,
  limit = 1_000,
): number[] {
  if (schedule.type === 'once') {
    const at = onceInstant(schedule);
    return at !== null && at >= fromMs && at < toMs && limit > 0 ? [at] : [];
  }
  const s = normalizeSchedule(schedule);
  const start = zonedParts(fromMs, timeZone);
  if (!start || toMs <= fromMs) return [];
  const out: number[] = [];
  // Walk calendar days in the zone, starting one day early so an offset change cannot hide the
  // first day's occurrence, and stopping one day past `toMs`.
  const dayCount = Math.ceil((toMs - fromMs) / 86_400_000) + 2;
  for (let d = -1; d <= dayCount; d += 1) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + d));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    for (const [hour, minute] of wallTimesOn(s, isoWeekday(year, month, day))) {
      const at = zonedWallTimeToUtc(year, month, day, hour, minute, timeZone);
      if (at === null) return out;
      // A wall time inside a spring-forward gap settles onto a neighbouring slot's instant
      // (`hours` 02:00 onto 01:00 or 03:00): the same instant is one occurrence, not two.
      if (at === out.at(-1)) continue;
      if (at >= fromMs && at < toMs) {
        out.push(at);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

/** The first instant strictly after `afterMs`, or `null` for an unknown zone. */
export function nextOccurrence(schedule: AutomationSchedule, afterMs: number, timeZone: string): number | null {
  if (schedule.type === 'once') {
    const at = onceInstant(schedule);
    return at !== null && at > afterMs ? at : null;
  }
  // Every shape recurs within 7 days; 9 covers a weekly at the far end of a DST week.
  const [first] = occurrencesBetween(schedule, afterMs + 1, afterMs + 9 * 86_400_000, timeZone, 1);
  return first ?? null;
}
