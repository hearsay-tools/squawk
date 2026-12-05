/**
 * Process-wide sealed Activity request reader registry (spec 2026-12-03-task-actors Decision 4).
 *
 * `activity/requests.ts` delegates open/closed request projection to the registered readers
 * (registered by `features/conversations/`). When sealed with none, Activity reports
 * `requests: []` without importing any feature. Register first, seal at `boot.ts`, read.
 */
import type { ActivityClosedRequest, ActivityRequest } from '@open-mercato/cezar-contract';
import type { RunClaims, RunQueries, RunReads, WorkerExecutions } from '../runs/ports.ts';
import { createKeyedRegistry } from './registry.ts';

/** What the Activity request read needs from a project's run store. */
export type ActivityRequestStore = RunReads
  & { readonly queries: Pick<RunQueries, 'listRuns'> }
  & { readonly claims: Pick<RunClaims, 'listForeignClaimedRunIds'> }
  & { readonly workerExecutions: Pick<WorkerExecutions, 'readWorkerExecution'> };

export interface ActivityRequestOptions {
  now: number;
  /** Whether this process's run manager runs the run now. */
  isActive: (runId: string) => boolean;
  /** More roots to read: the active cards, whose ledgers the view always shows. */
  roots?: Iterable<string>;
  /** A publisher's carry-over: the roots whose ledger held an open request in its last snapshot. */
  carryOver?: Iterable<string>;
}

export interface ActivityRequestRead {
  requests: ActivityRequest[];
  closed: ActivityClosedRequest[];
  /** The roots whose ledger holds an open request now: the next carry-over. */
  openLedgers: Set<string>;
}

export interface ActivityRequestReaderDefinition {
  readonly id: string;
  read(store: ActivityRequestStore, options: ActivityRequestOptions): ActivityRequestRead;
}

const readers = createKeyedRegistry<string, ActivityRequestReaderDefinition>({
  name: 'Activity request readers',
  bootHint: 'register every activity request reader, then call sealActivityRequestReaders() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function checkShape(definition: ActivityRequestReaderDefinition): void {
  if (typeof definition !== 'object' || definition === null) {
    throw new Error('Activity request readers: a reader definition must be an object.');
  }
  if (typeof definition.id !== 'string' || definition.id.length === 0) {
    throw new Error(`Activity request readers: invalid id ${JSON.stringify(definition.id)}.`);
  }
  if (typeof definition.read !== 'function') {
    throw new Error(`Activity request readers: '${definition.id}' needs a read function.`);
  }
}

/** Throws what `registerActivityRequestReader` would throw, without writing. */
export function checkActivityRequestReaderRegistration(definition: ActivityRequestReaderDefinition): void {
  checkShape(definition);
  readers.check(definition.id, definition);
}

export function registerActivityRequestReader(definition: ActivityRequestReaderDefinition): void {
  checkShape(definition);
  readers.register(definition.id, definition);
}

export function sealActivityRequestReaders(): void { readers.seal(); }

/** Whether the registry is sealed. Never throws. */
export function activityRequestReadersSealed(): boolean { return readers.isSealed(); }

/** Registered Activity request readers in registration order. Throws until sealed. */
export function registeredActivityRequestReaders(): ActivityRequestReaderDefinition[] {
  return readers.values();
}
