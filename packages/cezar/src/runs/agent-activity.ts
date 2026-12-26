import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, linkSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { linuxBootId, recordedProcessGone } from '../core/process-stat.ts';
import { fallbackIdentity, type FallbackRemoval } from './agent-tmpdir-removal.ts';
import { readPrivateRecord, writePrivateRecord } from './private-record-file.ts';

const ABSENT = '.cez-absent';
const ACTIVE = '.cez-active-';
const SWEEP = '.cez-sweeping-';
const GRACE = 30 * 86_400_000;
const pid = z.int().positive().max(2147483647);
const identity = z.object({ path: z.string(), dev: z.number(), ino: z.number(), birthtimeMs: z.number() });
const absence = identity.extend({ owner: z.string(), busy: z.boolean(), since: z.int().nonnegative() }).strict();
const activity = identity.extend({
  generation: z.uuid(), controller: pid.nullable(), children: z.array(pid), pending: z.array(z.uuid()),
  boot: z.uuid().optional(), wrapped: z.boolean(),
}).strict();
type Activity = z.infer<typeof activity>;

/** Never follow a redirected marker or try to read a pipe during discovery. */
export function markerText(path: string, cap = 16384): string {
  if (process.platform === 'win32' && !lstatSync(path).isFile()) throw Error('Unsafe scratch marker');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > cap || stat.nlink !== 1) throw Error('Unsafe scratch marker');
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== bytes.length) throw Error('Incomplete scratch marker');
    return bytes.toString('utf8');
  } finally { closeSync(fd); }
}

/** Windows file modes do not represent ACLs. Use the same bounded, link-free
 * marker read as the owner files there; require private mode bits on POSIX. */
