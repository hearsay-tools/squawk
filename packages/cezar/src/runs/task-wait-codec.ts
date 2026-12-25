import { createHash } from 'node:crypto';
import type { RunRecord } from '@open-mercato/cezar-contract/runs';
import { PEER_WAIT_DEFAULT_SECONDS } from '@open-mercato/cezar-contract/wait-limits';
import {
  peerResultFromTaskWait,
  storedPeerWaitEntrySchema,
  storedWorkerWaitEntrySchema,
  taskWaitEntrySchema,
  taskWaitExtraSchema,
  type RequestWaitEntry,
  type StoredPeerWaitEntry,
  type StoredWorkerWaitEntry,
  type TaskWaitEntry,
  type TaskWaitExtra,
  type TaskWaitFor,
  type TaskWaitOutcome,
  type Wait,
  type WaitVia,
} from '@open-mercato/cezar-contract/waits';
import type { WorkerOutcome } from '@open-mercato/cezar-contract/worker-outcome';

/**
 * Schema-16/17 boundary codec for task/request waits and E6 `via` values (E3, spec
 * `2026-12-02-task-waits.md` Decision 4; E6, spec `2026-12-03-task-actors.md` P3 Option A).
 * Translates between in-memory `kind: 'task'` / `kind: 'request'` waits and on-disk
 * `kind: 'worker'` / `kind: 'peer'` entries + optional `taskWaitExtras`, and maps
 * `'squawk_wait'`/`'task_wait'` -> `'cezar_wait'` and `'squawk_ask'` -> `'cezar_ask'` across every
 * wait kind (`pr`, `timer`, `process`, `human`, `plugin`, `task`, `request`).
 *
 * Every `waits`, `lastWaits`, and `waitRegistrations[].wait` entry stays valid without a schema
 * bump, so older binaries read every row without loss and saved pre-E6 rows keep decoding.
 */

const WORKER_OUTCOME_STATUSES = new Set<WorkerOutcome['status']>(['review', 'done', 'failed', 'cancelled']);

const STORED_WAIT_VIA: Readonly<Partial<Record<WaitVia, WaitVia>>> = {
  squawk_wait: 'cezar_wait',
  task_wait: 'cezar_wait',
  squawk_ask: 'cezar_ask',
};

function encodeStoredVia<V extends string>(via: V): V {
  return (STORED_WAIT_VIA[via as WaitVia] ?? via) as V;
}

function isWorkerOutcomeStatus(status: TaskWaitOutcome['status']): status is WorkerOutcome['status'] {
  return status !== undefined && WORKER_OUTCOME_STATUSES.has(status as WorkerOutcome['status']);
}

function isStandardSupervisedFor(waitFor: readonly TaskWaitFor[]): boolean {
  return waitFor.length === 1 && waitFor[0] === 'settled';
}

function isStandardPeerFor(waitFor: readonly TaskWaitFor[]): boolean {
  return waitFor.length === 2 && waitFor[0] === 'message' && waitFor[1] === 'settled';
}

function extraKey(location: 'wait' | 'receipt', waitId: string, operationId?: string): string {
  return location === 'receipt' ? `receipt:${operationId ?? ''}` : `wait:${waitId}`;
}

/** Deterministic JSON representation with sorted object keys at every level. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** SHA-256 hex digest of an on-disk wait entry's canonical JSON. */
export function entryBasis(entry: unknown): string {
  return createHash('sha256').update(canonicalJson(entry)).digest('hex');
}

