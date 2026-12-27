import { open } from 'node:fs/promises';
import { totalmem, freemem, cpus } from 'node:os';

import { posix } from 'node:path';
import type { CpuResource, MemoryResource } from './host-resources.ts';

const { join, normalize } = posix;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_LEVELS = 16;

export type LinuxRead = (path: string, maxBytes: number, signal?: AbortSignal, mode?: 'line') => Promise<string>;
export type LinuxHostMemory = (signal?: AbortSignal) => Promise<{ totalBytes: number; availableBytes: number }>;
export type LinuxCpuTopology = () => number;

export type LinuxFs = {
  read: LinuxRead;
  hostMemory: LinuxHostMemory;
  cpuTopology: LinuxCpuTopology;
};

export const realLinuxFs: LinuxFs = {
  read: boundedAsyncRead,
  hostMemory: async signal => parseMemoryInfo(await boundedAsyncRead('/proc/meminfo', MAX_TEXT_BYTES, signal)) ?? { totalBytes: 0, availableBytes: 0 },
  cpuTopology: () => Math.max(1, cpus().length),
};

export type CgroupLevel = {
  path: string;
  identity: string;
  cpuIdentity: string;
  memoryCurrent: number | null;
  memoryMax: number | null | undefined;
  memoryLimit: 'finite' | 'unlimited' | 'absent' | 'unavailable';
  cpuUsageUsec: number | null;
  cpuReadAtMs: number;
  cpuCapacityCores: number | null;
  cpuLimit: 'finite' | 'unlimited' | 'absent' | 'unavailable';
};

export type LinuxDiscovery = {
  mountPoint: string;
  mountRoot: string;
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
  const total = fields.slice(0, 8).reduce((sum, value) => sum + value, 0);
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
  if (quotaText !== 'max' && quota === null) return undefined;
  if (period === null || period <= 0) return undefined;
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
  const path = line.slice(3);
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

export async function discoverLinuxCgroup(fs: LinuxFs = realLinuxFs, signal?: AbortSignal, monotonicMs = () => 0): Promise<LinuxDiscovery | null> {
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
    levels.push(await readLevel(path, fs, monotonicMs, signal));
    if (path === mount.mountPoint) break;
    path = posix.dirname(path);
  }
  let membershipAfter: string; let mountsAfter: string;
  try { membershipAfter = await fs.read('/proc/self/cgroup', MAX_TEXT_BYTES, signal); mountsAfter = await fs.read('/proc/self/mountinfo', MAX_TEXT_BYTES, signal); } catch { return null; }
  if (membershipAfter !== membership || mountsAfter !== mounts) return null;
  return { mountPoint: mount.mountPoint, mountRoot: mount.root, scope, levels, reachedMountRoot: levels.at(-1)?.path === mount.mountPoint };
}

