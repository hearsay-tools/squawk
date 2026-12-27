import { measureLinux, realLinuxFs, measurePortable, type CpuBaseline, type PortableCpuState } from './host-resources-linux.ts';

export const HOST_SAMPLE_INTERVAL_MS = 2_000;
export const HOST_STALE_AFTER_MS = 6_000;
export const HOST_OBSERVATION_BUDGET_MS = 1_000;

export type Availability = 'unknown' | 'partial' | 'available' | 'stale';
export type MetricUnavailable = { kind: 'unavailable'; reason: string };
export type ResourceSource = { kind: 'host' | 'cgroup-v2'; scope: string; identity: string };
export type CpuResource = { kind: 'available'; utilization: number; capacityCores: number; source: ResourceSource } | MetricUnavailable;
export type MemoryResource = { kind: 'available'; usedBytes: number; totalBytes: number; availableBytes: number; utilization: number; headroomBytes: number; source: ResourceSource; headroomSource?: ResourceSource } | MetricUnavailable;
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
  let physicalInFlight = false;
  let pendingStart = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let deadline: ReturnType<typeof setTimeout> | null = null;
  let source: HostResourceSource | null = null;
  const listeners = new Map<number, (snapshot: HostResourcesSnapshot) => void>();
  let nextListener = 1;

  const current = (): HostResourcesSnapshot => {
    if (observedAtMonotonic === null || snapshot.sampledAtMs === null) return snapshot;
    const ageMs = Math.max(0, clocks.monotonicMs() - observedAtMonotonic);
    if (ageMs < staleAfterMs) return freezeSnapshot({ ...snapshot, ageMs });
    return freezeSnapshot({ ...snapshot, availability: 'stale', ageMs });
  };
  const notify = () => {
    const value = current();
    for (const [id, listener] of [...listeners]) {
      if (!listeners.has(id)) continue;
      try { listener(value); } catch { /* isolate listeners */ }
    }
  };
  let expiry: ReturnType<typeof setTimeout> | null = null;
  const clearExpiry = () => {
    if (expiry !== null) timers.clearTimeout(expiry);
    expiry = null;
  };
  const scheduleExpiry = (owner: number, sampledAt: number) => {
    clearExpiry();
    const remaining = () => staleAfterMs - (clocks.monotonicMs() - sampledAt);
    const handle = timers.setTimeout(() => {
      if (owner !== generation || expiry !== handle || observedAtMonotonic !== sampledAt) return;
      expiry = null;
      if (remaining() > 0) return scheduleExpiry(owner, sampledAt);
      snapshot = current();
      notify();
    }, Math.max(1, remaining()));
    expiry = handle;
    handle.unref?.();
  };
  const startObservation = (myGeneration: number) => {
    if (physicalInFlight) {
      if (myGeneration === generation && listeners.size) pendingStart = true;
      return;
    }
    if (myGeneration !== generation || !listeners.size || !source) return;
    physicalInFlight = true;
    pendingStart = false;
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
    (timeout as NodeJS.Timeout).unref?.();
    deadline = timeout;
    void mySource.observe().then(result => {
      if (timedOut || myGeneration !== generation || source !== mySource || !listeners.size) return;
      observedAtMonotonic = clocks.monotonicMs();
      scheduleExpiry(myGeneration, observedAtMonotonic);
      snapshot = freezeSnapshot({ ...buildSnapshot(result, clocks.wallMs()), ageMs: 0 });
      notify();
    }, _error => {
      if (timedOut || myGeneration !== generation || source !== mySource || !listeners.size) return;
      snapshot = freezeSnapshot({ availability: 'unknown', sampledAtMs: snapshot.sampledAtMs, cpu: unavailable('observation failed'), memory: unavailable('observation failed'), source: { cpu: null, memory: null }, ageMs: observedAtMonotonic === null ? null : Math.max(0, clocks.monotonicMs() - observedAtMonotonic) });
      notify();
    }).finally(() => {
      timers.clearTimeout(timeout);
      if (deadline === timeout) deadline = null;
      physicalInFlight = false;
      if (pendingStart && listeners.size) startObservation(generation);
    });
  };
  const subscribe = (listener: (snapshot: HostResourcesSnapshot) => void): (() => void) => {
    const id = nextListener++;
    listeners.set(id, listener);
    if (listeners.size === 1) {
      generation += 1;
      source = sourceFactory();
      snapshot = unknownSnapshot;
      observedAtMonotonic = null;
      const owner = generation;
      timer = timers.setInterval(() => startObservation(owner), intervalMs);
      (timer as NodeJS.Timeout).unref?.();
      if (physicalInFlight) pendingStart = true; else startObservation(generation);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(id);
      if (listeners.size === 0) {
        generation += 1;
        if (timer) timers.clearInterval(timer);
        timer = null;
        clearExpiry();
        source?.cancel?.();
        if (deadline) timers.clearTimeout(deadline);
        deadline = null;
        source = null;
        pendingStart = false;
        snapshot = unknownSnapshot;
        observedAtMonotonic = null;
      }
    };
  };
  return { current, subscribe, observeNowForTest: () => startObservation(generation), listenerCount: () => listeners.size };
}