function copyWaitBase(entry: {
  id: string;
  source: 'agent' | 'cezar';
  via: WaitVia;
  registeredAt: string;
  phase: Wait['phase'];
  resolvedAt?: string | undefined;
  deliveredAt?: string | undefined;
  cancelledAt?: string | undefined;
  turnId: string;
  note?: string | undefined;
}) {
  return {
    id: entry.id,
    source: entry.source,
    via: entry.via,
    registeredAt: entry.registeredAt,
    phase: entry.phase,
    ...(entry.resolvedAt !== undefined ? { resolvedAt: entry.resolvedAt } : {}),
    ...(entry.deliveredAt !== undefined ? { deliveredAt: entry.deliveredAt } : {}),
    ...(entry.cancelledAt !== undefined ? { cancelledAt: entry.cancelledAt } : {}),
    turnId: entry.turnId,
    ...(entry.note !== undefined ? { note: entry.note } : {}),
  };
}

function isLosslessSupervisedOutcome(outcome: TaskWaitOutcome): boolean {
  return outcome.reason === 'settled'
    && isWorkerOutcomeStatus(outcome.status)
    && outcome.attention === undefined
    && outcome.messageId === undefined;
}

function toStoredWorkerOutcome(outcome: TaskWaitOutcome): WorkerOutcome | undefined {
  if (outcome.reason !== 'settled' || !isWorkerOutcomeStatus(outcome.status)) return undefined;
  return {
    workerId: outcome.taskId,
    status: outcome.status,
    observedAt: outcome.observedAt,
    ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
    revision: outcome.revision,
  };
}

function copyStoredWorkerBase(entry: TaskWaitEntry | RequestWaitEntry) {
  return {
    ...copyWaitBase(entry),
    via: encodeStoredVia(entry.via),
    kind: 'worker' as const,
    ...(entry.deadline !== undefined ? { deadline: entry.deadline } : {}),
    ...(entry.timeoutSeconds !== undefined ? { timeoutSeconds: entry.timeoutSeconds } : {}),
    ...(entry.result !== undefined ? { result: entry.result } : {}),
    ...(entry.wakeInputId !== undefined ? { wakeInputId: entry.wakeInputId } : {}),
  };
}

function buildTaskWaitExtra(
  waitId: string,
  location: 'wait' | 'receipt',
  operationId: string | undefined,
  stored: unknown,
  fields: Omit<TaskWaitExtra, 'waitId' | 'location' | 'operationId' | 'basis'>,
): TaskWaitExtra | undefined {
  if (Object.keys(fields).length === 0) return undefined;
  return {
    waitId,
    location,
    ...(location === 'receipt' && operationId !== undefined ? { operationId } : {}),
    basis: entryBasis(stored),
    ...fields,
  };
}

function encodeSupervisedTaskWait(
  entry: TaskWaitEntry,
  location: 'wait' | 'receipt',
  operationId?: string,
): { stored: StoredWorkerWaitEntry; extra?: TaskWaitExtra } {
  const outcomes = entry.outcomes.flatMap((outcome) => {
    const mapped = toStoredWorkerOutcome(outcome);
    return mapped ? [mapped] : [];
  });
  const stored: StoredWorkerWaitEntry = {
    ...copyStoredWorkerBase(entry),
    mode: entry.mode,
    workerIds: entry.ids,
    revisions: entry.revisions.map(({ taskId, revision }) => ({ workerId: taskId, revision })),
    outcomes,
  };
  const extra = buildTaskWaitExtra(entry.id, location, operationId, stored, {
    ...(!isStandardSupervisedFor(entry.for) ? { for: entry.for } : {}),
    ...(entry.outcomes.some((outcome) => !isLosslessSupervisedOutcome(outcome)) ? { outcomes: entry.outcomes } : {}),
  });
  return extra ? { stored, extra } : { stored };
}

function defaultPeerOutcomes(stored: StoredPeerWaitEntry): TaskWaitOutcome[] {
  const result = stored.result;
  if (!result || result.reason === 'timeout') return [];
  const observedAt = stored.resolvedAt ?? stored.registeredAt;
  if (result.reason === 'message') {
    return [{
      taskId: result.peerRunId,
      revision: 0,
      reason: 'message',
      relation: 'peer',
      messageId: result.messageId,
      observedAt,
    }];
  }
  return [{
    taskId: result.peerRunId,
    revision: 0,
    reason: 'settled',
    relation: 'peer',
    observedAt,
  }];
}