type FieldResult = { state: 'ok'; value: string } | { state: 'absent' | 'unavailable' };
async function readLevel(path: string, fs: LinuxFs, monotonicMs: () => number, signal?: AbortSignal): Promise<CgroupLevel> {
  const read = (name: string) => readLevelField(path, name, fs, signal);
  const counter = read('cpu.stat').then(field => ({ field, readAtMs: monotonicMs() }));
  const [cpuMaxRead, cpusetRead, stat, memoryMaxRead, memoryCurrentRead] = await Promise.all([read('cpu.max'), read('cpuset.cpus.effective'), counter, read('memory.max'), read('memory.current')]);
  const topology = fs.cpuTopology();
  const cpu = deriveCpuLevel(cpuMaxRead, cpusetRead, stat.field, topology);
  const memory = deriveMemoryLevel(memoryMaxRead, memoryCurrentRead);
  const cpuIdentity = JSON.stringify([path, topology, cpu.cpuCapacityCores, cpu.rawMax, cpu.rawSet]);
  return { path, identity: `${path}|${memory.rawMax}`, cpuIdentity, cpuReadAtMs: stat.readAtMs, ...cpu, ...memory };
}
function deriveCpuLevel(cpuMaxRead: FieldResult, cpusetRead: FieldResult, cpuStatRead: FieldResult, topology: number): Pick<CgroupLevel, 'cpuUsageUsec' | 'cpuCapacityCores' | 'cpuLimit'> & { rawMax: string; rawSet: string } {
  const rawMax = cpuMaxRead.state === 'ok' ? cpuMaxRead.value : 'missing';
  const rawSet = cpusetRead.state === 'ok' ? cpusetRead.value : 'missing';
  const cpusetCount = cpusetRead.state === 'ok' ? parseCpuSet(cpusetRead.value) : null;
  const cpusetMalformed = cpusetRead.state === 'ok' && cpusetCount === null;
  const parsed = cpuMaxRead.state === 'ok' ? parseCpuMax(cpuMaxRead.value, cpusetCount ?? topology) : undefined;
  const cpuLimit = resolveCpuLimit(cpuMaxRead, cpusetRead, parsed, cpusetCount, cpusetMalformed, topology);
  const capacity = cpuLimit === 'unavailable' || cpuLimit === 'absent'
    ? null
    : cpuLimit === 'unlimited'
      ? topology
      : Math.min(topology, parsed ?? topology, cpusetCount ?? topology);
  return { rawMax, rawSet, cpuUsageUsec: cpuStatRead.state === 'ok' ? parseCpuUsage(cpuStatRead.value) : null, cpuCapacityCores: capacity, cpuLimit };
}
function deriveMemoryLevel(memoryMaxRead: FieldResult, memoryCurrentRead: FieldResult): Pick<CgroupLevel, 'memoryCurrent' | 'memoryMax' | 'memoryLimit'> & { rawMax: string } {
  const rawMax = memoryMaxRead.state === 'ok' ? memoryMaxRead.value : 'missing'; const parsed = memoryMaxRead.state === 'ok' ? parseCgroupMax(memoryMaxRead.value) : undefined;
  const memoryLimit = memoryMaxRead.state === 'absent' ? 'absent' : memoryMaxRead.state === 'unavailable' || parsed === undefined ? 'unavailable' : parsed === null ? 'unlimited' : 'finite';
  return { rawMax, memoryCurrent: memoryCurrentRead.state === 'ok' ? parseInteger(memoryCurrentRead.value) : null, memoryMax: memoryLimit === 'finite' ? parsed! : memoryLimit === 'unlimited' ? null : undefined, memoryLimit };
}
async function readLevelField(path: string, name: string, fs: LinuxFs, signal: AbortSignal | undefined): Promise<FieldResult> {
  try { return { state: 'ok', value: await fs.read(join(path, name), MAX_TEXT_BYTES, signal) }; }
  catch (error) { return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unavailable' }; }
}
function resolveCpuLimit(cpuMax: FieldResult, cpuset: FieldResult, parsed: number | null | undefined, cpusetCount: number | null, cpusetMalformed: boolean, topology: number): CgroupLevel['cpuLimit'] {
  if (cpuMax.state === 'unavailable' || cpusetMalformed || cpusetCount === null && cpuset.state === 'unavailable') return 'unavailable';
  if (cpuMax.state === 'absent') {
    if (cpuset.state !== 'ok' || cpusetCount === null) return cpuset.state === 'absent' ? 'absent' : 'unavailable';
    return cpusetCount >= topology ? 'unlimited' : 'finite';
  }
  if (parsed === undefined) return 'unavailable';
  if (parsed === null) return cpusetCount === null || cpusetCount >= topology ? 'unlimited' : 'finite';
  return 'finite';
}

function parseCpuUsage(text: string | null): number | null {
  if (text === null) return null;
  const line = text.split('\n').find(value => /^usage_usec\s+/.test(value));
  return line ? parseInteger(line.replace(/^usage_usec\s+/, '')) : null;
}
function isWithin(path: string, root: string): boolean { return path === root || path.startsWith(root === '/' ? '/' : `${root}/`); }

export type CpuBaseline = { primary: number; secondary?: number; readAtMs?: number };
export type LinuxMeasurement = { cpu: LinuxCpuMeasurement; memory: LinuxMemoryMeasurement; baselines: Record<string, CpuBaseline> };

export async function measureLinux(fs: LinuxFs = realLinuxFs, baselines: Record<string, CpuBaseline> = {}, nowMs = 0, elapsedMs = 0, signal?: AbortSignal, monotonicMs = () => nowMs): Promise<LinuxMeasurement> {
  let membership: string;
  try { membership = await fs.read('/proc/self/cgroup', MAX_TEXT_BYTES, signal); } catch { return unknownLinuxMeasurement(); }
  if (!parseUnifiedCgroup(membership)) return unknownLinuxMeasurement();
  const discovery = await discoverLinuxCgroup(fs, signal, monotonicMs);
  if (!discovery || !discovery.reachedMountRoot) return unknownLinuxMeasurement();
  const memory = await measureMemory(fs, discovery, signal);
  const cpu = await measureCpu(fs, discovery, elapsedMs >= 6_000 ? {} : baselines, elapsedMs, signal);
  return { cpu: cpu.measurement, memory, baselines: cpu.baselines };
}

function unknownLinuxMeasurement(): LinuxMeasurement {
  return { cpu: { counter: null, metric: { kind: 'unavailable', reason: 'Linux cgroup discovery unavailable' }, identity: null }, memory: { metric: { kind: 'unavailable', reason: 'Linux cgroup discovery unavailable' } }, baselines: {} };
}

async function measureMemory(fs: LinuxFs, discovery: LinuxDiscovery, signal?: AbortSignal): Promise<LinuxMemoryMeasurement> {
  const unreadable = discovery.levels.some(level => level.memoryLimit === 'unavailable');
  if (unreadable) return { metric: { kind: 'unavailable', reason: 'constrained memory limit unavailable' } };
  const constrained = discovery.levels.filter(level => level.memoryLimit === 'finite');
  if (discovery.mountRoot !== '/' && constrained.length === 0) return { metric: { kind: 'unavailable', reason: 'cgroup memory hierarchy unavailable' } };
  if (constrained.length > 0) {
    const valid = constrained.filter(level => level.memoryMax !== null && level.memoryMax !== undefined && level.memoryMax > 0 && level.memoryCurrent !== null);
    if (valid.length !== constrained.length) return { metric: { kind: 'unavailable', reason: 'constrained counters unavailable' } };
    let pressure = valid[0]!; let pressureValue = -1; let headroom = valid[0]!; let headroomValue = Number.MAX_SAFE_INTEGER;
    for (const level of valid) {
      const utilization = level.memoryCurrent! / level.memoryMax!;
      const available = Math.max(0, level.memoryMax! - Math.min(level.memoryMax!, level.memoryCurrent!));
      if (utilization > pressureValue) { pressure = level; pressureValue = utilization; }
      if (available < headroomValue) { headroom = level; headroomValue = available; }
    }
    const totalBytes = pressure.memoryMax!; const usedBytes = Math.min(totalBytes, pressure.memoryCurrent!);
    return { metric: { kind: 'available', usedBytes, totalBytes, availableBytes: totalBytes - usedBytes, utilization: Math.min(1, pressureValue), headroomBytes: headroomValue, source: opaqueSource('cgroup-v2', pressure.identity, discovery.mountRoot), headroomSource: opaqueSource('cgroup-v2', headroom.identity, discovery.mountRoot) } };
  }
  let memory: { totalBytes: number; availableBytes: number };
  try { memory = await fs.hostMemory(signal); } catch { return { metric: { kind: 'unavailable', reason: 'host memory unavailable' } }; }
  if (!Number.isSafeInteger(memory.totalBytes) || !Number.isSafeInteger(memory.availableBytes) || memory.totalBytes <= 0 || memory.availableBytes < 0) return { metric: { kind: 'unavailable', reason: 'host memory invalid' } };
  const availableBytes = Math.min(memory.totalBytes, memory.availableBytes); const usedBytes = memory.totalBytes - availableBytes;
  return { metric: { kind: 'available', usedBytes, totalBytes: memory.totalBytes, availableBytes, utilization: usedBytes / memory.totalBytes, headroomBytes: availableBytes, source: opaqueSource('host', 'host-memory') } };
}

function opaqueSource(kind: 'host' | 'cgroup-v2', identity: string, mountRoot = '/'): LinuxMetricSource {
  if (kind === 'host') return { kind, scope: 'host', identity };
  const scope = mountRoot === '/' ? 'constrained' : 'visible-subtree';
  return { kind, scope, identity: `cgroup-${stableHash(identity)}` };
}
function stableHash(value: string): string { let hash = 2166136261; for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619); return (hash >>> 0).toString(16); }

