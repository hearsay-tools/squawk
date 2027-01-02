import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Home } from '../home/home.ts';
import { ownProcessStartToken } from '../home/process-identity.ts';
import { assertNoCrossings, deadTickets, attemptSchema, packageRoots, ticket, transaction, type Gate, type MaintenanceAttempt, type Permit } from './maintenance-packages.ts';

// The address routes an admission, never authorizes reopening. Unknown (including headless
// and pre-listen recovery) observes any fence. A replacement on the same port stays fenced.
const homes = new WeakMap<object, Home>();
export function registerAdmission(store: object, home: Home): void { homes.set(store, home); }
export function beginRegisteredArrival(store: object) {
  const home = homes.get(store);
  if (!home) throw new Error('Missing maintenance registration');
  return beginArrival({ home, store });
}

const ports = new WeakMap<object, number>();
export function setAdmissionPort(store: object, origin: string | undefined): void {
  ports.delete(store);
  if (!origin || !URL.canParse(origin)) return;
  const { protocol, port } = new URL(origin);
  if (protocol === 'http:' || protocol === 'https:') ports.set(store, port ? Number(port) : protocol === 'https:' ? 443 : 80);
}

export class MaintenanceStateUnavailable extends Error {
  constructor(cause: unknown) {
    super('Maintenance state is unavailable. Restore access to the home state directory and retry.', { cause });
    this.name = 'MaintenanceStateUnavailable';
  }
}

function requireState<T>(read: () => T): T {
  try { return read(); } catch (error) { throw new MaintenanceStateUnavailable(error); }
}

type Target = { home: Home; store: object };
type AdmissionOrder = { acceptance: string; sequence: number; boundary?: string; priorLive: boolean };
type AdmissionCommit = { id: string; acceptance: string; expectedAcceptance?: string; boundary?: string; priorLive: boolean };
type AdmissionReader = { maintenance?: {
  admissionOrder(id: string): AdmissionOrder | undefined;
  bindAdmission?(admission: Omit<AdmissionCommit, 'expectedAcceptance'>): AdmissionCommit;
  records?(): { id: string; admission?: AdmissionOrder }[];
  discardAdmission?(admission: AdmissionCommit): void;
} };
const roots = (home: Home) => [...packageRoots(home), home.state];

/** B calls this on the target, before counting. The opaque attempt must survive until verified
 * activation, or a verified refusal before intent. Neither death nor elapsed time reopens it. */
export function closeMaintenance(home: Home, port: number, operation: string): MaintenanceAttempt {
  const dead = deadTickets(roots(home));
  const attempt = attemptSchema.parse({ operation, token: randomUUID(), port, pid: process.pid, startToken: ownProcessStartToken() });
  return transaction(roots(home), gates => {
    for (const gate of gates) {
      if (gate.attempt) throw new Error('Maintenance already in progress');
      assertNoCrossings(gate, port, dead);
    }
    for (const { db, schema } of gates) db.prepare(`UPDATE ${schema}.gate SET attempt=?`).run(JSON.stringify(attempt));
    return attempt;
  });
}

function verify(gate: Gate, expected: MaintenanceAttempt | undefined): void {
  if (JSON.stringify(gate.attempt) !== JSON.stringify(expected)) throw new Error('Maintenance ownership changed');
}

/** Recovery reads, then reconciles the exact attempt against its own durable intent and
 * process claims. Unknown intent or uncertain ownership must leave the fence closed.
 * B verifies installation, starter, actual listener and incarnation independently. Reconcile
 * all roots with the host record before stop or recovery: total root loss (including its
 * witness) is locally indistinguishable from first use. Unwind only proven pre-intent
 * refusals. After intent, keep this exact token through replacement and verified activation. */
export function maintenanceAttempt(home: Home): MaintenanceAttempt | undefined {
  return transaction(roots(home), gates => {
    const attempt = gates[0]!.attempt;
    for (const gate of gates) verify(gate, attempt);
    return attempt;
  });
}

export function reopenMaintenance(home: Home, owner: MaintenanceAttempt): void {
  const expected = attemptSchema.parse(owner);
  transaction(roots(home), gates => {
    for (const gate of gates) verify(gate, expected);
    for (const { db, schema } of gates) db.exec(`UPDATE ${schema}.gate SET attempt=NULL`);
  });
}