function peerOutcomesEqual(actual: readonly TaskWaitOutcome[], expected: readonly TaskWaitOutcome[]): boolean {
  if (actual.length !== expected.length) return false;
  return actual.every((left, index) => canonicalJson(left) === canonicalJson(expected[index]));
}

function hasDefaultPeerRevisions(ids: readonly string[], revisions: readonly { taskId: string; revision: number }[]): boolean {
  return revisions.length === ids.length
    && revisions.every((item, index) => item.taskId === ids[index] && item.revision === 0);
}

function encodePeerTaskWait(
  entry: TaskWaitEntry,
  location: 'wait' | 'receipt',
  operationId?: string,
): { stored: StoredPeerWaitEntry; extra?: TaskWaitExtra } {
  const result = peerResultFromTaskWait(entry);
  const stored: StoredPeerWaitEntry = {
    ...copyWaitBase(entry),
    via: encodeStoredVia(entry.via),
    kind: 'peer',
    deadline: entry.deadline ?? entry.registeredAt,
    timeoutSeconds: entry.timeoutSeconds ?? PEER_WAIT_DEFAULT_SECONDS,
    peerIds: entry.ids,
    ...(result !== undefined ? { result } : {}),
  };
  const extra = buildTaskWaitExtra(entry.id, location, operationId, stored, {
    ...(!isStandardPeerFor(entry.for) ? { for: entry.for } : {}),
    ...(entry.mode !== 'any' ? { mode: entry.mode } : {}),
    ...(!hasDefaultPeerRevisions(entry.ids, entry.revisions) ? { revisions: entry.revisions } : {}),
    ...(!peerOutcomesEqual(entry.outcomes, defaultPeerOutcomes(stored)) ? { outcomes: entry.outcomes } : {}),
    ...(entry.wakeInputId !== undefined ? { wakeInputId: entry.wakeInputId } : {}),
  });
  return extra ? { stored, extra } : { stored };
}

function encodeRequestWait(entry: RequestWaitEntry): StoredWorkerWaitEntry {
  return {
    ...copyStoredWorkerBase(entry),
    ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
    requestIds: entry.requestIds,
    requestOutcomes: entry.requestOutcomes,
  };
}

function encodeWaitEntry(
  entry: Wait,
  location: 'wait' | 'receipt',
  extras: TaskWaitExtra[],
  operationId?: string,
): unknown {
  if (entry.kind === 'request') return encodeRequestWait(entry);
  if (entry.kind === 'task') {
    const encoded = entry.relation === 'supervised'
      ? encodeSupervisedTaskWait(entry, location, operationId)
      : encodePeerTaskWait(entry, location, operationId);
    if (encoded.extra) extras.push(encoded.extra);
    return encoded.stored;
  }
  const storedVia = encodeStoredVia(entry.via);
  return storedVia === entry.via ? entry : { ...entry, via: storedVia };
}

/**
 * Convert an in-memory `RunRecord` to its schema-16 on-disk representation: `waits`, `lastWaits`,
 * and `waitRegistrations[].wait` hold `worker`/`peer` entries and `taskWaitExtras` carries only
 * E3-specific fields keyed per entry with a `basis` hash (omitted when empty).
 */
export function encodeStoredRunRecord(run: RunRecord): Record<string, unknown> {
  const extras: TaskWaitExtra[] = [];
  const waits = run.waits?.map((entry) => encodeWaitEntry(entry, 'wait', extras));
  const lastWaits = run.lastWaits?.map((entry) => encodeWaitEntry(entry, 'wait', extras));
  const waitRegistrations = run.waitRegistrations?.map((receipt) => ({
    ...receipt,
    wait: encodeWaitEntry(receipt.wait, 'receipt', extras, receipt.operationId),
  }));
  const record: Record<string, unknown> = { ...run };
  delete record.taskWaitExtras;
  if (waits !== undefined) record.waits = waits;
  if (lastWaits !== undefined) record.lastWaits = lastWaits;
  if (waitRegistrations !== undefined) record.waitRegistrations = waitRegistrations;
  if (extras.length > 0) record.taskWaitExtras = extras;
  return record;
}

