import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { boundedReadForTest, discoverLinuxCgroup, findCgroup2Mount, measureLinux, measurePortable, parseCpuMax, parseCpuSet, parseMemoryInfo, parseProcStatCpu, parseUnifiedCgroup, type CpuBaseline, type LinuxFs } from './host-resources-linux.ts';

describe('host Linux resource parsing', () => {
  it('parses host CPU and memory without coercion', () => {
    expect(parseProcStatCpu('cpu 100 0 100 300\ncpu0 1 0 1 3')).toEqual({ total: 500, idle: 300 });
    expect(parseProcStatCpu('cpu 160 0 0 300 0 0 0 0 60 0')).toEqual({ total: 460, idle: 300 });
    expect(parseMemoryInfo('MemTotal:       1048576 kB\nMemAvailable:    262144 kB\n')).toEqual({ totalBytes: 1073741824, availableBytes: 268435456 });
    expect(parseMemoryInfo('MemTotal: 1 kB')).toBeNull();
  });
  it('parses fractional quotas and CPU sets', () => {
    expect(parseCpuMax('50000 100000', 4)).toBe(.5);
    expect(parseCpuMax('max 100000', 4)).toBeNull();
    expect(parseCpuMax('bad 100000', 4)).toBeUndefined();
    expect(parseCpuMax('50000 nope', 4)).toBeUndefined();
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
    const fs: LinuxFs = { read: async path => { if (path === '/proc/self/cgroup') return '0::/\n'; if (path === '/proc/self/mountinfo') return '32 23 0:29 / /custom/cgroup rw - cgroup2 cgroup rw\n'; if (path.endsWith('/cpu.max') || path.endsWith('/cpuset.cpus.effective') || path.endsWith('/cpu.stat') || path.endsWith('/memory.max') || path.endsWith('/memory.current')) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return stat; }, hostMemory: async () => ({ totalBytes: 1024, availableBytes: 256 }), cpuTopology: () => 4 };
    const first = await measureLinux(fs, undefined, 0, 0);
    stat = 'cpu 250 0 250 400\n';
    const baseline: CpuBaseline = first.cpu.counter!.secondary === undefined ? { primary: first.cpu.counter!.primary } : { primary: first.cpu.counter!.primary, secondary: first.cpu.counter!.secondary };
    const second = await measureLinux(fs, { [first.cpu.identity!]: baseline }, 2000, 2000);
    expect(first.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    expect(second.cpu.metric).toMatchObject({ kind: 'available', utilization: .75, capacityCores: 4 });
    expect(second.memory.metric).toMatchObject({ kind: 'available', utilization: .75, headroomBytes: 256 });
    for (const prior of [{ primary: NaN, secondary: 300 }, { primary: 500, secondary: NaN }, { primary: 500 }]) {
      const invalid = await measureLinux(fs, { [first.cpu.identity!]: prior }, 2000, 2000);
      expect(invalid.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'warming' });
      expect(invalid.memory.metric.kind).toBe('available');
    }
  });
});