// A failed cleanup leaves the ticket as evidence. Never turn a live session
// into a launch failure, or replace a refusal with its cleanup error.
function releaseCrossing(home: Home, crossing: ReturnType<typeof ticket>): void {
  try { transaction([home.state], ([gate]) => crossing.release(gate!)); }
  catch { console.warn('[hsq] Cannot release task admission. Maintenance remains blocked.'); }
}

export function tryDispatch(target: Target): Permit | undefined {
  try { return dispatchPermit(target); } catch { return undefined; }
}

export function dispatchPermit({ home, store }: Target): Permit | undefined {
  const port = ports.get(store) ?? 0;
  const crossing = ticket('task', port);
  return transaction([home.state], ([gate]) => {
    if (gate!.attempt && (!port || gate!.attempt.port === port)) return;
    crossing.acquire(gate!);
    return { release: () => releaseCrossing(home, crossing) };
  });
}

/** An arrival owns a crossing even while closed. The caller must checkpoint its normal run
 * before recording acceptance. A crash between those writes leaves a crossing, not idle.
 * Preflight callers need only release; the nested synchronous admission identifies the row. */
export function beginArrival({ home, store }: Target) {
  const port = ports.get(store) ?? 0;
  const crossing = ticket('task', port);
  const attempt = requireState(() => transaction([home.state], ([gate]) => {
    crossing.acquire(gate!);
    if (gate!.attempt) gate!.db.exec('UPDATE gate SET revision=revision+1');
    return !port || gate!.attempt?.port === port ? gate!.attempt : undefined;
  }));
  const acceptance = randomUUID();
  const bound = new Map<string, AdmissionCommit>();
  let released = false;
  let pending = false;
  return {
    closed: !!attempt,
    bind(id: string, priorLive = false) {
      const current = bound.get(id);
      if (current) return current;
      const admission = { id, acceptance, ...(attempt ? { boundary: attempt.token } : {}), priorLive };
      const saved = requireState(() => (store as AdmissionReader).maintenance?.bindAdmission?.(admission));
      const result = saved ?? (() => {
        const expectedAcceptance = requireState(() => (store as AdmissionReader).maintenance?.admissionOrder(id)?.acceptance);
        return { ...admission, ...(expectedAcceptance ? { expectedAcceptance } : {}) };
      })();
      bound.set(id, result);
      return result;
    },
    checkpoint(id: string, commit: (admission: AdmissionCommit) => void, priorLive = false) {
      const admission = this.bind(id, priorLive);
      pending = true;
      checkpointArrival(store, id, () => {
        const persisted = requireState(() => (store as AdmissionReader).maintenance?.admissionOrder(id));
        if (persisted?.acceptance !== admission.acceptance) {
          commit(admission);
        } else if (persisted.boundary !== admission.boundary || persisted.priorLive !== admission.priorLive) {
          throw new MaintenanceStateUnavailable(new Error('Conflicting admission retry'));
        }
        this.accepted(id, priorLive);
        pending = false;
        this.release();
      });
    },
    reject(id: string) {
      const admission = bound.get(id);
      if (admission) (store as AdmissionReader).maintenance?.discardAdmission?.(admission);
      pending = false;
      this.release();
    },
    accepted(id: string, priorLive = false) {
      transaction([home.state], ([gate]) => {
        // Keep the gate-side witness for target reconciliation. The run order itself commits
        // atomically in runs.db with the exact row.
        gate!.db.prepare('DELETE FROM queue_order WHERE id=? AND acceptance<>?').run(id, acceptance);
        gate!.db.prepare('INSERT OR IGNORE INTO queue_order(id,acceptance) VALUES(?,?)').run(id, acceptance);
        if (!attempt || !gate!.attempt) return;
        verify(gate!, attempt);
        gate!.db.prepare('DELETE FROM arrivals WHERE id=? AND boundary<>?').run(id, attempt.token);
        gate!.db.prepare('INSERT INTO arrivals(id,prior,boundary) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET prior=excluded.prior,boundary=excluded.boundary')
          .run(id, priorLive ? 'live' : null, attempt.token);
      });
    },
    release() {
      if (released || pending) return;
      releaseCrossing(home, crossing);
      released = true;
    },
  };
}

