import type { WorkspaceCapacity } from '@open-mercato/cezar-contract/workspace';
import { createHostResourceSampler, type CpuResource, type MemoryResource } from '../core/host-resources.ts';

function metric(value: CpuResource | MemoryResource): WorkspaceCapacity['cpu'] {
  if (value.kind === 'unavailable') {
    return value.reason === 'warming' || value.reason === 'not sampled' ? 'measuring' : 'unavailable';
  }
  const { utilization } = value;
  if (!(utilization >= 0 && utilization <= 1)) return 'unavailable';
  return { percent: Math.round(utilization * 100), scope: value.source.kind };
}

/** One renewable subscription per server. Never start or feed the admission sampler. */
export function createCapacityReader(sampler = createHostResourceSampler()) {
  let release: (() => void) | undefined;
  let lease: NodeJS.Timeout | undefined;
  return (): WorkspaceCapacity => {
    if (!release) {
      release = sampler.subscribe(() => {});
      lease = setTimeout(() => {
        release?.();
        release = undefined;
        lease = undefined;
      }, 10_000);
      lease.unref();
    } else {
      lease?.refresh();
    }
    const { availability, cpu, memory, ageMs } = sampler.current();
    if (availability === 'stale') return { cpu: 'stale', memory: 'stale', ageMs };
    return { cpu: metric(cpu), memory: metric(memory), ageMs };
  };
}
