import { open } from 'node:fs/promises';
import { totalmem, freemem, cpus } from 'node:os';

import { posix } from 'node:path';
import type { CpuResource, MemoryResource } from './host-resources.ts';

const { join, normalize } = posix;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_LEVELS = 16;

export type LinuxRead = (path: string, maxBytes: number, signal?: AbortSignal) => Promise<string>;
export type LinuxHostMemory = () => Promise<{ totalBytes: number; availableBytes: number }>;
export type LinuxCpuTopology = () => number;

export type LinuxFs = {
  read: LinuxRead;
  hostMemory: () => Promise<{ totalBytes: number; availableBytes: number }>;
  cpuTopology: LinuxCpuTopology;
};

export const realLinuxFs: LinuxFs = {
  read: boundedAsyncRead,
  hostMemory: async () => parseMemoryInfo(await boundedAsyncRead('/proc/meminfo', MAX_TEXT_BYTES)) ?? { totalBytes: 0, availableBytes: 0 },
  cpuTopology: () => Math.max(1, cpus().length),
};

export type CgroupLevel = {
  path: string;
  identity: string;
  memoryCurrent: number | null;
  memoryMax: number | null | undefined;
  cpuUsageUsec: number | null;
  cpuCapacityCores: number | null;
  cpuLimit: 'finite' | 'unlimited' | 'unavailable';
};

export type LinuxDiscovery = {
  mountPoint: string;
  scope: string;
  levels: CgroupLevel[];
  reachedMountRoot: boolean;
};

export type LinuxMetricSource = { kind: 'host' | 'cgroup-v2'; scope: string; identity: string };
export type LinuxCpuMeasurement = {
  counter: { primary: number; secondary?: number } | null;
  metric: { kind: 'available'; utilization: number; capacityCores: number; source: LinuxMetricSource } | { kind: 'unavailable'; reason: string };
  identity: string | null;
};
export type LinuxMemoryMeasurement = {
  metric: { kind: 'available'; usedBytes: number; totalBytes: number; availableBytes: number; utilization: number; headroomBytes: number; source: LinuxMetricSource; headroomSource?: LinuxMetricSource } | { kind: 'unavailable'; reason: string };
};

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

export function parseCpuMax(text: string, _fallbackCores: number): number | null | undefined {
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 2) return undefined;
  const quotaText = fields[0];
  const periodText = fields[1];
  if (!quotaText || !periodText) return undefined;
  const quota = quotaText === 'max' ? null : parseInteger(quotaText);
  const period = parseInteger(periodText);
  if (quota === undefined || period === null || period <= 0) return undefined;
  if (quota === null) return null;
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

function findMappedMount(text: string, relative: string | null): { mountPoint: string; root: string } | null {
  if (!relative) return null;
  const mounts = text.split('\n').map(parseMountLine).filter((mount): mount is { mountPoint: string; root: string } => mount !== null);
  const mapped = mounts.filter(mount => mount.root === '/' || relative === mount.root || relative.startsWith(`${mount.root}/`));
  return mapped.length === 1 ? mapped[0]! : null;
}
function parseMountLine(line: string): { mountPoint: string; root: string } | null {
  const separator = line.indexOf(' - '); if (separator < 0) return null;
  const pre = line.slice(0, separator).split(' '); const post = line.slice(separator + 3).split(' ');
  if (post[0] !== 'cgroup2' || pre.length < 5 || !pre[3] || !pre[4]) return null;
  const mountPoint = decodeMountField(pre[4]); const root = decodeMountField(pre[3]);
  return mountPoint?.startsWith('/') && root?.startsWith('/') ? { mountPoint, root } : null;
}

