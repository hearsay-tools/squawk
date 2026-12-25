import type { WaitKindRow, WaitRegistryPort } from './wait-kind-registry.ts';
import { InvalidWaitRequest, registeredWaitInvalidInput, WaitDeadlineConflict, waitFieldRefusal } from '../../ci-wait/errors.ts';
import { createHash } from 'node:crypto';
import type { Wait, WaitRegistrationReceipt } from '@open-mercato/cezar-contract/waits';
import type { SquawkWaitRequest } from '@open-mercato/cezar-contract/wait-tools';
import type { RunRecord } from '../../runs/store.ts';
import { builtInSquawkWaitRequestSchema } from '@open-mercato/cezar-contract/wait-tools';
import { waitPolicyForWait, waitRequestRow } from './wait-kinds.ts';

export type RegistrationIdentity = Pick<WaitRegistrationReceipt, 'operationId' | 'requestHash'>;
/** An agent or CLI registration: withdraw Squawk's human waits, commit with its receipt, park at a boundary. */
export const openRegistered = (receipt: RegistrationIdentity | undefined) => ({ withdraw: true, receipt, onCommitFailure: 'persistence' as const, park: true });
/** Validate a plugin kind's request. `note` belongs to Squawk: the kind's schema and handlers never
 *  see it. A failure is a definite refusal, never an unknown registration outcome. */
export function parsePluginWaitRequest(row: WaitKindRow, request: SquawkWaitRequest) {
  const { note, ...own } = request;
  if (!row.inputSchema) throw new InvalidWaitRequest(waitFieldRefusal('kind'));
  const parsed = row.inputSchema.safeParse(own);
  if (!parsed.success) throw new InvalidWaitRequest(registeredWaitInvalidInput(row.inputs?.find(input => input.kind === request.kind), parsed.error));
  return { ...parsed.data, ...(note === undefined ? {} : { note }) };
}
export function registrationIdentity(request: SquawkWaitRequest): RegistrationIdentity | undefined {
  if (!request.operation_id) return undefined;
  const row = waitRequestRow(request.kind);
  const { operation_id, ...fields } = row.isPlugin ? parsePluginWaitRequest(row, request) : builtInSquawkWaitRequestSchema.parse(request);
  const canonical = { ...fields };
  if (row.isPlugin) row.canonicalizePlugin?.(canonical);
  else row.canonicalize(canonical as import('@open-mercato/cezar-contract/wait-tools').BuiltInSquawkWaitRequest);
  if (!row.isPlugin) for (const field of ['ids', 'request_ids', 'for'] as const) {
    if (field in canonical && Array.isArray((canonical as Record<string, unknown>)[field])) {
      (canonical as Record<string, unknown>)[field] = [...(canonical as unknown as Record<string, string[]>)[field]!].sort();
    }
  }
  const sorted = Object.fromEntries(Object.entries(canonical).sort(([a], [b]) => a.localeCompare(b)));
  return { operationId: request.operation_id, requestHash: createHash('sha256').update(JSON.stringify(sorted)).digest('hex') };
}
export function replayRegistration(run: RunRecord | undefined, identity: RegistrationIdentity | undefined): Wait | undefined {
  const receipt = identity && run?.waitRegistrations?.find(row => row.operationId === identity.operationId);
  if (!receipt) return undefined;
  if (receipt.requestHash !== identity!.requestHash) throw Object.assign(new Error('This operation_id belongs to different wait arguments. Retry the original arguments or use a new operation_id.'), { code: 'operation_conflict' });
  return [...run?.waits ?? [], ...run?.lastWaits ?? []].find(wait => wait.id === receipt.wait.id) ?? receipt.wait;
}
export function registrationReceipt(identity: RegistrationIdentity | undefined, wait: Wait, deduplicated = false): WaitRegistrationReceipt | undefined {
  return identity ? { ...identity, wait, deduplicated } : undefined;
}
/**
 * A registration that repeats an open wait returns that wait. A call repeats a wait when it names the
 * same target (hearsay-tools/squawk#5866), so a repeat with another note replaces the note, and a
 * repeat without one keeps it. A timer has no target: its note is part of what makes a repeat, so
 * the note never changes here. A refused repeat changes nothing.
 */
export function repeatRegistration(port: Pick<WaitRegistryPort, 'store' | 'engine'>, runId: string, wait: Wait,
  request: { timeoutSeconds?: number | undefined; note?: string | undefined }, identity?: RegistrationIdentity): Wait {
  const keptTimeout = waitPolicyForWait(wait).repeatTimeout(wait);
  if (request.timeoutSeconds !== undefined && keptTimeout !== request.timeoutSeconds) {
    throw new WaitDeadlineConflict(wait);
  }
  // The wait can settle while a registration joins one in flight: only an open one takes the note.
  const current = port.store.getRun(runId)?.waits?.find(entry => entry.id === wait.id);
  if (request.note !== undefined && current?.phase === 'open' && current.note !== request.note) {
    const next = { ...current, note: request.note };
    port.engine.refresh(runId, current, next, 'persistence', identity, false);
    return next;
  }
  const receipt = registrationReceipt(identity, wait, true);
  if (receipt) port.store.commitWaitRegistration(runId, receipt);
  return wait;
}
