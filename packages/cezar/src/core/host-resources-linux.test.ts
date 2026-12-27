import { describe, expect, it } from 'vitest';
import { findCgroup2Mount, measureLinux, parseCpuMax, parseCpuSet, parseMemoryInfo, parseProcStatCpu, parseUnifiedCgroup, type CpuBaseline, type LinuxFs } from './host-resources-linux.ts';

describe('host Linux resource parsing', () => {
  it('parses host CPU and memory without coercion', () => {
    expect(parseProcStatCpu('cpu 100 0 100 300\ncpu0 1 0 1 3')).toEqual({ total: 500, idle: 300 });
    expect(parseMemoryInfo('MemTotal:       1048576 kB\nMemAvailable:    262144 kB\n')).toEqual({ totalBytes: 1073741824, availableBytes: 268435456 });
    expect(parseMemoryInfo('MemTotal: 1 kB')).toBeNull();
  });
  it('parses fractional quotas and CPU sets', () => {
    expect(parseCpuMax('50000 100000', 4)).toBe(.5);
    expect(parseCpuMax('max 100000', 4)).toBe(4);
    expect(parseCpuSet('0-3,6')).toBe(5);
    expect(parseCpuSet('3-1')).toBeNull();
  });
  it('resolves unified cgroup membership against a custom mount', () => {
    expect(parseUnifiedCgroup('11:memory:/legacy\n0::/slice/a\n')).toBe('/slice/a');
    expect(findCgroup2Mount('32 23 0:29 / /custom/cgroup rw - cgroup2 cgroup rw\n')).toEqual({ mountPoint: '/custom/cgroup', root: '/' });
    expect(parseUnifiedCgroup('0::/../escape')).toBeNull();
  });
});


describe('host Linux measurement oracles', () => {
  it('normalizes host CPU deltas independently of process telemetry', async () => {
    let stat = 'cpu 100 0 100 300\n';
    const fs: LinuxFs = { read: async path => path === '/proc/self/cgroup' ? '0::/\n' : path === '/proc/self/mountinfo' ? '32 23 0:29 / /custom/cgroup rw - cgroup2 cgroup rw\n' : stat, hostMemory: async () => ({ totalBytes: 1024, availableBytes: 256 }), cpuTopology: () => 4 };
    const first = await measureLinux(fs, undefined, 0, 0);
    stat = 'cpu 150 0 150 400\n';
    const baseline: CpuBaseline = first.cpu.counter!.secondary === undefined ? { primary: first.cpu.counter!.primary } : { primary: first.cpu.counter!.primary, secondary: first.cpu.counter!.secondary };
    const second = await measureLinux(fs, { [first.cpu.identity!]: baseline }, 2000, 2000);
    expect(first.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    expect(second.cpu.metric).toMatchObject({ kind: 'available', utilization: .75, capacityCores: 4 });
    expect(second.memory.metric).toMatchObject({ kind: 'available', utilization: .75, headroomBytes: 256 });
  });
});

describe('portable host fixture', () => {
  it('uses portable CPU deltas and host memory estimates', async () => {
    const { measurePortable } = await import('./host-resources-linux.ts');
    const rows = [{ model: 'fixture', speed: 1, times: { user: 100, nice: 0, sys: 100, idle: 300, irq: 0 } }];
    const first = measurePortable('darwin', undefined, rows);
    const second = measurePortable('darwin', first.state, [{ ...rows[0]!, times: { user: 150, nice: 0, sys: 150, idle: 400, irq: 0 } }]);
    expect(first.cpu).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    expect(second.cpu).toMatchObject({ kind: 'available', utilization: .5, capacityCores: 1 });
    expect(second.memory.kind).toBe('available');
  });
});