function readEvidence<T>(path: string, cap: number, parse: (value: unknown) => T): T | 'unknown' | 'absent' {
  if (process.platform !== 'win32') return readPrivateRecord(path, cap, parse);
  try { return parse(JSON.parse(markerText(path, cap))); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown'; }
}

function same(a: FallbackRemoval, b: FallbackRemoval): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

/** A hard link publishes one complete, flushed observation without replacing a concurrent one. */
function publish(path: string, value: unknown): void {
  const pending = join(dirname(path), `.cez-publish-${randomUUID()}`);
  writePrivateRecord(pending, value, { fresh: true });
  try { linkSync(pending, path); } finally { unlinkSync(pending); }
}

function present(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function clearAbsence(dir: string): void {
  const path = join(dir, ABSENT);
  const mark = readClock(path);
  if (typeof mark === 'object' && same(mark, fallbackIdentity(dir))) unlinkSync(path);
}

function readClock(path: string) {
  const mark = readEvidence(path, 4096, value => absence.parse(value));
  if (typeof mark === 'string') return mark;
  const info = lstatSync(path);
  // A copied or backdated record cannot certify time before its own creation.
  return info.nlink === 1 && info.ctimeMs <= mark.since + 1000 ? mark : 'unknown';
}

/** Publish the new time before dropping the hold. A crash leaves the hold for recovery. */
function retire(path: string, scratch: FallbackRemoval): void {
  if (!same(scratch, fallbackIdentity(scratch.path))) return;
  const clock = join(scratch.path, ABSENT);
  const mark = readClock(clock);
  if (mark === 'unknown') return;
  if (mark !== 'absent') {
    if (!same(scratch, mark)) return;
    writePrivateRecord(clock, { ...mark, since: Math.max(mark.since, Date.now()) });
  }
  unlinkSync(path);
}

/** Session and setup leaders start detached on POSIX. A wrapper exiting does not
 * prove that its group is empty. Never send a group probe to PID 0 or -1. */
function childGone(pid: number): boolean {
  return pid > 1 && recordedProcessGone({ pid }) &&
    (process.platform === 'win32' || recordedProcessGone({ pid: -pid }));
}

/** One execution covers setup and every session until the last result settles. The same run
 * can be open in a replacement store, so neither the run id nor the controller pid is a key. */
const executions = new WeakMap<object, Map<string, ScratchActivity>>();
export class ScratchActivity {
  private readonly holds = new Map<string, Activity>();
  private closed = false;
  constructor(private readonly store: object, private readonly runId: string, private readonly generation: string, private readonly wrapped = false) {
    const runs = executions.get(store) ?? new Map<string, ScratchActivity>();
    runs.set(runId, this);
    executions.set(store, runs);
  }

  static current(store: object, id: string): ScratchActivity | undefined {
    return executions.get(store)?.get(id);
  }

  hold(dir: string): void {
    const path = join(dir, ACTIVE + this.generation);
    const record = this.holds.get(path) ?? {
      ...fallbackIdentity(dir), generation: this.generation, controller: process.pid, children: [], pending: [],
      boot: process.platform === 'linux' ? linuxBootId() : undefined, wrapped: this.wrapped,
    };
    if (!this.holds.has(path)) publish(path, record);
    this.holds.set(path, record);
    if (sweeping(dir) || !same(record, fallbackIdentity(dir)) || !present(path)) throw Error('Scratch cleanup in progress');
  }

  /** Each synchronous launch gets one durable intent. Async no-PID errors may
   * arrive after another launch; never settle the other attempt's intent. */
  starting(): (child?: number) => void {
    if (!this.holds.size) return () => undefined;
    if (this.closed) throw Error('Scratch execution already closed');
    const attempt = randomUUID();
    for (const [path, record] of this.holds) {
      if (!same(record, fallbackIdentity(record.path))) throw Error('Scratch directory changed');
      record.pending.push(attempt);
      writePrivateRecord(path, record);
    }
    return child => {
      for (const [path, record] of this.holds) {
        if (!record.pending.includes(attempt)) continue;
        try {
          if (!same(record, fallbackIdentity(record.path))) throw Error('Scratch directory changed');
          const children = record.children.filter(pid => !childGone(pid));
          if (child !== undefined) children.push(child);
          const pending = record.pending.filter(id => id !== attempt);
          const controller = this.closed ? null : record.controller;
          writePrivateRecord(path, { ...record, children, pending, controller });
          Object.assign(record, { children, pending, controller });
          if (this.closed && !pending.length && children.every(childGone)) retire(path, record);
        } catch (error) {
          if (child !== undefined) throw error;
          // Keep the unresolved intent on disk. Never mask the original spawn error.
        }
      }
    };
  }

  release(): void {
    this.closed = true;
    const runs = executions.get(this.store);
    if (runs?.get(this.runId) === this) runs.delete(this.runId);
    for (const [path, record] of this.holds) {
      try {
        const saved = readEvidence(path, 65536, value => activity.parse(value));
        if (typeof saved !== 'object' || saved.generation !== this.generation || saved.controller !== process.pid || !same(record, saved)) continue;
        if (!saved.pending.length && saved.children.every(childGone)) retire(path, record);
        else if (same(record, fallbackIdentity(record.path))) writePrivateRecord(path, { ...saved, controller: null });
      } catch { /* Leave uncertain activity for crash recovery. */ }
    }
  }
}

function ended(record: Activity): boolean {
  const boot = process.platform === 'linux' ? linuxBootId() : undefined;
  if (boot && record.boot && boot !== record.boot) return true;
  if (record.pending.length) return false;
  if (record.controller !== null) {
    if (!recordedProcessGone({ pid: record.controller })) return false;
    // A policy wrapper or a Windows job can outlive its leader outside a POSIX group.
    if ((record.wrapped || process.platform === 'win32') && record.children.length) return false;
  }
  return record.children.every(childGone);
}

function idle(scratch: FallbackRemoval): boolean {
  const names = readdirSync(scratch.path).filter(name => name.startsWith(ACTIVE));
  for (const name of names) {
    const path = join(scratch.path, name);
    const record = readEvidence(path, 65536, value => activity.parse(value));
    if (typeof record === 'string' || name !== ACTIVE + record.generation || !same(record, scratch)) return false;
    if (ended(record)) retire(path, scratch);
  }
  return names.length === 0;
}

function expired(scratch: FallbackRemoval, owner: string, busy: boolean): boolean {
  const path = join(scratch.path, ABSENT);
  const mark = readClock(path);
  if (mark === 'absent') publish(path, { ...scratch, owner, busy, since: Date.now() });
  if (typeof mark === 'string' || mark.owner !== owner || !same(mark, scratch)) return false;
  // A job can outlive every session. Start fresh when a gate first reports it gone.
  if (mark.busy !== busy) {
    writePrivateRecord(path, { ...mark, busy, since: Date.now() });
    return false;
  }
  return !busy && Date.now() - mark.since >= GRACE;
}

/** Each sweeper owns a unique name so that retiring a crashed claim cannot drop a new one. */
function sweeping(dir: string, own?: string): boolean {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(SWEEP) || name === own) continue;
    const path = join(dir, name);
    const holder = readEvidence(path, 64, value => pid.parse(value));
    if (typeof holder !== 'number' || !recordedProcessGone({ pid: holder })) return true;
    unlinkSync(path);
  }
  return false;
}

/** Foreign cleanup only. A launch publishes its hold before checking sweep claims;
 * the sweep publishes its claim before checking holds again. Neither can miss the other. */
export function sweepAbsentScratch(dir: string, owner: string, spare: () => boolean, missing: () => boolean, remove: () => void): boolean {
  const scratch = fallbackIdentity(dir);
  const stat = lstatSync(dir);
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))) return false;
  const due = expired(scratch, owner, spare());
  if (!idle(scratch) || !due) return false;
  const name = SWEEP + randomUUID();
  const claim = join(dir, name);
  publish(claim, process.pid);
  try {
    if (sweeping(dir, name)) return false;
    const busy = spare();
    if (!same(scratch, fallbackIdentity(dir)) || !missing() || !idle(scratch) || !expired(scratch, owner, busy)) return false;
    remove();
    return true;
  } finally {
    try { if (same(scratch, fallbackIdentity(dir))) unlinkSync(claim); } catch { /* Removed, or retry after restart. */ }
  }
}