type Inventory = { complete: boolean; stores: readonly { maintenance: { records(): { id: string; project: string; revision: number; live: boolean; admission?: AdmissionOrder }[] } }[] };

/** Target only. Supply every project, including detached and cold projects, or complete=false.
 * Recheck immediately before intent. Never reinterpret an exception as an empty cohort. */
export function readBlockers(home: Home, owner: MaintenanceAttempt, inventory: Inventory) {
  const expected = attemptSchema.parse(owner);
  if (inventory.complete !== true || !inventory.stores.length) throw new Error('Incomplete maintenance inventory');
  const revision = inventoryFence(home, expected);
  const rows = inventory.stores.flatMap(store => store.maintenance.records());
  const arrivals = inventoryFence(home, expected, revision);
  const seen = new Set<string>();
  const blockers = rows.filter(row => {
    if (seen.has(row.id)) throw new Error('Ambiguous maintenance identity');
    seen.add(row.id);
    const witness = arrivals.get(row.id);
    arrivals.delete(row.id);
    const admission = row.admission;
    if (admission?.boundary === expected.token) {
      if (witness && (witness.prior !== admission.priorLive || witness.acceptance !== admission.acceptance)) {
        throw new Error('Maintenance arrival identity changed');
      }
      return row.live && admission.priorLive;
    }
    if (witness?.prior === false) throw new Error('Missing maintenance arrival identity');
      return row.live;
  });
  if (arrivals.size) throw new Error('Missing maintenance arrival');
  return blockers.sort((a, b) => a.id.localeCompare(b.id));
}

// Never hold a gate transaction across a project scan. An arrival that starts and finishes
// between reads changes the revision; an unfinished one still owns a crossing.
function inventoryFence(home: Home, expected: MaintenanceAttempt): number;
function inventoryFence(home: Home, expected: MaintenanceAttempt, revision: number): Map<string, { prior: boolean; acceptance: string | undefined }>;
function inventoryFence(home: Home, expected: MaintenanceAttempt, revision?: number) {
  return transaction(roots(home), gates => {
    for (const gate of gates) {
      verify(gate, expected);
      assertNoCrossings(gate, expected.port, new Set());
    }
    const gate = gates.at(-1)!;
    if (revision === undefined) return gate.revision;
    if (revision !== gate.revision) throw new Error('Maintenance inventory changed');
    const arrivals = new Map<string, { prior: boolean; acceptance: string | undefined }>();
    for (const { id, prior } of gate.db.prepare(`SELECT * FROM ${gate.schema}.arrivals WHERE boundary=?`).all(expected.token)) {
      if (typeof id !== 'string' || (prior !== null && prior !== 'live')) throw new Error('Invalid maintenance arrival');
      const order = gate.db.prepare(`SELECT acceptance FROM ${gate.schema}.queue_order WHERE id=?`).get(id)?.acceptance;
      arrivals.set(id, { prior: prior === 'live', acceptance: typeof order === 'string' ? order : undefined });
    }
    return arrivals;
  });
}

/** A Continue can have an older creation time than every other arrival. Keep admission
 * order until dequeue, not just until reopen: another restart can interrupt the drain. */
