import { measureLinux, realLinuxFs } from './host-resources-linux.ts';

export const HOST_SAMPLE_INTERVAL_MS = 2_000;
export const HOST_STALE_AFTER_MS = 6_000;
export const HOST_OBSERVATION_BUDGET_MS = 1_000;

export type Availability = 'unknown' | 'partial' | 'available' | 'stale';
export type MetricUnavailable = { kind: 'unavailable'; reason: string };
export type ResourceSource = { kind: 'host' | 'cgroup-v2'; scope: string; identity: string };
export type CpuResource = { kind: 'available'; utilization: number; capacityCores: number; source: ResourceSource } | MetricUnavailable;
export type MemoryResource = { kind: 'available'; usedBytes: number; totalBytes: number; availableBytes: number; utilization: number; headroomBytes: number; source: ResourceSource } | MetricUnavailable;
export type HostResourcesSnapshot = Readonly<{ availability: Availability; sampledAtMs: number | null; cpu: CpuResource; memory: MemoryResource; source: Readonly<{ cpu: ResourceSource | null; memory: ResourceSource | null }>; ageMs: number | null }>;

export type Observation = { cpu: CpuResource; memory: MemoryResource };
export type HostResourceSource = { observe: () => Promise<Observation>; cancel?: () => void };
export type HostResourceSourceFactory = () => HostResourceSource;
export type HostResourceTimers = { setInterval: typeof setInterval; clearInterval: typeof clearInterval; setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
export type HostResourceClocks = { monotonicMs: () => number; wallMs: () => number };
export type HostResourceSamplerOptions = { sourceFactory?: HostResourceSourceFactory; clocks?: HostResourceClocks; timers?: HostResourceTimers; intervalMs?: number; staleAfterMs?: number; observationBudgetMs?: number };

const unknownSnapshot: HostResourcesSnapshot = freezeSnapshot({ availability: 'unknown', sampledAtMs: null, cpu: unavailable('not sampled'), memory: unavailable('not sampled'), source: { cpu: null, memory: null }, ageMs: null });

export function createHostResourceSampler(options: HostResourceSamplerOptions = {}) {
  const clocks = options.clocks ?? { monotonicMs: () => Number(process.hrtime.bigint() / 1_000_000n), wallMs: () => Date.now() };
  const timers = options.timers ?? globalThis;
  const sourceFactory = options.sourceFactory ?? createProductionSource;
  const intervalMs = options.intervalMs ?? HOST_SAMPLE_INTERVAL_MS;
  const staleAfterMs = options.staleAfterMs ?? HOST_STALE_AFTER_MS;
  const observationBudgetMs = options.observationBudgetMs ?? HOST_OBSERVATION_BUDGET_MS;
  let snapshot: HostResourcesSnapshot = unknownSnapshot;
  let observedAtMonotonic: number | null = null;
  let generation = 0;
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let source: HostResourceSource | null = null;
  const listeners = new Map<number, (snapshot: HostResourcesSnapshot) => void>();
  let nextListener = 1;

  const current = (): HostResourcesSnapshot => {
    if (observedAtMonotonic === null || snapshot.sampledAtMs === null) return snapshot;
    const ageMs = Math.max(0, clocks.monotonicMs() - observedAtMonotonic);
    if (ageMs < staleAfterMs) return freezeSnapshot({ ...snapshot, ageMs });
    if (snapshot.availability === 'stale') return freezeSnapshot({ ...snapshot, ageMs });
    return freezeSnapshot({ ...snapshot, availability: 'stale', ageMs });
  };

  const notify = () => {
    const value = current();
    for (const [id, listener] of [...listeners]) {
      if (!listeners.has(id)) continue;
      try { listener(value); } catch { /* listener isolation */ }
    }
  };
  const observe = async (myGeneration: number) => {
    if (inFlight || myGeneration !== generation || !listeners.size || !source) return;
    inFlight = true;
    const mySource = source;
    let timedOut = false;
    const timeout = timers.setTimeout(() => {
      timedOut = true;
      mySource.cancel?.();
      if (myGeneration === generation && source === mySource && listeners.size) {
        snapshot = freezeSnapshot({ availability: 'unknown', sampledAtMs: snapshot.sampledAtMs, cpu: unavailable('observation timeout'), memory: unavailable('observation timeout'), source: { cpu: null, memory: null }, ageMs: observedAtMonotonic === null ? null : Math.max(0, clocks.monotonicMs() - observedAtMonotonic) });
        notify();
      }
    }, observationBudgetMs);
    try {
      const result = await mySource.observe();
      if (timedOut || myGeneration !== generation || source !== mySource || !listeners.size) return;
      const sampledAtMs = clocks.wallMs();
      observedAtMonotonic = clocks.monotonicMs();
      snapshot = freezeSnapshot({ ...buildSnapshot(result, sampledAtMs), ageMs: 0 });
      notify();
    } catch (error) {
      if (timedOut || myGeneration !== generation || source !== mySource || !listeners.size) return;
      snapshot = freezeSnapshot({ availability: 'unknown', sampledAtMs: snapshot.sampledAtMs, cpu: unavailable(error instanceof Error ? error.message : 'observation failed'), memory: unavailable(error instanceof Error ? error.message : 'observation failed'), source: { cpu: null, memory: null }, ageMs: observedAtMonotonic === null ? null : Math.max(0, clocks.monotonicMs() - observedAtMonotonic) });
      notify();
    } finally {
      timers.clearTimeout(timeout);
      if (myGeneration === generation && source === mySource) inFlight = false;
    }
  };
  const subscribe = (listener: (snapshot: HostResourcesSnapshot) => void): (() => void) => {
    const id = nextListener++;
    listeners.set(id, listener);
    if (listeners.size === 1) {
      generation += 1;
      source = sourceFactory();
      snapshot = unknownSnapshot;
      observedAtMonotonic = null;
      timer = timers.setInterval(() => {
        const value = current();
        if (value.availability === 'stale' && snapshot.availability !== 'stale') { snapshot = freezeSnapshot({ ...value, availability: 'stale' }); notify(); }
        void observe(generation);
      }, intervalMs);
      (timer as NodeJS.Timeout).unref?.();
      void observe(generation);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(id);
      if (listeners.size === 0) {
        generation += 1;
        timers.clearInterval(timer as ReturnType<typeof setInterval>);
        timer = null;
        source?.cancel?.();
        source = null;
        inFlight = false;
        snapshot = unknownSnapshot;
        observedAtMonotonic = null;
      }
    };
  };
  return { current, subscribe, observeNowForTest: () => observe(generation), listenerCount: () => listeners.size };
}

export const currentHostResources = () => singleton.current();
export const onHostResources = (listener: (snapshot: HostResourcesSnapshot) => void) => singleton.subscribe(listener);

function buildSnapshot(observation: Observation, sampledAtMs: number): HostResourcesSnapshot {
  const cpu = observation.cpu;
  const memory = observation.memory;
  const cpuOk = cpu.kind === 'available';
  const memoryOk = memory.kind === 'available';
  return freezeSnapshot({ availability: cpuOk && memoryOk ? 'available' : cpuOk || memoryOk ? 'partial' : 'unknown', sampledAtMs, cpu, memory, source: { cpu: cpuOk ? cpu.source : null, memory: memoryOk ? memory.source : null }, ageMs: 0 });
}
function unavailable(reason: string): MetricUnavailable { return { kind: 'unavailable', reason }; }
function freezeSnapshot(snapshot: HostResourcesSnapshot): HostResourcesSnapshot {
  Object.freeze(snapshot.cpu);
  Object.freeze(snapshot.memory);
  if (snapshot.source.cpu) Object.freeze(snapshot.source.cpu);
  if (snapshot.source.memory) Object.freeze(snapshot.source.memory);
  Object.freeze(snapshot.source);
  return Object.freeze(snapshot);
}


function createProductionSource(): HostResourceSource {
  let previous: { identity: string; counter: number; secondary?: number; atMs: number } | undefined;
  let lastAt = 0;
  return { observe: async () => {
    const now = Number(process.hrtime.bigint() / 1_000_000n);
    const prior = previous?.secondary === undefined
      ? previous && { identity: previous.identity, counter: previous.counter, atMs: previous.atMs }
      : previous && { identity: previous.identity, counter: previous.counter, secondary: previous.secondary, atMs: previous.atMs };
    const measurement = measureLinux(realLinuxFs, prior, now, lastAt === 0 ? 0 : now - lastAt);
    lastAt = now;
    const identity = measurement.cpu.identity;
    if (identity && measurement.cpu.counter) {
      previous = measurement.cpu.counter.secondary === undefined
        ? { identity, counter: measurement.cpu.counter.primary, atMs: now }
        : { identity, counter: measurement.cpu.counter.primary, secondary: measurement.cpu.counter.secondary, atMs: now };
    }
    return { cpu: measurement.cpu.metric, memory: measurement.memory.metric };
  } };
}
const singleton = createHostResourceSampler();
