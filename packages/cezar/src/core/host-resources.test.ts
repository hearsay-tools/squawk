import { describe, expect, it, vi } from 'vitest';
import * as linux from './host-resources-linux.ts';
import { createLinuxSource, createHostResourceSampler, type Observation } from './host-resources.ts';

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
  let interval: (() => void) | undefined;
  const deadlines = new Map<number, () => void>();
  let nextTimer = 1;
  const timers = {
    setInterval: ((callback: () => void) => { interval = callback; return 1 as unknown as NodeJS.Timeout; }) as typeof setInterval,
    clearInterval: vi.fn(),
    setTimeout: ((callback: () => void) => { const id = nextTimer++; deadlines.set(id, callback); return id as unknown as NodeJS.Timeout; }) as unknown as typeof setTimeout,
    clearTimeout: ((id: string | number | NodeJS.Timeout | undefined) => { if (id !== undefined) deadlines.delete(Number(id)); }) as typeof clearTimeout,
  };
  const sampler = createHostResourceSampler({ sourceFactory: () => source, clocks: { monotonicMs: () => mono, wallMs: () => wall }, timers });
  return { sampler, pending, deadlines, tick: (ms: number) => { mono += ms; wall += ms; }, resolve: (value: Observation = available) => pending.shift()?.(value), fireInterval: () => interval?.(), fireDeadline: () => deadlines.values().next().value && deadlines.get(deadlines.keys().next().value!)?.(), source };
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
  it('expires a sample once between cadence ticks, even after a timeout', async () => {
    const h = harness([available]);
    const listener = vi.fn();
    const stop = h.sampler.subscribe(listener);
    h.tick(350); h.resolve(); await Promise.resolve(); await Promise.resolve();
    const expiry = [...h.deadlines.values()][0]!;
    h.tick(1650); h.fireInterval(); h.tick(1000);
    [...h.deadlines.values()].at(-1)!();
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ availability: 'unknown' }));
    h.tick(3350); expiry();
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ availability: 'stale', ageMs: 6000 }));
    h.fireInterval();
    expect(listener).toHaveBeenCalledTimes(3);
    stop();
  });
  it('shares one expiry and ignores callbacks after replacement or teardown', async () => {
    const h = harness([available]);
    const listener = vi.fn();
    const stop = h.sampler.subscribe(listener);
    const other = h.sampler.subscribe(vi.fn());
    h.resolve(); await Promise.resolve(); await Promise.resolve();
    const old = [...h.deadlines.values()][0]!;
    h.tick(2000); h.fireInterval(); h.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(h.deadlines.size).toBe(1);
    const latest = [...h.deadlines.values()][0]!;
    h.tick(6000); old();
    expect(listener).toHaveBeenCalledTimes(2);
    other(); expect(h.deadlines.size).toBe(1);
    stop(); expect(h.deadlines.size).toBe(0);
    const restart = h.sampler.subscribe(listener);
    latest(); expect(listener).toHaveBeenCalledTimes(2);
    restart();
  });
  it('times out a hung probe, suppresses its late result, and recovers after cleanup', async () => {
    const h = harness([available, available]); const listener = vi.fn(); h.sampler.subscribe(listener); h.fireDeadline();
    expect(h.sampler.current().cpu).toMatchObject({ kind: 'unavailable', reason: 'observation timeout' });
    h.resolve(); await Promise.resolve(); await Promise.resolve(); expect(h.source.observe).toHaveBeenCalledTimes(1);
    h.fireInterval(); expect(h.source.observe).toHaveBeenCalledTimes(2); h.resolve(); await Promise.resolve(); await Promise.resolve(); expect(h.sampler.current().availability).toBe('available');
  });
  it('defers a replacement probe until retired cleanup settles', async () => {
    const h = harness([available, available]); const stop = h.sampler.subscribe(vi.fn()); stop(); const listener = vi.fn(); h.sampler.subscribe(listener);
    expect(h.source.observe).toHaveBeenCalledTimes(1); h.resolve(); await Promise.resolve(); await Promise.resolve(); expect(h.source.observe).toHaveBeenCalledTimes(2);
    h.resolve(); await Promise.resolve(); expect(listener).toHaveBeenCalledTimes(1);
  });
  it('publishes partial observations and explicit failures', async () => {
    const partial: Observation = { cpu: available.cpu, memory: { kind: 'unavailable', reason: 'missing' } };
    const h = harness([partial, new Error('denied')]); const listener = vi.fn(); h.sampler.subscribe(listener); h.resolve(partial);
    await Promise.resolve(); await Promise.resolve(); expect(listener).toHaveBeenCalledTimes(1); expect(h.sampler.current().availability).toBe('partial');
    const next = h.sampler.observeNowForTest(); h.resolve(); await next;
    expect(h.sampler.current().cpu).toMatchObject({ kind: 'unavailable', reason: 'observation failed' });
  });
});

describe('production Linux source', () => {
  it('passes the real Linux filesystem and monotonic milliseconds by default', async () => {
    const failure = new Error('probe stopped');
    const measure = vi.spyOn(linux, 'measureLinux').mockRejectedValue(failure);
    try {
      const source = createLinuxSource();
      const clock = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(12_345_678_901n);
      let observation: Promise<Observation>;
      try {
        observation = source.observe();
      } finally {
        clock.mockRestore();
      }
      await expect(observation).rejects.toBe(failure);
      expect(measure.mock.calls[0]?.[0]).toBe(linux.realLinuxFs);
      expect(measure.mock.calls[0]?.[2]).toBe(12_345);
    } finally {
      measure.mockRestore();
    }
  });

  it('resets continuity after a stale gap, cancellation and a rejected observation', async () => {
    let now = 0;
    let fail = false;
    let pendingSignal: AbortSignal | undefined;
    const source = createLinuxSource({
      read: async (path, _limit, signal) => {
        if (path === '/proc/self/cgroup') {
          pendingSignal = signal;
          return '0::/\n';
        }
        if (path === '/proc/self/mountinfo') return '32 23 0:29 / /cg rw - cgroup2 cgroup rw\n';
        if (path === '/proc/stat') return `cpu ${now + 1} 0 0 ${now + 1}`;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      cpuTopology: () => {
        if (fail) throw new Error('topology unavailable');
        return 2;
      },
      hostMemory: async () => ({ totalBytes: 100, availableBytes: 25 }),
    }, () => now);
    const warming = { cpu: { kind: 'unavailable', reason: 'warming' }, memory: { utilization: .75 } };
    const ready = { cpu: { kind: 'available', utilization: .5, capacityCores: 2 } };
    await expect(source.observe()).resolves.toMatchObject(warming);
    now += 2000;
    await expect(source.observe()).resolves.toMatchObject(ready);
    now += 6000;
    await expect(source.observe()).resolves.toMatchObject(warming);
    now += 1000;
    const cancelled = source.observe();
    source.cancel?.();
    expect(pendingSignal?.aborted).toBe(true);
    await expect(cancelled).rejects.toThrow('aborted');
    now += 1000;
    await expect(source.observe()).resolves.toMatchObject(warming);
    now += 1000;
    await expect(source.observe()).resolves.toMatchObject(ready);
    fail = true;
    now += 1000;
    await expect(source.observe()).rejects.toThrow('topology unavailable');
    fail = false;
    now += 1000;
    await expect(source.observe()).resolves.toMatchObject(warming);
    now += 1000;
    await expect(source.observe()).resolves.toMatchObject(ready);
  });
});
