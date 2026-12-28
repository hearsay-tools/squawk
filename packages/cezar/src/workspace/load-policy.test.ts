import { expect, it } from 'vitest';
import { testHome } from '../home/test-home.testkit.ts';
import { hostFeed, sample } from './admission.testkit.ts';
import { WorkspaceSemaphore } from './semaphore.ts';

function setup(cpu: number, memory: number) {
  const host = hostFeed(sample(cpu, memory));
  const sem = new WorkspaceSemaphore({ home: testHome(), host, initial: { loadAware: true } });
  sem.register({ busySlots: () => 0, oldestQueuedAt: () => null, pump() {} });
  return { host, sem };
}

it('keeps the queue held through a two-second gap between CPU-heavy batches', () => {
  const { host, sem } = setup(.95, .4);
  for (let i = 0; i < 14; i++) host.publish(sample(.95, .4));
  host.publish(sample(.1, .4));
  expect(sem.resourceStatus()).toMatchObject({ state: 'held', cpuPct: 10 });
  host.publish(sample(.95, .4));
  expect(sem.admission().reason).toBe('host-cpu');
});

it('ignores a single spike but holds on fresh critical memory even without CPU', () => {
  const { host, sem } = setup(.2, .4);
  host.publish(sample(1, .94));
  expect(sem.admission().reason).toBeUndefined();
  host.publish({ ...sample(0, .95), availability: 'partial', cpu: { kind: 'unavailable', reason: 'warming up' } });
  expect(sem.admission().reason).toBe('host-memory');
  expect(sem.resourceStatus()).toEqual({ state: 'memory-only', reason: 'host-memory', memoryPct: 95, freshForMs: 6000 });
  expect(sem.loadQueueStatus()).toEqual({ reason: 'host-memory', freshForMs: 6000 });
});

it('requires ten continuous seconds after the last high CPU sample leaves the window', () => {
  const { host, sem } = setup(.95, .4);
  host.repeat(sample(.65, .7), 14);
  expect(sem.admission().reason).toBe('host-cpu');
  host.repeat(sample(.65, .7), 5);
  expect(sem.admission().reason).toBe('host-cpu');
  host.publish(sample(.65, .7));
  expect(sem.admission().reason).toBeUndefined();
});

it('uses a shorter memory window and restarts recovery if an average rises again', () => {
  const { host, sem } = setup(.1, .9);
  host.repeat(sample(.1, .7), 9);
  host.publish(sample(.1, .8));
  host.repeat(sample(.1, .7), 9);
  expect(sem.admission().reason).toBe('host-memory');
  host.publish(sample(.1, .7));
  expect(sem.admission().reason).toBeUndefined();
  host.publish(sample(.1, .95));
  expect(sem.admission().reason).toBe('host-memory');
});

it('does not count reads or refreshes as samples and resets history after a stale gap', async () => {
  const host = hostFeed(sample(.2, .2));
  const sem = new WorkspaceSemaphore({ home: testHome(), host, initial: { loadAware: true },
    load: async () => ({ maxParallel: 2, memoryLimitMb: null, loadAware: true }) });
  sem.register({ busySlots: () => 0, oldestQueuedAt: () => null, pump() {} });
  host.publish(sample(1, .2));
  for (let i = 0; i < 10; i++) {
    await sem.refresh();
    expect(sem.admission().reason).toBeUndefined();
    expect(sem.resourceStatus().state).toBe('normal');
  }
  host.publish(sample(1, .2), 6000);
  expect(sem.admission().reason).toBe('host-cpu');
});

it('restarts recovery only when a resume threshold changes', async () => {
  const host = hostFeed(sample(1, .4));
  let low = .65;
  const sem = new WorkspaceSemaphore({ home: testHome(), host, initial: { loadAware: true },
    load: async () => ({ maxParallel: 2, memoryLimitMb: null, loadAware: true, cpuWatermarks: { high: .85, low } }) });
  sem.register({ busySlots: () => 0, oldestQueuedAt: () => null, pump() {} });
  host.repeat(sample(0, .4), 4);
  low = .2;
  await sem.refresh();
  host.repeat(sample(0, .4), 4);
  expect(sem.admission().reason).toBe('host-cpu');
  await sem.refresh();
  host.repeat(sample(0, .4), 2);
  expect(sem.admission().reason).toBeUndefined();
});