export async function discoverLinuxCgroup(fs: LinuxFs = realLinuxFs, signal?: AbortSignal): Promise<LinuxDiscovery | null> {
  let membership: string;
  let mounts: string;
  try { membership = await fs.read('/proc/self/cgroup', MAX_TEXT_BYTES, signal); mounts = await fs.read('/proc/self/mountinfo', MAX_TEXT_BYTES, signal); } catch { return null; }
  const relative = parseUnifiedCgroup(membership);
  const mount = findMappedMount(mounts, relative);
  if (!relative || !mount) return null;
  const relativeFromMount = mount.root === '/' ? relative : relative.slice(mount.root.length) || '/';
  const scope = normalize(relativeFromMount === '/' ? mount.mountPoint : join(mount.mountPoint, relativeFromMount.slice(1)));
  if (!isWithin(scope, mount.mountPoint)) return null;
  const levels: CgroupLevel[] = [];
  let path = scope;
  for (let depth = 0; depth < MAX_LEVELS && isWithin(path, mount.mountPoint); depth += 1) {
    levels.push(await readLevel(path, fs, signal));
    if (path === mount.mountPoint) break;
    path = posix.dirname(path);
  }
  let membershipAfter: string; let mountsAfter: string;
  try { membershipAfter = await fs.read('/proc/self/cgroup', MAX_TEXT_BYTES, signal); mountsAfter = await fs.read('/proc/self/mountinfo', MAX_TEXT_BYTES, signal); } catch { return null; }
  if (membershipAfter !== membership || mountsAfter !== mounts) return null;
  return { mountPoint: mount.mountPoint, scope, levels, reachedMountRoot: path === mount.mountPoint };
}

async function readLevel(path: string, fs: LinuxFs, signal?: AbortSignal): Promise<CgroupLevel> {
  const read = async (name: string): Promise<string | null> => { try { return await fs.read(join(path, name), MAX_TEXT_BYTES, signal); } catch { return null; } };
  const cpuMax = await read('cpu.max');
  const cpuset = await read('cpuset.cpus.effective');
  const cpusetCount = cpuset === null ? null : parseCpuSet(cpuset);
  const parsedCpuMax = cpuMax === null ? undefined : parseCpuMax(cpuMax, cpusetCount ?? fs.cpuTopology());
  const cpuLimit = cpuMax === null || parsedCpuMax === undefined ? 'unavailable' : parsedCpuMax === null ? 'unlimited' : 'finite';
  const capacity = cpuLimit === 'unavailable' ? null : cpuLimit === 'unlimited' && cpusetCount === null ? null : cpuLimit === 'unlimited' ? cpusetCount : Math.min(parsedCpuMax!, cpusetCount ?? parsedCpuMax!);
  const memoryMaxText = await read('memory.max');
  return {
    path,
    identity: `${path}|${cpuMax ?? 'missing'}|${cpuset ?? 'missing'}|${memoryMaxText ?? 'missing'}`,
    memoryCurrent: parseRequired(await read('memory.current')),
    memoryMax: memoryMaxText === null ? undefined : parseCgroupMax(memoryMaxText),
    cpuUsageUsec: parseCpuUsage(await read('cpu.stat')),
    cpuCapacityCores: capacity,
    cpuLimit,
  };
}

function parseRequired(text: string | null): number | null { return text === null ? null : parseInteger(text); }
function parseCpuUsage(text: string | null): number | null {
  if (text === null) return null;
  const line = text.split('\n').find(value => /^usage_usec\s+/.test(value));
  return line ? parseInteger(line.replace(/^usage_usec\s+/, '')) : null;
}
function isWithin(path: string, root: string): boolean { return path === root || path.startsWith(`${root}/`); }

export type CpuBaseline = { primary: number; secondary?: number };
export type LinuxMeasurement = { cpu: LinuxCpuMeasurement; memory: LinuxMemoryMeasurement; baselines: Record<string, CpuBaseline> };

export async function measureLinux(fs: LinuxFs = realLinuxFs, baselines: Record<string, CpuBaseline> = {}, nowMs = 0, elapsedMs = 0, signal?: AbortSignal): Promise<LinuxMeasurement> {
  let membership: string;
  try { membership = await fs.read('/proc/self/cgroup', MAX_TEXT_BYTES, signal); } catch { return unknownLinuxMeasurement(); }
  if (!parseUnifiedCgroup(membership)) return unknownLinuxMeasurement();
  const discovery = await discoverLinuxCgroup(fs, signal);
  if (!discovery || !discovery.reachedMountRoot) return unknownLinuxMeasurement();
  const memory = await measureMemory(fs, discovery);
  const cpu = await measureCpu(fs, discovery, elapsedMs >= 6_000 ? {} : baselines, elapsedMs);
  return { cpu: cpu.measurement, memory, baselines: cpu.baselines };
}

function unknownLinuxMeasurement(): LinuxMeasurement {
  return { cpu: { counter: null, metric: { kind: 'unavailable', reason: 'Linux cgroup discovery unavailable' }, identity: null }, memory: { metric: { kind: 'unavailable', reason: 'Linux cgroup discovery unavailable' } }, baselines: {} };
}

