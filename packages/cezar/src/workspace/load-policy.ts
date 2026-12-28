import { DEFAULT_CPU_WATERMARKS, DEFAULT_MEMORY_WATERMARKS } from '@open-mercato/cezar-contract/resource-limits';
import { HOST_STALE_AFTER_MS, type HostResourcesSnapshot } from '../core/host-resources.ts';

export type HostReason = 'host-cpu' | 'host-memory';
export type Watermarks = { low: number; high: number };
type Limits = { cpuWatermarks?: Watermarks; memoryWatermarks?: Watermarks };
type Reading = { cpu: number; memory: number; at: number };
const CPU_WINDOW = 30_000;
const MEMORY_WINDOW = 10_000;
const RECOVERY_MS = 10_000;

function fresh(snapshot: HostResourcesSnapshot) {
  const age = snapshot.ageMs;
  return age !== null && age >= 0 && age < HOST_STALE_AFTER_MS;
}

export function criticalMemory(snapshot: HostResourcesSnapshot) {
  const { availability, memory } = snapshot;
  return (availability === 'partial' || availability === 'available') && fresh(snapshot) &&
    memory.kind === 'available' && memory.utilization >= .95 && memory.utilization <= 1;
}

export function freshPair(snapshot: HostResourcesSnapshot) {
  const { availability, cpu, memory } = snapshot;
  if (availability !== 'available' || !fresh(snapshot)) return;
  if (cpu.kind !== 'available' || memory.kind !== 'available') return;
  if (![cpu.utilization, memory.utilization].every(value => value >= 0 && value <= 1)) return;
  return { cpu: cpu.utilization, memory: memory.utilization };
}

// Compare sums against scaled thresholds. Round off only floating point noise at equality.
function compare(samples: Reading[], key: 'cpu' | 'memory', threshold: number) {
  const delta = samples.reduce((sum, reading) => sum + (reading[key] - threshold), 0);
  return Math.abs(delta) < Number.EPSILON * samples.length ? 0 : delta;
}

/** Only sampler notifications advance recovery. Reading status never adds a vote. */
export class LoadPolicy {
  private samples: Reading[] = [];
  private recovery: { since: number; cpuLow: number; memoryLow: number } | undefined;
  reason: HostReason | undefined;

  observe(snapshot: HostResourcesSnapshot, limits: Limits, now: number): void {
    const pair = freshPair(snapshot);
    if (!pair) {
      this.samples = [];
      this.hold(criticalMemory(snapshot) ? 'host-memory' : undefined);
      return;
    }
    const at = now - (snapshot.ageMs ?? 0);
    const last = this.samples.at(-1);
    if (last && at - last.at >= HOST_STALE_AFTER_MS) {
      this.samples = [];
      this.hold(undefined);
    }
    this.samples = this.samples.filter(s => at - s.at < CPU_WINDOW);
    this.samples.push({ ...pair, at });
    this.evaluate(limits, true);
  }

  evaluate(limits: Limits, newSample = false): void {
    const last = this.samples.at(-1);
    if (!last) return;
    const cpu = limits.cpuWatermarks ?? DEFAULT_CPU_WATERMARKS;
    const memory = limits.memoryWatermarks ?? DEFAULT_MEMORY_WATERMARKS;
    const recent = this.samples.filter(s => last.at - s.at < MEMORY_WINDOW);
    if (last.memory >= .95) return this.hold('host-memory');
    if (compare(this.samples, 'cpu', cpu.high) >= 0) return this.hold('host-cpu');
    if (compare(recent, 'memory', memory.high) >= 0) return this.hold('host-memory');
    if (!this.reason) return;
    if (compare(this.samples, 'cpu', cpu.low) > 0) return this.hold('host-cpu');
    if (compare(recent, 'memory', memory.low) > 0) return this.hold('host-memory');
    this.recover(cpu.low, memory.low, newSample ? last.at : undefined);
  }

  private recover(cpuLow: number, memoryLow: number, at: number | undefined) {
    // Time under the old resume levels cannot count toward the new ones.
    if (this.recovery?.cpuLow !== cpuLow || this.recovery.memoryLow !== memoryLow) this.recovery = undefined;
    if (at === undefined) return;
    this.recovery ??= { since: at, cpuLow, memoryLow };
    if (at - this.recovery.since >= RECOVERY_MS) this.hold(undefined);
  }

  private hold(reason: HostReason | undefined) {
    this.reason = reason;
    this.recovery = undefined;
  }
}
