import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Home } from '../home/home.ts';
import { ownProcessStartToken } from '../home/process-identity.ts';
import { assertNoCrossings, deadTickets, attemptSchema, packageRoots, ticket, transaction, type Gate, type MaintenanceAttempt, type Permit } from './maintenance-packages.ts';

// The address routes an admission, never authorizes reopening. Unknown (including headless
// and pre-listen recovery) observes any fence. A replacement on the same port stays fenced.
const ports = new WeakMap<object, number>();
export function setAdmissionPort(store: object, origin: string | undefined): void {
  ports.delete(store);
  if (!origin || !URL.canParse(origin)) return;
  const { protocol, port } = new URL(origin);
  if (protocol === 'http:' || protocol === 'https:') ports.set(store, port ? Number(port) : protocol === 'https:' ? 443 : 80);
}

type Target = { home: Home; store: object };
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
 * process claims. Unknown intent or uncertain ownership must leave the fence closed. */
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

export function dispatchPermit({ home, store }: Target, queuedId?: string): Permit | undefined {
  const port = ports.get(store) ?? 0;
  const crossing = ticket('task', port);
  return transaction([home.state], ([gate]) => {
    if (gate!.attempt && (!port || gate!.attempt.port === port)) return;
    crossing.acquire(gate!);
    return { release: () => transaction([home.state], ([current]) => {
      if (queuedId) current!.db.prepare('DELETE FROM arrivals WHERE id=?').run(queuedId);
      crossing.release(current!);
    }) };
  });
}

/** An arrival owns a crossing even while closed. The caller must checkpoint its normal run
 * before recording acceptance. A crash between those writes leaves a crossing, not idle.
 * Preflight callers need only release; the nested synchronous admission identifies the row. */
export function beginArrival({ home, store }: Target) {
  const port = ports.get(store) ?? 0;
  const crossing = ticket('task', port);
  const attempt = transaction([home.state], ([gate]) => {
    crossing.acquire(gate!);
    if (gate!.attempt) gate!.db.exec('UPDATE gate SET revision=revision+1');
    return !port || gate!.attempt?.port === port ? gate!.attempt : undefined;
  });
  let released = false;
  return {
    closed: !!attempt,
    accepted(id: string, priorLive = false) {
      if (!attempt) return;
      transaction([home.state], ([gate]) => {
        // A refusal may already have reopened. A new attempt cannot close over this ticket.
        if (!gate!.attempt) return;
        verify(gate!, attempt);
        gate!.db.prepare(`INSERT INTO arrivals VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
          prior=excluded.prior, boundary=excluded.boundary WHERE arrivals.boundary<>excluded.boundary`)
          .run(id, priorLive ? 'live' : null, attempt.token);
      });
    },
    release() {
      if (released) return;
      transaction([home.state], ([gate]) => crossing.release(gate!));
      released = true;
    },
  };
}

type Inventory = { complete: boolean; stores: readonly { maintenanceRows(): { id: string; project: string; revision: number; live: boolean }[] }[] };

/** Target only. Supply every project, including detached and cold projects, or complete=false.
 * Recheck immediately before intent. Never reinterpret an exception as an empty cohort. */
export function readBlockers(home: Home, owner: MaintenanceAttempt, inventory: Inventory) {
  const expected = attemptSchema.parse(owner);
  if (inventory.complete !== true || !inventory.stores.length) throw new Error('Incomplete maintenance inventory');
  const revision = inventoryFence(home, expected);
  const rows = inventory.stores.flatMap(store => store.maintenanceRows());
  const arrivals = inventoryFence(home, expected, revision);
  const seen = new Set<string>();
  const blockers = rows.filter(row => {
    if (seen.has(row.id)) throw new Error('Ambiguous maintenance identity');
    seen.add(row.id);
    const prior = arrivals.get(row.id);
    arrivals.delete(row.id);
    return row.live && prior !== false;
  });
  if (arrivals.size) throw new Error('Missing maintenance arrival');
  return blockers.sort((a, b) => a.id.localeCompare(b.id));
}

// Never hold a gate transaction across a project scan. An arrival that starts and finishes
// between reads changes the revision; an unfinished one still owns a crossing.
function inventoryFence(home: Home, expected: MaintenanceAttempt): number;
function inventoryFence(home: Home, expected: MaintenanceAttempt, revision: number): Map<string, boolean>;
function inventoryFence(home: Home, expected: MaintenanceAttempt, revision?: number) {
  return transaction(roots(home), gates => {
    for (const gate of gates) {
      verify(gate, expected);
      assertNoCrossings(gate, expected.port, new Set());
    }
    const gate = gates.at(-1)!;
    if (revision === undefined) return gate.revision;
    if (revision !== gate.revision) throw new Error('Maintenance inventory changed');
    const arrivals = new Map<string, boolean>();
    for (const { id, prior } of gate.db.prepare(`SELECT * FROM ${gate.schema}.arrivals WHERE boundary=?`).all(expected.token)) {
      if (typeof id !== 'string' || (prior !== null && prior !== 'live')) throw new Error('Invalid maintenance arrival');
      arrivals.set(id, prior === 'live');
    }
    return arrivals;
  });
}

/** A Continue can have an older creation time than every other arrival. Keep admission
 * order until dequeue, not just until reopen: another restart can interrupt the drain. */
export function recoveryOrder(home: Home) {
  const order = new Map<string, number>();
  if (lstatSync(join(home.state, '.maintenance'), { throwIfNoEntry: false })) {
    transaction([home.state], ([gate]) => {
      for (const { id } of gate!.db.prepare('SELECT id FROM arrivals ORDER BY rowid').all()) order.set(String(id), order.size + 1);
    });
  }
  return (a: { id: string; createdAt: string }, b: { id: string; createdAt: string }) =>
    (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0) || a.createdAt.localeCompare(b.createdAt);
}

// A throwing save leaves the normal row dirty. Neither a request replay nor the pump
// may acknowledge that row until its owner has successfully retried the checkpoint.
const uncommitted = new WeakMap<object, Map<string, () => void>>();
export function checkpointArrival(store: object, id: string, commit: () => void): void {
  const pending = uncommitted.get(store) ?? new Map();
  uncommitted.set(store, pending);
  pending.set(id, commit);
  confirmArrival(store, id);
}

export function confirmArrival(store: object, id: string): void {
  const pending = uncommitted.get(store);
  pending?.get(id)?.();
  pending?.delete(id);
}

/** A blocked dispatcher may be headless. Keep the retry referenced until cancellation or
 * disposal. This is a notification fallback only: time never authorizes dispatch. */
export function retryMaintenance(recheck: () => void): () => void {
  const timer = setTimeout(recheck, 250);
  return () => clearTimeout(timer);
}

export async function awaitDispatch(target: Target, stopped: () => boolean) {
  while (!stopped()) {
    await new Promise<void>(resolve => retryMaintenance(resolve));
    if (stopped()) return;
    const permit = dispatchPermit(target);
    if (permit) return permit;
  }
}