function salvageTaskWaitExtras(raw: unknown): Map<string, TaskWaitExtra> {
  const map = new Map<string, TaskWaitExtra>();
  if (!Array.isArray(raw)) return map;
  for (const item of raw) {
    const parsed = taskWaitExtraSchema.safeParse(item);
    if (!parsed.success) continue;
    const extra = parsed.data;
    map.set(extraKey(extra.location, extra.waitId, extra.operationId), extra);
  }
  return map;
}

function matchExtra(
  extras: ReadonlyMap<string, TaskWaitExtra>,
  location: 'wait' | 'receipt',
  rawEntry: unknown,
  waitId: string,
  operationId?: string,
): TaskWaitExtra | undefined {
  const extra = extras.get(extraKey(location, waitId, operationId));
  if (!extra || extra.waitId !== waitId) return undefined;
  return extra.basis === entryBasis(rawEntry) ? extra : undefined;
}

function decodeStoredRequestWait(stored: StoredWorkerWaitEntry): RequestWaitEntry {
  return {
    ...copyWaitBase(stored),
    kind: 'request',
    ...(stored.deadline !== undefined ? { deadline: stored.deadline } : {}),
    ...(stored.timeoutSeconds !== undefined ? { timeoutSeconds: stored.timeoutSeconds } : {}),
    ...(stored.mode !== undefined ? { mode: stored.mode } : {}),
    requestIds: stored.requestIds!,
    requestOutcomes: stored.requestOutcomes ?? [],
    ...(stored.result !== undefined ? { result: stored.result } : {}),
    ...(stored.wakeInputId !== undefined ? { wakeInputId: stored.wakeInputId } : {}),
  };
}

function defaultSupervisedOutcomes(stored: StoredWorkerWaitEntry): TaskWaitOutcome[] {
  return (stored.outcomes ?? []).map((outcome) => ({
    taskId: outcome.workerId,
    revision: outcome.revision ?? 0,
    reason: 'settled',
    relation: 'supervised',
    status: outcome.status,
    observedAt: outcome.observedAt,
    ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
  }));
}

function applyValidatedExtra(
  extra: TaskWaitExtra | undefined,
  build: (extra: TaskWaitExtra | undefined) => TaskWaitEntry,
): TaskWaitEntry {
  const candidate = build(extra);
  if (extra === undefined || taskWaitEntrySchema.safeParse(candidate).success) return candidate;
  return build(undefined);
}

function decodeStoredSupervisedWait(
  rawEntry: unknown,
  stored: StoredWorkerWaitEntry,
  extras: ReadonlyMap<string, TaskWaitExtra>,
  location: 'wait' | 'receipt',
  operationId?: string,
): TaskWaitEntry {
  const extra = matchExtra(extras, location, rawEntry, stored.id, operationId);
  return applyValidatedExtra(extra, (applied) => ({
    ...copyWaitBase(stored),
    kind: 'task',
    ...(stored.deadline !== undefined ? { deadline: stored.deadline } : {}),
    ...(stored.timeoutSeconds !== undefined ? { timeoutSeconds: stored.timeoutSeconds } : {}),
    ids: stored.workerIds ?? [],
    mode: stored.mode ?? 'any',
    for: applied?.for ?? ['settled'],
    relation: 'supervised',
    revisions: applied?.revisions ?? (stored.revisions ?? []).map(({ workerId, revision }) => ({ taskId: workerId, revision })),
    outcomes: applied?.outcomes ?? defaultSupervisedOutcomes(stored),
    ...(stored.result !== undefined ? { result: stored.result } : {}),
    ...(stored.wakeInputId !== undefined ? { wakeInputId: stored.wakeInputId } : {}),
  }));
}

