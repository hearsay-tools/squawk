import type { HostResourcesSnapshot, ResourceSource } from '../core/host-resources.ts';

export function sample(cpu: number, memory: number, ageMs = 0): HostResourcesSnapshot {
  const source: ResourceSource = { kind: 'host', scope: 'host', identity: 'fixture' };
  return {
    availability: 'available', sampledAtMs: 100, ageMs, source: { cpu: source, memory: source },
    cpu: { kind: 'available', utilization: cpu, capacityCores: 1, source },
    memory: { kind: 'available', utilization: memory, totalBytes: 100, usedBytes: memory * 100,
      availableBytes: 100 - memory * 100, headroomBytes: 100 - memory * 100, source },
  };
}

export function hostFeed(initial: HostResourcesSnapshot) {
  let value = initial;
  let now = 0;
  const listeners = new Set<(snapshot: HostResourcesSnapshot) => void>();
  return {
    now: () => now,
    current: () => value,
    listeners,
    subscribe(listener: (snapshot: HostResourcesSnapshot) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    repeat(snapshot: HostResourcesSnapshot, count: number) {
      for (let i = 0; i < count; i++) this.publish(snapshot);
    },
    publish(snapshot: HostResourcesSnapshot, elapsed = 2000) {
      now += elapsed;
      value = snapshot;
      for (const listener of listeners) listener(value);
    },
  };
}