describe('portable host fixture', () => {
  it('uses portable CPU deltas and host memory estimates', async () => {
    const rows = [{ model: 'fixture', speed: 1, times: { user: 100, nice: 0, sys: 100, idle: 300, irq: 0 } }];
    const first = measurePortable('darwin', undefined, rows, 0);
    const second = measurePortable('darwin', first.state, [{ ...rows[0]!, times: { user: 150, nice: 0, sys: 150, idle: 400, irq: 0 } }], 2000);
    expect(first.cpu).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    expect(second.cpu).toMatchObject({ kind: 'available', utilization: .5, capacityCores: 1 });
    const at5999 = measurePortable('darwin', first.state, [{ ...rows[0]!, times: { user: 160, nice: 0, sys: 160, idle: 500, irq: 0 } }], 5999);
    const at6000 = measurePortable('darwin', first.state, [{ ...rows[0]!, times: { user: 160, nice: 0, sys: 160, idle: 500, irq: 0 } }], 6000);
    expect(at5999.cpu).toMatchObject({ kind: 'available' });
    expect(at6000.cpu).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    expect(measurePortable('darwin', first.state, [{ ...rows[0]!, model: 'new', times: rows[0]!.times }, { ...rows[0]!, model: 'second' }], 2000).cpu).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    expect(second.memory.kind).toBe('available');
    expect(measurePortable('darwin', undefined, [], 0, { totalBytes: 0, availableBytes: 0 }).cpu).toMatchObject({ kind: 'unavailable' });
    expect(measurePortable('darwin', undefined, rows, 0, { totalBytes: 0, availableBytes: 0 }).memory).toMatchObject({ kind: 'unavailable' });
  });

  it('rejects malformed portable priors even when marked valid', () => {
    const rows = [{ model: 'fixture', speed: 1, times: { user: 100, nice: 0, sys: 0, idle: 100, irq: 0 } }];
    const base = { total: 100, idle: 50, capacity: 1, atMs: 0, valid: true };
    for (const prior of [{ ...base, total: NaN }, { ...base, idle: NaN }, { ...base, valid: false }]) {
      expect(measurePortable('win32', prior, rows, 2000).cpu).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    }
  });

  it('does not carry an invalid CPU baseline into a later sample', async () => {
    const rows = [{ model: 'fixture', speed: 1, times: { user: Number.NaN, nice: 0, sys: 0, idle: 100, irq: 0 } }];
    const invalid = measurePortable('darwin', undefined, rows, 0);
    expect(invalid.cpu).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    expect(invalid.state.valid).toBe(false);
    const valid = measurePortable('darwin', invalid.state, [{ ...rows[0]!, times: { user: 100, nice: 0, sys: 0, idle: 200, irq: 0 } }], 2000);
    expect(valid.cpu).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    expect(valid.state.valid).toBe(true);
    const recovered = measurePortable('darwin', valid.state, [{ ...rows[0]!, times: { user: 150, nice: 0, sys: 0, idle: 250, irq: 0 } }], 4000);
    expect(recovered.cpu).toMatchObject({ kind: 'available', utilization: .5 });
  });
});


