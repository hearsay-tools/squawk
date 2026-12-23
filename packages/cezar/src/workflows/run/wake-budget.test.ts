import '../../built-in-wait-kinds.testkit.ts';
import { describe, expect, it } from 'vitest';
import { makeProcessWait, makeTimerWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { batchWakeSource, budgetSpentNote, chargeWake, restartWakeBudget, turnsAtStart, wakeBudgetSpent, wakeLimitOf, type WakeCounts } from './wake-budget.ts';

const LIMIT = 40;
const spent = (run: WakeCounts, source: 'timer' | 'turn') => wakeBudgetSpent(run, source, run.automaticWakes ?? 0, LIMIT);

describe('the automatic-wake budget (hearsay-tools/squawk#188)', () => {
  it('is one count of 40 for a run with no limit of its own', () => {
    for (const source of ['timer', 'turn'] as const) {
      expect(spent({ automaticWakes: 39 }, source)).toBe(false);
      expect(spent({ automaticWakes: 40 }, source)).toBe(true);
      expect(chargeWake({ automaticWakes: 39 }, source, LIMIT)).toEqual({ outcome: { kind: 'charged', automaticWakes: 40 }, label: '40/40' });
    }
  });

  it.each<{ title: string; run: WakeCounts; timer: boolean; turn: boolean }>([
    { title: 'leaves a timer free when the other turns are used up', run: { wakeLimit: 100, automaticWakes: 40, timerWakes: 3 }, timer: false, turn: true },
    { title: 'stops every source at the timer limit', run: { wakeLimit: 3, automaticWakes: 0, timerWakes: 3 }, timer: true, turn: true },
    { title: 'counts apart also at a limit of 40', run: { wakeLimit: 40, automaticWakes: 40, timerWakes: 0 }, timer: false, turn: true },
    { title: 'never stops timers with no limit', run: { wakeLimit: 'none', automaticWakes: 0, timerWakes: 100_000 }, timer: false, turn: false },
    { title: 'caps the other turns with no timer limit', run: { wakeLimit: 'none', automaticWakes: 40, timerWakes: 7 }, timer: false, turn: true },
  ])('$title', ({ run, timer, turn }) => {
    expect(spent(run, 'timer')).toBe(timer);
    expect(spent(run, 'turn')).toBe(turn);
  });

  it('charges a timer to its own count', () => {
    expect(chargeWake({ wakeLimit: 100, automaticWakes: 12, timerWakes: 4 }, 'timer', LIMIT)).toEqual({ outcome: { kind: 'charged', automaticWakes: 12, timerWakes: 5 }, label: '5/100' });
    expect(chargeWake({ wakeLimit: 'none', timerWakes: 40 }, 'timer', LIMIT)).toEqual({ outcome: { kind: 'charged', automaticWakes: 0, timerWakes: 41 }, label: '41, no limit' });
    expect(chargeWake({ wakeLimit: 100, automaticWakes: 12, timerWakes: 4 }, 'turn', LIMIT)).toEqual({ outcome: { kind: 'charged', automaticWakes: 13 }, label: '13/40' });
  });

  it('restarts the other automatic turns when a timer that counts apart starts a turn', () => {
    expect(turnsAtStart({ wakeLimit: 100, automaticWakes: 40 }, 'timer')).toBe(0);
    expect(turnsAtStart({ wakeLimit: 100, automaticWakes: 12 }, 'turn')).toBe(12);
    expect(turnsAtStart({ automaticWakes: 12 }, 'timer')).toBe(12);
  });

  it('charges a batch that carries a timer as a timer', () => {
    expect(batchWakeSource([makeProcessWait(), makeTimerWait()])).toBe('timer');
    expect(batchWakeSource([makeProcessWait()])).toBe('turn');
  });

  it('restarts every count that was spent', () => {
    expect(restartWakeBudget({ automaticWakes: 0 })).toEqual([]);
    expect(restartWakeBudget({ automaticWakes: 3 })).toEqual([{ kind: 'charged', automaticWakes: 0 }]);
    expect(restartWakeBudget({ wakeLimit: 100, automaticWakes: 0, timerWakes: 3 })).toEqual([{ kind: 'charged', automaticWakes: 0, timerWakes: 0 }]);
  });

  it('names the limit that stopped the run', () => {
    expect(wakeLimitOf({ wakeLimit: 100 }, 'timer', LIMIT)).toBe(100);
    expect(wakeLimitOf({ wakeLimit: 100 }, 'turn', LIMIT)).toBe(40);
    expect(wakeLimitOf({ wakeLimit: 3, timerWakes: 3 }, 'turn', LIMIT)).toBe(3);
    expect(wakeLimitOf({ wakeLimit: 3, timerWakes: 2 }, 'turn', LIMIT, 3)).toBe(3);
    expect(budgetSpentNote({ wakeLimit: 3, timerWakes: 3 }, LIMIT)).toBe('timer wake-up limit reached (3); waiting for you');
    expect(budgetSpentNote({ automaticWakes: 40 }, LIMIT)).toBe('automatic-wake budget spent (40); waiting for you');
  });
});
