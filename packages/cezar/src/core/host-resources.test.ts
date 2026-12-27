import { describe, expect, it, vi } from 'vitest';
import { createHostResourceSampler, type Observation } from './host-resources.ts';

const available: Observation = {
  cpu: { kind: 'available', utilization: .75, capacityCores: 4, source: { kind: 'host', scope: 'host', identity: 'cpu' } },
  memory: { kind: 'available', usedBytes: 768, totalBytes: 1024, availableBytes: 256, utilization: .75, headroomBytes: 256, source: { kind: 'host', scope: 'host', identity: 'memory' } },
};
function harness(results: Array<Observation | Error>) {
  let mono = 0; let wall = 1000; let index = 0;
  const pending: Array<(value: Observation | PromiseLike<Observation>) => void> = [];
  const source = { observe: vi.fn(() => new Promise<Observation>((resolve, reject) => {
    const result = results[index++] ?? results.at(-1) ?? available;
    pending.push(value => result instanceof Error ? reject(result) : resolve(value));
  })), cancel: vi.fn() };
  const sampler = createHostResourceSampler({ sourceFactory: () => source, clocks: { monotonicMs: () => mono, wallMs: () => wall }, timers: { setInterval: vi.fn(() => 1 as unknown as NodeJS.Timeout), clearInterval: vi.fn(), setTimeout: vi.fn(() => 2 as unknown as NodeJS.Timeout) as unknown as typeof setTimeout, clearTimeout: vi.fn() as unknown as typeof clearTimeout } });
  return { sampler, pending, tick: (ms: number) => { mono += ms; wall += ms; }, resolve: (value: Observation = available) => pending.shift()?.(value), source };
}

describe('host resource sampler lifecycle', () => {
  it('does no work for reads before demand and shares one observation', async () => {
    const h = harness([available]);
    expect(h.sampler.current().availability).toBe('unknown');
    const one = vi.fn(); const two = vi.fn();
    const stopOne = h.sampler.subscribe(one); const stopTwo = h.sampler.subscribe(two);
    expect(h.source.observe).toHaveBeenCalledTimes(1);
    h.resolve(); await Promise.resolve(); await Promise.resolve(); expect(one).toHaveBeenCalledTimes(1);
    expect(two).toHaveBeenCalledTimes(1);
    stopOne(); stopOne(); stopTwo();
    expect(h.source.cancel).toHaveBeenCalledTimes(1);
    expect(h.sampler.current().availability).toBe('unknown');
  });
  it('suppresses a retired observation after restart', async () => {
    const first = harness([available]);
    const stop = first.sampler.subscribe(vi.fn());
    stop();
    const listener = vi.fn(); first.sampler.subscribe(listener);
    first.resolve(); await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();
  });
  it('isolates listeners and marks a fresh snapshot stale at the boundary', async () => {
    const h = harness([available]);
    const bad = vi.fn(() => { throw new Error('bad listener'); }); const good = vi.fn();
    h.sampler.subscribe(bad); h.sampler.subscribe(good); h.resolve(); await Promise.resolve(); await Promise.resolve(); expect(good).toHaveBeenCalledTimes(1);
    h.tick(5999); expect(h.sampler.current().availability).toBe('available');
    h.tick(1); expect(h.sampler.current().availability).toBe('stale');
  });
  it('publishes partial observations and explicit failures', async () => {
    const partial: Observation = { cpu: available.cpu, memory: { kind: 'unavailable', reason: 'missing' } };
    const h = harness([partial, new Error('denied')]); const listener = vi.fn(); h.sampler.subscribe(listener); h.resolve(partial);
    await Promise.resolve(); await Promise.resolve(); expect(listener).toHaveBeenCalledTimes(1); expect(h.sampler.current().availability).toBe('partial');
    const next = h.sampler.observeNowForTest(); h.resolve(); await next;
  });
});