describe('nested cgroup fixture measurements', () => {
  it('keeps pressure and headroom identities separate and resets all CPU on one scope reset', async () => {
    const mount = '32 23 0:29 / /sys/cgroup rw - cgroup2 cgroup rw\n';
    const files: Record<string, string> = {
      '/proc/self/cgroup': '0::/a/b\n', '/proc/self/mountinfo': mount,
      '/sys/cgroup/a/b/cpu.max': '50000 100000\n', '/sys/cgroup/a/b/cpuset.cpus.effective': '0-1\n', '/sys/cgroup/a/b/cpu.stat': 'usage_usec 1000000\n',
      '/sys/cgroup/a/cpu.max': '100000 100000\n', '/sys/cgroup/a/cpuset.cpus.effective': '0-3\n', '/sys/cgroup/a/cpu.stat': 'usage_usec 2000000\n',
      '/sys/cgroup/cpu.max': 'max 100000\n', '/sys/cgroup/cpuset.cpus.effective': '0-3\n', '/sys/cgroup/cpu.stat': 'usage_usec 3000000\n',
      '/sys/cgroup/a/b/memory.max': '1000\n', '/sys/cgroup/a/b/memory.current': '900\n',
      '/sys/cgroup/a/memory.max': '100000\n', '/sys/cgroup/a/memory.current': '95000\n',
      '/sys/cgroup/memory.max': 'max\n', '/sys/cgroup/memory.current': '100000\n',
    };
    const fs: LinuxFs = { read: async path => { const value = files[path]; if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return value; }, hostMemory: async () => ({ totalBytes: 1_000_000, availableBytes: 500_000 }), cpuTopology: () => 4 };
    const discovery = await discoverLinuxCgroup(fs);
    expect(discovery?.levels).toHaveLength(3);
    expect(discovery?.levels.map(level => [level.cpuLimit, level.cpuCapacityCores, level.cpuUsageUsec])).toEqual([['finite', .5, 1000000], ['finite', 1, 2000000], ['unlimited', 4, 3000000]]);
    const first = await measureLinux(fs, {}, 0, 0);
    expect(Object.keys(first.baselines)).toHaveLength(2);
    files['/sys/cgroup/a/b/cpu.stat'] = 'usage_usec 1750000\n'; files['/sys/cgroup/a/cpu.stat'] = 'usage_usec 2750000\n'; files['/sys/cgroup/cpu.stat'] = 'usage_usec 3750000\n';
    const second = await measureLinux(fs, first.baselines, 2000, 2000);
    expect(second.cpu.metric).toEqual({ kind: 'available', utilization: .75, capacityCores: .5, source: expect.anything() });
    expect(second.memory.metric).toMatchObject({ kind: 'available', utilization: .95, headroomBytes: 100 });
    if (second.memory.metric.kind === 'available') {
      expect(second.memory.metric.headroomSource).toBeDefined();
      expect(second.memory.metric.headroomSource?.identity).not.toBe(second.memory.metric.source.identity);
    }
    files['/sys/cgroup/a/b/cpu.stat'] = 'usage_usec 100\n'; files['/sys/cgroup/a/cpu.stat'] = 'usage_usec 3000000\n';
    const reset = await measureLinux(fs, second.baselines, 4000, 2000);
    expect(reset.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    expect(Object.keys(reset.baselines)).toHaveLength(2);
    files['/sys/cgroup/a/b/cpu.stat'] = 'usage_usec 2000100\n'; files['/sys/cgroup/a/cpu.stat'] = 'usage_usec 3001000\n'; files['/sys/cgroup/cpu.stat'] = 'usage_usec 3751000\n';
    const recovered = await measureLinux(fs, reset.baselines, 6000, 2000);
    expect(recovered.cpu.metric.kind).toBe('available');
  });
});


describe('Linux constrained CPU validity', () => {
  it('rejects malformed quota and missing finite-scope counters', async () => {
    const mount = '32 23 0:29 / /sys/cgroup rw - cgroup2 cgroup rw\n';
    const files: Record<string, string> = {
      '/proc/self/cgroup': '0::/work\n', '/proc/self/mountinfo': mount,
      '/sys/cgroup/work/cpu.max': 'bad 100000\n', '/sys/cgroup/work/cpuset.cpus.effective': '0-1\n',
      '/sys/cgroup/work/cpu.stat': 'usage_usec 100\n', '/sys/cgroup/work/memory.max': 'max\n', '/sys/cgroup/work/memory.current': '10\n',
      '/sys/cgroup/cpu.max': 'max 100000\n', '/sys/cgroup/cpuset.cpus.effective': '0-3\n', '/sys/cgroup/cpu.stat': 'usage_usec 100\n',
      '/sys/cgroup/memory.max': 'max\n', '/sys/cgroup/memory.current': '10\n',
    };
    const fs: LinuxFs = { read: async path => { const value = files[path]; if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return value; }, hostMemory: async () => ({ totalBytes: 100, availableBytes: 25 }), cpuTopology: () => 4 };
    const malformed = await measureLinux(fs, {}, 0, 0);
    expect(malformed.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'cgroup cpu constraint unavailable' });
    expect(malformed.memory.metric).toMatchObject({ kind: 'available', utilization: .75 });
    delete files['/sys/cgroup/work/cpu.max'];
    files['/sys/cgroup/work/cpu.max'] = '50000 100000\n';
    delete files['/sys/cgroup/work/cpu.stat'];
    const missingCounter = await measureLinux(fs, {}, 0, 0);
    expect(missingCounter.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'cgroup cpu constraint unavailable' });
    expect(Object.keys(missingCounter.baselines)).toHaveLength(0);
    expect(missingCounter.memory.metric).toMatchObject({ kind: 'available', utilization: .75 });
  });
});


