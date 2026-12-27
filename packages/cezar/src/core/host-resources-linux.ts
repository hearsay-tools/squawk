import { closeSync, openSync, readSync } from 'node:fs';
import { totalmem, freemem, cpus } from 'node:os';
import { posix } from 'node:path';

const { join, normalize } = posix;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_LEVELS = 16;

export type LinuxRead = (path: string, maxBytes: number) => string;
export type LinuxHostMemory = () => { totalBytes: number; availableBytes: number };
export type LinuxCpuTopology = () => number;

export type LinuxFs = {
  read: LinuxRead;
  hostMemory: LinuxHostMemory;
  cpuTopology: LinuxCpuTopology;
};

export const realLinuxFs: LinuxFs = {
  read: boundedRead,
  hostMemory: () => ({ totalBytes: totalmem(), availableBytes: freemem() }),
  cpuTopology: () => Math.max(1, cpus().length),
};

export type CgroupLevel = {
  path: string;
  identity: string;
  memoryCurrent: number | null;
  memoryMax: number | null | undefined;
  cpuUsageUsec: number | null;
  cpuCapacityCores: number | null;
};

export type LinuxDiscovery = {
  mountPoint: string;
  scope: string;
  levels: CgroupLevel[];
};

export type LinuxMetricSource = { kind: 'host' | 'cgroup-v2'; scope: string; identity: string };
export type LinuxCpuMeasurement = {
  counter: { primary: number; secondary?: number } | null;
  metric: { kind: 'available'; utilization: number; capacityCores: number; source: LinuxMetricSource } | { kind: 'unavailable'; reason: string };
  identity: string | null;
};
export type LinuxMemoryMeasurement = {
  metric: { kind: 'available'; usedBytes: number; totalBytes: number; availableBytes: number; utilization: number; headroomBytes: number; source: LinuxMetricSource } | { kind: 'unavailable'; reason: string };
};

export type LinuxMeasurement = { cpu: LinuxCpuMeasurement; memory: LinuxMemoryMeasurement };

type CpuCounter = { total: number; idle: number };

export function parseInteger(text: string): number | null {
  const value = text.trim();
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function parseProcStatCpu(text: string): CpuCounter | null {
  const line = text.split('\n').find(value => /^cpu\s/.test(value));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1).map(Number);
  if (fields.length < 4 || fields.some(value => !Number.isSafeInteger(value) || value < 0)) return null;
  const total = fields.reduce((sum, value) => sum + value, 0);
  const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
  return Number.isSafeInteger(total) && idle <= total ? { total, idle } : null;
}

export function parseMemoryInfo(text: string): { totalBytes: number; availableBytes: number } | null {
  const values = new Map<string, number>();
  for (const line of text.split('\n')) {
    const match = /^(MemTotal|MemAvailable):\s+(\d+)\s+kB\s*$/.exec(line);
    if (!match) continue;
    const raw = match[2];
    const key = match[1];
    if (!raw || !key) continue;
    const value = parseInteger(raw);
    const bytes = value === null ? null : value * 1024;
    if (bytes !== null && Number.isSafeInteger(bytes)) {
      if (values.has(key)) return null;
      values.set(key, bytes);
    }
  }
  const totalBytes = values.get('MemTotal');
  const availableBytes = values.get('MemAvailable');
  if (totalBytes === undefined || availableBytes === undefined || totalBytes <= 0 || availableBytes < 0) return null;
  return { totalBytes, availableBytes: Math.min(totalBytes, availableBytes) };
}

export function parseCgroupMax(text: string): number | null | undefined {
  const value = text.trim();
  if (value === 'max') return null;
  const parsed = parseInteger(value);
  return parsed === null ? undefined : parsed;
}

export function parseCpuMax(text: string, fallbackCores: number): number | null | undefined {
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 2) return undefined;
  const quotaText = fields[0];
  const periodText = fields[1];
  if (!quotaText || !periodText) return undefined;
  const quota = quotaText === 'max' ? null : parseInteger(quotaText);
  const period = parseInteger(periodText);
  if (quota === undefined || period === null || period <= 0) return undefined;
  if (quota === null) return fallbackCores > 0 ? fallbackCores : null;
  return quota > 0 ? quota / period : undefined;
}

export function parseCpuSet(text: string): number | null {
  let count = 0;
  for (const part of text.trim().split(',')) {
    if (!/^\d+(?:-\d+)?$/.test(part)) return null;
    const [startText, endText = startText] = part.split('-');
    const start = Number(startText);
    const end = Number(endText);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
    count += end - start + 1;
  }
  return count > 0 ? count : null;
}

export function parseUnifiedCgroup(text: string): string | null {
  const line = text.split('\n').find(value => value.startsWith('0::'));
  if (!line) return null;
  const path = line.slice(3).trim();
  if (!path.startsWith('/') || path.split('/').some(part => part === '..')) return null;
  return normalize(path);
}