async function measureMemory(fs: LinuxFs, discovery: LinuxDiscovery | null): Promise<LinuxMemoryMeasurement> {
  const unreadable = discovery?.levels.some(level => level.memoryMax === undefined && level.path !== discovery.mountPoint) ?? false;
  if (unreadable) return { metric: { kind: 'unavailable', reason: 'constrained memory limit unavailable' } };
  const constrained = discovery?.levels.filter(level => level.memoryMax !== null) ?? [];
  if (constrained.length > 0) {
    const valid = constrained.filter(level => level.memoryMax !== null && level.memoryMax !== undefined && level.memoryMax > 0 && level.memoryCurrent !== null);
    if (valid.length !== constrained.length) return { metric: { kind: 'unavailable', reason: 'constrained counters unavailable' } };
    let pressure = valid[0]!; let pressureValue = -1; let headroom = valid[0]!; let headroomValue = Number.MAX_SAFE_INTEGER;
    for (const level of valid) {
      const utilization = Math.min(1, level.memoryCurrent! / level.memoryMax!);
      const available = Math.max(0, level.memoryMax! - Math.min(level.memoryMax!, level.memoryCurrent!));
      if (utilization > pressureValue) { pressure = level; pressureValue = utilization; }
      if (available < headroomValue) { headroom = level; headroomValue = available; }
    }
    const totalBytes = pressure.memoryMax!; const usedBytes = Math.min(totalBytes, pressure.memoryCurrent!);
    return { metric: { kind: 'available', usedBytes, totalBytes, availableBytes: totalBytes - usedBytes, utilization: pressureValue, headroomBytes: headroomValue, source: opaqueSource('cgroup-v2', pressure.identity), headroomSource: opaqueSource('cgroup-v2', headroom.identity) } };
  }
  let memory: { totalBytes: number; availableBytes: number };
  try { memory = await fs.hostMemory(); } catch { return { metric: { kind: 'unavailable', reason: 'host memory unavailable' } }; }
  if (!Number.isSafeInteger(memory.totalBytes) || !Number.isSafeInteger(memory.availableBytes) || memory.totalBytes <= 0 || memory.availableBytes < 0) return { metric: { kind: 'unavailable', reason: 'host memory invalid' } };
  const availableBytes = Math.min(memory.totalBytes, memory.availableBytes); const usedBytes = memory.totalBytes - availableBytes;
  return { metric: { kind: 'available', usedBytes, totalBytes: memory.totalBytes, availableBytes, utilization: usedBytes / memory.totalBytes, headroomBytes: availableBytes, source: opaqueSource('host', 'host-memory') } };
}

function opaqueSource(kind: 'host' | 'cgroup-v2', identity: string): LinuxMetricSource { return { kind, scope: kind === 'host' ? 'host' : 'constrained', identity: kind === 'host' ? identity : `cgroup-${stableHash(identity)}` }; }
function stableHash(value: string): string { let hash = 2166136261; for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619); return (hash >>> 0).toString(16); }