async function measureCpu(fs: LinuxFs, discovery: LinuxDiscovery, baselines: Record<string, CpuBaseline>, elapsedMs: number, signal?: AbortSignal): Promise<{ measurement: LinuxCpuMeasurement; baselines: Record<string, CpuBaseline> }> {
  if (hasInvalidCpuScope(discovery)) return unavailableCpu('cgroup cpu constraint unavailable');
  const constrained = discovery.levels.filter(level => level.cpuCapacityCores !== null && level.cpuLimit === 'finite');
  if (constrained.length > 0) return measureConstrainedCpu(constrained, baselines, discovery.mountRoot);
  if (discovery.mountRoot !== '/') return unavailableCpu('cgroup cpu hierarchy unavailable');
  return measureHostCpu(fs, baselines, elapsedMs, signal);
}
function hasInvalidCpuScope(discovery: LinuxDiscovery): boolean {
  return discovery.levels.some(level => level.cpuLimit === 'unavailable'
    || level.cpuLimit === 'finite' && level.cpuUsageUsec === null);
}
function unavailableCpu(reason: string): { measurement: LinuxCpuMeasurement; baselines: Record<string, CpuBaseline> } {
  return { measurement: { counter: null, metric: { kind: 'unavailable', reason }, identity: null }, baselines: {} };
}
function measureConstrainedCpu(levels: CgroupLevel[], baselines: Record<string, CpuBaseline>, mountRoot: string): { measurement: LinuxCpuMeasurement; baselines: Record<string, CpuBaseline> } {
  let best: { level: CgroupLevel; utilization: number } | null = null;
  let warming = false;
  const next: Record<string, CpuBaseline> = {};
  for (const level of levels) {
    const counter = level.cpuUsageUsec!;
    const prior = baselines[level.cpuIdentity];
    const elapsedMs = level.cpuReadAtMs - (prior?.readAtMs ?? NaN);
    next[level.cpuIdentity] = { primary: counter, readAtMs: level.cpuReadAtMs };
    if (!prior || !validCounter(prior.primary) || counter < prior.primary || !(elapsedMs > 0 && elapsedMs < 6000)) {
      warming = true;
      continue;
    }
    const utilization = (counter - prior.primary) / (elapsedMs * 1000 * level.cpuCapacityCores!);
    if (!Number.isFinite(utilization) || utilization < 0) {
      warming = true;
      continue;
    }
    if (!best || utilization > best.utilization) best = { level, utilization };
  }
  if (warming || !best) return { measurement: { counter: null, metric: { kind: 'unavailable', reason: 'warming' }, identity: null }, baselines: next };
  return { measurement: { counter: next[best.level.cpuIdentity]!, metric: { kind: 'available', utilization: Math.min(1, best.utilization), capacityCores: best.level.cpuCapacityCores!, source: opaqueSource('cgroup-v2', best.level.cpuIdentity, mountRoot) }, identity: best.level.cpuIdentity }, baselines: next };
}
async function measureHostCpu(fs: LinuxFs, baselines: Record<string, CpuBaseline>, elapsedMs: number, signal?: AbortSignal): Promise<{ measurement: LinuxCpuMeasurement; baselines: Record<string, CpuBaseline> }> {
  let stat: CpuCounter | null; try { stat = parseProcStatCpu(await fs.read('/proc/stat', 4096, signal, 'line')); } catch { stat = null; }
  if (!stat) return unavailableCpu('host cpu unavailable');
  const topology = fs.cpuTopology();
  const identity = `host-cpu:${topology}`; const prior = baselines[identity]; const next = { [identity]: { primary: stat.total, secondary: stat.idle } };
  if (!prior || !validTotals(prior.primary, prior.secondary) || elapsedMs <= 0) return { measurement: { counter: next[identity]!, metric: { kind: 'unavailable', reason: 'warming' }, identity }, baselines: next };
  const totalDelta = stat.total - prior.primary; const idleDelta = stat.idle - prior.secondary!; const busyDelta = totalDelta - idleDelta;
  if (totalDelta <= 0 || idleDelta < 0 || busyDelta < 0) return { measurement: { counter: next[identity]!, metric: { kind: 'unavailable', reason: 'cpu interval invalid' }, identity }, baselines: next };
  return { measurement: { counter: next[identity]!, metric: { kind: 'available', utilization: Math.min(1, busyDelta / totalDelta), capacityCores: topology, source: opaqueSource('host', 'host-cpu') }, identity }, baselines: next };
}

