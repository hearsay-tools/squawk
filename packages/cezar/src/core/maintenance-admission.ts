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
    for (const { db, schema } of gates) db.exec(`UPDATE ${schema}.gate SET attempt=NULL; DELETE FROM ${schema}.arrivals`);
  });
}

export function dispatchPermit({ home, store }: Target): Permit | undefined {
  const port = ports.get(store) ?? 0;
  const crossing = ticket('task', port);
  return transaction([home.state], ([gate]) => {
    if (gate!.attempt && (!port || gate!.attempt.port === port)) return;
    crossing.acquire(gate!);
    return { release: () => transaction([home.state], gates => crossing.release(gates[0]!)) };
  });
}