describe('Linux CPU set constraints', () => {
  it('uses host fallback for a full CPU set and constrains a smaller CPU set', async () => {
    const mount = '32 23 0:29 / /sys/cgroup rw - cgroup2 cgroup rw\n';
    const files: Record<string, string> = {
      '/proc/self/cgroup': '0::/work\n', '/proc/self/mountinfo': mount,
      '/sys/cgroup/work/cpu.max': 'max 100000\n', '/sys/cgroup/work/cpuset.cpus.effective': '0-1\n', '/sys/cgroup/work/cpu.stat': 'usage_usec 100\n',
      '/sys/cgroup/work/memory.max': 'max\n', '/sys/cgroup/work/memory.current': '10\n',
      '/sys/cgroup/cpu.max': 'max 100000\n', '/sys/cgroup/cpuset.cpus.effective': '0-3\n', '/sys/cgroup/cpu.stat': 'cpu\n',
      '/sys/cgroup/memory.max': 'max\n', '/sys/cgroup/memory.current': '10\n', '/proc/stat': 'cpu 100 0 100 300\n',
    };
    const fs: LinuxFs = { read: async path => { const value = files[path]; if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return value; }, hostMemory: async () => ({ totalBytes: 100, availableBytes: 25 }), cpuTopology: () => 4 };
    const discovery = await discoverLinuxCgroup(fs);
    expect(discovery?.levels[0]).toMatchObject({ cpuLimit: 'finite', cpuCapacityCores: 2 });
    expect(discovery?.levels[1]).toMatchObject({ cpuLimit: 'unlimited', cpuCapacityCores: 4 });
    files['/sys/cgroup/work/cpu.max'] = '800000 100000\n';
    delete files['/sys/cgroup/work/cpuset.cpus.effective'];
    const capped = await discoverLinuxCgroup(fs);
    expect(capped?.levels[0]).toMatchObject({ cpuLimit: 'finite', cpuCapacityCores: 4 });
    files['/sys/cgroup/work/cpu.max'] = 'max 100000\n';
    files['/sys/cgroup/work/cpuset.cpus.effective'] = '0-3\n';
    files['/proc/stat'] = 'cpu 100 0 100 300\n';
    const fullFirst = await measureLinux(fs, {}, 0, 0);
    files['/proc/stat'] = 'cpu 150 0 150 400\n';
    const fullSecond = await measureLinux(fs, fullFirst.baselines, 2000, 2000);
    expect(fullSecond.cpu.metric).toMatchObject({ kind: 'available', capacityCores: 4, source: { kind: 'host' } });
    files['/sys/cgroup/work/cpuset.cpus.effective'] = '0-1\n';
    files['/sys/cgroup/work/cpu.stat'] = 'usage_usec 100\n';
    const limitedFirst = await measureLinux(fs, {}, 0, 0);
    files['/sys/cgroup/work/cpu.stat'] = 'usage_usec 110\n';
    const limitedSecond = await measureLinux(fs, limitedFirst.baselines, 2000, 2000);
    expect(limitedSecond.cpu.metric).toMatchObject({ kind: 'available', capacityCores: 2, source: { kind: 'cgroup-v2' } });
  });
});