function validCounter(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

function validTotals(total: number, idle: number | undefined): boolean {
  return validCounter(total) && validCounter(idle) && idle <= total;
}

export type PortableCpuState = { total: number; idle: number; capacity: number; atMs: number; valid: boolean };
export function measurePortable(
  kind: 'darwin' | 'win32', previous?: PortableCpuState, rows = cpus(), nowMs = performance.now(),
  memory = { totalBytes: totalmem(), availableBytes: freemem() },
): { cpu: CpuResource; memory: MemoryResource; state: PortableCpuState } {
  const state = portableState(rows, nowMs);
  return { cpu: measurePortableCpu(kind, previous, state), memory: measurePortableMemory(kind, memory), state };
}

function portableState(rows: ReturnType<typeof cpus>, atMs: number): PortableCpuState {
  let total = 0;
  let idle = 0;
  for (const { times } of rows) {
    const counters = [times.user, times.nice, times.sys, times.irq, times.idle];
    if (!counters.every(validCounter)) return { total: 0, idle: 0, capacity: 0, atMs, valid: false };
    total += counters.reduce((sum, value) => sum + value, 0);
    idle += times.idle;
  }
  const valid = rows.length > 0 && validTotals(total, idle) && Number.isFinite(atMs);
  return { total, idle, capacity: rows.length, atMs, valid };
}

function measurePortableCpu(kind: 'darwin' | 'win32', previous: PortableCpuState | undefined, current: PortableCpuState): CpuResource {
  const warming = { kind: 'unavailable', reason: 'warming' } as const;
  if (!current.valid || previous?.valid !== true || !validTotals(previous.total, previous.idle)) return warming;
  const elapsed = current.atMs - previous.atMs;
  if (!(elapsed > 0 && elapsed < 6_000) || current.capacity !== previous.capacity) return warming;
  const totalDelta = current.total - previous.total;
  const idleDelta = current.idle - previous.idle;
  if (!validTotals(totalDelta, idleDelta) || totalDelta === 0) return warming;
  return { kind: 'available', utilization: (totalDelta - idleDelta) / totalDelta, capacityCores: current.capacity, source: { kind: 'host', scope: 'host', identity: `${kind}-cpu` } };
}
function measurePortableMemory(kind: 'darwin' | 'win32', memory: { totalBytes: number; availableBytes: number }): MemoryResource {
  if (!Number.isSafeInteger(memory.totalBytes) || memory.totalBytes <= 0 || !Number.isSafeInteger(memory.availableBytes) || memory.availableBytes < 0) return unavailablePortableMemory();
  const availableBytes = Math.min(memory.totalBytes, memory.availableBytes); const usedBytes = memory.totalBytes - availableBytes;
  return { kind: 'available', usedBytes, totalBytes: memory.totalBytes, availableBytes, utilization: usedBytes / memory.totalBytes, headroomBytes: availableBytes, source: { kind: 'host', scope: 'host', identity: `${kind}-memory` } };
}
function unavailablePortableMemory(): MemoryResource { return { kind: 'unavailable', reason: 'host memory invalid' }; }

async function boundedAsyncRead(path: string, maxBytes: number, signal?: AbortSignal, mode?: 'line'): Promise<string> {
  if (signal?.aborted) throw new Error('aborted');
  const handle = await open(path, 'r');
  let closePromise: Promise<void> | null = null;
  const close = () => {
    if (!closePromise) closePromise = handle.close().then(() => undefined, () => undefined);
    return closePromise;
  };
  const abort = () => { void close(); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      if (signal?.aborted) throw new Error('aborted');
      const result = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (result.bytesRead === 0) break;
      if (mode === 'line') {
        const chunk = buffer.subarray(offset, offset + result.bytesRead);
        const newline = chunk.indexOf(10);
        if (signal?.aborted) throw new Error('aborted');
        if (newline >= 0) return buffer.toString('utf8', 0, offset + newline);
      }
      offset += result.bytesRead;
    }
    if (signal?.aborted) throw new Error('aborted');
    if (offset > maxBytes) throw new Error('bounded read exceeded');
    if (mode === 'line') throw new Error('incomplete aggregate line');
    return buffer.subarray(0, offset).toString('utf8');
  } finally {
    signal?.removeEventListener('abort', abort);
    await close();
  }
}
export const boundedReadForTest = boundedAsyncRead;
