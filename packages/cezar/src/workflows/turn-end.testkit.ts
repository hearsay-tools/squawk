import { expect } from 'vitest';
import { advertisedWaitKinds } from './turn-end.ts';

/** Check the advertised kinds against the registered `squawk_wait` kinds, including missing kinds. */
export function expectNoWaitNudgeKinds(text: string): void {
  const advertised = /squawk_wait \(([^)]+)\)/.exec(text);
  expect(advertised, 'the nudge must list squawk_wait kinds').not.toBeNull();
  const kinds = advertised![1]!.split(/,\s*|\s+or\s+/);
  expect(kinds.sort(), 'the nudge must advertise exactly the accepted wait kinds').toEqual(advertisedWaitKinds().sort());
}