export const currentHostResources = () => singleton.current();
export const onHostResources = (listener: (snapshot: HostResourcesSnapshot) => void) => singleton.subscribe(listener);

function buildSnapshot(observation: Observation, sampledAtMs: number): HostResourcesSnapshot {
  const cpuOk = observation.cpu.kind === 'available';
  const memoryOk = observation.memory.kind === 'available';
  return freezeSnapshot({ availability: cpuOk && memoryOk ? 'available' : cpuOk || memoryOk ? 'partial' : 'unknown', sampledAtMs, cpu: observation.cpu, memory: observation.memory, source: { cpu: observation.cpu.kind === 'available' ? observation.cpu.source : null, memory: observation.memory.kind === 'available' ? observation.memory.source : null }, ageMs: 0 });
}
function unavailable(reason: string): MetricUnavailable { return { kind: 'unavailable', reason }; }
function freezeSnapshot(snapshot: HostResourcesSnapshot): HostResourcesSnapshot { Object.freeze(snapshot.cpu); Object.freeze(snapshot.memory); if (snapshot.memory.kind === 'available' && snapshot.memory.headroomSource) Object.freeze(snapshot.memory.headroomSource); if (snapshot.source.cpu) Object.freeze(snapshot.source.cpu); if (snapshot.source.memory) Object.freeze(snapshot.source.memory); Object.freeze(snapshot.source); return Object.freeze(snapshot); }

function createProductionSource(): HostResourceSource {
  if (process.platform === 'linux') return createLinuxSource();
  if (process.platform === 'darwin' || process.platform === 'win32') return createPortableSource(process.platform);
  return { observe: async () => ({ cpu: unavailable('unsupported platform'), memory: unavailable('unsupported platform') }) };
}
export function createLinuxSource(
  fs = realLinuxFs,
  monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n),
): HostResourceSource {
  let baselines: Record<string, CpuBaseline> = {};
  let lastAt: number | null = null;
  let controller: AbortController | null = null;
  return {
    observe: async () => {
      const runController = new AbortController();
      controller = runController;
      try {
        const now = monotonicMs();
        const elapsed = lastAt === null ? 0 : now - lastAt;
        const result = await measureLinux(fs, elapsed >= HOST_STALE_AFTER_MS ? {} : baselines, now, elapsed, runController.signal, monotonicMs);
        if (runController.signal.aborted) throw new Error('aborted');
        lastAt = now;
        baselines = result.baselines;
        return { cpu: result.cpu.metric, memory: result.memory.metric };
      } catch (error) {
        baselines = {};
        lastAt = null;
        throw error;
      } finally {
        if (controller === runController) controller = null;
      }
    },
    cancel: () => controller?.abort(),
  };
}
function createPortableSource(kind: 'darwin' | 'win32'): HostResourceSource {
  let state: PortableCpuState | undefined;
  return {
    observe: async () => {
      try {
        const now = Number(process.hrtime.bigint() / 1_000_000n);
        const result = measurePortable(kind, state, undefined, now);
        state = result.state;
        return { cpu: result.cpu, memory: result.memory };
      } catch (error) {
        state = undefined;
        throw error;
      }
    },
    cancel: () => undefined,
  };
}
const singleton = createHostResourceSampler();
