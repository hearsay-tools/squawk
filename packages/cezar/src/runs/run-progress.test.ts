import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PROGRESS_INTERVAL_MS, RunProgress } from './run-progress.ts';

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const iso = (offset: number) => new Date(NOW + offset).toISOString();

let progress: RunProgress;
let seen: Array<[string, string]>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  progress = new RunProgress();
  seen = [];
  progress.subscribe((runId, at) => seen.push([runId, at]));
});
afterEach(() => { vi.useRealTimers(); });

it('sends the first signal at once, drops the rest of the interval and never sends one late', () => {
  progress.note('a');
  expect(seen).toEqual([['a', iso(0)]]);
  for (let ms = 100; ms < PROGRESS_INTERVAL_MS; ms += 100) { vi.advanceTimersByTime(100); progress.note('a'); }
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(PROGRESS_INTERVAL_MS);
  expect(seen).toHaveLength(1);
  progress.note('a');
  expect(seen).toEqual([['a', iso(0)], ['a', iso(2 * PROGRESS_INTERVAL_MS - 100)]]);
});

it('sends again exactly at the interval, and limits each run apart', () => {
  progress.note('a');
  vi.advanceTimersByTime(1_000);
  progress.note('b');
  vi.advanceTimersByTime(PROGRESS_INTERVAL_MS - 1_000);
  progress.note('b');
  progress.note('a');
  expect(seen).toEqual([['a', iso(0)], ['b', iso(1_000)], ['a', iso(PROGRESS_INTERVAL_MS)]]);
});

it.each([['back', -3_600_000], ['forward', 3_600_000]])('keeps the limit when the wall clock moves %s', (_way, step) => {
  progress.note('a');
  vi.setSystemTime(NOW + step);
  for (let i = 0; i < 100; i++) progress.note('a');
  expect(seen).toHaveLength(1);
  vi.advanceTimersByTime(PROGRESS_INTERVAL_MS);
  progress.note('a');
  expect(seen.map(([, at]) => at)).toEqual([iso(0), iso(step + PROGRESS_INTERVAL_MS)]);
});

it('forgets a run once its interval is over', () => {
  for (let i = 0; i < 50; i++) progress.note(`run-${i}`);
  vi.advanceTimersByTime(PROGRESS_INTERVAL_MS);
  progress.note('last');
  expect((progress as unknown as { sent: Map<string, number> }).sent.size).toBe(1);
});

it('sends nothing to a listener that left', () => {
  const left = vi.fn();
  progress.subscribe(left)();
  progress.note('a');
  expect(left).not.toHaveBeenCalled();
  expect(seen).toHaveLength(1);
});