export function findCgroup2Mount(text: string): { mountPoint: string; root: string } | null {
  for (const line of text.split('\n')) {
    const separator = line.indexOf(' - ');
    if (separator < 0) continue;
    const pre = line.slice(0, separator).split(' ');
    const post = line.slice(separator + 3).split(' ');
    if (post[0] !== 'cgroup2' || pre.length < 5) continue;
    const mountPointText = pre[4];
    const rootText = pre[3];
    if (!mountPointText || !rootText) continue;
    const mountPoint = decodeMountField(mountPointText);
    const root = decodeMountField(rootText);
    if (mountPoint?.startsWith('/') && root?.startsWith('/')) return { mountPoint, root };
  }
  return null;
}

function decodeMountField(value: string): string | null {
  try {
    return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  } catch { return null; }
}

export function discoverLinuxCgroup(fs: LinuxFs = realLinuxFs): LinuxDiscovery | null {
  let membership: string;
  let mounts: string;
  try { membership = fs.read('/proc/self/cgroup', MAX_TEXT_BYTES); mounts = fs.read('/proc/self/mountinfo', MAX_TEXT_BYTES); } catch { return null; }
  const relative = parseUnifiedCgroup(membership);
  const mount = findCgroup2Mount(mounts);
  if (!relative || !mount) return null;
  if (mount.root !== '/' && !(relative === mount.root || relative.startsWith(`${mount.root}/`))) return null;
  const relativeFromMount = mount.root === '/' ? relative : relative.slice(mount.root.length) || '/';
  const scope = normalize(relativeFromMount === '/' ? mount.mountPoint : join(mount.mountPoint, relativeFromMount.slice(1)));
  if (!isWithin(scope, mount.mountPoint)) return null;
  const levels: CgroupLevel[] = [];
  let path = scope;
  for (let depth = 0; depth < MAX_LEVELS && isWithin(path, mount.mountPoint); depth += 1) {
    levels.push(readLevel(path, fs));
    if (path === mount.mountPoint) break;
    path = posix.dirname(path);
  }
  return { mountPoint: mount.mountPoint, scope, levels };
}

function readLevel(path: string, fs: LinuxFs): CgroupLevel {
  const read = (name: string): string | null => { try { return fs.read(join(path, name), MAX_TEXT_BYTES); } catch { return null; } };
  const cpuMax = read('cpu.max');
  const cpuset = read('cpuset.cpus.effective');
  const cpusetCount = parseCpuSet(cpuset ?? '');
  const capacity = cpuMax === null || (cpuMax.trim().startsWith('max') && cpusetCount === null) ? null : parseCpuMax(cpuMax, cpusetCount ?? fs.cpuTopology());
  const memoryMaxText = read('memory.max');
  return {
    path,
    identity: `${path}|${cpuMax ?? 'missing'}|${cpuset ?? 'missing'}|${memoryMaxText ?? 'missing'}`,
    memoryCurrent: parseRequired(read('memory.current')),
    memoryMax: memoryMaxText === null ? undefined : parseCgroupMax(memoryMaxText),
    cpuUsageUsec: parseCpuUsage(read('cpu.stat')),
    cpuCapacityCores: capacity === undefined ? null : capacity,
  };
}

function parseRequired(text: string | null): number | null { return text === null ? null : parseInteger(text); }
function parseCpuUsage(text: string | null): number | null {
  if (text === null) return null;
  const line = text.split('\n').find(value => /^usage_usec\s+/.test(value));
  return line ? parseInteger(line.replace(/^usage_usec\s+/, '')) : null;
}
function isWithin(path: string, root: string): boolean { return path === root || path.startsWith(`${root}/`); }

export function measureLinux(fs: LinuxFs = realLinuxFs, previous?: { identity: string; counter: number; secondary?: number; atMs: number }, nowMs = 0, elapsedMs = 0): LinuxMeasurement {
  const discovery = discoverLinuxCgroup(fs);
  const memory = measureMemory(fs, discovery);
  const cpu = measureCpu(fs, discovery, previous, elapsedMs);
  return { cpu, memory };
}