describe('Linux CPU set-only constraints', () => {
  const mount = '32 23 0:29 / /sys/cgroup rw - cgroup2 cgroup rw\n';

  function fixture(cpuset: string | null, cpusetError?: string): { fs: LinuxFs; files: Record<string, string> } {
    const files: Record<string, string> = {
      '/proc/self/cgroup': '0::/work\n', '/proc/self/mountinfo': mount,
      '/sys/cgroup/work/cpu.stat': 'usage_usec 100\n', '/sys/cgroup/work/memory.max': 'max\n', '/sys/cgroup/work/memory.current': '10\n',
      '/sys/cgroup/cpu.max': 'max 100000\n', '/sys/cgroup/cpuset.cpus.effective': '0-3\n', '/sys/cgroup/cpu.stat': 'usage_usec 100\n',
      '/sys/cgroup/memory.max': 'max\n', '/sys/cgroup/memory.current': '10\n',
    };
    if (cpuset !== null) files['/sys/cgroup/work/cpuset.cpus.effective'] = cpuset;
    const fs: LinuxFs = {
      read: async path => {
        if (path.endsWith('/cpuset.cpus.effective') && path.startsWith('/sys/cgroup/work') && cpusetError) throw Object.assign(new Error(cpusetError), { code: cpusetError });
        const value = files[path];
        if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return value;
      },
      hostMemory: async () => ({ totalBytes: 100, availableBytes: 25 }),
      cpuTopology: () => 4,
    };
    return { fs, files };
  }

  it.each([null, '0-7'])('warms on a topology change with cpuset %s but not a memory change', async set => {
    const { fs, files } = fixture(set);
    let cores = 4;
    fs.cpuTopology = () => cores;
    files['/sys/cgroup/work/cpu.max'] = '800000 100000';
    const first = await measureLinux(fs);
    cores = 2;
    files['/sys/cgroup/work/cpu.stat'] = 'usage_usec 2000100';
    const changed = await measureLinux(fs, first.baselines, 2000, 2000);
    expect(changed.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    files['/sys/cgroup/work/memory.max'] = '1000';
    files['/sys/cgroup/work/cpu.stat'] = 'usage_usec 4000100';
    const recovered = await measureLinux(fs, changed.baselines, 4000, 2000);
    expect(recovered.cpu.metric).toMatchObject({ kind: 'available', capacityCores: 2, utilization: .5 });
  });

  it('uses a valid cpuset when cpu.max is absent', async () => {
    const { fs, files } = fixture('0-1');
    const first = await measureLinux(fs, {}, 0, 0);
    expect(first.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    files['/sys/cgroup/work/cpu.stat'] = 'usage_usec 1100\n';
    const second = await measureLinux(fs, first.baselines, 2000, 2000);
    expect(second.cpu.metric).toMatchObject({ kind: 'available', capacityCores: 2, source: { kind: 'cgroup-v2' } });
  });

  it('rejects malformed or unreadable cpuset data when cpu.max is absent', async () => {
    const malformed = await measureLinux(fixture('not-a-set').fs, {}, 0, 0);
    expect(malformed.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'cgroup cpu constraint unavailable' });
    const unreadable = await measureLinux(fixture(null, 'EACCES').fs, {}, 0, 0);
    expect(unreadable.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'cgroup cpu constraint unavailable' });
  });
});

describe('Linux subtree mount validity', () => {
  it('does not use host fallback for an unreadable subtree mount root', async () => {
    const fs: LinuxFs = {
      read: async path => path === '/proc/self/cgroup' ? '0::/slice/work\n' : path === '/proc/self/mountinfo' ? '32 23 0:29 /slice /sys/cgroup rw - cgroup2 cgroup rw\n' : (() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); })(),
      hostMemory: async () => ({ totalBytes: 100, availableBytes: 25 }),
      cpuTopology: () => 4,
    };
    const result = await measureLinux(fs, {}, 0, 0);
    expect(result.cpu.metric).toMatchObject({ kind: 'unavailable' });
    expect(result.memory.metric).toMatchObject({ kind: 'unavailable' });
  });
});


