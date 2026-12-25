import { WAIT_KINDS, waitPolicyForWait } from './wait-kinds.ts';
import { randomUUID } from 'node:crypto';
import { waitErrorCodeSchema, type Wait, type WaitErrorCode, type WaitRegistrationReceipt } from '@open-mercato/cezar-contract/waits';
import { squawkWaitRequestSchema, type SquawkWaitRequestInput } from '@open-mercato/cezar-contract/wait-tools';
import type { SquawkToolHandlers, WaitRegistration } from '../../ci-wait/controller.ts';
import { InvalidWaitRequest, waitErrorMessage, waitFieldRefusal } from '../../ci-wait/errors.ts';
import { cliCommandAdvertised } from '../../core/cli-registry.ts';
import { PrWaitError, PrWaitRefusal } from '../../core/forge-pr-wait.ts';
import { openWaitList, reportedDeadline, waitAnswerKind, waitKeepsSlot } from '../waits.ts';
import type { ToolHost } from './squawk-tools.ts';
import { registrationIdentity, replayRegistration } from './wait-registration.ts';

/** The session may close while this timer runs, and take the commands it started with it. */
function sessionReminder(wait: Wait): { reminder: string } | undefined {
  if (!WAIT_KINDS.timer.is(wait) || waitKeepsSlot(wait)) return undefined;
  const advice = cliCommandAdvertised('job') ? ' Start a command that must keep running with `hsq job start`, and wait on it with kind "process".' : '';
  return { reminder: `This timer does not keep the session open. The session can close before the wake, and a command still running in it may stop.${advice}` };
}

function accepted(host: ToolHost, runId: string, wait: Wait, receipt: WaitRegistrationReceipt | undefined, operationId: string, replayed: boolean): WaitRegistration {
  if (waitPolicyForWait(wait).answerKind(wait) === undefined) throw new Error('invalid registration receipt');
  const run = host.store.getRun(runId);
  const current = [...run?.waits ?? [], ...run?.lastWaits ?? []].find(row => row.id === wait.id);
  return { answer: { ok: true, effect: replayed || receipt?.deduplicated ? 'unchanged' : 'applied', operation_id: operationId,
    deduplicated: receipt?.deduplicated ?? false, replayed, wait_phase: current?.phase ?? 'unavailable',
    wait_id: wait.id, kind: waitAnswerKind(wait), ...(reportedDeadline(wait) !== undefined ? { deadline: reportedDeadline(wait) } : {}),
    ...sessionReminder(wait), open_waits: openWaitList(run?.waits ?? []) }, wait };
}
function refusalMessage(error: unknown, code: WaitErrorCode): string {
  // A PR wait refusal names the forge and what it lacks (spec 2026-11-28-forge-plugin-seam, decision 4).
  if (error instanceof PrWaitRefusal || error instanceof InvalidWaitRequest) return error.message;
  if (error instanceof PrWaitError && code === 'invalid_request') return waitFieldRefusal('pr');
  return waitErrorMessage(code);
}
function refused(host: ToolHost, runId: string, request: SquawkWaitRequestInput, error: unknown): WaitRegistration {
  const fields = error && typeof error === 'object' ? error : {};
  const code = waitErrorCodeSchema.safeParse('code' in fields ? fields.code : undefined);
  if (!code.success) throw error;
  const retained = 'retainedWait' in fields ? openWaitList([fields.retainedWait as Wait])[0] : undefined;
  return { answer: { ok: false, effect: 'refused', operation_id: request.operation_id, code: code.data,
    message: refusalMessage(error, code.data), open_waits: openWaitList(host.store.getRun(runId)?.waits ?? []),
    ...(retained ? { retained_wait: retained } : {}) } };
}
// Serialize only overlapping retries of one operation. Different operations retain their
// existing registration concurrency; the durable receipt remains the source of truth.
const pendingOperations = new WeakMap<object, Map<string, Promise<WaitRegistration>>>();
function serializeOperation(store: object, key: string, action: () => Promise<WaitRegistration>): Promise<WaitRegistration> {
  let pending = pendingOperations.get(store);
  if (!pending) { pending = new Map(); pendingOperations.set(store, pending); }
  const prior = pending.get(key);
  const result = (prior ? prior.catch(() => undefined).then(action) : action());
  pending.set(key, result);
  void result.finally(() => { if (pending.get(key) === result) pending.delete(key); }).catch(() => undefined);
  return result;
}
export function registrationToolHandler(runId: string, generation: string, host: ToolHost): SquawkToolHandlers['registerWait'] {
  return async (request, via, signal) => {
    const identified = { ...request, operation_id: request.operation_id ?? randomUUID() };
    return serializeOperation(host.store, `${runId}\n${identified.operation_id}`, async () => {
    try {
      const identity = registrationIdentity(squawkWaitRequestSchema.parse(identified));
      const before = !!host.store.getRun(runId)?.waitRegistrations?.some(row => row.operationId === identified.operation_id);
      let wait;
      try { wait = await host.registerWait(runId, identified, via, generation, signal); }
      catch (error) {
        // A watcher/park error after commit cannot undo registration.
        wait = replayRegistration(host.store.getRun(runId), identity);
        if (!wait) throw error;
      }
      const receipt = host.store.getRun(runId)?.waitRegistrations?.find(row => row.operationId === identified.operation_id);
      return accepted(host, runId, wait, receipt, identified.operation_id, before);
    } catch (error) { return refused(host, runId, identified, error); }
    });
  };
}