function measureMemory(fs: LinuxFs, discovery: LinuxDiscovery | null): LinuxMemoryMeasurement {
  const unreadable = discovery?.levels.some(level => level.memoryMax === undefined) ?? false;
  if (unreadable) return { metric: { kind: 'unavailable', reason: 'constrained memory limit unavailable' } };
  const constrained = discovery?.levels.filter(level => level.memoryMax !== null) ?? [];
  if (constrained.length > 0) {
    const valid = constrained.filter(level => level.memoryMax !== null && level.memoryMax !== undefined && level.memoryMax > 0 && level.memoryCurrent !== null);
    if (valid.length !== constrained.length) return { metric: { kind: 'unavailable', reason: 'constrained counters unavailable' } };
    const limiting = valid.reduce((best, level) => {
      const utilization = Math.min(1, level.memoryCurrent! / level.memoryMax!);
      return utilization > best.utilization ? { level, utilization } : best;
    }, { level: valid[0], utilization: -1 });
    if (!limiting.level) return { metric: { kind: 'unavailable', reason: 'constrained counters unavailable' } };
    const totalBytes = limiting.level.memoryMax!;
    const usedBytes = Math.min(totalBytes, limiting.level.memoryCurrent!);
    return { metric: { kind: 'available', usedBytes, totalBytes, availableBytes: totalBytes - usedBytes, utilization: limiting.utilization, headroomBytes: totalBytes - usedBytes, source: { kind: 'cgroup-v2', scope: limiting.level.path, identity: limiting.level.identity } } };
  }
  let memory: { totalBytes: number; availableBytes: number };
  try { memory = fs.hostMemory(); } catch { return { metric: { kind: 'unavailable', reason: 'host memory unavailable' } }; }
  if (!Number.isSafeInteger(memory.totalBytes) || !Number.isSafeInteger(memory.availableBytes) || memory.totalBytes <= 0 || memory.availableBytes < 0) return { metric: { kind: 'unavailable', reason: 'host memory invalid' } };
  const availableBytes = Math.min(memory.totalBytes, memory.availableBytes);
  const usedBytes = memory.totalBytes - availableBytes;
  return { metric: { kind: 'available', usedBytes, totalBytes: memory.totalBytes, availableBytes, utilization: usedBytes / memory.totalBytes, headroomBytes: availableBytes, source: { kind: 'host', scope: 'host', identity: 'host-memory' } } };
}

function measureConstrainedCpu(levels: CgroupLevel[], previous: { identity: string; counter: number; secondary?: number; atMs: number } | undefined, elapsedMs: number): LinuxCpuMeasurement {
  let best: { level: CgroupLevel; utilization: number } | null = null;
  for (const level of levels) {
    if (!previous || previous.identity !== level.identity || level.cpuUsageUsec! < previous.counter || elapsedMs <= 0 || level.cpuCapacityCores! <= 0) return { counter: { primary: level.cpuUsageUsec! }, metric: { kind: 'unavailable', reason: 'warming' }, identity: level.identity };
    const utilization = (level.cpuUsageUsec! - previous.counter) / (elapsedMs * 1000 * level.cpuCapacityCores!);
    if (!Number.isFinite(utilization) || utilization < 0) continue;
    const candidate = { level, utilization: Math.min(1, utilization) };
    if (!best || candidate.utilization > best.utilization) best = candidate;
  }
  if (!best) return { counter: null, metric: { kind: 'unavailable', reason: 'cgroup cpu counters invalid' }, identity: null };
  return { counter: { primary: best.level.cpuUsageUsec! }, metric: { kind: 'available', utilization: best.utilization, capacityCores: best.level.cpuCapacityCores!, source: { kind: 'cgroup-v2', scope: best.level.path, identity: best.level.identity } }, identity: best.level.identity };
}

function measureCpu(fs: LinuxFs, discovery: LinuxDiscovery | null, previous: { identity: string; counter: number; secondary?: number; atMs: number } | undefined, elapsedMs: number): LinuxCpuMeasurement {
  const constrained = discovery?.levels.filter(level => level.cpuCapacityCores !== null && level.cpuUsageUsec !== null) ?? [];
  if (constrained.length > 0) return measureConstrainedCpu(constrained, previous, elapsedMs);
  let stat: CpuCounter | null;
  try { stat = parseProcStatCpu(fs.read('/proc/stat', MAX_TEXT_BYTES)); } catch { stat = null; }
  if (!stat) return { counter: null, metric: { kind: 'unavailable', reason: 'host cpu unavailable' }, identity: null };
  const identity = 'host-cpu';
  if (!previous || previous.identity !== identity || stat.total < previous.counter || stat.idle < (previous.secondary ?? previous.counter) || elapsedMs <= 0) return { counter: { primary: stat.total, secondary: stat.idle }, metric: { kind: 'unavailable', reason: 'warming' }, identity };
  const previousIdle = previous.secondary ?? previous.counter;
  const totalDelta = stat.total - previous.counter;
  const busyDelta = Math.max(0, totalDelta - Math.max(0, stat.idle - previousIdle));
  if (totalDelta <= 0) return { counter: { primary: stat.total, secondary: stat.idle }, metric: { kind: 'unavailable', reason: 'cpu interval invalid' }, identity };
  const capacity = fs.cpuTopology();
  return { counter: { primary: stat.total, secondary: stat.idle }, metric: { kind: 'available', utilization: Math.min(1, busyDelta / totalDelta), capacityCores: capacity, source: { kind: 'host', scope: 'host', identity } }, identity };
}

function boundedRead(path: string, maxBytes: number): string {
  const fd = openSync(path, 'r');
  try { const buffer = Buffer.allocUnsafe(maxBytes); const bytes = readSync(fd, buffer, 0, maxBytes, 0); return buffer.subarray(0, bytes).toString('utf8'); }
  finally { closeSync(fd); }
}
