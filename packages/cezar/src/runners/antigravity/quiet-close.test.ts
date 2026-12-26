import { afterEach, expect, it, vi } from 'vitest';
import { AUTO_END_DELAY_MS } from '@hearsay-tools/squawk/plugin/runtime';
import { QuietClose } from './quiet-close.ts';

afterEach(() => { vi.useRealTimers(); });

it.each([['ends the session after a turn', false, 1], ['stays off when the process ended before the turn is reported', true, 0]])('%s', (_name, exited, ends) => {
  vi.useFakeTimers();
  const end = vi.fn();
  const quiet = new QuietClose({ idle: true, windingDown: true, end });
  if (exited) quiet.cancel();
  quiet.observe({ type: 'turn.completed', turnId: 'turn', stopReason: 'error' });
  vi.advanceTimersByTime(AUTO_END_DELAY_MS);
  expect(end).toHaveBeenCalledTimes(ends);
});
