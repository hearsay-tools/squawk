import { afterEach, expect, it, vi } from 'vitest';
import { createHostResourceSampler, type Observation } from '../core/host-resources.ts';
import { createCapacityReader } from './workspace-capacity.ts';

const observation: Observation = {
  cpu: { kind: 'available', utilization: 0, capacityCores: 1, source: { kind: 'cgroup-v2', scope: '/secret', identity: 'private' } },
  memory: { kind: 'unavailable', reason: 'sensitive' },
};

afterEach(() => { vi.useRealTimers(); });

it('shares a renewable lease, returns only percentages and starts cold after expiry', async () => {
  vi.useFakeTimers();
  const sampler = createHostResourceSampler({ sourceFactory: () => ({ observe: async () => observation }) });
  const read = createCapacityReader(sampler);
  expect(sampler.listenerCount()).toBe(0);
  const cold = { cpu: 'measuring', memory: 'measuring', ageMs: null };
  expect(read()).toEqual(cold);
  await vi.advanceTimersByTimeAsync(8000);
  expect(read()).toEqual({ cpu: { percent: 0, scope: 'cgroup-v2' }, memory: 'unavailable', ageMs: 0 });
  await vi.advanceTimersByTimeAsync(9999);
  expect(sampler.listenerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(sampler.listenerCount()).toBe(0);
  expect(read()).toEqual(cold);
  await vi.advanceTimersByTimeAsync(10000);
});

it('never returns invalid or expired percentages', async () => {
  vi.useFakeTimers();
  const sampler = createHostResourceSampler({ intervalMs: 9000, sourceFactory: () => ({ observe: async () => ({
    ...observation, cpu: { ...observation.cpu, utilization: NaN },
  }) }) });
  const read = createCapacityReader(sampler);
  read();
  await vi.advanceTimersByTimeAsync(1);
  expect(read().cpu).toBe('unavailable');
  await vi.advanceTimersByTimeAsync(5999);
  expect(read().cpu).toBe('stale');
  await vi.advanceTimersByTimeAsync(10000);
});