describe('Linux delegated controller absence', () => {
  it('uses the nearest visible finite ancestor when inner controller files are absent', async () => {
    const mount = '32 23 0:29 / /sys/cgroup rw - cgroup2 cgroup rw\n';
    const files: Record<string, string> = {
      '/proc/self/cgroup': '0::/user.slice/app.slice/worker\n', '/proc/self/mountinfo': mount,
      '/sys/cgroup/user.slice/cpu.max': '50000 100000\n', '/sys/cgroup/user.slice/cpuset.cpus.effective': '0-1\n', '/sys/cgroup/user.slice/cpu.stat': 'usage_usec 100\n', '/sys/cgroup/user.slice/memory.max': '1000\n', '/sys/cgroup/user.slice/memory.current': '900\n',
      '/sys/cgroup/user.slice/app.slice/cpu.stat': 'usage_usec 100\n', '/sys/cgroup/user.slice/app.slice/memory.current': '900\n',
      '/sys/cgroup/user.slice/app.slice/worker/cpu.stat': 'usage_usec 100\n', '/sys/cgroup/user.slice/app.slice/worker/memory.current': '900\n',
      '/sys/cgroup/memory.max': 'max\n', '/sys/cgroup/memory.current': '1\n', '/sys/cgroup/cpu.max': 'max 100000\n', '/sys/cgroup/cpuset.cpus.effective': '0-3\n', '/sys/cgroup/cpu.stat': 'usage_usec 100\n',
    };
    const fs: LinuxFs = { read: async path => { const value = files[path]; if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return value; }, hostMemory: async () => ({ totalBytes: 100, availableBytes: 25 }), cpuTopology: () => 4 };
    const first = await measureLinux(fs, {}, 0, 0);
    expect(first.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    files['/sys/cgroup/user.slice/cpu.stat'] = 'usage_usec 1100\n';
    files['/sys/cgroup/user.slice/app.slice/cpu.stat'] = 'usage_usec 1100\n';
    files['/sys/cgroup/user.slice/app.slice/worker/cpu.stat'] = 'usage_usec 1100\n';
    const second = await measureLinux(fs, first.baselines, 2000, 2000);
    expect(second.cpu.metric).toMatchObject({ kind: 'available', capacityCores: .5, source: { kind: 'cgroup-v2' } });
    expect(second.memory.metric).toMatchObject({ kind: 'available', utilization: .9 });
  });
});


describe('Linux read cancellation', () => {
  it('passes the observation signal to host CPU and memory reads', async () => {
    const signal = new AbortController().signal;
    let statMode: string | undefined;
    let statSignal: AbortSignal | undefined;
    let memorySignal: AbortSignal | undefined;
    const fs: LinuxFs = {
      read: async (path, _max, received, mode) => {
        if (path === '/proc/self/cgroup') return '0::/\n';
        if (path === '/proc/self/mountinfo') return '32 23 0:29 / /sys/cgroup rw - cgroup2 cgroup rw\n';
        if (path === '/proc/stat') {
          statMode = mode;
          statSignal = received;
          return 'cpu 100 0 100 300';
        }
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      hostMemory: async received => { memorySignal = received; return { totalBytes: 100, availableBytes: 25 }; },
      cpuTopology: () => 4,
    };
    await measureLinux(fs, {}, 0, 0, signal);
    expect(statMode).toBe('line');
    expect(statSignal).toBe(signal);
    expect(memorySignal).toBe(signal);
  });
});


describe('Linux source validity boundaries', () => {
  it('distinguishes root ENOENT from permission denial and detects overflow', async () => {
    const mount = '32 23 0:29 / /sys/cgroup rw - cgroup2 cgroup rw\n';
    const base: LinuxFs = { read: async path => { if (path === '/proc/self/cgroup') return '0::/\n'; if (path === '/proc/self/mountinfo') return mount; throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }, hostMemory: async () => ({ totalBytes: 100, availableBytes: 25 }), cpuTopology: () => 1 };
    const rootMissing = await measureLinux(base, {}, 0, 0);
    expect(rootMissing.memory.metric).toMatchObject({ kind: 'available', utilization: .75 });
    const denied: LinuxFs = { ...base, read: async path => { if (path === '/proc/self/cgroup') return '0::/\n'; if (path === '/proc/self/mountinfo') return mount; throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
    expect((await measureLinux(denied, {}, 0, 0)).memory.metric).toMatchObject({ kind: 'unavailable' });
    const dir = await mkdtemp(join(tmpdir(), 'squawk-host-')); const path = join(dir, 'large');
    try { await writeFile(path, '12345'); await expect(boundedReadForTest(path, 4)).rejects.toThrow('bounded read exceeded'); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('rejects depth exhaustion and membership changes during discovery', async () => {
    const deep = '/' + Array.from({ length: 16 }, (_, i) => `d${i}`).join('/'); const mount = '32 23 0:29 / /sys/cgroup rw - cgroup2 cgroup rw\n';
    const fs: LinuxFs = { read: async path => path === '/proc/self/cgroup' ? `0::${deep}\n` : path === '/proc/self/mountinfo' ? mount : 'max\n', hostMemory: async () => ({ totalBytes: 1, availableBytes: 1 }), cpuTopology: () => 1 };
    const discovery = await discoverLinuxCgroup(fs);
    expect(discovery?.levels).toHaveLength(16);
    expect(discovery?.reachedMountRoot).toBe(false);
    const acceptedPath = '/' + Array.from({ length: 15 }, (_, i) => `d${i}`).join('/');
    const accepted = await discoverLinuxCgroup({ ...fs, read: async path => path === '/proc/self/cgroup' ? `0::${acceptedPath}\n` : fs.read(path, 65536) });
    expect(accepted?.reachedMountRoot).toBe(true);
    let calls = 0; const changed: LinuxFs = { ...fs, read: async path => { if (path === '/proc/self/cgroup') { calls += 1; return `0::/a${calls > 1 ? '/changed' : ''}\n`; } return fs.read(path, 65536); } };
    expect(await discoverLinuxCgroup(changed)).toBeNull();
  });
});

describe('visible hierarchy boundaries', () => {
  function hierarchy(root: string, mount: string) {
    const files: Record<string, string> = {
      '/proc/self/cgroup': `0::${root === '/' ? '' : root}/work\n`,
      '/proc/self/mountinfo': `32 23 0:29 ${root} ${mount} rw - cgroup2 cgroup rw\n`,
      '/proc/stat': 'cpu 10 0 0 10\n',
    };
    for (const dir of [mount, posix.join(mount, 'work')]) {
      files[posix.join(dir, 'cpu.max')] = 'max 100000';
      files[posix.join(dir, 'cpu.stat')] = 'usage_usec 0';
      files[posix.join(dir, 'memory.max')] = 'max';
      files[posix.join(dir, 'memory.current')] = '110';
    }
    const fs: LinuxFs = {
      read: async path => {
        if (!(path in files)) throw Object.assign(new Error(), { code: 'ENOENT' });
        return files[path]!;
      },
      hostMemory: async () => ({ totalBytes: 1000, availableBytes: 900 }),
      cpuTopology: () => 4,
    };
    return { files, fs };
  }

  it('keeps the membership path distinct from a sibling without trailing space', async () => {
    const { fs, files } = hierarchy('/', '/cg');
    files['/proc/self/cgroup'] = '0::/work \n';
    files['/cg/work /memory.max'] = '200';
    files['/cg/work /memory.current'] = '150';
    expect((await measureLinux(fs)).memory.metric).toMatchObject({ totalBytes: 200, utilization: .75 });
  });

  it('times each cpu.stat independently of other scopes and slower sibling files', async () => {
    const { fs, files } = hierarchy('/', '/cg');
    files['/cg/work/cpu.max'] = files['/cg/cpu.max'] = '100000 100000';
    const first = await measureLinux(fs);
    files['/cg/work/cpu.stat'] = 'usage_usec 1450000';
    files['/cg/cpu.stat'] = 'usage_usec 1200000';
    const read = fs.read;
    let now = 2000;
    fs.read = async path => {
      if (path === '/cg/work/cpu.stat') now = 2900;
      if (path === '/cg/work/memory.current') {
        await new Promise<void>(resolve => setImmediate(resolve));
        now = 2950;
      }
      return read(path, 65536);
    };
    const next = await measureLinux(fs, first.baselines, 2000, 2000, undefined, () => now);
    expect(next.cpu.metric).toMatchObject({ kind: 'available', utilization: .5 });
    expect(Object.values(next.baselines).map(row => row.readAtMs)).toEqual([2900, 2950]);
    for (const at of [2900, 8900]) {
      const gap = await measureLinux(fs, next.baselines, 4000, 2000, undefined, () => at);
      expect(gap.cpu.metric).toMatchObject({ kind: 'unavailable', reason: 'warming' });
    }
  });

  it('accepts a process below a cgroup mount at slash', async () => {
    const { fs } = hierarchy('/', '/');
    const result = await measureLinux(fs);
    expect(result.memory.metric).toMatchObject({ kind: 'available', source: { kind: 'host' } });
    expect(result.cpu.metric).toMatchObject({ reason: 'warming' });
  });

  it('does not infer host capacity from max in a subtree, independently by metric', async () => {
    const { files, fs } = hierarchy('/slice', '/cg');
    const hidden = await measureLinux(fs);
    expect(hidden.cpu.metric).toMatchObject({ reason: 'cgroup cpu hierarchy unavailable' });
    expect(hidden.memory.metric.kind).toBe('unavailable');
    files['/cg/work/memory.max'] = '200';
    const memory = await measureLinux(fs);
    expect(memory.cpu.metric).toMatchObject({ reason: 'cgroup cpu hierarchy unavailable' });
    expect(memory.memory.metric).toMatchObject({ headroomBytes: 90, source: { scope: 'visible-subtree' }, headroomSource: { scope: 'visible-subtree' } });
    files['/cg/work/memory.max'] = 'max';
    files['/cg/work/cpu.max'] = '100000 100000';
    const first = await measureLinux(fs);
    files['/cg/work/cpu.stat'] = 'usage_usec 1000000';
    const cpu = await measureLinux(fs, first.baselines, 2000, 2000);
    expect(cpu.memory.metric.kind).toBe('unavailable');
    expect(cpu.cpu.metric).toMatchObject({ utilization: .5, source: { scope: 'visible-subtree' } });
  });

  it('selects the highest raw pressure before clamping utilization', async () => {
    const { files, fs } = hierarchy('/', '/cg');
    files['/cg/work/cpu.max'] = '100000 100000';
    files['/cg/cpu.max'] = '200000 100000';
    const first = await measureLinux(fs);
    files['/cg/work/cpu.stat'] = 'usage_usec 2200000';
    files['/cg/cpu.stat'] = 'usage_usec 4100000';
    const next = await measureLinux(fs, first.baselines, 2000, 2000);
    expect(next.cpu.metric).toMatchObject({ kind: 'available', utilization: 1, capacityCores: 1 });
  });

  it('reads only a complete bounded aggregate line and honors cancellation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'squawk-stat-'));
    const path = join(dir, 'stat');
    const line = 'cpu 10 0 0 10';
    try {
      await writeFile(path, `${line}\n${'x'.repeat(70000)}`);
      await expect(boundedReadForTest(path, 64, undefined, 'line')).resolves.toBe(line);
      await expect(boundedReadForTest(path, 4, undefined, 'line')).rejects.toThrow();
      await expect(boundedReadForTest(path, 64, AbortSignal.abort(), 'line')).rejects.toThrow('aborted');
      await writeFile(path, line);
      await expect(boundedReadForTest(path, 64, undefined, 'line')).rejects.toThrow();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