async function measureCpu(fs: LinuxFs, discovery: LinuxDiscovery | null, baselines: Record<string, CpuBaseline>, elapsedMs: number): Promise<{ measurement: LinuxCpuMeasurement; baselines: Record<string, CpuBaseline> }> {
  if (hasInvalidCpuScope(discovery)) return unavailableCpu('cgroup cpu constraint unavailable');
  const constrained = discovery?.levels.filter(level => level.cpuCapacityCores !== null && level.cpuLimit === 'finite') ?? [];
  if (constrained.length > 0) return measureConstrainedCpu(constrained, baselines, elapsedMs);
  return measureHostCpu(fs, baselines, elapsedMs);
}
function hasInvalidCpuScope(discovery: LinuxDiscovery | null): boolean {
  return discovery?.levels.some(level => level.path !== discovery.mountPoint && (level.cpuLimit === 'unavailable' || level.cpuLimit === 'finite' && level.cpuUsageUsec === null)) ?? false;
}
function unavailableCpu(reason: string): { measurement: LinuxCpuMeasurement; baselines: Record<string, CpuBaseline> } {
  return { measurement: { counter: null, metric: { kind: 'unavailable', reason }, identity: null }, baselines: {} };
}
function measureConstrainedCpu(levels: CgroupLevel[], baselines: Record<string, CpuBaseline>, elapsedMs: number): { measurement: LinuxCpuMeasurement; baselines: Record<string, CpuBaseline> } {
  let best: { level: CgroupLevel; utilization: number } | null = null; const next: Record<string, CpuBaseline> = {};
  for (const level of levels) {
    const counter = level.cpuUsageUsec!; const prior = baselines[level.identity]; next[level.identity] = { primary: counter };
    if (!prior || counter < prior.primary || elapsedMs <= 0 || level.cpuCapacityCores! <= 0) continue;
    const utilization = (counter - prior.primary) / (elapsedMs * 1000 * level.cpuCapacityCores!);
    if (Number.isFinite(utilization) && utilization >= 0 && (!best || utilization > best.utilization)) best = { level, utilization: Math.min(1, utilization) };
  }
  if (!best) return { measurement: { counter: null, metric: { kind: 'unavailable', reason: 'warming' }, identity: null }, baselines: next };
  return { measurement: { counter: next[best.level.identity]!, metric: { kind: 'available', utilization: best.utilization, capacityCores: best.level.cpuCapacityCores!, source: opaqueSource('cgroup-v2', best.level.identity) }, identity: best.level.identity }, baselines: next };
}
async function measureHostCpu(fs: LinuxFs, baselines: Record<string, CpuBaseline>, elapsedMs: number): Promise<{ measurement: LinuxCpuMeasurement; baselines: Record<string, CpuBaseline> }> {
  let stat: CpuCounter | null; try { stat = parseProcStatCpu(await fs.read('/proc/stat', MAX_TEXT_BYTES)); } catch { stat = null; }
  if (!stat) return unavailableCpu('host cpu unavailable');
  const identity = `host-cpu:${fs.cpuTopology()}`; const prior = baselines[identity]; const next = { [identity]: { primary: stat.total, secondary: stat.idle } };
  if (!prior || stat.total < prior.primary || stat.idle < (prior.secondary ?? prior.primary) || elapsedMs <= 0) return { measurement: { counter: next[identity]!, metric: { kind: 'unavailable', reason: 'warming' }, identity }, baselines: next };
  const totalDelta = stat.total - prior.primary; const busyDelta = totalDelta - (stat.idle - (prior.secondary ?? prior.primary));
  if (totalDelta <= 0 || busyDelta < 0) return { measurement: { counter: next[identity]!, metric: { kind: 'unavailable', reason: 'cpu interval invalid' }, identity }, baselines: next };
  return { measurement: { counter: next[identity]!, metric: { kind: 'available', utilization: Math.min(1, busyDelta / totalDelta), capacityCores: fs.cpuTopology(), source: opaqueSource('host', 'host-cpu') }, identity }, baselines: next };
}

export type PortableCpuState = { total: number; idle: number };
export function measurePortable(kind: 'darwin' | 'win32', previous?: PortableCpuState, rows = cpus()): { cpu: CpuResource; memory: MemoryResource; state: PortableCpuState } { const total = rows.reduce((sum, row) => sum + row.times.user + row.times.nice + row.times.sys + row.times.irq + row.times.idle, 0); const idle = rows.reduce((sum, row) => sum + row.times.idle, 0); const state = { total, idle };
  const cpu = !previous || total <= previous.total || idle < previous.idle ? { kind: 'unavailable' as const, reason: 'warming' } : { kind: 'available' as const, utilization: Math.min(1, (total - previous.total - (idle - previous.idle)) / (total - previous.total)), capacityCores: Math.max(1, rows.length), source: { kind: 'host' as const, scope: 'host', identity: `${kind}-cpu` } };
  const totalBytes = totalmem(); const availableBytes = Math.min(totalBytes, freemem()); const usedBytes = totalBytes - availableBytes;
  return { cpu, memory: { kind: 'available', usedBytes, totalBytes, availableBytes, utilization: usedBytes / totalBytes, headroomBytes: availableBytes, source: { kind: 'host', scope: 'host', identity: `${kind}-memory` } }, state };
}

async function boundedAsyncRead(path: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error('aborted');
  const handle = await open(path, 'r');
  try { const buffer = Buffer.allocUnsafe(maxBytes); const result = await handle.read(buffer, 0, maxBytes, 0); if (signal?.aborted) throw new Error('aborted'); return buffer.subarray(0, result.bytesRead).toString('utf8'); }
  finally { await handle.close(); }
}
