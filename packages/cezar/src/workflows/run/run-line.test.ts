import { describe, expect, it } from 'vitest';
import { RunLine } from './run-line.ts';
import { RunMemory } from './run-memory.ts';
import type { RunModuleContext } from './types.ts';

describe('RunLine', () => {
  it('keeps queue identity and only removes a queued entry with its wake marker', () => {
    const line = new RunLine(new RunMemory());
    const queue = line.queue;
    line.enqueueWake('wake', 10);
    line.enqueueWake('wake', 20);
    line.markWake('sessionless', 30);
    expect(line.queue).toEqual(['wake']);
    line.removeWake('sessionless');
    expect(line.queue).toEqual(['wake']);
    line.removeWake('wake', false);
    expect(line.queue).toEqual(['wake']);
    line.markWake('wake', 40);
    line.forget('wake');
    expect(line.queue).toEqual([]);
    expect(line.queue).toBe(queue);
  });

  it.each([true, false])('reorders recovered entries within workspace slots (fresh in snapshot: %s)', inSnapshot => {
    let arrival = 0;
    const makeLine = () => new RunLine(new RunMemory(), {
      semaphore: { nextArrival: () => ++arrival },
    } as unknown as RunModuleContext);
    const first = makeLine();
    const second = makeLine();
    first.enqueueWake('fresh', 1);
    second.enqueueWake('other-project', 1);
    first.enqueueWake('prior-recovery', 1);

    first.reorderRecoveredQueue(inSnapshot ? ['prior-recovery', 'fresh'] : ['prior-recovery']);
    expect(first.queue).toEqual(['prior-recovery', 'fresh']);
    expect(second.queue).toEqual(['other-project']);
    const firstArrivals = (first as unknown as { arrivals: Map<string, number> }).arrivals;
    const secondArrivals = (second as unknown as { arrivals: Map<string, number> }).arrivals;
    const workspaceOrder = [
      ...[...firstArrivals].map(([id, order]) => ({ id, order })),
      ...[...secondArrivals].map(([id, order]) => ({ id, order })),
    ].sort((a, b) => a.order - b.order).map(({ id }) => id);
    expect(workspaceOrder).toEqual(['prior-recovery', 'other-project', 'fresh']);
    expect(arrival).toBe(3);
    first.reorderRecoveredQueue(inSnapshot ? ['prior-recovery', 'fresh'] : ['prior-recovery']);
    expect(arrival).toBe(3);
  });

  it('retains the existing teardown exceptions and clears only the owned transient state', () => {
    const line = new RunLine(new RunMemory());
    line.park('run'); line.markStarting('run'); line.joinPool('run');
    line.enqueueWake('run', 10); line.admitWake('run'); line.markForced('run');
    line.dispose();
    expect(line.waiting.size).toBe(0);
    expect(line.starting.size).toBe(0);
    expect(line.queue).toEqual([]);
    expect(line.inPool('run')).toBe(true);
    expect(line.wakeAt('run')).toBe(10);
    expect(line.isAdmitted('run')).toBe(true);
    expect(line.isForced('run')).toBe(true);
  });
});