export function recoveryOrder(store: object, records: readonly { id: string; createdAt: string }[] = []) {
  const order = new Map<string, number>();
  const home = homes.get(store);
  if (home) requireState(() => {
    const directory = lstatSync(join(home.state, '.maintenance'), { throwIfNoEntry: false });
    const witness = lstatSync(join(home.state, '.maintenance-initialized'), { throwIfNoEntry: false });
    if (!directory && !witness) return;
    // Publication renames the complete database before creating the witness. Let the
    // normal transaction finish that step, but never initialize over a missing database.
    if (!directory?.isDirectory()) throw new Error('Missing or invalid maintenance directory');
    const database = lstatSync(join(home.state, '.maintenance', 'gate.db'), { throwIfNoEntry: false });
    if (!database?.isFile()) throw new Error('Missing maintenance database');
    transaction([home.state], ([gate]) => {
      for (const { id } of gate!.db.prepare('SELECT id FROM queue_order ORDER BY sequence').all()) order.set(String(id), order.size + 1);
    });
  });
  const maintenance = (store as AdmissionReader).maintenance;
  // Read every admission before sorting. Comparator-only reads can skip validation for a
  // singleton, and a storage error must become a typed deferral before recovery mutates runs.
  const admissions = new Map(requireState(() => records.map(row => [row.id, maintenance?.admissionOrder(row.id)] as const)));
  return (a: { id: string; createdAt: string }, b: { id: string; createdAt: string }) => {
    const left = admissions.get(a.id);
    const right = admissions.get(b.id);
    if (left && !right) return 1;
    if (!left && right) return -1;
    return (left?.sequence ?? order.get(a.id) ?? 0) - (right?.sequence ?? order.get(b.id) ?? 0) || a.createdAt.localeCompare(b.createdAt);
  };
}

// A throwing save leaves the normal row dirty. Neither a request replay nor the pump
// may acknowledge that row until its owner has successfully retried the checkpoint.
const uncommitted = new WeakMap<object, Map<string, () => void>>();
function checkpointArrival(store: object, id: string, commit: () => void): void {
  const pending = uncommitted.get(store) ?? new Map();
  uncommitted.set(store, pending);
  pending.set(id, commit);
  try { confirmArrival(store, id); }
  catch (error) {
    retryCheckpoint(store, id, commit);
    throw error;
  }
}

// Even if cancellation removes the queue entry, retry this exact write until it succeeds.
// A timer is not ownership evidence and must not keep an otherwise finished CLI alive.
function retryCheckpoint(store: object, id: string, commit: () => void): void {
  setTimeout(() => {
    if (uncommitted.get(store)?.get(id) !== commit) return;
    try { confirmArrival(store, id); }
    catch { retryCheckpoint(store, id, commit); }
  }, 1000).unref();
}

export function confirmArrival(store: object, id: string): void {
  const pending = uncommitted.get(store);
  pending?.get(id)?.();
  pending?.delete(id);
}

/** A blocked dispatcher may be headless. Keep the retry referenced until cancellation or
 * disposal. This is a notification fallback only: time never authorizes dispatch. */
export function retryMaintenance(recheck: () => void, delay = 250, keepAlive = true): () => void {
  const timer = setTimeout(recheck, delay);
  if (!keepAlive) timer.unref();
  return () => clearTimeout(timer);
}

export async function awaitDispatch(target: Target, stopped: () => boolean) {
  while (!stopped()) {
    await new Promise<void>(resolve => retryMaintenance(resolve));
    if (stopped()) return;
    const permit = tryDispatch(target);
    if (permit) return permit;
  }
}

/** Cleanup is only a hint. Never discard order on a permit release, a deferred wake or
 * a failed checkpoint. A later acceptance replaces stale metadata from older attempts. */
export function retireArrival(target: Target & { store: { maintenance: { leftQueue(id: string): boolean } } }, id: string): void {
  try {
    if (!lstatSync(join(target.home.state, '.maintenance'), { throwIfNoEntry: false })) return;
    confirmArrival(target.store, id);
    const sequence = transaction([target.home.state], ([gate]) => ({
      order: gate!.db.prepare('SELECT sequence FROM queue_order WHERE id=?').get(id)?.sequence,
      blocker: gate!.db.prepare('SELECT sequence FROM arrivals WHERE id=?').get(id)?.sequence,
    }));
    const order = sqliteSequence(sequence.order);
    const blocker = sqliteSequence(sequence.blocker);
    if (order === undefined || !target.store.maintenance.leftQueue(id)) return;
    transaction([target.home.state], ([gate]) => {
      const removed = gate!.db.prepare('DELETE FROM queue_order WHERE id=? AND sequence=?').run(id, order);
      if (removed.changes && blocker !== undefined) {
        gate!.db.prepare('DELETE FROM arrivals WHERE id=? AND sequence=?').run(id, blocker);
      }
    });
  } catch { /* Leave the marker in place on uncertain storage. */ }
}

function sqliteSequence(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value !== 'bigint' || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(value);
}