function decodeStoredWorkerWait(
  rawEntry: unknown,
  stored: StoredWorkerWaitEntry,
  extras: ReadonlyMap<string, TaskWaitExtra>,
  location: 'wait' | 'receipt',
  operationId?: string,
): TaskWaitEntry | RequestWaitEntry {
  return stored.requestIds !== undefined
    ? decodeStoredRequestWait(stored)
    : decodeStoredSupervisedWait(rawEntry, stored, extras, location, operationId);
}

function decodeStoredPeerWait(
  rawEntry: unknown,
  stored: StoredPeerWaitEntry,
  extras: ReadonlyMap<string, TaskWaitExtra>,
  location: 'wait' | 'receipt',
  operationId?: string,
): TaskWaitEntry {
  const extra = matchExtra(extras, location, rawEntry, stored.id, operationId);
  const result = stored.result
    ? { reason: stored.result.reason === 'timeout' ? 'timeout' as const : 'outcome' as const }
    : undefined;
  return applyValidatedExtra(extra, (applied) => ({
    ...copyWaitBase(stored),
    kind: 'task',
    deadline: stored.deadline,
    timeoutSeconds: stored.timeoutSeconds,
    ids: stored.peerIds,
    mode: applied?.mode ?? 'any',
    for: applied?.for ?? ['message', 'settled'],
    relation: 'peer',
    revisions: applied?.revisions ?? stored.peerIds.map((taskId) => ({ taskId, revision: 0 })),
    outcomes: applied?.outcomes ?? defaultPeerOutcomes(stored),
    ...(result !== undefined ? { result } : {}),
    ...(applied?.wakeInputId !== undefined ? { wakeInputId: applied.wakeInputId } : {}),
  }));
}

function decodeWaitEntry(
  rawEntry: unknown,
  extras: ReadonlyMap<string, TaskWaitExtra>,
  location: 'wait' | 'receipt',
  operationId?: string,
): unknown {
  if (!rawEntry || typeof rawEntry !== 'object') return rawEntry;
  const kind = (rawEntry as { kind?: unknown }).kind;
  if (kind === 'worker') {
    const parsed = storedWorkerWaitEntrySchema.safeParse(rawEntry);
    return parsed.success ? decodeStoredWorkerWait(rawEntry, parsed.data, extras, location, operationId) : rawEntry;
  }
  if (kind === 'peer') {
    const parsed = storedPeerWaitEntrySchema.safeParse(rawEntry);
    return parsed.success ? decodeStoredPeerWait(rawEntry, parsed.data, extras, location, operationId) : rawEntry;
  }
  return rawEntry;
}

/**
 * Decode schema-16 on-disk `worker`/`peer` wait entries on a raw run row in place to in-memory
 * `task`/`request` entries, salvaging valid `taskWaitExtras` and deleting `row.taskWaitExtras`
 * so decoded wait lists are the sole source of truth in memory.
 */
export function decodeTaskWaitRow(row: Record<string, unknown>): void {
  const extras = salvageTaskWaitExtras(row.taskWaitExtras);
  delete row.taskWaitExtras;
  for (const key of ['waits', 'lastWaits'] as const) {
    if (!Array.isArray(row[key])) continue;
    row[key] = row[key].map((entry: unknown) => decodeWaitEntry(entry, extras, 'wait'));
  }
  if (Array.isArray(row.waitRegistrations)) {
    row.waitRegistrations = row.waitRegistrations.map((receipt: unknown) => {
      if (!receipt || typeof receipt !== 'object') return receipt;
      const obj = receipt as Record<string, unknown>;
      const operationId = typeof obj.operationId === 'string' ? obj.operationId : undefined;
      return { ...obj, wait: decodeWaitEntry(obj.wait, extras, 'receipt', operationId) };
    });
  }
}
